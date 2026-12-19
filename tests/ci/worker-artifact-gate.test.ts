import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { load as yamlLoad } from 'js-yaml';

type Step = { name?: string; run?: string; uses?: string; 'continue-on-error'?: boolean };
type Job = { steps: Step[]; services?: Record<string, { image: string; ports?: string[] }> };
const load = (file: string) => (yamlLoad(fs.readFileSync(file, 'utf8')) as { jobs: Record<string, Job> }).jobs;
const ci = load('.github/workflows/ci.yml');
const deploy = load('.github/workflows/deploy.yml');
const text = (s: Step) => `${s.name ?? ''}\n${s.run ?? ''}\n${s.uses ?? ''}`;
const find = (job: Job, fragment: string) => {
  const i = job.steps.findIndex((s) => text(s).includes(fragment));
  expect(i, fragment + ' step').toBeGreaterThanOrEqual(0);
  return i;
};

describe('release workflows execute the exact packaged worker before upload or transfer', () => {
  const buildJobs: Array<[string, Job]> = [['PR arm64-release', ci['arm64-release']], ['main arm64-build', deploy['arm64-build']]];
  for (const [label, job] of buildJobs) {
    it(`${label}: mandatory probe after packaging, before upload, with PostgreSQL 17 and jobs Redis`, () => {
      const pack = find(job, 'package.py build');
      const smoke = find(job, 'worker-artifact-smoke.mjs run');
      const upload = find(job, 'actions/upload-artifact');
      expect(pack).toBeLessThan(smoke);
      expect(smoke).toBeLessThan(upload);
      expect(job.steps[smoke]['continue-on-error']).toBeUndefined();
      expect(job.steps[smoke].run).toContain('verify-evidence');
      expect(job.services!.postgres.image).toMatch(/^postgres:17/);
      expect(job.services!.redis_jobs.ports).toEqual(['6387:6379']);
    });
    it(`${label}: the Redis 8 lane is recorded but advisory, never the mandatory gate`, () => {
      const lane = job.steps[find(job, 'redis:8')];
      expect(lane['continue-on-error']).toBe(true);
      expect(job.steps[find(job, 'worker-artifact-smoke.mjs run')].run).not.toContain('redis:8');
    });
    it(`${label}: no repository-level install can run after the probe and mask a broken archive`, () => {
      const smoke = find(job, 'worker-artifact-smoke.mjs run');
      for (const later of job.steps.slice(smoke)) expect(later.run ?? '').not.toMatch(/npm (install|ci)/);
    });
  }

  it('transfer jobs recheck worker evidence against the downloaded archive before any VPS copy', () => {
    const transfer = ci['artifact-transfer'];
    expect(transfer.steps.map(text).join('\n')).toContain('worker-smoke.json');
    const promote = deploy.promote;
    const verify = find(promote, 'verify-evidence');
    const copy = promote.steps.findIndex((s) => (s.uses ?? '').includes('scp-action'));
    expect(find(promote, 'package.py verify')).toBeLessThan(verify);
    expect(verify).toBeLessThan(copy);
  });

  it('syntax-checks every worker script in CI', () => {
    const source = fs.readFileSync('.github/workflows/ci.yml', 'utf8');
    for (const script of ['ops/erp-worker/worker.mjs', 'ops/erp-worker/diagnostics.mjs', 'scripts/ci/worker-artifact-smoke.mjs']) {
      expect(source).toContain('node --check ' + script);
    }
  });
});
