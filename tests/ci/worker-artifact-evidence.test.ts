import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// @ts-expect-error plain ESM CI script
import { REQUIRED_CHECKS, verifyEvidence } from '../../scripts/ci/worker-artifact-smoke.mjs';

const SHA = 'd'.repeat(40);
const temp: string[] = [];
afterEach(() => { for (const dir of temp.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function fixture(over: { evidence?: Record<string, unknown>; manifest?: Record<string, unknown>; bytes?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-evidence-'));
  temp.push(dir);
  const archive = path.join(dir, 'erp-release.tar.gz');
  fs.writeFileSync(archive, over.bytes ?? 'archive-bytes');
  const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const manifest = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ sha: SHA, sha256: digest, ...over.manifest }));
  const evidence = path.join(dir, 'worker-smoke.json');
  fs.writeFileSync(evidence, JSON.stringify({
    sha: SHA, archiveSha256: digest, skipped: [],
    checks: REQUIRED_CHECKS.map((name: string) => ({ name, ok: true })), ...over.evidence,
  }));
  return { archive, manifest, evidence, digest };
}

describe('worker artifact evidence gate', () => {
  it('accepts complete evidence for exactly this archive and SHA', () => {
    const f = fixture();
    expect(() => verifyEvidence({ ...f, sha: SHA })).not.toThrow();
  });
  it('rejects evidence for a different git SHA', () => {
    const f = fixture();
    expect(() => verifyEvidence({ ...f, sha: 'e'.repeat(40) })).toThrow(/SHA/);
  });
  it('rejects evidence whose archive digest differs from the transferred archive', () => {
    const f = fixture({ evidence: { archiveSha256: 'a'.repeat(64) } });
    expect(() => verifyEvidence({ ...f, sha: SHA })).toThrow(/different archive/);
  });
  it('rejects an archive that was swapped after the manifest was written', () => {
    const f = fixture();
    fs.appendFileSync(f.archive, 'tampered');
    expect(() => verifyEvidence({ ...f, sha: SHA })).toThrow(/manifest/);
  });
  it('rejects a missing, failed or skipped mandatory probe', () => {
    for (const name of REQUIRED_CHECKS as string[]) {
      const missing = fixture({ evidence: { checks: REQUIRED_CHECKS.filter((c: string) => c !== name).map((c: string) => ({ name: c, ok: true })) } });
      expect(() => verifyEvidence({ ...missing, sha: SHA }), 'missing ' + name).toThrow(/mandatory worker probe/);
      const failed = fixture({ evidence: { checks: REQUIRED_CHECKS.map((c: string) => ({ name: c, ok: c !== name })) } });
      expect(() => verifyEvidence({ ...failed, sha: SHA }), 'failed ' + name).toThrow(/mandatory worker probe/);
    }
    const skipped = fixture({ evidence: { skipped: ['negative-redis-killed'] } });
    expect(() => verifyEvidence({ ...skipped, sha: SHA })).toThrow(/skipped/);
  });
  it('covers the packaging defect this PR fixes (driver removed, transitive module removed)', () => {
    expect(REQUIRED_CHECKS).toEqual(expect.arrayContaining([
      'negative-missing-driver', 'negative-missing-transitive', 'no-ancestor-node-modules',
    ]));
  });
});
