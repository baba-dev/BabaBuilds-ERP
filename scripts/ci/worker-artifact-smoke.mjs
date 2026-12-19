#!/usr/bin/env node
/**
 * Execute the EXACT verified release archive's worker, from a clean extraction.
 *
 *   run              extract, probe, boot and attack the packaged worker (CI only)
 *   verify-evidence  check that a recorded run belongs to this archive and git SHA
 *
 * The harness may use the checkout's node_modules (pg, ioredis) for fixtures, but the
 * worker under test is started from the extracted tree with NODE_PATH and NODE_OPTIONS
 * removed, and the run fails if any ancestor of that tree has a node_modules directory.
 * Destructive negative tests run only on disposable copies. Requires a disposable
 * PostgreSQL (bababuilds_erp_ci, local) and a disposable local jobs Redis on 6387.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const here = createRequire(import.meta.url);
const NAMESPACE = 'erp:ci:v1';
const PREFIX = NAMESPACE + ':jobs';
const REDIS_URL = 'redis://erp_jobs:ci-test-worker-only-password@127.0.0.1:6387/0';
const HEARTBEAT = PREFIX + ':worker:heartbeat';
const MARKER = PREFIX + ':worker:deploy-marker';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every one of these must be present and passed, or the evidence is rejected. */
export const REQUIRED_CHECKS = [
  'clean-extraction', 'no-ancestor-node-modules', 'check-mode-writes-nothing', 'live-boot-ready',
  'two-advancing-healthy-pulses', 'marker-bound-to-sha-and-invocation', 'inapp-event-exactly-once',
  'notification-and-report-startup', 'cpu-and-output-bounded', 'sigterm-clean-exit', 'pulse-expires',
  'negative-missing-driver', 'negative-missing-transitive', 'negative-corrupt-entry',
  'negative-denied-credentials', 'negative-redis-killed',
];

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export function verifyEvidence({ archive, manifest, evidence, sha }) {
  const meta = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const proof = JSON.parse(fs.readFileSync(evidence, 'utf8'));
  const digest = sha256(archive);
  assert.equal(digest, meta.sha256, 'archive differs from its manifest');
  assert.equal(proof.archiveSha256, digest, 'worker evidence belongs to a different archive');
  assert.equal(proof.sha, sha, 'worker evidence belongs to a different git SHA');
  assert.equal(meta.sha, sha, 'manifest belongs to a different git SHA');
  const passed = new Set((proof.checks || []).filter((c) => c.ok === true).map((c) => c.name));
  for (const name of REQUIRED_CHECKS) assert.ok(passed.has(name), 'mandatory worker probe missing or failed: ' + name);
  assert.equal(proof.skipped?.length ?? 0, 0, 'a worker probe was skipped');
  return proof;
}

function assertDisposable() {
  const url = new URL(process.env.DATABASE_URL || '');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'only a local database is allowed');
  assert.equal(decodeURIComponent(url.pathname.slice(1)), 'bababuilds_erp_ci', 'only the disposable CI database is allowed');
}

function cleanEnv(extra = {}) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME || os.tmpdir(), LANG: 'C' };
  return { ...env, ...extra }; // deliberately no NODE_PATH, NODE_OPTIONS or npm_* variables
}
const workerEnv = (sha, extra = {}) => cleanEnv({
  DATABASE_URL: process.env.DATABASE_URL,
  ERP_REDIS_ENABLED: 'true', ERP_REDIS_JOBS_ENABLED: 'true', ERP_REDIS_JOB_WORKER_ENABLED: 'true',
  ERP_REDIS_NAMESPACE: NAMESPACE, ERP_REDIS_JOB_URL: REDIS_URL,
  ERP_RELEASE_SHA: sha, INVOCATION_ID: randomUUID().replace(/-/g, ''),
  ...extra,
});

