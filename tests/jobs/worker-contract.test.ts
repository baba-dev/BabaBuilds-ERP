import { describe, it, expect } from 'vitest';
import fs from 'node:fs';

describe('Phase 4 standalone worker guardrails', () => {
  const source = fs.readFileSync('ops/erp-worker/worker.mjs', 'utf8');
  it('is a different process from the Next.js API', () => {
    expect(source).toContain("import { Queue, Worker } from 'bullmq'");
    expect(source).not.toContain('next/server');
    expect(source).not.toContain('lib/redis/client');
  });
  it('uses transactional outbox lock and bounded idempotent delivery', () => {
    expect(source).toContain('FOR UPDATE');
    expect(source).toContain("conn.query('COMMIT')");
    expect(source).toContain('jobId: row.id');
    expect(source).toContain('max: 2');
    expect(source).toContain('concurrency: 2');
  });
  it('never places task content, user email or secrets into Redis payloads', () => {
    expect(source).toContain("{ outboxId: row.id }");
    expect(source).not.toContain('{ task:');
  });
});

describe('worker recurring-expense scheduler', () => {
  const source = fs.readFileSync('ops/erp-worker/worker.mjs', 'utf8');
  it('calls the protected cron route on loopback with the cron secret and logs no payload', () => {
    expect(source).toContain("'http://127.0.0.1:' + expenseCronPort + '/api/cron/expense-automation'");
    expect(source).toContain("authorization: 'Bearer ' + expenseCronSecret");
    expect(source).toContain("ERP_EXPENSE_CRON_ENABLED?.trim().toLowerCase() !== 'false'");
    expect(source).toContain('void runExpenseCron()');
    expect(source).not.toMatch(/console\.\w+\([^)]*expenseCronSecret/);
  });
  it('retries a failure sooner than a success and cannot overlap runs', () => {
    expect(source).toContain('EXPENSE_CRON_RETRY_MS = 15 * 60_000');
    expect(source).toContain('EXPENSE_CRON_EVERY_MS = 6 * 3_600_000');
    expect(source).toContain('expenseCronRunning');
  });
});
