import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('Phase 5 sitewide release operator', () => {
  const operatorPath = path.resolve('scripts/operations/erp-phase5-sitewide-activate.sh');
  const workflowPath = path.resolve('.github/workflows/erp-phase5-sitewide.yml');
  const pausePath = path.resolve('scripts/operations/erp-phase5-sitewide-pause.sh');
  const syncPath = path.resolve('scripts/operations/erp-phase5-worker-sync.sh');
  const script = readFileSync(operatorPath, 'utf8');
  const workflow = readFileSync(workflowPath, 'utf8');

  it('is valid Bash and blocks before changes when immutable release or old claims differ', () => {
    expect(() => execFileSync('bash', ['-n', operatorPath], { timeout: 15000 }))
      .not.toThrow();
    expect(script).toContain('DEPLOY_SHA');
    expect(script).toContain('sitewide-activated.sha');
    expect(script).toContain('existing unresolved external deliveries');
    expect(script).toContain("NO_MIGRATIONS_NO_GLOBAL_CRON_NO_COHOSTED_RESTARTS");
    expect(script).not.toMatch(/\b(?:FLUSHDB|FLUSHALL|prisma migrate deploy|psql.*UPDATE)\b/i);
  });

  it('restarts only the ERP web and worker, never sibling apps or financial cron', () => {
    expect(script).toContain('systemctl restart "$web"');
    expect(script).toContain('systemctl restart "$worker"');
    expect(script).not.toContain('systemctl restart menuminute');
    expect(script).not.toContain('systemctl restart clubkeep');
    expect(script).not.toContain('/api/cron/alerts');
  });

  it('ships a valid emergency pause that does not replay unknown provider outcomes', () => {
    expect(() => execFileSync('bash', ['-n', pausePath], { timeout: 15000 }))
      .not.toThrow();
    const pause = readFileSync(pausePath, 'utf8');
    expect(pause).toContain('ERP_PHASE5_SITEWIDE_EXTERNAL_DELIVERY_PAUSED');
    expect(pause).toContain('ERP_REDIS_REPORT_EMAIL_ENABLED=false');
    expect(pause).not.toContain('FLUSHALL');
    expect(pause).not.toContain('prisma migrate');
    expect(workflow).toContain('30d6f6d471830e5883633ddb5d41856b57b1d298');
  });

  it('reconciles the worker after future releases without changing DB or sibling services', () => {
    expect(() => execFileSync('bash', ['-n', syncPath], { timeout: 15_000 })).not.toThrow();
    const source = readFileSync(syncPath, 'utf8');
    expect(script).toContain('exec /usr/local/sbin/erp-phase5-worker-sync');
    expect(workflow).toContain('a2502aac7acf76e487c078b70898f45b798f5891');
    expect(source).toContain('ERP_PHASE5_WORKER_SYNC_PASS');
    expect(source).toContain('sitewide-activated.sha');
    expect(source).toContain('CLAIMED');
    expect(source).toContain('systemctl start "$worker"');
    expect(source).not.toContain('systemctl restart');
    expect(source).not.toContain('systemctl restart "$web"');
    expect(source).not.toContain('systemctl restart menuminute');
    expect(source).not.toContain('systemctl restart clubkeep');
    expect(source).not.toContain('FLUSHALL');
    expect(source).not.toContain('prisma migrate');
  });

  it('accepts only a trusted completed latest-main ERP deployment and pinned operator', () => {
    expect(workflow).toContain('workflow_run');
    expect(workflow).toContain('Stale/untrusted ERP deployment');
    expect(workflow).toContain('Deploy verified ARM64 release to ERP systemd');
    expect(workflow).toContain('d1f0427aa7e1886548062beb44084274bc13d4ba');
    expect(workflow).toContain('environment: erp-production');
  });

  it('pins every changed operator to its computed Git blob in each workflow that installs it', () => {
    const blob = (file: string) => execFileSync('git', ['hash-object', file], { encoding: 'utf8' }).trim();
    const deploy = readFileSync(path.resolve('.github/workflows/deploy.yml'), 'utf8');
    const recovery = readFileSync(path.resolve('.github/workflows/erp-worker-recovery.yml'), 'utf8');
    const holdPath = path.resolve('scripts/operations/erp-worker-hold.sh');
    expect(workflow).toContain(blob(operatorPath));
    expect(workflow).toContain(blob(pausePath));
    expect(workflow).toContain(blob(syncPath));
    for (const text of [workflow, deploy, recovery]) expect(text).toContain(blob(holdPath));
    expect(recovery).toContain(blob(syncPath));
  });

  it('installs the hold guard in the protected web promotion before the shared runtime switch', () => {
    const deploy = readFileSync(path.resolve('.github/workflows/deploy.yml'), 'utf8');
    const hold = deploy.indexOf('erp-worker-hold ensure');
    const promote = deploy.indexOf('"$operator" promote');
    expect(hold).toBeGreaterThan(0);
    expect(promote).toBeGreaterThan(hold);
    expect(deploy).toContain('ERP_WORKER_HOLD_OPERATOR_BLOB_MISMATCH');
  });

  it('keeps web and worker results separate, flags an unverified worker, and never waits on a follow-up', () => {
    expect(workflow).toContain('ERP worker handoff');
    expect(workflow).toContain('statuses: write');
    expect(workflow).toContain('check-unverified');
    const deploy = readFileSync(path.resolve('.github/workflows/deploy.yml'), 'utf8');
    expect(deploy).not.toMatch(/ERP Phase 5 sitewide external delivery activation/);
    const completion = readFileSync(path.resolve('.github/workflows/erp-worker-completion-check.yml'), 'utf8');
    expect(completion).toContain('schedule:');
    expect(completion).toContain('no worker handoff result recorded');
  });

  it('gates recovery behind the protected environment, the exact latest main SHA and reviewed counts', () => {
    const recovery = readFileSync(path.resolve('.github/workflows/erp-worker-recovery.yml'), 'utf8');
    expect(recovery).toContain('workflow_dispatch');
    expect(recovery).not.toContain('pull_request');
    expect(recovery).toContain('environment: erp-production');
    expect(recovery).toContain('Not the latest reviewed main');
    expect(recovery).toContain('WORKER_SYNC_MODE=recover');
    expect(recovery).toContain('approved_pending');
  });

  it('teaches the pause command to leave a stopped worker stopped', () => {
    const pause = readFileSync(pausePath, 'utf8');
    expect(pause).toContain('worker_was_active');
    expect(pause).toContain('worker left stopped');
    expect(pause).toContain('ERP_WORKER_WAS_STOPPED_LEFT_STOPPED');
    expect(pause).toContain('synchronous delivery');
    expect(pause).not.toContain('systemctl restart menuminute');
  });

  it('activation stops instead of re-activating a host that lost its receipt', () => {
    expect(script).toContain('ERP_PHASE5_RECEIPT_MISSING_ON_ACTIVATED_HOST');
    expect(script).toContain('diagnostics.mjs');
  });
});