function start(releaseDir, args, env) {
  const child = spawn(process.execPath, [path.join(releaseDir, 'erp-worker.mjs'), ...args], {
    cwd: releaseDir, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const handle = { child, output: '', bytes: 0, startedAt: Date.now() };
  const take = (chunk) => { handle.output += String(chunk); handle.bytes += chunk.length; };
  child.stdout.on('data', take);
  child.stderr.on('data', take);
  handle.exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  return handle;
}
async function waitFor(handle, text, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (handle.output.includes(text)) return true;
    if (handle.child.exitCode !== null) return handle.output.includes(text);
    await sleep(100);
  }
  return handle.output.includes(text);
}
async function runToExit(releaseDir, args, env, ms) {
  const handle = start(releaseDir, args, env);
  const timer = setTimeout(() => handle.child.kill('SIGKILL'), ms);
  const result = await handle.exited;
  clearTimeout(timer);
  return { ...result, output: handle.output, ms: Date.now() - handle.startedAt };
}
function cpuSeconds(pid) {
  const fields = fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1].split(' ');
  return (Number(fields[11]) + Number(fields[12])) / 100; // utime + stime in clock ticks
}

export async function run({ archive, manifest, sha, out }) {
  assertDisposable();
  const meta = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const digest = sha256(archive);
  assert.equal(digest, meta.sha256, 'archive digest differs from manifest');
  assert.equal(meta.sha, sha, 'manifest SHA differs from the expected SHA');

  const { default: Redis } = await import(here.resolve('ioredis')).then((m) => ({ default: m.default || m }));
  const pg = (await import(here.resolve('pg'))).default;
  const admin = new Redis(6387, '127.0.0.1', { maxRetriesPerRequest: 2 });
  admin.on('error', () => undefined); // Redis is deliberately killed at the end of the run
  await admin.call('ACL', 'SETUSER', 'erp_jobs', 'on', '>ci-test-worker-only-password', '~' + NAMESPACE + ':jobs:*', '+@all');
  const redisVersion = /redis_version:(\S+)/.exec(await admin.info('server'))?.[1] ?? 'unknown';
  const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  const checks = [];
  const record = (name, started, detail = '') => {
    checks.push({ name, ok: true, ms: Date.now() - started, detail });
    console.log('WORKER_SMOKE_PASS ' + name + (detail ? ' (' + detail + ')' : ''));
  };
  const keys = async () => (await admin.keys(PREFIX + ':*')).sort();
  const work = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'erp-worker-smoke-'));
  const live = [];
  const fixtures = {};
  try {
    // 1. Clean extraction, outside the checkout, with no ancestor able to satisfy an import.
    let t = Date.now();
    execFileSync('tar', ['-xzf', archive, '-C', work], { stdio: 'inherit' });
    const releaseDir = path.join(work, 'release');
    assert.ok(fs.statSync(path.join(releaseDir, 'erp-worker.mjs')).isFile());
    assert.ok(!path.resolve(work).startsWith(process.cwd() + path.sep), 'extraction must be outside the checkout');
    record('clean-extraction', t);
    t = Date.now();
    for (let dir = path.dirname(releaseDir); ; dir = path.dirname(dir)) {
      assert.ok(!fs.existsSync(path.join(dir, 'node_modules')), 'an ancestor node_modules could mask a missing import: ' + dir);
      if (dir === path.dirname(dir)) break;
    }
    record('no-ancestor-node-modules', t);

    // 2. Fixtures (the only database writes besides the worker's own).
    const rand = randomUUID().slice(0, 8);
    fixtures.user = 'smokeusr' + rand; fixtures.ws = 'smokews0' + rand; fixtures.task = 'smoketsk' + rand; fixtures.outbox = 'smokeobx' + rand;
    const due = new Date(Date.now() + 3 * 86400_000);
    await db.query('INSERT INTO "User"("id","email","notifyInApp") VALUES ($1,$2,true)', [fixtures.user, 'smoke-' + rand + '@example.invalid']);
    await db.query('INSERT INTO "Workspace"("id","name") VALUES ($1,$2)', [fixtures.ws, 'worker smoke ' + rand]);
    await db.query('INSERT INTO "WorkspaceUser"("id","userId","workspaceId","role") VALUES ($1,$2,$3,\'OWNER\')', ['smokewu' + rand, fixtures.user, fixtures.ws]);
    await db.query('INSERT INTO "Task"("id","title","workspaceId","dueDate","status") VALUES ($1,\'smoke\',$2,$3,\'PENDING\')', [fixtures.task, fixtures.ws, due]);

    // 3. --check consumes nothing and writes nothing.
    t = Date.now();
    const stale = await keys();
    if (stale.length) await admin.del(...stale);
    const before = await keys();
    const checkRun = await runToExit(releaseDir, ['--check'], workerEnv(sha), 30_000);
    assert.equal(checkRun.code, 0, 'check mode failed: ' + checkRun.output);
    assert.ok(checkRun.output.includes('CHECK_OK'));
    assert.deepEqual(await keys(), before, 'check mode wrote to Redis');
    record('check-mode-writes-nothing', t);

    // 4. Live boot with job execution; the in-app event is created only now.
    t = Date.now();
    const mainEnv = workerEnv(sha, {
      ERP_REDIS_INAPP_DEADLINE_ENABLED: 'true',
    });
    const main = start(releaseDir, [], mainEnv);
    live.push(main);
    assert.ok(await waitFor(main, 'READY', 30_000), 'packaged worker did not reach READY: ' + main.output);
    const cpuStart = cpuSeconds(main.child.pid); const wallStart = Date.now();
    record('live-boot-ready', t);

    t = Date.now();
    await db.query('INSERT INTO "ErpJobOutbox"("id","workspaceId","kind","dedupeKey","payloadJson","updatedAt") VALUES ($1,$2,$3,$4,$5,NOW())',
      [fixtures.outbox, fixtures.ws, 'inapp_task_deadline_v1', 'task-' + fixtures.task + '-due-' + due.toISOString().slice(0, 10), { taskId: fixtures.task }]);
    const pulses = [];
    const seen = new Set();
    const pulseDeadline = Date.now() + 40_000;
    while (pulses.length < 3 && Date.now() < pulseDeadline) {
      const [pulse, marker] = await admin.mget(HEARTBEAT, MARKER);
      const parsed = /^v1:([a-f0-9]{40}):([a-zA-Z0-9-]+):([0-9]+):(ok|degraded):([0-9]{13})$/.exec(marker || '');
      if (pulse && parsed && !seen.has(parsed[3])) {
        seen.add(parsed[3]);
        pulses.push({ pulse, sha: parsed[1], invocation: parsed[2], cycle: Number(parsed[3]), status: parsed[4], at: Number(parsed[5]) });
      }
      await sleep(1000);
    }
    assert.ok(pulses.length >= 2, 'fewer than two distinct heartbeat cycles observed');
    const last = pulses.at(-1);
    assert.ok(pulses.every((p) => p.status === 'ok' && p.pulse === 'ok:' + p.at), 'pulse and marker disagree or are degraded');
    assert.ok(pulses.every((p, i) => i === 0 || (p.cycle > pulses[i - 1].cycle && p.at > pulses[i - 1].at)), 'pulses did not advance');
    record('two-advancing-healthy-pulses', t, pulses.length + ' cycles');
    t = Date.now();
    assert.ok(pulses.every((p) => p.sha === sha && p.invocation === mainEnv.INVOCATION_ID), 'marker not bound to this SHA and invocation');
    for (const key of [HEARTBEAT, MARKER]) {
      const ttl = await admin.pttl(key);
      assert.ok(ttl > 0 && ttl <= 35_000, 'unexpected TTL on ' + key + ': ' + ttl);
    }
    record('marker-bound-to-sha-and-invocation', t);

    t = Date.now();
    const doneBy = Date.now() + 30_000;
    let status = null;
    while (Date.now() < doneBy) {
      status = (await db.query('SELECT "status" FROM "ErpJobOutbox" WHERE "id"=$1', [fixtures.outbox])).rows[0]?.status;
      if (status === 'DONE') break;
      await sleep(300);
    }
    assert.equal(status, 'DONE', 'synthetic in-app event was not processed');
    await sleep(2500); // a duplicate would have appeared by now
    const notes = await db.query('SELECT count(*)::int AS n FROM "InAppNotification" WHERE "workspaceId"=$1 AND "eventType"=\'DEADLINE_ALERT\'', [fixtures.ws]);
    assert.equal(notes.rows[0].n, 1, 'in-app event was not processed exactly once');
    record('inapp-event-exactly-once', t);

    // 5. CPU and output stay bounded while idle-healthy.
    t = Date.now();
    await sleep(8000);
    const cpu = (cpuSeconds(main.child.pid) - cpuStart) / ((Date.now() - wallStart) / 1000);
    assert.ok(cpu < 0.5, 'worker used ' + (cpu * 100).toFixed(1) + '% of a core while healthy');
    assert.ok(main.bytes < 4096, 'unexpected output volume: ' + main.bytes + ' bytes');
    record('cpu-and-output-bounded', t, (cpu * 100).toFixed(1) + '% of one core, ' + main.bytes + ' bytes');

    // 6. Notification and report consumers start under controlled fixtures (no deliveries, no provider calls).
    t = Date.now();
    const second = workerEnv(sha, {
      ERP_REDIS_NOTIFICATION_WORKSPACE_ID: fixtures.ws, ERP_REDIS_NOTIFICATION_WORKSPACE_IDS: fixtures.ws,
      ERP_REDIS_NOTIFICATION_EMAIL_ENABLED: 'true', ERP_REDIS_NOTIFICATION_PUSH_ENABLED: 'true',
      ERP_REDIS_REPORT_EMAIL_ENABLED: 'true', ERP_REDIS_REPORT_WORKSPACE_ID: fixtures.ws,
    });
    const consumers = start(releaseDir, ['--check'], second);
    const consumerExit = await consumers.exited;
    assert.equal(consumerExit.code, 0, 'notification/report check failed: ' + consumers.output);
    const full = start(releaseDir, [], second);
    live.push(full);
    assert.ok(await waitFor(full, 'READY', 30_000), 'notification/report worker did not reach READY: ' + full.output);
    full.child.kill('SIGTERM');
    assert.equal((await full.exited).code, 0);
    record('notification-and-report-startup', t);

    // 7. SIGTERM: clean exit, then the pulse expires without anything renewing it.
    t = Date.now();
    main.child.kill('SIGTERM');
    const stopped = await Promise.race([main.exited, sleep(15_000).then(() => null)]);
    assert.ok(stopped && stopped.code === 0, 'SIGTERM did not produce a clean exit: ' + main.output);
    record('sigterm-clean-exit', t, (Date.now() - t) + ' ms');
    t = Date.now();
    const expireBy = Date.now() + 40_000;
    while (Date.now() < expireBy && (await admin.exists(HEARTBEAT, MARKER)) > 0) await sleep(1000);
    assert.equal(await admin.exists(HEARTBEAT, MARKER), 0, 'pulse did not expire after stop');
    record('pulse-expires', t);

    // 8. Negative tests on disposable copies only.
    const copy = (name) => {
      const target = path.join(work, name);
      fs.cpSync(releaseDir, target, { recursive: true });
      return target;
    };
    t = Date.now();
    let broken = copy('no-driver');
    fs.rmSync(path.join(broken, 'node_modules', 'ioredis'), { recursive: true });
    let result = await runToExit(broken, [], workerEnv(sha), 20_000);
    assert.equal(result.code, 78, 'missing driver must exit 78: ' + result.output);
    assert.ok(result.output.includes('DRIVER_MISSING') && !result.output.includes('READY') && result.ms < 5000);
    record('negative-missing-driver', t, result.ms + ' ms');

    t = Date.now();
    broken = copy('no-transitive');
    const ioredisPkg = JSON.parse(fs.readFileSync(path.join(broken, 'node_modules/ioredis/package.json'), 'utf8'));
    const transitive = Object.keys(ioredisPkg.dependencies || {}).find((name) => fs.existsSync(path.join(broken, 'node_modules', name)));
    assert.ok(transitive, 'no transitive dependency available to remove');
    fs.rmSync(path.join(broken, 'node_modules', transitive), { recursive: true });
    result = await runToExit(broken, [], workerEnv(sha), 20_000);
    assert.notEqual(result.code, 0, 'missing transitive module must fail');
    assert.ok(!result.output.includes('READY'));
    record('negative-missing-transitive', t, 'removed ' + transitive);

    t = Date.now();
    broken = copy('corrupt');
    fs.writeFileSync(path.join(broken, 'erp-worker.mjs'), 'export const broken = ;\n');
    result = await runToExit(broken, [], workerEnv(sha), 20_000);
    assert.notEqual(result.code, 0);
    assert.ok(!result.output.includes('READY'));
    record('negative-corrupt-entry', t);

    t = Date.now();
    const claimsBefore = (await db.query('SELECT count(*)::int AS n FROM "ErpJobDelivery" WHERE "status"=\'CLAIMED\'')).rows[0].n;
    result = await runToExit(releaseDir, [], workerEnv(sha, { ERP_REDIS_JOB_URL: 'redis://erp_jobs:wrong@127.0.0.1:6387/0' }), 20_000);
    assert.equal(result.code, 78, 'denied credentials must exit 78: ' + result.output);
    assert.ok(result.output.includes('REDIS_AUTH_FAILED') && result.ms < 5000);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM "ErpJobDelivery" WHERE "status"=\'CLAIMED\'')).rows[0].n, claimsBefore, 'a claim happened during a failed start');
    record('negative-denied-credentials', t);

    // Real elapsed lifecycle: Redis dies under a healthy worker; the worker must stop, not spin.
    t = Date.now();
    const victim = start(releaseDir, [], workerEnv(sha));
    live.push(victim);
    assert.ok(await waitFor(victim, 'READY', 30_000));
    await admin.call('SHUTDOWN', 'NOSAVE').catch(() => undefined);
    const gone = await Promise.race([victim.exited, sleep(110_000).then(() => null)]);
    assert.ok(gone && gone.code !== 0, 'worker kept running or exited cleanly after Redis was killed: ' + JSON.stringify(gone) + ' ' + victim.output.slice(-400));
    assert.ok(victim.bytes < 4096, 'unbounded output after Redis loss: ' + victim.bytes + ' bytes');
    record('negative-redis-killed', t, 'exit ' + gone.code + ' after ' + Math.round((Date.now() - t) / 1000) + ' s');

    const evidence = {
      schema: 1, sha, archiveSha256: digest, node: process.version, arch: os.arch(), redisVersion,
      createdAt: new Date().toISOString(), checks, skipped: [],
    };
    for (const name of REQUIRED_CHECKS) assert.ok(checks.some((c) => c.name === name && c.ok), 'check not run: ' + name);
    fs.writeFileSync(out, JSON.stringify(evidence, null, 2) + '\n');
    console.log('WORKER_ARTIFACT_SMOKE_PASS sha=' + sha + ' sha256=' + digest + ' redis=' + redisVersion);
  } finally {
    for (const handle of live) if (handle.child.exitCode === null) handle.child.kill('SIGKILL');
    await db.query('DELETE FROM "Workspace" WHERE "id"=$1', [fixtures.ws]).catch(() => undefined);
    await db.query('DELETE FROM "User" WHERE "id"=$1', [fixtures.user]).catch(() => undefined);
    await db.end().catch(() => undefined);
    admin.disconnect();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : undefined; };
if (import.meta.url === 'file://' + process.argv[1]) {
  const mode = argv[0];
  try {
    if (mode === 'run') {
      await run({ archive: flag('archive'), manifest: flag('manifest'), sha: flag('sha'), out: flag('out') });
    } else if (mode === 'verify-evidence') {
      verifyEvidence({ archive: flag('archive'), manifest: flag('manifest'), evidence: flag('evidence'), sha: flag('sha') });
      console.log('WORKER_EVIDENCE_VERIFIED');
    } else {
      throw new Error('usage: worker-artifact-smoke.mjs run|verify-evidence ...');
    }
  } catch (error) {
    console.error('WORKER_ARTIFACT_SMOKE_FAIL ' + String(error?.message ?? error).split('\n')[0]);
    process.exit(1);
  }
}
