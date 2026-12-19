// Fake systemd, PostgreSQL, Redis-heartbeat and process adapters for the ERP worker
// handoff operators. Nothing here touches a real service: every path is under a sandbox
// root (ERP_OPS_ROOT) and every external command is a small script in a private bin dir.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const NEW_SHA = 'b'.repeat(40);
export const OLD_SHA = 'a'.repeat(40);
const HOLD = path.resolve('scripts/operations/erp-worker-hold.sh');
const SYNC = path.resolve('scripts/operations/erp-phase5-worker-sync.sh');
const MODULES = ['erp-worker.mjs', 'notification-delivery.mjs', 'report-delivery.mjs', 'diagnostics.mjs'];
const UNITS = ['bababuilds-erp', 'bababuilds-erp-worker'];
const FLAGS = ['ERP_REDIS_ENABLED', 'ERP_REDIS_JOBS_ENABLED', 'ERP_REDIS_JOB_WORKER_ENABLED',
  'ERP_REDIS_SITEWIDE_DELIVERY_APPROVED', 'ERP_REDIS_NOTIFICATION_EMAIL_ENABLED',
  'ERP_REDIS_NOTIFICATION_PUSH_ENABLED', 'ERP_REDIS_REPORT_EMAIL_ENABLED'];

const SYSTEMCTL = readFileSync(path.resolve('tests/helpers/fake-handoff/systemctl'), 'utf8');

const NODE = readFileSync(path.resolve('tests/helpers/fake-handoff/node'), 'utf8');

const PSQL = readFileSync(path.resolve('tests/helpers/fake-handoff/psql'), 'utf8');

