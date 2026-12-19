import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { NEW_SHA, OLD_SHA, Sandbox } from '../helpers/handoff-sandbox';

const boxes: Sandbox[] = [];
function box(opts: ConstructorParameters<typeof Sandbox>[0] = {}) {
  const b = new Sandbox(opts);
  boxes.push(b);
  return b;
}
afterEach(() => { while (boxes.length) boxes.pop()!.cleanup(); });

const forbiddenRestarts = ['menuminute', 'clubkeep', 'postgresql', 'redis-job', 'systemctl restart bababuilds-erp.service'];
function noSiblingTouched(b: Sandbox) {
  for (const needle of forbiddenRestarts) {
    expect(b.log.split('\n').filter((l) => /\b(start|stop|restart)\b/.test(l) && l.includes(needle))).toEqual([]);
  }
}

describe('erp-worker-hold start guard', () => {
  it('lets an ordinary start through when no hold exists', () => {
    const b = box();
    expect(b.hold('guard').status).toBe(0);
  });

  it('refuses a start while held, honours one exception bound to SHA and boot, and consumes it', () => {
    const b = box({ workerActive: false });
    expect(b.hold('hold', 'incident').status).toBe(0);
    expect(b.hold('guard').status).toBe(1);
    expect(b.hold('grant', NEW_SHA, 'run-1').status).toBe(0);
    expect(b.hold('guard').status).toBe(0);
    expect(b.hold('guard').status).toBe(1); // consumed: a restart is held again
  });

  it('rejects an exception for another SHA, another boot, or a looser file mode', () => {
    const b = box({ workerActive: false });
    b.hold('hold', 'incident');
    expect(b.hold('grant', OLD_SHA, 'run-1').status).toBe(1); // not the active SHA
    b.hold('grant', NEW_SHA, 'run-1');
    b.writeFake('boot_id', 'boot-2\n'); // a reboot invalidates it
    expect(b.hold('guard').status).toBe(1);
    b.hold('grant', NEW_SHA, 'run-2');
    b.write('run/bababuilds-erp/worker-start-exception', `sha=${NEW_SHA} boot=boot-2 run=x\n`, 0o644);
    expect(b.hold('guard').status).toBe(1); // not 0600
  });

  it('survives a reboot: the hold lives on disk, the exception under /run is bound to the boot', () => {
    const b = box({ workerActive: false });
    b.hold('hold', 'incident');
    b.hold('grant', NEW_SHA, 'run-1');
    b.writeFake('boot_id', 'boot-2\n');
    expect(b.hold('guard').status).toBe(1);
    expect(b.has(b.holdFile)).toBe(true);
  });

  it('ensure installs the guard, holds a failed or inactive worker, and never restarts anything', () => {
    const b = box({ workerActive: false });
    const r = b.hold('ensure');
    expect(r.status).toBe(0);
    expect(r.out).toContain('ERP_WORKER_HOLD_INSTALLED');
    expect(b.has(b.holdFile)).toBe(true);
    expect(b.has('etc/systemd/system/bababuilds-erp-worker.service.d/yz-erp-worker-start-guard.conf')).toBe(true);
    expect(b.log).not.toMatch(/systemctl (start|stop|restart)/);
  });

  it('ensure leaves a running worker unheld, and preserves a prior mask', () => {
    const running = box();
    expect(running.hold('ensure').out).toContain('ERP_WORKER_ACTIVE_NO_HOLD_NEEDED');
    expect(running.has(running.holdFile)).toBe(false);
    const masked = box({ workerActive: false });
    masked.unit('bababuilds-erp-worker', 'load', 'masked');
    expect(masked.hold('ensure').out).toContain('ERP_WORKER_MASKED_PRESERVED');
    expect(masked.has(masked.holdFile)).toBe(false);
  });

  it('ensure blocks the promotion when the guard is not effective after daemon-reload', () => {
    const b = box({ workerActive: false });
    b.writeFake('guard.ineffective', '1');
    const r = b.hold('ensure');
    expect(r.status).toBe(1);
    expect(r.out).toContain('start guard not effective');
    expect(b.has('etc/systemd/system/bababuilds-erp-worker.service.d/yz-erp-worker-start-guard.conf')).toBe(false);
  });

  it('release needs the receipt to name the verified SHA and a running worker', () => {
    const b = box();
    b.hold('hold', 'incident');
    expect(b.hold('release', NEW_SHA).status).toBe(1); // receipt still names the old SHA
    expect(b.has(b.holdFile)).toBe(true);
    b.write('var/lib/bababuilds-erp/phase5/sitewide-activated.sha', NEW_SHA + '\n', 0o600);
    expect(b.hold('release', NEW_SHA).status).toBe(0);
    expect(b.has(b.holdFile)).toBe(false);
  });

  it('check-unverified stops a worker running under the hold without a receipt, keeps the hold', () => {
    const b = box();
    b.hold('hold', 'incident');
    const r = b.hold('check-unverified', NEW_SHA);
    expect(r.status).toBe(2);
    expect(r.out).toContain('ERP_WORKER_UNVERIFIED_CANDIDATE_STOPPED');
    expect(b.count('systemctl stop bababuilds-erp-worker.service')).toBe(1);
    expect(b.has(b.holdFile)).toBe(true);
  });
});

