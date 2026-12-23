#!/usr/bin/env node
/**
 * Aggregate-only, read-only delivery preflight for the ERP worker.
 *
 * Prints counts and ages by channel/status, claim state, attempted-but-unresolved
 * rows, due in-app outbox work and (optionally) BullMQ key counts. It never prints a
 * delivery id, recipient, address, payload, workspace id, connection string or raw
 * error text, never writes, never enqueues and never calls a provider.
 *
 *   DATABASE_URL=... node erp-delivery-preflight.mjs [--redis] [--require-no-active-claims]
 *   (--redis also needs ERP_REDIS_JOB_URL and ERP_REDIS_NAMESPACE, as the worker does)
 */
import process from 'node:process';

export const RATES = { notificationsPerMinute: 20, reportsPerMinute: 6 };
const NOTIFY = new Set(['EMAIL', 'PUSH']);
// The channels the recovery operator counts (same list as its SQL); anything else is not external delivery.
const EXTERNAL = new Set(['EMAIL', 'PUSH', 'REPORT_EMAIL']);

export const QUERIES = {
  ledger:
    'SELECT "channel","status",(("externalAttemptedAt" IS NOT NULL)) AS attempted,count(*)::int AS n ' +
    'FROM "ErpJobDelivery" GROUP BY 1,2,3',
  due:
    'SELECT "channel",count(*)::int AS n,' +
    'COALESCE(EXTRACT(EPOCH FROM (NOW()-MIN("nextAttemptAt")))::int,0) AS oldest,' +
    'count(*) FILTER (WHERE "nextAttemptAt">NOW()-INTERVAL \'1 hour\')::int AS under_1h,' +
    'count(*) FILTER (WHERE "nextAttemptAt"<=NOW()-INTERVAL \'1 hour\' AND "nextAttemptAt">NOW()-INTERVAL \'24 hours\')::int AS h1_24,' +
    'count(*) FILTER (WHERE "nextAttemptAt"<=NOW()-INTERVAL \'24 hours\')::int AS over_24h ' +
    'FROM "ErpJobDelivery" WHERE "status"=\'PENDING\' AND "nextAttemptAt"<=NOW() ' +
    'AND "externalAttemptedAt" IS NULL GROUP BY 1',
  claims:
    'SELECT "channel",' +
    'count(*) FILTER (WHERE "leaseExpiresAt">NOW())::int AS active,' +
    'count(*) FILTER (WHERE "leaseExpiresAt" IS NULL OR "leaseExpiresAt"<=NOW())::int AS expired,' +
    'count(*) FILTER (WHERE "externalAttemptedAt" IS NOT NULL)::int AS attempted ' +
    'FROM "ErpJobDelivery" WHERE "status"=\'CLAIMED\' GROUP BY 1',
  outbox:
    'SELECT count(*) FILTER (WHERE "status"=\'PENDING\' AND "nextAttemptAt"<=NOW())::int AS due,' +
    'count(*) FILTER (WHERE "status"=\'PENDING\')::int AS pending,' +
    'count(*) FILTER (WHERE "status"=\'FAILED\')::int AS failed ' +
    'FROM "ErpJobOutbox" WHERE "kind"=\'inapp_task_deadline_v1\'',
};

const sum = (rows, key) => rows.reduce((total, row) => total + (row[key] || 0), 0);

