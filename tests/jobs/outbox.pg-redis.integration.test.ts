import { afterAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { prisma } from '@/lib/prisma';
import { recordDeadlineInAppJob } from '@/lib/jobs/outbox';
import Redis from 'ioredis';
import pg from 'pg';
import { PERMANENT, WORKER, goodEnv, run } from '../helpers/worker-process';
import { markersAgree, parseDeployMarker } from '@/lib/jobs/heartbeat';

const live = process.env.CI_REDIS_JOBS_TESTS === '1';
const suite = live ? describe : describe.skip;

suite('Phase 4 real PostgreSQL 17 + Redis 7 worker', () => {
  let worker: ChildProcess | null = null;
  let workspaceId: string | null = null;
  let userId: string | null = null;

  async function until(check: () => Promise<boolean>, timeout = 22000) {
    const expiry = Date.now() + timeout;
    while (Date.now() < expiry) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 350));
    }
    throw new Error('WORKER_WAIT_TIMEOUT');
  }

  afterAll(async () => {
    if (worker) {
      worker.kill('SIGTERM');
      await new Promise(resolve => setTimeout(resolve, 500));
      if (worker.exitCode === null) worker.kill('SIGKILL');
    }
    if (workspaceId) await prisma.workspace.delete({ where: { id: workspaceId } }).catch(() => null);
    if (userId) await prisma.user.delete({ where: { id: userId } }).catch(() => null);
  }, 30000);

  it('replays persisted outbox and never double-writes or crosses tenants', async () => {
    const random = Math.random().toString(36).slice(2);
    const user = await prisma.user.create({
      data: { email: 'ci-jobs-' + random + '@example.invalid', notifyInApp: true },
    });
    userId = user.id;
    const ws = await prisma.workspace.create({
      data: { name: 'ERP Jobs CI ' + random, users: { create: { userId: user.id, role: 'OWNER' } } },
    });
    workspaceId = ws.id;
    const dueDate = new Date(Date.now() + 2 * 86400_000);
    const task = await prisma.task.create({
      data: { title: 'Internal job CI', workspaceId: ws.id, dueDate, status: 'PENDING' },
    });
    await recordDeadlineInAppJob({ workspaceId: ws.id, taskId: task.id, dueDate });
    await recordDeadlineInAppJob({ workspaceId: ws.id, taskId: task.id, dueDate });
    const pending = await prisma.erpJobOutbox.findMany({ where: { workspaceId: ws.id } });
    expect(pending).toHaveLength(1);

    worker = spawn(process.execPath, ['ops/erp-worker/worker.mjs'], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ERP_REDIS_ENABLED: 'true',
        ERP_REDIS_JOBS_ENABLED: 'true',
        ERP_REDIS_JOB_WORKER_ENABLED: 'true',
        ERP_REDIS_INAPP_DEADLINE_ENABLED: 'true',
        ERP_REDIS_NAMESPACE: 'erp:ci:v1',
        ERP_REDIS_JOB_URL: 'redis://erp_jobs:ci-test-worker-only-password@127.0.0.1:6387/0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    worker.stdout?.on('data', chunk => { output += String(chunk); });
    worker.stderr?.on('data', chunk => { output += String(chunk); });
    await until(async () => output.includes('[erp-worker] READY') || worker?.exitCode !== null, 15000);
    expect(output).toContain('[erp-worker] READY');

    await until(async () => (await prisma.erpJobOutbox.findUnique({
      where: { id: pending[0].id }, select: { status: true },
    }))?.status === 'DONE');
    const count = () => prisma.inAppNotification.count({
      where: { workspaceId: ws.id, userId: user.id, eventType: 'DEADLINE_ALERT' },
    });
    expect(await count()).toBe(1);

    // A deliberately repeated outbox occurrence is still just one row.
    await recordDeadlineInAppJob({ workspaceId: ws.id, taskId: task.id, dueDate });
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(await count()).toBe(1);

    // Membership revoked after a future event must suppress delivery.
    await prisma.workspaceUser.update({
      where: { userId_workspaceId: { userId: user.id, workspaceId: ws.id } },
      data: { isActive: false },
    });
    const task2 = await prisma.task.create({
      data: { title: 'Revoked user', workspaceId: ws.id, dueDate, status: 'PENDING' },
    });
    await recordDeadlineInAppJob({ workspaceId: ws.id, taskId: task2.id, dueDate });
    await until(async () => (await prisma.erpJobOutbox.findFirst({
      where: { workspaceId: ws.id, dedupeKey: { contains: task2.id } },
      select: { status: true },
    }))?.status === 'DONE');
    expect(await count()).toBe(1);
  }, 30000);
});

