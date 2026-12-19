#!/usr/bin/env node
/**
 * ERP Phase 4: isolated BullMQ worker and PostgreSQL outbox reconciler.
 * Run ONLY through a separately approved ERP worker systemd unit.
 * Never import web request Redis clients or Next.js route handlers here.
 *
 * Startup is fail-closed: nothing consumes, publishes or schedules until every
 * check passes inside one bounded budget. `--check` runs the same checks with
 * read-only probes and no consumer, queue, heartbeat or provider call.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import process from 'node:process';
import { createBurstDetector, createErrorLog } from './diagnostics.mjs';

const CHECK_ONLY = process.argv.includes('--check');
// Read-only deployment probe: prints the expiring pulse and marker, writes nothing.
const READ_HEARTBEAT = process.argv.includes('--heartbeat');
const KIND = 'inapp_task_deadline_v1';
const QUEUE_NAME = 'internal-inapp';
const MAX_BATCH = 100;
const POLL_MS = 10_000;
// Heartbeat is an expiring Redis key, not a permanent flag or process-local guess.
const HEARTBEAT_TTL_MS = 35_000;
const START_BUDGET_MS = 20_000;
const CLEANUP_BUDGET_MS = 10_000;
// Normal drain budget: expense request (120s) is the longest in-flight operation. The
// unit's TimeoutStopSec (150s) leaves systemd a margin. Overridable inside safe bounds.
const DRAIN_BUDGET_MS = Math.min(135_000, Math.max(1_000,
  Number.parseInt(process.env.ERP_WORKER_DRAIN_MS || '', 10) || 135_000));
const FORCE_GRACE_MS = 2_000;
// Permanent configuration/driver defects exit 78 so a unit can refuse to restart them.
const EXIT_FAILED = 1;
const EXIT_PERMANENT = 78;

class StartupError extends Error {
  constructor(code, permanent = false) {
    super(code);
    this.code = code;
    this.permanent = permanent;
  }
}

// ---- lifecycle first: signals, sanitized fatal reporting, cleanup registry ----
let stopping = false;
let shutdownPromise = null;
let ready = false;
const cleanups = [];
const onCleanup = (name, fn) => { cleanups.push({ name, fn }); };

// In-flight accounting: every operation that can touch PostgreSQL, Redis or a provider
// is bracketed so shutdown can freeze intake and then wait for exactly that work.
// Protected work (delivery handlers, failure markers, the expense request) gets the full
// drain budget. Publishers only enqueue opaque ids and may hang on a dead Redis, so they get
// a short grace instead: they must not hold a stop hostage, and PostgreSQL stays authoritative.
const PUBLISHER_GRACE_MS = 5_000;
let inflight = 0;
let publishersActive = 0;
let idleWaiters = [];
const expenseAbort = new AbortController();
function begin() { inflight += 1; }
function end() {
  inflight -= 1;
  if (inflight === 0) { const waiters = idleWaiters; idleWaiters = []; waiters.forEach((resolve) => resolve()); }
}
const tracked = (operation) => async (...args) => {
  begin();
  try { return await operation(...args); } finally { end(); }
};
function untilPublishersIdle() {
  return new Promise((resolve) => {
    const poll = () => (publishersActive === 0 ? resolve() : setTimeout(poll, 25));
    poll();
  });
}
function untilIdle() {
  return inflight === 0 ? Promise.resolve() : new Promise((resolve) => { idleWaiters.push(resolve); });
}
// Rejects after `ms`; the timer is always cleared so nothing lingers.
function bounded(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('TIMEOUT'), Math.max(0, ms)); });
  return Promise.race([promise.then(() => 'DONE', () => 'DONE'), timeout]).finally(() => clearTimeout(timer));
}

// One idempotent shutdown shared by signals, startup failure, rejections and trips.
function shutdown(reason, exitCode) {
  if (shutdownPromise) return shutdownPromise;
  stopping = true;
  halt(); // freeze intake on every consumer together, synchronously
  shutdownPromise = (async () => {
    console.log('[erp-worker] DRAINING');
    const budget = ready && inflight > 0 ? DRAIN_BUDGET_MS : CLEANUP_BUDGET_MS; // protected work only
    const deadline = Date.now() + budget;
    let code = exitCode;
    // 1. Drain: wait for publishers, delivery handlers, repair and failure markers.
    await bounded(untilPublishersIdle(), Math.min(PUBLISHER_GRACE_MS, deadline - Date.now()));
    if (await bounded(untilIdle(), deadline - Date.now()) === 'TIMEOUT') {
      console.error('[erp-worker] DRAIN_TIMEOUT');
      expenseAbort.abort();
      code = code || EXIT_FAILED; // a forced stop is never a clean exit
      for (const consumer of consumers) void consumer.close(true).catch(() => undefined);
    }
    // 2. Close handles in reverse order, sharing whatever time remains.
    const closing = (async () => {
      for (const item of cleanups.splice(0).reverse()) {
        await Promise.resolve().then(item.fn).catch(() => undefined);
      }
    })();
    const left = deadline - Date.now();
    if (await bounded(closing, code !== exitCode ? FORCE_GRACE_MS : Math.max(left, FORCE_GRACE_MS)) === 'TIMEOUT') {
      console.error('[erp-worker] CLOSE_TIMEOUT');
      code = code || EXIT_FAILED;
    }
    process.exit(code);
  })();
  return shutdownPromise;
}

let fatalReported = false;
function fatal(error) {
  if (fatalReported) return shutdownPromise ?? shutdown('FATAL', EXIT_FAILED);
  fatalReported = true;
  const code = error instanceof StartupError ? error.code : 'WORKER_FATAL';
  console.error('[erp-worker] ' + code);
  return shutdown(code, error instanceof StartupError && error.permanent ? EXIT_PERMANENT : EXIT_FAILED);
}

process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
process.on('SIGINT', () => void shutdown('SIGINT', 0));
process.on('unhandledRejection', () => void fatal(new StartupError('UNHANDLED_REJECTION')));
process.on('uncaughtException', () => void fatal(new StartupError('UNCAUGHT_EXCEPTION')));

// ---- bounded diagnostics: a finite code set, rate limits and a reserved terminal record ----
const LOG_CODES = new Set([
  'REDIS_QUEUE_ERROR', 'WORKER_CONNECTION_ERROR', 'REPORT_QUEUE_ERROR', 'REPORT_WORKER_ERROR',
  'NOTIFICATION_QUEUE_ERROR', 'NOTIFICATION_WORKER_ERROR', 'REDIS_PROBE_ERROR', 'REDIS_AUTH_FAILED',
  'REDIS_ACL_DENIED', 'POSTGRES_IDLE_ERROR', 'FAILED_MARKER_ERROR', 'EXPENSE_CRON_FAILED',
  'HEARTBEAT_WRITE_FAILED', 'RECONCILE_FAILED',
]);
const logError = createErrorLog({ codes: LOG_CODES, write: (line) => console.error(line) });

// Runtime trip: stop every fetch and every publish synchronously, then terminate.
const BURST_LIMIT = 10; // equivalent worker errors inside one second
const RECONCILE_FAILURE_LIMIT = 3;
const burst = createBurstDetector({ limit: BURST_LIMIT, windowMs: 1000 });
const consumers = [];
function halt() {
  stopping = true; // publishers and the scheduler check this before any new work
  for (const consumer of consumers) void consumer.pause(true).catch(() => undefined);
}
function trip(code, permanent = false) {
  halt();
  return fatal(new StartupError(code, permanent));
}
function noteWorkerError() {
  if (burst()) void trip('ERROR_BURST');
}

// During startup an unreachable Redis can emit one error per reconnect: log each code once.
const startupLogged = new Set();
let lastRedisClass = null;
function classifyRedis(error) {
  const text = String(error?.message ?? '');
  if (/WRONGPASS|NOAUTH|invalid password/i.test(text)) return 'REDIS_AUTH_FAILED';
  if (/NOPERM/i.test(text)) return 'REDIS_ACL_DENIED';
  return null;
}
function redisError(code) {
  return (error) => {
    const known = classifyRedis(error);
    if (known) {
      // Credentials and ACLs cannot heal by waiting: stop the whole process now.
      lastRedisClass = known;
      void trip(known, true);
      return;
    }
    noteWorkerError();
    if (!ready && startupLogged.has(code)) return;
    startupLogged.add(code);
    logError(code);
  };
}

// ---- configuration (no resources are created here) ----
const yes = (key) => process.env[key]?.trim().toLowerCase() === 'true';

function readConfig() {
  const bad = (code) => new StartupError(code, true);
  if (!yes('ERP_REDIS_ENABLED') || !yes('ERP_REDIS_JOBS_ENABLED') ||
      !yes('ERP_REDIS_JOB_WORKER_ENABLED')) throw bad('WORKER_DISABLED');
  if (!process.env.DATABASE_URL) throw bad('DATABASE_NOT_CONFIGURED');
  const namespace = process.env.ERP_REDIS_NAMESPACE || 'erp:production:v1';
  if (!/^erp:[a-z0-9][a-z0-9._:-]{2,60}$/.test(namespace)) throw bad('INVALID_NAMESPACE');
  let endpoint;
  try { endpoint = new URL(process.env.ERP_REDIS_JOB_URL || ''); }
  catch { throw bad('INVALID_JOB_ENDPOINT'); }
  if (endpoint.protocol !== 'redis:' || endpoint.hostname !== '127.0.0.1' ||
      endpoint.port !== '6387' || endpoint.username !== 'erp_jobs' ||
      !endpoint.password || !['', '/', '/0'].includes(endpoint.pathname) ||
      endpoint.search || endpoint.hash) throw bad('UNSAFE_JOB_ENDPOINT');
  return {
    prefix: namespace + ':jobs',
    connection: {
      host: '127.0.0.1', port: 6387, username: 'erp_jobs',
      password: decodeURIComponent(endpoint.password),
      maxRetriesPerRequest: null,
      connectTimeout: 5000,
    },
  };
}

// The runtime driver must resolve from the worker AND from BullMQ's own location.
function checkDrivers() {
  try {
    const here = createRequire(import.meta.url);
    here.resolve('ioredis');
    const bullEntry = here.resolve('bullmq');
    createRequire(bullEntry)('ioredis');
  } catch {
    throw new StartupError('DRIVER_MISSING', true);
  }
}

function withDeadline(promise, remainingMs, code) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new StartupError(code)), Math.max(1, remainingMs));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ---- runtime handles, assigned only by bootstrap() after configuration passes ----
let pg; let Queue; let Worker;
let processNotificationDelivery; let workerNotificationChannels;
let processReportDelivery; let workerReportFlag; let reconcileAcceptedReportSchedules;
let connection; let prefix; let heartbeatKey;
let pool; let reportWorkspace; let notificationFlags; let notificationsActive;
let queue; let worker;
let reportQueue = null; let reportWorker = null;
let notificationQueue = null; let notificationWorker = null;
const notificationQueueName = 'notification-delivery';

async function importRuntime() {
  try {
    [{ default: pg }, { Queue, Worker }] = await Promise.all([import('pg'), import('bullmq')]);
    ({ processNotificationDelivery, workerNotificationChannels } = await import('./notification-delivery.mjs'));
    ({ processReportDelivery, workerReportFlag, reconcileAcceptedReportSchedules } =
      await import('./report-delivery.mjs'));
  } catch {
    throw new StartupError('MODULE_LOAD_FAILED', true);
  }
}

function openPool() {
  pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 15000,
    application_name: 'bababuilds-erp-worker',
  });
  pool.on('error', () => logError('POSTGRES_IDLE_ERROR'));
  onCleanup('postgres', () => pool.end());
}

// Read-only database probes shared by --check and live startup.
async function probeDatabase(budget) {
  try { await budget(pool.query('SELECT 1'), 'POSTGRES_UNAVAILABLE'); }
  catch (error) { throw error instanceof StartupError ? error : new StartupError('POSTGRES_UNAVAILABLE'); }
  try {
    await budget(pool.query('SELECT "id" FROM "ErpJobOutbox" LIMIT 0'), 'POSTGRES_SCHEMA_MISSING');
    if (reportWorkspace || notificationsActive) {
      await budget(pool.query('SELECT "id" FROM "ErpJobDelivery" LIMIT 0'), 'POSTGRES_SCHEMA_MISSING');
    }
  } catch (error) {
    throw error instanceof StartupError ? error : new StartupError('POSTGRES_SCHEMA_MISSING', true);
  }
}

function enabledQueueNames() {
  return [QUEUE_NAME,
    ...(reportWorkspace ? ['scheduled-report-email'] : []),
    ...(notificationsActive ? [notificationQueueName] : [])];
}

function redisFailure(error) {
  const known = lastRedisClass || classifyRedis(error);
  if (known) throw new StartupError(known, true);
  throw error instanceof StartupError ? error : new StartupError('REDIS_NOT_READY');
}

// Connection-only probe: no processor, no autorun, no queue metadata, no writes.
async function probeRedis(budget) {
  const probes = enabledQueueNames().map((name) => {
    const probe = new Worker(name, null, { connection, prefix, autorun: false });
    probe.on('error', redisError('REDIS_PROBE_ERROR'));
    onCleanup('probe:' + name, () => probe.close(true));
    return probe;
  });
  try {
    await budget(Promise.all(probes.map((probe) => probe.waitUntilReady())), 'REDIS_NOT_READY');
    // A read inside the allowed prefix proves AUTH and the ACL key pattern.
    const client = await budget(probes[0].getBackend().client, 'REDIS_NOT_READY');
    await budget(client.get(heartbeatKey), 'REDIS_NOT_READY');
  } catch (error) {
    redisFailure(error);
  }
}

// Read-only: the public pulse, the deploy marker and the real remaining TTL of each.
async function readHeartbeat(budget) {
  const probe = new Worker(enabledQueueNames()[0], null, { connection, prefix, autorun: false });
  probe.on('error', redisError('REDIS_PROBE_ERROR'));
  onCleanup('probe:heartbeat', () => probe.close(true));
  try {
    await budget(probe.waitUntilReady(), 'REDIS_NOT_READY');
    const client = await budget(probe.getBackend().client, 'REDIS_NOT_READY');
    const markerKey = deployMarkerKey();
    const [pub, marker, pubTtl, markerTtl] = await budget(Promise.all([
      client.get(heartbeatKey), client.get(markerKey), client.pttl(heartbeatKey), client.pttl(markerKey),
    ]), 'REDIS_NOT_READY');
    const safe = (value) => String(value ?? '').replace(/[^a-zA-Z0-9:._-]/g, '');
    console.log('public=' + safe(pub));
    console.log('marker=' + safe(marker));
    console.log('publicTtlMs=' + Number(pubTtl));
    console.log('markerTtlMs=' + Number(markerTtl));
  } catch (error) {
    redisFailure(error);
  }
}

// Every consumer is built with autorun:false and its error handler attached
// before anything can be fetched; each handle registers its own cleanup at once.
function buildQueue(name, defaultJobOptions, errorCode) {
  const created = new Queue(name, { connection, prefix, defaultJobOptions });
  created.on('error', redisError(errorCode));
  onCleanup('queue:' + name, () => created.close());
  return created;
}
function buildWorker(name, processor, options, errorCode) {
  const created = new Worker(name, tracked(processor), { connection, prefix, autorun: false, ...options });
  created.on('error', redisError(errorCode));
  onCleanup('worker:' + name, () => created.close());
  consumers.push(created);
  return created;
}

function buildConsumers() {
  if (reportWorkspace) {
    reportQueue = buildQueue('scheduled-report-email',
      { attempts: 1, removeOnComplete: true, removeOnFail: true }, 'REPORT_QUEUE_ERROR');
    reportWorker = buildWorker('scheduled-report-email', async (job) => {
      if (job.name !== 'scheduled_report_email_v1' ||
          !job.data || Object.keys(job.data).sort().join(',') !== 'deliveryId') {
        throw new Error('INVALID_REPORT_JOB');
      }
      await processReportDelivery(pool, job.data.deliveryId, reportWorkspace);
    }, {
      concurrency: 1,
      limiter: { max: 6, duration: 60000 },
      lockDuration: 90000,
    }, 'REPORT_WORKER_ERROR');
  }
  if (notificationsActive) {
    // A separate queue makes legacy in-app deadlines independent of SMTP/WebPush.
    // PG status is authoritative. Failed transport jobs can be published
    // again only if the delivery row is still PENDING.
    notificationQueue = buildQueue(notificationQueueName,
      { attempts: 1, removeOnComplete: true, removeOnFail: true }, 'NOTIFICATION_QUEUE_ERROR');
    notificationWorker = buildWorker(notificationQueueName, async (job) => {
      if (!job.data || Object.keys(job.data).sort().join(',') !== 'deliveryId' ||
          job.name !== 'notification_delivery_v1') {
        throw new Error('INVALID_NOTIFICATION_JOB');
      }
      await processNotificationDelivery(pool, job.data.deliveryId, notificationFlags);
    }, {
      concurrency: 2,
      limiter: { max: 20, duration: 60000 },
      lockDuration: 30000,
    }, 'NOTIFICATION_WORKER_ERROR');
  }
  queue = buildQueue(QUEUE_NAME, {
    attempts: 5,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: { age: 86400, count: 1000 },
    removeOnFail: false,
  }, 'REDIS_QUEUE_ERROR');
  worker = buildWorker(QUEUE_NAME, async (job) => {
    if (job.name !== KIND || !job.data || Object.keys(job.data).sort().join(',') !== 'outboxId') {
      throw new Error('INVALID_JOB_TYPE');
    }
    try {
      await deliverDeadline(job.data.outboxId);
    } catch {
      // Errors, DB contents and customer data never appear in logs or Redis.
      await pool.query(
        'UPDATE "ErpJobOutbox" SET "attempts"="attempts"+1, "lastError"=$2, "updatedAt"=NOW() WHERE "id"=$1 AND "status"=$3',
        [job.data.outboxId, 'PROCESSING_FAILED', 'PENDING'],
      ).catch(() => undefined);
      throw new Error('PROCESSING_FAILED');
    }
  }, { concurrency: 2, lockDuration: 30000 }, 'WORKER_CONNECTION_ERROR');
  worker.on('failed', (job) => {
    if (!job || !job.data?.outboxId) return;
    if (job.attemptsMade < (job.opts.attempts ?? 5)) return;
    begin();
    void pool.query(
      'UPDATE "ErpJobOutbox" SET "status"=$2, "lastError"=$3, "updatedAt"=NOW() WHERE "id"=$1 AND "status"=$4',
      [job.data.outboxId, 'FAILED', 'RETRIES_EXHAUSTED', 'PENDING'],
    ).catch(() => logError('FAILED_MARKER_ERROR')).finally(end);
  });
}

let lastReportRepairAt = 0;
async function publishReportPending() {
  if (!reportQueue || !reportWorkspace) return;
  const result = await pool.query(
    'SELECT "id" FROM "ErpJobDelivery" WHERE ($1::text=$5 OR "workspaceId"=$1) ' +
    'AND "eventKind"=$2 AND "channel"=$3 AND "status"=$4 ' +
    'AND "externalAttemptedAt" IS NULL ' +
    'AND "nextAttemptAt"<=NOW() ORDER BY "nextAttemptAt" ASC LIMIT 40',
    [reportWorkspace, 'scheduled_report_email_v1', 'REPORT_EMAIL', 'PENDING', 'SITEWIDE'],
  );
  for (const row of result.rows) {
    if (stopping) break;
    await reportQueue.add('scheduled_report_email_v1', { deliveryId: row.id },
      { jobId: row.id, attempts: 1, removeOnComplete: true, removeOnFail: true });
  }
  if (Date.now() - lastReportRepairAt >= 60_000) {
    lastReportRepairAt = Date.now();
    await reconcileAcceptedReportSchedules(pool, reportWorkspace);
  }
}

async function publishNotificationPending() {
  if (!notificationQueue || (!notificationFlags.workspaceId && !notificationFlags.sitewide)) return;
  const rows = await pool.query(
    'SELECT "id" FROM "ErpJobDelivery" WHERE "status"=$1 ' +
    'AND ($2::text IS NULL OR "workspaceId"=$2) ' +
    'AND "nextAttemptAt"<=NOW() AND "externalAttemptedAt" IS NULL ' +
    'AND (("channel"=$3 AND "eventKind"=$6) OR ("channel"=$4 AND "eventKind"=$7)) ' +
    'ORDER BY "nextAttemptAt" ASC LIMIT $5',
    ['PENDING', notificationFlags.sitewide ? null : notificationFlags.workspaceId,
      notificationFlags.email ? 'EMAIL' : '__OFF_EMAIL__',
      notificationFlags.push ? 'PUSH' : '__OFF_PUSH__', 50,
      'notification_email_v1', 'notification_push_v1'],
  );
  for (const row of rows.rows) {
    if (stopping) break;
    await notificationQueue.add('notification_delivery_v1', { deliveryId: row.id },
      { jobId: row.id, attempts: 1, removeOnComplete: true });
  }
}

function dueDateLabel(value) {
  return new Intl.DateTimeFormat('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC',
  }).format(new Date(value));
}

async function deliverDeadline(outboxId) {
  if (typeof outboxId !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(outboxId)) {
    throw new Error('INVALID_JOB_ID');
  }
  const conn = await pool.connect();
  let inTransaction = false;
  try {
    await conn.query('BEGIN');
    inTransaction = true;
    const event = await conn.query(
      'SELECT "id", "workspaceId", "kind", "dedupeKey", "payloadJson", "status" FROM "ErpJobOutbox" WHERE "id"=$1 FOR UPDATE',
      [outboxId],
    );
    const row = event.rows[0];
    if (!row || row.status === 'DONE') {
      await conn.query('COMMIT');
      inTransaction = false;
      return;
    }
    if (row.kind !== KIND || row.status === 'FAILED' ||
        !row.payloadJson || typeof row.payloadJson.taskId !== 'string' ||
        !/^[a-zA-Z0-9_-]{8,80}$/.test(row.payloadJson.taskId)) {
      throw new Error('INVALID_OUTBOX_STATE');
    }
    const [ws, task] = await Promise.all([
      conn.query('SELECT "subscriptionStatus" FROM "Workspace" WHERE "id"=$1', [row.workspaceId]),
      conn.query(
        'SELECT "id", "title", "description", "status", "dueDate" FROM "Task" WHERE "id"=$1 AND "workspaceId"=$2',
        [row.payloadJson.taskId, row.workspaceId],
      ),
    ]);
    const entry = task.rows[0];
    const due = entry?.dueDate ? new Date(entry.dueDate) : null;
    // Revalidate source state and retention. A changed/deleted/completed task or
    // suspended workspace must not create stale user notifications.
    const eligible = ws.rows[0]?.subscriptionStatus !== 'SUSPENDED' &&
      Boolean(ws.rows[0]) && entry && entry.status !== 'DONE' &&
      due && Number.isFinite(due.getTime()) &&
      row.dedupeKey.endsWith('-due-' + due.toISOString().slice(0, 10)) &&
      due.getTime() > Date.now() - 86400_000;

    if (eligible) {
      const recipients = await conn.query(
        'SELECT wu."userId" FROM "WorkspaceUser" wu JOIN "User" u ON u."id"=wu."userId" WHERE wu."workspaceId"=$1 AND wu."isActive"=true AND u."notifyInApp"=true',
        [row.workspaceId],
      );
      // All inserts and DONE marker commit together under the outbox row lock.
      // A replay after COMMIT cannot insert a duplicate for this occurrence.
      for (const rec of recipients.rows) {
        await conn.query(
          'INSERT INTO "InAppNotification" ("id", "userId", "workspaceId", "eventType", "title", "body", "actionUrl", "createdAt", "isRead") VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),false)',
          [randomUUID(), rec.userId, row.workspaceId, 'DEADLINE_ALERT',
            ('Deadline: ' + entry.title).slice(0,250), 'Due on ' + dueDateLabel(due),
            '/dashboard'],
        );
      }
    }
    await conn.query(
      'UPDATE "ErpJobOutbox" SET "status"=$2, "processedAt"=NOW(), "lastError"=NULL, "updatedAt"=NOW() WHERE "id"=$1',
      [outboxId, 'DONE'],
    );
    await conn.query('COMMIT');
    inTransaction = false;
  } catch (error) {
    if (inTransaction) await conn.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    conn.release();
  }
}

let publishing = false;

// Recurring expenses and the "bills to pay" digest. The logic lives in the web app
// (runDueRecurring is idempotent: a date already posted is skipped, and the digest
// skips a workspace that got one in the last 20h), so the worker only calls the
// protected cron route on loopback. No payload, secret or response body is logged.
// On by default when CRON_SECRET is set; ERP_EXPENSE_CRON_ENABLED=false opts out.
const EXPENSE_CRON_EVERY_MS = 6 * 3_600_000;
const EXPENSE_CRON_RETRY_MS = 15 * 60_000;
const EXPENSE_CRON_FIRST_MS = 2 * 60_000;
const expenseCronSecret = process.env.CRON_SECRET || '';
const expenseCronActive = process.env.ERP_EXPENSE_CRON_ENABLED?.trim().toLowerCase() !== 'false' &&
  expenseCronSecret.length > 0;
const expenseCronPort = /^[0-9]{2,5}$/.test(process.env.PORT || '') ? process.env.PORT : '3000';
let expenseCronNextAt = Infinity; // armed only after startup passes
let expenseCronRunning = false;
async function runExpenseCron() {
  if (!expenseCronActive || expenseCronRunning || stopping || Date.now() < expenseCronNextAt) return;
  expenseCronRunning = true;
  begin();
  try {
    const response = await fetch('http://127.0.0.1:' + expenseCronPort + '/api/cron/expense-automation', {
      headers: { authorization: 'Bearer ' + expenseCronSecret },
      signal: AbortSignal.any([AbortSignal.timeout(120_000), expenseAbort.signal]),
    });
    await response.arrayBuffer().catch(() => undefined);
    if (!response.ok) throw new Error('HTTP_' + response.status);
    expenseCronNextAt = Date.now() + EXPENSE_CRON_EVERY_MS;
    console.log('[erp-worker] EXPENSE_CRON_OK');
  } catch {
    expenseCronNextAt = Date.now() + EXPENSE_CRON_RETRY_MS;
    logError('EXPENSE_CRON_FAILED');
  } finally {
    expenseCronRunning = false;
    end();
  }
}

// Non-secret identity of this run, so a stale marker, PID reuse or an old journal
// line can never satisfy a deployment check for a different invocation.
// The release SHA comes from where this process was really loaded (Node resolves the
// entry's symlinks), so a stale `current` symlink or an env override cannot lie about it.
const entryRelease = /\/releases\/sha-([a-f0-9]{40})-\d{8}T\d{6}Z\/runtime\//.exec(import.meta.url);
const releaseSha = entryRelease ? entryRelease[1]
  : /^[a-f0-9]{40}$/.test(process.env.ERP_RELEASE_SHA || '') ? process.env.ERP_RELEASE_SHA : 'unknown';
const invocationId = (process.env.INVOCATION_ID || randomUUID()).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 64);
const deployMarkerKey = () => prefix + ':worker:deploy-marker';
let cycle = 0;
let loopsRunning = 0;
let loopsExpected = 0;

// Publish the expiring pulse ONLY from a reconciler pass; no independent timer renews it.
// Healthy requires every run loop alive and this pass to have succeeded. The public
// pulse format is unchanged; a companion marker in the same ACL namespace carries the
// release SHA, invocation and cycle, written in the same MULTI so both refer to one cycle.
async function heartbeat(reconcilerHealthy) {
  if (stopping) return false;
  const healthy = reconcilerHealthy && loopsRunning === loopsExpected && loopsExpected > 0;
  try {
    const client = await queue.getBackend().client;
    const now = Date.now();
    cycle += 1;
    const status = healthy ? 'ok' : 'degraded';
    const results = await client.multi()
      .set(heartbeatKey, status + ':' + now, 'PX', HEARTBEAT_TTL_MS)
      .set(deployMarkerKey(), ['v1', releaseSha, invocationId, cycle, status, now].join(':'), 'PX', HEARTBEAT_TTL_MS)
      .exec();
    if (!results || results.some(([error]) => error)) throw new Error('HEARTBEAT_REJECTED');
    return healthy;
  } catch {
    logError('HEARTBEAT_WRITE_FAILED');
    return false;
  }
}

const STALL_LIMIT_MS = 60_000; // no healthy cycle for this long: stop and let systemd decide
let lastHealthyAt = Date.now();
function checkProgress() {
  if (!stopping && Date.now() - lastHealthyAt > STALL_LIMIT_MS) void trip('PROGRESS_STALLED');
}

let consecutiveReconcileFailures = 0;
// Resolves true only when this pass reconciled AND a healthy heartbeat was written.
async function publishPending() {
  if (publishing || stopping) return false;
  publishing = true;
  publishersActive += 1;
  let reconcilerHealthy = true;
  let schemaGone = false;
  let beat = false;
  try {
    const rows = await pool.query(
      'SELECT "id" FROM "ErpJobOutbox" WHERE "status"=$1 AND "kind"=$2 AND "nextAttemptAt"<=NOW() ORDER BY "nextAttemptAt" ASC LIMIT $3',
      ['PENDING', KIND, MAX_BATCH],
    );
    await publishNotificationPending();
    await publishReportPending();
    for (const row of rows.rows) {
      if (stopping) break;
      // BullMQ job ID is the opaque outbox ID. Reconciliation can repeat
      // enqueue safely; outbox DONE is the authoritative idempotency gate.
      await queue.add(KIND, { outboxId: row.id }, { jobId: row.id });
    }
  } catch (error) {
    reconcilerHealthy = false;
    // undefined_table / undefined_column: a schema defect will not heal by retrying.
    schemaGone = error?.code === '42P01' || error?.code === '42703';
    logError('RECONCILE_FAILED');
  } finally {
    beat = await heartbeat(reconcilerHealthy);
    publishing = false;
    publishersActive -= 1;
  }
  if (reconcilerHealthy && beat) lastHealthyAt = Date.now();
  if (reconcilerHealthy) consecutiveReconcileFailures = 0;
  else if (schemaGone) void trip('POSTGRES_SCHEMA_MISSING', true);
  else if (++consecutiveReconcileFailures >= RECONCILE_FAILURE_LIMIT) void trip('RECONCILE_FAILING');
  return reconcilerHealthy && beat;
}

// Start each run loop once; an unexpected end of a long-lived loop is unhealthy.
function superviseLoop(label, consumer) {
  loopsExpected += 1;
  loopsRunning += 1;
  consumer.run().then(
    () => { loopsRunning -= 1; if (!stopping) void trip('WORKER_LOOP_ENDED_' + label); },
    () => { loopsRunning -= 1; if (!stopping) void trip('WORKER_LOOP_FAILED_' + label); },
  );
}

async function bootstrap() {
  const config = readConfig();
  checkDrivers();
  await importRuntime();
  ({ connection, prefix } = config);
  heartbeatKey = prefix + ':worker:heartbeat';
  reportWorkspace = workerReportFlag();
  notificationFlags = workerNotificationChannels();
  notificationsActive = notificationFlags.email || notificationFlags.push;

  const deadline = Date.now() + START_BUDGET_MS;
  const budget = (promise, code) => withDeadline(promise, deadline - Date.now(), code);

  if (READ_HEARTBEAT) {
    await readHeartbeat(budget);
    return shutdown('HEARTBEAT_READ', 0);
  }

  openPool();
  await probeDatabase(budget);

  if (CHECK_ONLY) {
    await probeRedis(budget);
    console.log('[erp-worker] CHECK_OK');
    return shutdown('CHECK_OK', 0);
  }

  buildConsumers();
  const handles = [queue, worker, reportQueue, reportWorker, notificationQueue, notificationWorker]
    .filter(Boolean);
  try {
    await budget(Promise.all(handles.map((handle) => handle.waitUntilReady())), 'REDIS_NOT_READY');
    const client = await budget(queue.getBackend().client, 'REDIS_NOT_READY');
    await budget(client.get(heartbeatKey), 'REDIS_NOT_READY');
  } catch (error) {
    redisFailure(error);
  }

  // All preflight checks passed: only now may anything consume, publish or schedule.
  for (const [label, consumer] of [['INAPP', worker], ['REPORT', reportWorker], ['NOTIFICATION', notificationWorker]]) {
    if (consumer) superviseLoop(label, consumer);
  }
  if (!(await publishPending())) throw new StartupError('FIRST_RECONCILE_FAILED');
  ready = true;
  console.log('[erp-worker] READY');
  expenseCronNextAt = Date.now() + EXPENSE_CRON_FIRST_MS;
  lastHealthyAt = Date.now();
  const tick = setInterval(() => { checkProgress(); void publishPending(); void runExpenseCron(); }, POLL_MS);
  tick.unref();
  onCleanup('scheduler', () => clearInterval(tick));
}

bootstrap().catch((error) => fatal(error));