/** Pure: turn raw aggregate rows into the report. Tested without any service. */
export function summarize({ ledger, due, claims, outbox, queues = null }) {
  const byChannelStatus = ledger
    .map((r) => ({ channel: r.channel, status: r.status, attempted: Boolean(r.attempted), count: r.n }))
    .sort((a, b) => (a.channel + a.status + a.attempted).localeCompare(b.channel + b.status + b.attempted));
  const attemptedUnresolved = ledger
    .filter((r) => r.attempted && ['PENDING', 'CLAIMED', 'UNCERTAIN'].includes(r.status))
    .map((r) => ({ channel: r.channel, status: r.status, count: r.n }));
  const claimSummary = claims.map((r) => ({
    channel: r.channel, active: r.active, expired: r.expired, attempted: r.attempted,
  }));
  const dueSummary = due.map((r) => ({
    channel: r.channel, due: r.n, oldestDueSeconds: r.oldest,
    ageBuckets: { under1h: r.under_1h, from1hTo24h: r.h1_24, over24h: r.over_24h },
  }));
  const dueNotifications = sum(due.filter((r) => NOTIFY.has(r.channel)), 'n');
  const dueReports = sum(due.filter((r) => r.channel === 'REPORT_EMAIL'), 'n');
  // Rate-limit floor only: real processing can take longer.
  const minDrainMinutes = Math.ceil(Math.max(
    dueNotifications / RATES.notificationsPerMinute, dueReports / RATES.reportsPerMinute));
  const blockers = [];
  const review = [];
  if (sum(claims, 'active') > 0) blockers.push('ACTIVE_CLAIMS');
  if (sum(claims, 'expired') > 0) review.push('EXPIRED_CLAIMS_PRE_SEND_RECOVERY');
  if (attemptedUnresolved.length) review.push('ATTEMPTED_UNRESOLVED_PROVIDER_EVIDENCE');
  if (ledger.some((r) => r.status === 'UNCERTAIN')) review.push('UNCERTAIN_DELIVERIES');
  if (dueSummary.some((r) => r.ageBuckets.over24h > 0)) review.push('STALE_DUE_WORK_OVER_24H');
  let queueReport = null;
  if (queues) {
    // Redis key counts are not database rows: compare, and flag any unexplained difference.
    const dbDueExternal = dueNotifications + dueReports;
    const inQueue = queues.external.waiting + queues.external.delayed + queues.external.active;
    queueReport = { ...queues, dbEligibleExternal: dbDueExternal,
      unexplainedDelta: inQueue - dbDueExternal };
    if (queueReport.unexplainedDelta !== 0) review.push('QUEUE_DATABASE_MISMATCH');
  }
  // The two numbers the protected recovery dispatch asks for, computed exactly as the operator
  // recounts them before the start: every PENDING external row, and every external row that has
  // an attempt marker and is still PENDING, CLAIMED or UNCERTAIN.
  const external = ledger.filter((r) => EXTERNAL.has(r.channel));
  const approvedPending = sum(external.filter((r) => r.status === 'PENDING'), 'n');
  const approvedAttemptedUnresolved = sum(
    external.filter((r) => r.attempted && ['PENDING', 'CLAIMED', 'UNCERTAIN'].includes(r.status)), 'n');
  const recoveryApproval = {
    approved_pending: approvedPending,
    approved_attempted_unresolved: approvedAttemptedUnresolved,
    operatorSnapshot: 'pending=' + approvedPending + ' attempted_unresolved=' + approvedAttemptedUnresolved,
    note: 'review first; the recovery operator refuses to start if the live counts are higher or any CLAIMED row exists',
  };
  return {
    schema: 1,
    deliveries: byChannelStatus,
    dueNow: dueSummary,
    claims: claimSummary,
    attemptedUnresolved,
    inAppOutbox: { due: outbox.due, pending: outbox.pending, failed: outbox.failed },
    queues: queueReport,
    estimate: { minDrainMinutes, note: 'lower bound from 20 notifications and 6 reports per minute' },
    recoveryApproval,
    blockers, review,
  };
}

async function readQueues() {
  const { default: Redis } = await import('ioredis');
  const url = new URL(process.env.ERP_REDIS_JOB_URL || '');
  const prefix = (process.env.ERP_REDIS_NAMESPACE || 'erp:production:v1') + ':jobs';
  const redis = new Redis({ host: url.hostname, port: Number(url.port), username: url.username,
    password: decodeURIComponent(url.password), lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 3000 });
  redis.on('error', () => undefined);
  try {
    await redis.connect();
    const count = async (queue) => {
      const k = prefix + ':' + queue + ':';
      const [wait, prioritized, delayed, active, failed] = await Promise.all([
        redis.llen(k + 'wait'), redis.zcard(k + 'prioritized'), redis.zcard(k + 'delayed'),
        redis.llen(k + 'active'), redis.zcard(k + 'failed')]);
      return { waiting: wait + prioritized, delayed, active, failed };
    };
    const [notification, report, inapp] = await Promise.all([
      count('notification-delivery'), count('scheduled-report-email'), count('internal-inapp')]);
    const external = ['waiting', 'delayed', 'active', 'failed']
      .reduce((o, key) => ({ ...o, [key]: notification[key] + report[key] }), {});
    return { notification, report, inapp, external };
  } finally { redis.disconnect(); }
}

async function main() {
  if (!process.env.DATABASE_URL) { console.error('PREFLIGHT_DATABASE_NOT_CONFIGURED'); process.exit(2); }
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000,
    application_name: 'bababuilds-erp-preflight' });
  try {
    await client.connect();
    await client.query('BEGIN READ ONLY');
    // One client runs one query at a time.
    const ledger = await client.query(QUERIES.ledger);
    const due = await client.query(QUERIES.due);
    const claims = await client.query(QUERIES.claims);
    const outbox = await client.query(QUERIES.outbox);
    await client.query('ROLLBACK');
    const queues = process.argv.includes('--redis') ? await readQueues() : null;
    const report = summarize({ ledger: ledger.rows, due: due.rows, claims: claims.rows,
      outbox: outbox.rows[0] ?? { due: 0, pending: 0, failed: 0 }, queues });
    console.log(JSON.stringify(report, null, 2));
    if (process.argv.includes('--require-no-active-claims') && report.blockers.length) process.exitCode = 3;
  } catch {
    console.error('PREFLIGHT_UNAVAILABLE'); // never echo driver text: it can carry connection details
    process.exitCode = 2;
  } finally { await client.end().catch(() => undefined); }
}

if (import.meta.url === 'file://' + process.argv[1]) await main();
