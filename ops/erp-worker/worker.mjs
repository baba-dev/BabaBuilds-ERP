#!/usr/bin/env node
/**
 * ERP Phase 4: isolated BullMQ worker and PostgreSQL outbox reconciler.
 * Run ONLY through a separately approved ERP worker systemd unit.
 * Never import web request Redis clients or Next.js route handlers here.
 */
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import pg from 'pg';
import { Queue, Worker } from 'bullmq';
import { processNotificationDelivery, workerNotificationChannels } from './notification-delivery.mjs';
import {
  processReportDelivery, workerReportFlag, reconcileAcceptedReportSchedules,
} from './report-delivery.mjs';

const KIND = 'inapp_task_deadline_v1';
const QUEUE_NAME = 'internal-inapp';
const MAX_BATCH = 100;
const POLL_MS = 10_000;
// Heartbeat is an expiring Redis key, not a permanent flag or process-local guess.
const HEARTBEAT_TTL_MS = 35_000;

function fail(message) {
  console.error('[erp-worker] ' + message);
  process.exitCode = 1;
  throw new Error(message);
}

const yes = (key) => process.env[key]?.trim().toLowerCase() === 'true';

if (!yes('ERP_REDIS_ENABLED') || !yes('ERP_REDIS_JOBS_ENABLED') ||
    !yes('ERP_REDIS_JOB_WORKER_ENABLED')) {
  fail('WORKER_DISABLED');
}
if (!process.env.DATABASE_URL) fail('DATABASE_NOT_CONFIGURED');
const namespace = process.env.ERP_REDIS_NAMESPACE || 'erp:production:v1';
if (!/^erp:[a-z0-9][a-z0-9._:-]{2,60}$/.test(namespace)) fail('INVALID_NAMESPACE');

let endpoint;
try { endpoint = new URL(process.env.ERP_REDIS_JOB_URL || ''); }
catch { fail('INVALID_JOB_ENDPOINT'); }
if (endpoint.protocol !== 'redis:' || endpoint.hostname !== '127.0.0.1' ||
    endpoint.port !== '6387' || endpoint.username !== 'erp_jobs' ||
    !endpoint.password || !['', '/', '/0'].includes(endpoint.pathname) ||
    endpoint.search || endpoint.hash) fail('UNSAFE_JOB_ENDPOINT');

const connection = {
  host: '127.0.0.1', port: 6387, username: 'erp_jobs',
  password: decodeURIComponent(endpoint.password),
  maxRetriesPerRequest: null,
  connectTimeout: 5000,
};
const prefix = namespace + ':jobs';
const heartbeatKey = prefix + ':worker:heartbeat';
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 2,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 15000,
  application_name: 'bababuilds-erp-worker',
});
pool.on('error', () => console.error('[erp-worker] POSTGRES_IDLE_ERROR'));

const reportWorkspace = workerReportFlag();
const reportQueue = reportWorkspace ? new Queue('scheduled-report-email', {
  connection, prefix,
  defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true },
}) : null;
reportQueue?.on('error', () => console.error('[erp-worker] REPORT_QUEUE_ERROR'));
const reportWorker = reportWorkspace ? new Worker('scheduled-report-email', async (job) => {
  if (job.name !== 'scheduled_report_email_v1' ||
      !job.data || Object.keys(job.data).sort().join(',') !== 'deliveryId') {
    throw new Error('INVALID_REPORT_JOB');
  }
  await processReportDelivery(pool, job.data.deliveryId, reportWorkspace);
}, {
  connection, prefix, concurrency: 1,
  limiter: { max: 6, duration: 60000 },
  lockDuration: 90000,
}) : null;
reportWorker?.on('error', () => console.error('[erp-worker] REPORT_WORKER_ERROR'));

