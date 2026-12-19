/**
 * Bounded diagnostics for the ERP worker. Pure and dependency-free so it can be
 * tested in isolation and staged with the worker. Nothing here formats stacks,
 * raw exception text, payloads or identifiers: only members of a finite code set.
 */
export function createErrorLog({
  codes, write, now = Date.now, repeatMs = 30_000, perMinute = 30,
}) {
  const state = new Map();
  let minuteStart = 0;
  let minuteCount = 0;
  return function log(code) {
    const safe = codes.has(code) ? code : 'UNKNOWN_ERROR';
    const at = now();
    const entry = state.get(safe) ?? { lastAt: 0, suppressed: 0 };
    state.set(safe, entry);
    if (at - minuteStart >= 60_000) { minuteStart = at; minuteCount = 0; }
    if ((entry.lastAt && at - entry.lastAt < repeatMs) || minuteCount >= perMinute) {
      entry.suppressed += 1; // counted only: no formatting, no write
      return false;
    }
    const suffix = entry.suppressed ? ' suppressed=' + Math.min(entry.suppressed, 999_999_999) : '';
    entry.suppressed = 0;
    entry.lastAt = at;
    minuteCount += 1;
    write('[erp-worker] ' + safe + suffix);
    return true;
  };
}

/** True once `limit` equivalent events land inside `windowMs`. Synchronous, O(1). */
export function createBurstDetector({ limit = 10, windowMs = 1000, now = Date.now } = {}) {
  const times = [];
  return function note() {
    const at = now();
    times.push(at);
    if (times.length > limit) times.shift();
    return times.length === limit && at - times[0] <= windowMs;
  };
}
