import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM operator script
import { summarize } from '../../scripts/operations/erp-delivery-preflight.mjs';

const base = { due: [], claims: [], outbox: { due: 0, pending: 0, failed: 0 } };

describe('preflight recovery approval numbers', () => {
  it('counts every PENDING external row and every attempted-but-unresolved external row', () => {
    const report = summarize({
      ...base,
      ledger: [
        { channel: 'EMAIL', status: 'PENDING', attempted: false, n: 7 },
        { channel: 'PUSH', status: 'PENDING', attempted: false, n: 3 },
        { channel: 'REPORT_EMAIL', status: 'PENDING', attempted: true, n: 1 },
        { channel: 'EMAIL', status: 'CLAIMED', attempted: true, n: 2 },
        { channel: 'PUSH', status: 'UNCERTAIN', attempted: true, n: 4 },
        { channel: 'EMAIL', status: 'PROVIDER_ACCEPTED', attempted: true, n: 50 },
        { channel: 'INAPP', status: 'PENDING', attempted: true, n: 99 },
      ],
    });
    expect(report.recoveryApproval.approved_pending).toBe(11);
    expect(report.recoveryApproval.approved_attempted_unresolved).toBe(7);
    expect(report.recoveryApproval.operatorSnapshot).toBe('pending=11 attempted_unresolved=7');
  });

  it('reports zero for an empty ledger and carries no identifiers', () => {
    const report = summarize({ ...base, ledger: [] });
    expect(report.recoveryApproval.operatorSnapshot).toBe('pending=0 attempted_unresolved=0');
    expect(JSON.stringify(report)).not.toMatch(/@|postgres|redis:\/\//i);
  });

  it('uses the same channels and statuses as the recovery operator SQL', () => {
    // The SQL sits inside bash double quotes, so its quotes are backslash-escaped there.
    const sync = readFileSync(path.resolve('scripts/operations/erp-phase5-worker-sync.sh'), 'utf8').replaceAll('\\"', '"');
    expect(sync.match(/'EMAIL','PUSH','REPORT_EMAIL'/g)?.length).toBeGreaterThanOrEqual(3);
    expect(sync).toContain(`"status" IN ('PENDING','CLAIMED','UNCERTAIN')`);
    expect(sync).toContain(`"externalAttemptedAt" IS NOT NULL`);
  });
});
