import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
// @ts-expect-error plain ESM helper shipped with the worker
import { createBurstDetector, createErrorLog } from '../../ops/erp-worker/diagnostics.mjs';
import { markersAgree, parseDeployMarker, parseWorkerHeartbeat } from '@/lib/jobs/heartbeat';

describe('bounded worker diagnostics', () => {
  it('turns a 100,000-error flood into a handful of capped lines', () => {
    let clock = 1_000_000;
    const lines: string[] = [];
    const log = createErrorLog({ codes: new Set(['A', 'B']), write: (l: string) => lines.push(l), now: () => clock });
    for (let i = 0; i < 100_000; i += 1) { log(i % 2 ? 'A' : 'B'); if (i % 1000 === 0) clock += 5; }
    expect(lines.length).toBeLessThanOrEqual(30);
    expect(lines.length).toBe(2); // first occurrence of each code, then suppressed
    clock += 31_000;
    log('A');
    expect(lines[2]).toMatch(/^\[erp-worker\] A suppressed=\d+$/);
  });

  it('maps unknown codes to one bucket and never echoes raw text', () => {
    const lines: string[] = [];
    const log = createErrorLog({ codes: new Set(['A']), write: (l: string) => lines.push(l) });
    log('connect ECONNREFUSED password=secret'); log('another unknown');
    expect(lines).toEqual(['[erp-worker] UNKNOWN_ERROR']);
  });

  it('caps total lines per minute across many distinct codes', () => {
    const codes = new Set(Array.from({ length: 100 }, (_, i) => 'C' + i));
    const lines: string[] = [];
    const log = createErrorLog({ codes, write: (l: string) => lines.push(l), now: () => 5_000_000 });
    for (const code of codes) log(code);
    expect(lines).toHaveLength(30);
  });

  it('detects ten equivalent errors within one second, synchronously, even in one macrotask', () => {
    const note = createBurstDetector({ limit: 10, windowMs: 1000 });
    let tripped = 0;
    let halted = false;
    // One synchronous loop: no timer or I/O callback could run between iterations.
    for (let i = 0; i < 100_000 && !halted; i += 1) {
      if (note()) { tripped += 1; halted = true; }
    }
    expect(tripped).toBe(1);
    const slow = createBurstDetector({ limit: 10, windowMs: 1000, now: (() => { let t = 0; return () => (t += 500); })() });
    for (let i = 0; i < 100; i += 1) expect(slow()).toBe(false);
  });

  it('halts fetching before terminating (source contract)', () => {
    const source = fs.readFileSync('ops/erp-worker/worker.mjs', 'utf8');
    expect(source.indexOf('function trip(')).toBeGreaterThan(0);
    const trip = source.slice(source.indexOf('function trip('), source.indexOf('function noteWorkerError'));
    expect(trip.indexOf('halt()')).toBeLessThan(trip.indexOf('fatal('));
    expect(source).toContain('consumer.pause(true)');
    expect(source).toContain("'ERROR_BURST'");
    expect(source).toContain('RECONCILE_FAILURE_LIMIT = 3');
    expect(source).toContain("trip('PROGRESS_STALLED')");
  });
});

describe('heartbeat companion marker', () => {
  const sha = 'a'.repeat(40);
  const now = 1_795_000_000_000;
  it('binds sha, invocation and cycle and must match the public pulse', () => {
    const marker = `v1:${sha}:inv-1:7:ok:${now}`;
    expect(parseDeployMarker(marker)).toEqual({ sha, invocation: 'inv-1', cycle: 7, status: 'ok', at: now });
    expect(markersAgree(`ok:${now}`, marker)).toBe(true);
    expect(markersAgree(`ok:${now - 10_000}`, marker)).toBe(false); // different cycle
    expect(markersAgree(`degraded:${now}`, marker)).toBe(false);
    expect(markersAgree(null, marker)).toBe(false);
  });
  it('rejects malformed markers and keeps the public pulse format unchanged', () => {
    for (const bad of [null, '', 'v1:short:inv:1:ok:' + now, `v2:${sha}:i:1:ok:${now}`, `v1:${sha}:i j:1:ok:${now}`]) {
      expect(parseDeployMarker(bad)).toBeNull();
    }
    expect(parseWorkerHeartbeat(`ok:${Date.now()}`).status).toBe('ready');
  });
  it('is written in one MULTI, only from the reconciler, with the 35s TTL on both keys', () => {
    const source = fs.readFileSync('ops/erp-worker/worker.mjs', 'utf8');
    expect(source).toContain('client.multi()');
    expect(source).toContain("'PX', HEARTBEAT_TTL_MS");
    expect(source.match(/await heartbeat\(/g)).toHaveLength(1);
    expect(source).not.toMatch(/setInterval\([^)]*heartbeat/);
  });
});