export class Sandbox {
  readonly dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'erp-handoff-')));
  readonly root = path.join(this.dir, 'root');
  readonly fake = path.join(this.dir, 'fake');
  readonly bin = path.join(this.dir, 'bin');
  readonly node = path.join(this.dir, 'node26', 'bin', 'node');

  constructor(opts: { workerActive?: boolean; receipt?: string | null; activeSha?: string } = {}) {
    const { workerActive = true, receipt = OLD_SHA, activeSha = NEW_SHA } = opts;
    for (const d of [this.root, this.fake, this.bin, path.dirname(this.node)]) mkdirSync(d, { recursive: true });
    this.script(path.join(this.bin, 'systemctl'), SYSTEMCTL);
    this.script(this.node, NODE);
    this.script(path.join(this.bin, 'psql'), PSQL);
    // release tree + shared state
    const runtime = path.join(this.root, 'opt/bababuilds-erp/releases', `sha-${NEW_SHA}-20261219T000000Z`, 'runtime');
    mkdirSync(runtime, { recursive: true });
    for (const m of MODULES) writeFileSync(path.join(runtime, m), '//\n');
    symlinkSync(runtime, path.join(this.root, 'opt/bababuilds-erp/releases/current'));
    this.write('var/lib/bababuilds-erp/deployment/active.sha', activeSha + '\n', 0o644);
    if (receipt) this.write('var/lib/bababuilds-erp/phase5/sitewide-activated.sha', receipt + '\n', 0o600);
    for (const unit of UNITS) {
      this.write(`etc/systemd/system/${unit}.service.d/zz-erp-phase5-sitewide.conf`,
        '[Service]\n' + FLAGS.map((f) => `Environment=${f}=true\n`).join('') + 'Environment=ERP_REDIS_EXTERNAL_DELIVERY_SCOPE=sitewide\n', 0o644);
    }
    this.writeFake('boot_id', 'boot-1\n');
    this.writeFake('hb.sha', NEW_SHA);
    for (const [k, v] of Object.entries({ claims: '0', pending: '10', attempted: '1' })) this.writeFake(k, v);
    this.unit('bababuilds-erp-worker', 'active', workerActive ? 'active' : 'inactive');
    this.unit('bababuilds-erp-worker', 'pid', '4242');
    this.unit('bababuilds-erp-worker', 'env', FLAGS.map((f) => `${f}=true`).join(' ') + ' ERP_REDIS_EXTERNAL_DELIVERY_SCOPE=sitewide');
    mkdirSync(path.join(this.fake, 'proc/4242'), { recursive: true });
    symlinkSync(this.node, path.join(this.fake, 'proc/4242/exe'));
    writeFileSync(path.join(this.fake, 'proc/4242/cmdline'), 'node\0erp-worker.mjs\0');
  }

  private script(file: string, body: string) { writeFileSync(file, body); chmodSync(file, 0o755); }
  write(rel: string, text: string, mode: number) {
    const file = path.join(this.root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text); chmodSync(file, mode);
  }
  writeFake(name: string, text: string) { writeFileSync(path.join(this.fake, name), text); }
  unit(unit: string, prop: string, value: string) {
    mkdirSync(path.join(this.fake, 'u', unit), { recursive: true });
    writeFileSync(path.join(this.fake, 'u', unit, prop), value);
  }
  has(rel: string) { return existsSync(path.join(this.root, rel)); }
  read(rel: string) { return readFileSync(path.join(this.root, rel), 'utf8').trim(); }
  get holdFile() { return 'var/lib/bababuilds-erp/worker-hold/hold'; }
  get receipt() { return this.read('var/lib/bababuilds-erp/phase5/sitewide-activated.sha'); }
  get log() { return existsSync(path.join(this.fake, 'systemctl.log')) ? readFileSync(path.join(this.fake, 'systemctl.log'), 'utf8') : ''; }
  count(needle: string) { return this.log.split('\n').filter((l) => l.includes(needle)).length; }

  env(extra: Record<string, string> = {}): string[] {
    const base: Record<string, string> = {
      PATH: `${this.bin}:${process.env.PATH}`, FAKE: this.fake, FAKENODE: this.node, HOLDSCRIPT: HOLD,
      ERP_OPS_ROOT: this.root, ERP_NODE_BIN: this.node, ERP_PROC_ROOT: path.join(this.fake, 'proc'),
      ERP_PSQL_CMD: path.join(this.bin, 'psql'), ERP_BOOT_ID_FILE: path.join(this.fake, 'boot_id'),
      ERP_HOLD_CMD: path.join(this.dir, 'hold-cmd'), ERP_SYNC_READY_SECONDS: '4', ERP_SYNC_POLL_SECONDS: '0.1',
      ERP_SYNC_STOP_BUDGET_SECONDS: '5', ERP_HOLD_STOP_BUDGET_SECONDS: '5', DEPLOY_SHA: NEW_SHA, ...extra,
    };
    return Object.entries(base).map(([k, v]) => `${k}=${v}`);
  }
  private wrapper() {
    // ERP_HOLD_CMD must be an executable that runs the real hold script in this sandbox.
    const file = path.join(this.dir, 'hold-cmd');
    if (!existsSync(file)) this.script(file, `#!/usr/bin/env bash\nexec bash "${HOLD}" "$@"\n`);
  }
  private argv(script: string, args: string[], extra: Record<string, string>) {
    this.wrapper();
    const cmd = ['env', ...this.env(extra), 'bash', script, ...args];
    return process.getuid?.() === 0 ? cmd : ['sudo', '-n', ...cmd];
  }
  run(script: 'sync' | 'hold', args: string[] = [], extra: Record<string, string> = {}) {
    const argv = this.argv(script === 'sync' ? SYNC : HOLD, args, extra);
    const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 60_000 });
    return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
  }
  start(script: 'sync' | 'hold', args: string[] = [], extra: Record<string, string> = {}) {
    const argv = this.argv(script === 'sync' ? SYNC : HOLD, args, extra);
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const done = new Promise<{ status: number | null; out: string }>((resolve) =>
      child.on('close', (status) => resolve({ status, out })));
    return { child, done };
  }
  hold(...args: string[]) { return this.run('hold', args); }
  sync(extra: Record<string, string> = {}) { return this.run('sync', [], extra); }
  cleanup() { try { rmSync(this.dir, { recursive: true, force: true }); } catch { /* sudo-owned */ } }
}
