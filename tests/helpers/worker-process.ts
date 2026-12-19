import { spawn } from 'node:child_process';
import path from 'node:path';

export const WORKER = path.resolve('ops/erp-worker/worker.mjs');
export const PERMANENT = 78;

export const goodEnv: Record<string, string> = {
  ERP_REDIS_ENABLED: 'true',
  ERP_REDIS_JOBS_ENABLED: 'true',
  ERP_REDIS_JOB_WORKER_ENABLED: 'true',
  ERP_REDIS_NAMESPACE: 'erp:ci:v1',
  ERP_REDIS_JOB_URL: 'redis://erp_jobs:ci-test-worker-only-password@127.0.0.1:6387/0',
  DATABASE_URL: process.env.DATABASE_URL || 'postgresql://x:y@127.0.0.1:1/none',
};

export function run(args: string[], env: Record<string, string>, entry = WORKER, cwd?: string) {
  return new Promise<{ code: number | null; output: string; ms: number }>((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [entry, ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += String(chunk); });
    child.stderr.on('data', (chunk) => { output += String(chunk); });
    const guard = setTimeout(() => child.kill('SIGKILL'), 40_000);
    child.on('close', (code) => { clearTimeout(guard); resolve({ code, output, ms: Date.now() - started }); });
  });
}