describe('erp-phase5-worker-sync: no restart without proof', () => {
  it('blocks when the receipt is missing on an activated host', () => {
    const b = box({ receipt: null });
    const r = b.sync();
    expect(r.status).toBe(1);
    expect(r.out).toContain('missing receipt on an activated host');
    expect(b.count('systemctl start')).toBe(0);
  });

  it('returns success without a restart only with a matching receipt and live evidence', () => {
    const b = box({ receipt: NEW_SHA });
    b.unit('bababuilds-erp-worker', 'inv', 'e'.repeat(32));
    const r = b.sync();
    expect(r.out).toContain('ERP_PHASE5_WORKER_ALREADY_VERIFIED');
    expect(r.status).toBe(0);
    expect(b.log).not.toMatch(/systemctl (start|stop|restart)/);
    expect(b.receipt).toBe(NEW_SHA);
  });

  for (const [mode, why] of [
    ['stale', 'an old READY-era marker'],
    ['degraded', 'a degraded cycle'],
    ['otherinv', 'a marker from a different invocation'],
    ['othersha', 'a marker from a different release'],
    ['frozen', 'a heartbeat that does not advance'],
    ['nottl', 'a missing expiry'],
    ['nopublic', 'a public pulse that disagrees with the marker'],
    ['unreachable', 'an unreachable Redis'],
  ] as const) {
    it(`does not trust a matching receipt over ${why}`, () => {
      const b = box({ receipt: NEW_SHA });
      b.writeFake('hb.mode', mode);
      const r = b.sync({ ERP_SYNC_READY_SECONDS: '1' });
      expect(r.status).toBe(1);
      expect(r.out).toContain('receipt matches but worker is unhealthy');
      expect(b.log).not.toMatch(/systemctl (start|stop|restart)/);
    });
  }

  it('does not trust a reused PID that is not the Node 26 worker', () => {
    const b = box({ receipt: NEW_SHA });
    writeFileSync(path.join(b.fake, 'proc/4242/cmdline'), 'sleep\0' + '100\0');
    const r = b.sync({ ERP_SYNC_READY_SECONDS: '1' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('not the ERP worker entry');
  });

  it('records recovery required for a stopped worker with the correct receipt and starts nothing', () => {
    const b = box({ workerActive: false, receipt: NEW_SHA });
    const r = b.sync();
    expect(r.status).toBe(75);
    expect(r.out).toContain('ERP_PHASE5_WORKER_RECOVERY_REQUIRED');
    expect(b.has('var/lib/bababuilds-erp/worker-hold/recovery-required')).toBe(true);
    expect(b.count('systemctl start')).toBe(0);
    noSiblingTouched(b);
  });

  it('reports the exact failed check for disabled flags, and never turns them on', () => {
    const b = box({ receipt: NEW_SHA });
    const conf = 'etc/systemd/system/bababuilds-erp-worker.service.d/zz-erp-phase5-sitewide.conf';
    b.write(conf, b.read(conf).replace('REPORT_EMAIL_ENABLED=true', 'REPORT_EMAIL_ENABLED=false') + '\n', 0o644);
    const r = b.sync();
    expect(r.status).toBe(1);
    expect(r.out).toContain('ERP_REDIS_REPORT_EMAIL_ENABLED=true');
    expect(b.read(conf)).toContain('REPORT_EMAIL_ENABLED=false');
  });

  it('blocks on an active SHA that differs from the deployed one', () => {
    const b = box({ activeSha: OLD_SHA });
    expect(b.sync().out).toContain('active ERP production release SHA differs');
  });

  it('blocks while a concurrent promotion holds the host deployment lock', async () => {
    const b = box();
    const lock = path.join(b.root, 'var/lib/bababuilds-erp/deployment/systemd-deploy.lock');
    const holder = spawn('flock', [lock, 'sleep', '20'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 400));
    try {
      const r = b.sync();
      expect(r.status).toBe(1);
      expect(r.out).toContain('concurrent promotion');
      expect(b.log).not.toMatch(/systemctl (start|stop|restart)/);
    } finally { holder.kill(); }
  });
});

describe('erp-phase5-worker-sync: handoff to a new release', () => {
  const ok = (b: Sandbox) => {
    const r = b.sync();
    expect(r.out).toContain('ERP_PHASE5_WORKER_SYNC_PASS');
    expect(r.status).toBe(0);
  };

  it('quiesces the old worker, starts the candidate once and commits the receipt only after two healthy cycles', () => {
    const b = box();
    ok(b);
    expect(b.receipt).toBe(NEW_SHA);
    expect(b.count('systemctl stop bababuilds-erp-worker.service')).toBe(1);
    expect(b.count('systemctl start bababuilds-erp-worker.service')).toBe(1);
    expect(b.has(b.holdFile)).toBe(false); // hold lifted only after verified success
    expect(b.has('run/bababuilds-erp/worker-start-exception')).toBe(false);
    noSiblingTouched(b);
  });

  it('recovers cleanly when the hold already existed from the promotion step', () => {
    const b = box();
    b.hold('hold', 'incident');
    ok(b);
    expect(b.has(b.holdFile)).toBe(false);
  });

  it('blocks before stopping the old worker while a valid claim is outstanding', () => {
    const b = box();
    b.writeFake('claims', '3');
    const r = b.sync();
    expect(r.status).toBe(1);
    expect(r.out).toContain('CLAIMED deliveries must finish');
    expect(b.count('systemctl stop')).toBe(0);
    expect(b.receipt).toBe(OLD_SHA);
  });

  it('blocks the start when a claim appears after the stop, leaving the hold', () => {
    const b = box();
    b.writeFake('claims.after-stop', '1');
    const r = b.sync();
    expect(r.status).toBe(1);
    expect(r.out).toContain('appeared after the stop');
    expect(b.count('systemctl start')).toBe(0);
    expect(b.has(b.holdFile)).toBe(true);
    expect(b.receipt).toBe(OLD_SHA);
  });

  it('blocks the handoff when the old worker did not stop cleanly (forced kill)', () => {
    const b = box();
    b.writeFake('stop.mode', 'timeout');
    const r = b.sync();
    expect(r.status).toBe(1);
    expect(r.out).toContain('did not stop cleanly');
    expect(b.count('systemctl start')).toBe(0);
    expect(b.has(b.holdFile)).toBe(true);
  });

  it('never touches the old worker when the candidate fails its read-only check', () => {
    const b = box();
    b.writeFake('check.mode', 'bad');
    const r = b.sync();
    expect(r.status).toBe(1);
    expect(r.out).toContain('--check failed');
    expect(b.count('systemctl stop')).toBe(0);
  });

  for (const [mode, why] of [
    ['stale', 'a stale marker from before the start'],
    ['degraded', 'a degraded cycle'],
    ['otherinv', 'a marker from another invocation'],
    ['frozen', 'a heartbeat that never advances'],
    ['breaksibling', 'a failed final sibling check'],
    ['mutateactive', 'the active SHA changing during the wait'],
  ] as const) {
    it(`stops the candidate, keeps the old receipt and the hold on ${why}`, () => {
      const b = box();
      b.writeFake('hb.mode', mode);
      const r = b.sync({ ERP_SYNC_READY_SECONDS: '2' });
      expect(r.status).toBe(1);
      expect(r.out).toContain('ERP_PHASE5_WORKER_ROLLOUT_FAILED');
      expect(b.receipt).toBe(OLD_SHA);
      expect(b.count('systemctl start')).toBe(1);
      expect(b.count('systemctl stop bababuilds-erp-worker.service')).toBe(2); // old drain + failed candidate
      expect(b.has(b.holdFile)).toBe(true);
      expect(b.has('run/bababuilds-erp/worker-start-exception')).toBe(false);
      noSiblingTouched(b);
    });
  }

  it('fails a candidate that restarts during the readiness window', () => {
    const b = box();
    b.writeFake('start.mode', 'restarts');
    const r = b.sync({ ERP_SYNC_READY_SECONDS: '2' });
    expect(r.status).toBe(1);
    expect(r.out).toContain('restarted during the window');
    expect(b.receipt).toBe(OLD_SHA);
  });

  it('does not start when the hold refuses the exception (candidate never runs)', () => {
    const b = box();
    b.unit('bababuilds-erp-worker', 'active', 'inactive');
    b.writeFake('start.mode', 'crash');
    const r = b.sync({ WORKER_SYNC_MODE: 'handoff' });
    expect(r.status).toBe(75);
    expect(b.count('systemctl start')).toBe(0);
  });

  it('stops an unverified candidate when the operator session is interrupted', async () => {
    const b = box();
    b.writeFake('hb.mode', 'frozen');
    const { child, done } = b.start('sync', [], { ERP_SYNC_READY_SECONDS: '30' });
    for (let i = 0; i < 100 && b.count('systemctl start') === 0; i += 1) await new Promise((r) => setTimeout(r, 100));
    expect(b.count('systemctl start')).toBe(1);
    child.kill('SIGTERM');
    const r = await done;
    expect(r.status).not.toBe(0);
    expect(b.count('systemctl stop bababuilds-erp-worker.service')).toBe(2);
    expect(b.receipt).toBe(OLD_SHA);
    expect(b.has(b.holdFile)).toBe(true);
  });
});

describe('erp-phase5-worker-sync: protected recovery', () => {
  const recover = (b: Sandbox, backlog = 'pending=10 attempted_unresolved=1') =>
    b.sync({ WORKER_SYNC_MODE: 'recover', RECOVERY_RUN_ID: 'run-9', RECOVERY_APPROVED_BACKLOG: backlog });

  it('starts only the fixed active SHA after the reviewed backlog, then lifts the hold on verified success', () => {
    const b = box({ workerActive: false });
    b.hold('hold', 'incident');
    const r = recover(b);
    expect(r.out).toContain('ERP_PHASE5_WORKER_SYNC_PASS');
    expect(r.status).toBe(0);
    expect(b.receipt).toBe(NEW_SHA);
    expect(b.count('systemctl start')).toBe(1);
    expect(b.has(b.holdFile)).toBe(false);
    noSiblingTouched(b);
  });

  it('refuses a stopped worker that has no incident hold', () => {
    const b = box({ workerActive: false });
    const r = recover(b);
    expect(r.status).toBe(1);
    expect(r.out).toContain('no incident hold');
    expect(b.count('systemctl start')).toBe(0);
  });

  it('returns for review when the eligible backlog grew since the snapshot', () => {
    const b = box({ workerActive: false });
    b.hold('hold', 'incident');
    b.writeFake('pending', '11');
    const r = recover(b);
    expect(r.status).toBe(1);
    expect(r.out).toContain('return for review');
    expect(b.count('systemctl start')).toBe(0);
  });

  it('blocks on outstanding claims, a missing approval and a missing run id', () => {
    const b = box({ workerActive: false });
    b.hold('hold', 'incident');
    b.writeFake('claims', '1');
    expect(recover(b).out).toContain('CLAIMED deliveries are outstanding');
    b.writeFake('claims', '0');
    expect(b.sync({ WORKER_SYNC_MODE: 'recover', RECOVERY_RUN_ID: 'run-9' }).out).toContain('RECOVERY_APPROVED_BACKLOG');
    expect(b.sync({ WORKER_SYNC_MODE: 'recover', RECOVERY_APPROVED_BACKLOG: 'pending=10 attempted_unresolved=1' }).out).toContain('RECOVERY_RUN_ID');
    expect(b.count('systemctl start')).toBe(0);
  });

  it('preserves the hold and the old receipt when the recovered candidate never becomes healthy', () => {
    const b = box({ workerActive: false });
    b.hold('hold', 'incident');
    b.writeFake('hb.mode', 'stale');
    const r = b.sync({ WORKER_SYNC_MODE: 'recover', RECOVERY_RUN_ID: 'run-9', RECOVERY_APPROVED_BACKLOG: 'pending=10 attempted_unresolved=1', ERP_SYNC_READY_SECONDS: '2' });
    expect(r.status).toBe(1);
    expect(b.has(b.holdFile)).toBe(true);
    expect(b.receipt).toBe(OLD_SHA);
    expect(b.count('systemctl stop bababuilds-erp-worker.service')).toBe(1);
  });

  it('a masked worker keeps its mask and is not started', () => {
    const b = box({ workerActive: false });
    b.hold('hold', 'incident');
    b.unit('bababuilds-erp-worker', 'load', 'masked');
    expect(recover(b).out).toContain('masked');
    expect(b.count('systemctl start')).toBe(0);
  });

  it('records no secrets: operator output carries only SHAs, ids and counts', () => {
    const b = box({ workerActive: false });
    b.hold('hold', 'incident');
    const r = recover(b);
    expect(r.out).not.toMatch(/password|secret|redis:\/\/|postgres(ql)?:\/\//i);
    expect(readFileSync(path.join(b.fake, 'systemctl.log'), 'utf8')).not.toMatch(/password|secret/i);
  });
});