let lastReportRepairAt = 0;
async function publishReportPending() {
  if (!reportQueue || !reportWorkspace) return;
  const result = await pool.query(
    'SELECT "id" FROM "ErpJobDelivery" WHERE ($1::text=$5 OR "workspaceId"=$1) ' +
    'AND "eventKind"=$2 AND "channel"=$3 AND "status"=$4 ' +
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

const notificationFlags = workerNotificationChannels();
const notificationsActive = notificationFlags.email || notificationFlags.push;
// A separate queue makes legacy in-app deadlines independent of SMTP/WebPush.
const notificationQueueName = 'notification-delivery';
const notificationQueue = notificationsActive ? new Queue(notificationQueueName, {
  connection, prefix,
  defaultJobOptions: {
    attempts: 1, removeOnComplete: true,
    // PG status is authoritative. Failed transport jobs can be published
    // again only if the delivery row is still PENDING.
    removeOnFail: true,
  },
}) : null;
notificationQueue?.on('error', () => console.error('[erp-worker] NOTIFICATION_QUEUE_ERROR'));

const notificationWorker = notificationsActive ? new Worker(notificationQueueName, async (job) => {
  if (!job.data || Object.keys(job.data).sort().join(',') !== 'deliveryId' ||
      job.name !== 'notification_delivery_v1') {
    throw new Error('INVALID_NOTIFICATION_JOB');
  }
  await processNotificationDelivery(pool, job.data.deliveryId, notificationFlags);
}, {
  connection, prefix, concurrency: 2,
  limiter: { max: 20, duration: 60000 },
  lockDuration: 30000,
}) : null;
notificationWorker?.on('error', () => console.error('[erp-worker] NOTIFICATION_WORKER_ERROR'));

async function publishNotificationPending() {
  if (!notificationQueue || (!notificationFlags.workspaceId && !notificationFlags.sitewide)) return;
  const rows = await pool.query(
    'SELECT "id" FROM "ErpJobDelivery" WHERE "status"=$1 ' +
    'AND ($2::text IS NULL OR "workspaceId"=$2) ' +
    'AND "nextAttemptAt"<=NOW() ' +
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

const queue = new Queue(QUEUE_NAME, {
  connection, prefix,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: { age: 86400, count: 1000 },
    removeOnFail: false,
  },
});
queue.on('error', () => console.error('[erp-worker] REDIS_QUEUE_ERROR'));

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

const worker = new Worker(QUEUE_NAME, async (job) => {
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
}, {
  connection, prefix, concurrency: 2, lockDuration: 30000,
});
worker.on('error', () => console.error('[erp-worker] WORKER_CONNECTION_ERROR'));
worker.on('failed', (job) => {
  if (!job || !job.data?.outboxId) return;
  if (job.attemptsMade < (job.opts.attempts ?? 5)) return;
  void pool.query(
    'UPDATE "ErpJobOutbox" SET "status"=$2, "lastError"=$3, "updatedAt"=NOW() WHERE "id"=$1 AND "status"=$4',
    [job.data.outboxId, 'FAILED', 'RETRIES_EXHAUSTED', 'PENDING'],
  ).catch(() => console.error('[erp-worker] FAILED_MARKER_ERROR'));
});

let publishing = false;
let stopping = false;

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
let expenseCronNextAt = Date.now() + EXPENSE_CRON_FIRST_MS;
let expenseCronRunning = false;
async function runExpenseCron() {
  if (!expenseCronActive || expenseCronRunning || stopping || Date.now() < expenseCronNextAt) return;
  expenseCronRunning = true;
  try {
    const response = await fetch('http://127.0.0.1:' + expenseCronPort + '/api/cron/expense-automation', {
      headers: { authorization: 'Bearer ' + expenseCronSecret },
      signal: AbortSignal.timeout(120_000),
    });
    await response.arrayBuffer().catch(() => undefined);
    if (!response.ok) throw new Error('HTTP_' + response.status);
    expenseCronNextAt = Date.now() + EXPENSE_CRON_EVERY_MS;
    console.log('[erp-worker] EXPENSE_CRON_OK');
  } catch {
    expenseCronNextAt = Date.now() + EXPENSE_CRON_RETRY_MS;
    console.error('[erp-worker] EXPENSE_CRON_FAILED');
  } finally {
    expenseCronRunning = false;
  }
}

// Publish one short-lived operational marker only after a reconciler pass.
// 'degraded' means the worker process is alive but reconciliation failed;
// missing/expired means no recent successful heartbeat. Contains no PII.
async function heartbeat(reconcilerHealthy) {
  if (stopping) return;
  try {
    const client = await queue.client;
    await client.set(heartbeatKey, (reconcilerHealthy ? 'ok:' : 'degraded:') + Date.now(), 'PX', HEARTBEAT_TTL_MS);
  } catch {
    console.error('[erp-worker] HEARTBEAT_WRITE_FAILED');
  }
}

async function publishPending() {
  if (publishing || stopping) return;
  publishing = true;
  let reconcilerHealthy = true;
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
  } catch {
    reconcilerHealthy = false;
    console.error('[erp-worker] RECONCILE_FAILED');
  } finally {
    await heartbeat(reconcilerHealthy);
    publishing = false;
  }
}

async function start() {
  try {
    await pool.query('SELECT "id" FROM "ErpJobOutbox" LIMIT 0');
    await queue.waitUntilReady();
    await worker.waitUntilReady();
    if (reportWorkspace) {
      await reportQueue.waitUntilReady();
      await reportWorker.waitUntilReady();
      await pool.query('SELECT "id" FROM "ErpJobDelivery" LIMIT 0');
    }
    if (notificationsActive) {
      await notificationQueue.waitUntilReady();
      await notificationWorker.waitUntilReady();
      await pool.query('SELECT "id" FROM "ErpJobDelivery" LIMIT 0');
    }
  } catch {
    fail('WORKER_STARTUP_PREFLIGHT_FAILED');
  }
  console.log('[erp-worker] READY');
  void publishPending();
}
const tick = setInterval(() => { void publishPending(); void runExpenseCron(); }, POLL_MS);
tick.unref();

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(tick);
  console.log('[erp-worker] DRAINING');
  if (reportWorker) await reportWorker.close().catch(() => undefined);
  if (reportQueue) await reportQueue.close().catch(() => undefined);
  if (notificationWorker) await notificationWorker.close().catch(() => undefined);
  if (notificationQueue) await notificationQueue.close().catch(() => undefined);
  await worker.close().catch(() => undefined);
  await queue.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
process.on('unhandledRejection', () => {
  console.error('[erp-worker] UNHANDLED_REJECTION');
  void shutdown();
});
await start();