suite('Phase 4 worker startup against real Redis and PostgreSQL', () => {
  const redis = new Redis(6387, '127.0.0.1', { username: 'erp_jobs',
    password: 'ci-test-worker-only-password', lazyConnect: true, maxRetriesPerRequest: 1 });
  afterAll(() => { redis.disconnect(); });

  async function keys() {
    if (redis.status === 'wait') await redis.connect();
    return (await redis.keys('erp:ci:v1:jobs:*')).sort();
  }

  it('--check passes, exits by itself and writes nothing (no meta, queues or heartbeat)', async () => {
    const before = await keys();
    const result = await run(['--check'], goodEnv);
    expect(result.output).toContain('[erp-worker] CHECK_OK');
    expect(result.code).toBe(0);
    expect(await keys()).toEqual(before);
    expect(result.output).not.toContain('READY');
  });

  it('--heartbeat reports the pulse, the marker and real TTLs, and writes nothing', async () => {
    // Earlier tests may leave an unexpired pulse behind; start from a clean pair.
    await redis.del('erp:ci:v1:jobs:worker:heartbeat', 'erp:ci:v1:jobs:worker:deploy-marker');
    const before = await keys();
    await redis.set('erp:ci:v1:jobs:worker:heartbeat', 'ok:1700000000000', 'PX', 20_000);
    await redis.set('erp:ci:v1:jobs:worker:deploy-marker', 'v1:' + 'b'.repeat(40) + ':inv1:3:ok:1700000000000', 'PX', 20_000);
    try {
      const result = await run(['--heartbeat'], goodEnv);
      expect(result.code).toBe(0);
      expect(result.output).toContain('public=ok:1700000000000');
      expect(result.output).toContain('marker=v1:' + 'b'.repeat(40) + ':inv1:3:ok:1700000000000');
      const ttl = Number(/publicTtlMs=(-?\d+)/.exec(result.output)?.[1]);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(20_000);
      expect(result.output).not.toContain('READY');
    } finally {
      await redis.del('erp:ci:v1:jobs:worker:heartbeat', 'erp:ci:v1:jobs:worker:deploy-marker');
    }
    expect(await keys()).toEqual(before);
  });

  it('wrong password fails fast and permanently with no keys created', async () => {
    const before = await keys();
    const result = await run([], { ...goodEnv,
      ERP_REDIS_JOB_URL: 'redis://erp_jobs:wrong@127.0.0.1:6387/0' });
    expect(result.code).toBe(PERMANENT);
    expect(result.output).toContain('REDIS_AUTH_FAILED');
    expect(result.ms).toBeLessThan(5000);
    expect(await keys()).toEqual(before);
  });

  it('a namespace outside the ACL prefix fails permanently, in live and check mode', async () => {
    for (const args of [[], ['--check']]) {
      const result = await run(args, { ...goodEnv, ERP_REDIS_NAMESPACE: 'erp:other:v1' });
      expect(result.code).toBe(PERMANENT);
      expect(result.output).toContain('REDIS_ACL_DENIED');
      expect(result.output).not.toContain('READY');
    }
  });

  it('unavailable PostgreSQL is a restartable failure with no READY', async () => {
    const result = await run([], { ...goodEnv, DATABASE_URL: 'postgresql://x:y@127.0.0.1:1/none' });
    expect(result.code).toBe(1);
    expect(result.output).toContain('POSTGRES_UNAVAILABLE');
    expect(result.output).not.toContain('READY');
  });

  it('missing delivery schema is permanent', async () => {
    const url = (goodEnv.DATABASE_URL || '').replace(/\/[^/?]+(\?|$)/, '/postgres$1');
    const result = await run(['--check'], { ...goodEnv, DATABASE_URL: url });
    expect(result.code).toBe(PERMANENT);
    expect(result.output).toContain('POSTGRES_SCHEMA_MISSING');
  });

  it('writes the pulse and its companion marker for one cycle, bound to sha and invocation, and never renews after death', async () => {
    const sha = 'b'.repeat(40);
    const child = spawn(process.execPath, [WORKER], {
      env: { PATH: process.env.PATH ?? '', ...goodEnv, ERP_RELEASE_SHA: sha, INVOCATION_ID: 'test-invocation-1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout?.on('data', c => { output += String(c); });
    child.stderr?.on('data', c => { output += String(c); });
    try {
      const expiry = Date.now() + 15_000;
      while (!output.includes('READY') && Date.now() < expiry) await new Promise(r => setTimeout(r, 100));
      expect(output).toContain('READY');
      if (redis.status === 'wait') await redis.connect();
      const pulse = await redis.get('erp:ci:v1:jobs:worker:heartbeat');
      const marker = await redis.get('erp:ci:v1:jobs:worker:deploy-marker');
      expect(pulse).toMatch(/^ok:[0-9]{13}$/);
      expect(parseDeployMarker(marker)).toMatchObject({ sha, invocation: 'test-invocation-1', status: 'ok' });
      expect(markersAgree(pulse, marker)).toBe(true);
      for (const key of ['heartbeat', 'deploy-marker']) {
        const ttl = await redis.pttl('erp:ci:v1:jobs:worker:' + key);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(35_000);
      }
      const ttlBefore = await redis.pttl('erp:ci:v1:jobs:worker:heartbeat');
      child.kill('SIGKILL');
      await new Promise(r => setTimeout(r, 2500));
      expect(await redis.get('erp:ci:v1:jobs:worker:heartbeat')).toBe(pulse); // not renewed by anything
      expect(await redis.pttl('erp:ci:v1:jobs:worker:heartbeat')).toBeLessThan(ttlBefore);
    } finally {
      child.kill('SIGKILL');
    }
  }, 30000);

  describe('bounded shutdown', () => {
    async function seedBlockedJob() {
      const random = Math.random().toString(36).slice(2);
      const user = await prisma.user.create({ data: { email: 'ci-drain-' + random + '@example.invalid', notifyInApp: true } });
      const ws = await prisma.workspace.create({
        data: { name: 'ERP Drain CI ' + random, users: { create: { userId: user.id, role: 'OWNER' } } },
      });
      const dueDate = new Date(Date.now() + 2 * 86400_000);
      const task = await prisma.task.create({ data: { title: 'Drain', workspaceId: ws.id, dueDate, status: 'PENDING' } });
      await recordDeadlineInAppJob({ workspaceId: ws.id, taskId: task.id, dueDate });
      const row = await prisma.erpJobOutbox.findFirstOrThrow({ where: { workspaceId: ws.id } });
      // Hold the outbox row lock so the delivery handler is genuinely in flight.
      const locker = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await locker.connect();
      await locker.query('BEGIN');
      await locker.query('SELECT "id" FROM "ErpJobOutbox" WHERE "id"=$1 FOR UPDATE', [row.id]);
      return { row, locker, ws, user };
    }
    async function start(env: Record<string, string>) {
      const child = spawn(process.execPath, [WORKER], {
        env: { PATH: process.env.PATH ?? '', ...goodEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout?.on('data', c => { output += String(c); });
      child.stderr?.on('data', c => { output += String(c); });
      const exited = new Promise<number | null>(resolve => child.on('close', code => resolve(code)));
      const expiry = Date.now() + 15_000;
      while (!output.includes('READY') && Date.now() < expiry) await new Promise(r => setTimeout(r, 100));
      expect(output).toContain('READY');
      return { child, exited, out: () => output };
    }
    async function cleanup(seed: Awaited<ReturnType<typeof seedBlockedJob>>) {
      await seed.locker.query('ROLLBACK').catch(() => undefined);
      await seed.locker.end().catch(() => undefined);
      await prisma.workspace.delete({ where: { id: seed.ws.id } }).catch(() => null);
      await prisma.user.delete({ where: { id: seed.user.id } }).catch(() => null);
    }

    it('an idle worker stops within five seconds, and repeated signals have no extra effect', async () => {
      const w = await start({});
      const started = Date.now();
      w.child.kill('SIGTERM'); w.child.kill('SIGTERM'); w.child.kill('SIGINT');
      expect(await w.exited).toBe(0);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(w.out().match(/DRAINING/g)).toHaveLength(1);
    }, 30000);

    it('an in-flight delivery completes inside the drain budget and the stop is clean', async () => {
      const seed = await seedBlockedJob();
      try {
        const w = await start({});
        await new Promise(r => setTimeout(r, 1500)); // handler is now blocked on the row lock
        w.child.kill('SIGTERM');
        await new Promise(r => setTimeout(r, 800));
        expect(w.child.exitCode).toBeNull(); // still draining, not killed
        await seed.locker.query('ROLLBACK');
        expect(await w.exited).toBe(0);
        expect((await prisma.erpJobOutbox.findUnique({ where: { id: seed.row.id } }))?.status).toBe('DONE');
      } finally { await cleanup(seed); }
    }, 40000);

    it('a hung handler hits the drain deadline: nonzero exit, terminal reason, row left for recovery', async () => {
      const seed = await seedBlockedJob();
      try {
        const w = await start({ ERP_WORKER_DRAIN_MS: '1500' });
        await new Promise(r => setTimeout(r, 1500));
        const started = Date.now();
        w.child.kill('SIGTERM');
        const code = await w.exited;
        expect(code).toBe(1);
        expect(w.out()).toContain('DRAIN_TIMEOUT');
        expect(Date.now() - started).toBeLessThan(8000);
        expect((await prisma.erpJobOutbox.findUnique({ where: { id: seed.row.id } }))?.status).toBe('PENDING');
      } finally { await cleanup(seed); }
    }, 40000);
  });
});
