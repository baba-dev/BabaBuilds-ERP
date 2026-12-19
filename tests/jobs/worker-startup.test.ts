import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PERMANENT, WORKER, goodEnv, run } from '../helpers/worker-process';

describe('worker startup fails closed before any resource exists', () => {
  const cases: Array<[string, Record<string, string>, string]> = [
    ['disabled flag', { ERP_REDIS_JOBS_ENABLED: 'false' }, 'WORKER_DISABLED'],
    ['missing database url', { DATABASE_URL: '' }, 'DATABASE_NOT_CONFIGURED'],
    ['invalid namespace', { ERP_REDIS_NAMESPACE: 'bad' }, 'INVALID_NAMESPACE'],
    ['malformed endpoint', { ERP_REDIS_JOB_URL: 'not a url' }, 'INVALID_JOB_ENDPOINT'],
    ['non-loopback endpoint', { ERP_REDIS_JOB_URL: 'redis://erp_jobs:p@10.0.0.1:6387/0' }, 'UNSAFE_JOB_ENDPOINT'],
    ['missing credentials', { ERP_REDIS_JOB_URL: 'redis://erp_jobs@127.0.0.1:6387/0' }, 'UNSAFE_JOB_ENDPOINT'],
  ];
  for (const [label, override, code] of cases) {
    it(`${label} exits ${PERMANENT} with ${code} and never prints the environment`, async () => {
      const result = await run([], { ...goodEnv, ...override });
      expect(result.code).toBe(PERMANENT);
      expect(result.output).toContain('[erp-worker] ' + code);
      expect(result.output).not.toContain('ci-test-worker-only-password');
      expect(result.output).not.toContain('READY');
      expect(result.ms).toBeLessThan(5000);
    });
  }

  it('a missing ioredis driver exits permanently within five seconds', async () => {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-worker-nodriver-'));
    try {
      fs.mkdirSync(path.join(tree, 'ops/erp-worker'), { recursive: true });
      for (const file of fs.readdirSync('ops/erp-worker')) {
        fs.copyFileSync(path.join('ops/erp-worker', file), path.join(tree, 'ops/erp-worker', file));
      }
      fs.mkdirSync(path.join(tree, 'node_modules/bullmq'), { recursive: true });
      fs.writeFileSync(path.join(tree, 'node_modules/bullmq/package.json'), '{"name":"bullmq","main":"i.js"}');
      fs.writeFileSync(path.join(tree, 'node_modules/bullmq/i.js'), '');
      const result = await run([], goodEnv, path.join(tree, 'ops/erp-worker/worker.mjs'), tree);
      expect(result.code).toBe(PERMANENT);
      expect(result.output).toContain('DRIVER_MISSING');
      expect(result.ms).toBeLessThan(5000);
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
    }
  });

  it('keeps the lifecycle contract in the source', () => {
    const source = fs.readFileSync(WORKER, 'utf8');
    expect(source).toContain("process.on('SIGTERM'");
    expect(source).toContain('START_BUDGET_MS = 20_000');
    expect(source).toContain('autorun: false');
    // Runtime imports live inside the guarded bootstrap, not at module top level.
    expect(source).not.toMatch(/^import .* from '(pg|bullmq)';/m);
    expect(source).not.toMatch(/^import .* from '\.\/(notification|report)-delivery\.mjs';/m);
    // Timers are armed only after READY.
    expect(source.indexOf("console.log('[erp-worker] READY')"))
      .toBeLessThan(source.indexOf('setInterval(() => { void publishPending()'));
  });
});
