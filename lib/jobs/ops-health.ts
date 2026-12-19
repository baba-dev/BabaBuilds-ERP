import 'server-only';
import { prisma } from '@/lib/prisma';
import { loadErpJobsConfig } from '@/lib/jobs/config';
import Redis from 'ioredis';
import { parseRedisInfo, parseRedisInfoNumber, parseWorkerHeartbeat } from '@/lib/jobs/heartbeat';

export type JobHealth = {
  producerEnabled: boolean;
  workerEnabled: boolean;
  pilotEnabled: boolean;
  redisStatus: 'disabled' | 'ready' | 'unavailable' | 'misconfigured';
  postgresStatus: 'ready' | 'unavailable';
  /** Redis evidence from the worker reconciler; not inferred from a web flag. */
  workerHeartbeat: 'disabled' | 'ready' | 'degraded' | 'stale' | 'unavailable';
  workerHeartbeatAgeSeconds: number | null;
  jobsRedis: {
    memoryUsedBytes: number | null;
    memoryLimitBytes: number | null;
    maxmemoryPolicy: string | null;
    aofEnabled: boolean | null;
    evictedKeys: number | null;
  };
  /** Layered state: each flag is evidence of one thing and never implies the next. */
  state: {
    configured: boolean;
    redisReachable: boolean;
    workerProgressing: boolean;
    backlogActive: boolean | null;
  };
  /** Aggregate external-delivery ledger counts. null means unknown (database unavailable). */
  deliveries: Array<{ channel: string; status: string; count: number }> | null;
  /** Oldest due PENDING delivery per channel, in seconds. null means unknown. */
  deliveryOldestDueSeconds: Array<{ channel: string; seconds: number }> | null;
  pending: number;
  done: number;
  failed: number;
  oldestPendingSeconds: number | null;
  failedJobs: Array<{ id: string; kind: string; attempts: number; createdAt: string }>;
};

export async function getJobHealth(): Promise<JobHealth> {
  let config: ReturnType<typeof loadErpJobsConfig> | null = null;
  try { config = loadErpJobsConfig(); } catch { /* invalid URL must not be logged */ }
  const result: JobHealth = {
    producerEnabled: config?.enabled ?? false,
    workerEnabled: config?.workerEnabled ?? false,
    pilotEnabled: config?.inAppDeadlineEnabled ?? false,
    redisStatus: config ? (config.enabled ? 'unavailable' : 'disabled') : 'misconfigured',
    postgresStatus: 'unavailable',
    workerHeartbeat: config?.workerEnabled ? 'unavailable' : 'disabled',
    workerHeartbeatAgeSeconds: null,
    jobsRedis: {
      memoryUsedBytes: null, memoryLimitBytes: null, maxmemoryPolicy: null,
      aofEnabled: null, evictedKeys: null,
    },
    state: { configured: false, redisReachable: false, workerProgressing: false, backlogActive: null },
    deliveries: null,
    deliveryOldestDueSeconds: null,
    pending: 0, done: 0, failed: 0, oldestPendingSeconds: null, failedJobs: [],
  };
  try {
    const [grouped, oldest, failed] = await Promise.all([
      prisma.erpJobOutbox.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.erpJobOutbox.findFirst({
        where: { status: 'PENDING' }, orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
      prisma.erpJobOutbox.findMany({
        where: { status: 'FAILED' }, orderBy: { createdAt: 'desc' }, take: 10,
        select: { id: true, kind: true, attempts: true, createdAt: true },
      }),
    ]);
    const count = new Map(grouped.map(row => [row.status, row._count._all]));
    result.pending = count.get('PENDING') ?? 0;
    result.done = count.get('DONE') ?? 0;
    result.failed = count.get('FAILED') ?? 0;
    result.failedJobs = failed.map(row => ({ ...row, createdAt: row.createdAt.toISOString() }));
    result.oldestPendingSeconds = oldest ?
      Math.max(0, Math.round((Date.now() - oldest.createdAt.getTime()) / 1000)) : null;
    result.postgresStatus = 'ready';
  } catch {
    // Schema may not yet be migrated. Keep diagnostics available.
  }
  // Delivery ledger aggregates: counts and ages only, never payloads, addresses or ids.
  try {
    const now = new Date();
    const [byStatus, due] = await Promise.all([
      prisma.erpJobDelivery.groupBy({ by: ['channel', 'status'], _count: { _all: true } }),
      prisma.erpJobDelivery.groupBy({
        by: ['channel'], where: { status: 'PENDING', nextAttemptAt: { lte: now } },
        _min: { nextAttemptAt: true },
      }),
    ]);
    result.deliveries = byStatus
      .map(row => ({ channel: row.channel, status: row.status, count: row._count._all }))
      .sort((a, b) => (a.channel + a.status).localeCompare(b.channel + b.status));
    result.deliveryOldestDueSeconds = due.flatMap(row => row._min.nextAttemptAt ? [{
      channel: row.channel,
      seconds: Math.max(0, Math.round((now.getTime() - row._min.nextAttemptAt.getTime()) / 1000)),
    }] : []).sort((a, b) => a.channel.localeCompare(b.channel));
  } catch { /* unknown, not zero */ }
  if (config?.enabled && config.endpoint) {
    const client = new Redis(config.endpoint, {
      lazyConnect: true, enableOfflineQueue: false,
      maxRetriesPerRequest: 1, connectTimeout: 1200,
      commandTimeout: 1200, retryStrategy: () => null,
    });
    client.on('error', () => undefined);
    try {
      await client.connect();
      result.redisStatus = (await client.ping()) === 'PONG' ? 'ready' : 'unavailable';
      if (result.redisStatus === 'ready') {
        if (config.workerEnabled) {
          try {
            const value = await client.get(config.namespace + ':jobs:worker:heartbeat');
            const pulse = parseWorkerHeartbeat(value);
            result.workerHeartbeat = pulse.status;
            result.workerHeartbeatAgeSeconds = pulse.ageSeconds;
          } catch {
            result.workerHeartbeat = 'unavailable';
          }
        }
        // INFO is read-only and confined to the existing authenticated job Redis.
        // A metrics failure does not masquerade as a worker outage.
        try {
          const [memory, persistence, stats] = await Promise.all([
            client.info('memory'), client.info('persistence'), client.info('stats'),
          ]);
          result.jobsRedis = {
            memoryUsedBytes: parseRedisInfoNumber(memory, 'used_memory'),
            memoryLimitBytes: parseRedisInfoNumber(memory, 'maxmemory'),
            maxmemoryPolicy: parseRedisInfo(memory, 'maxmemory_policy'),
            aofEnabled: parseRedisInfo(persistence, 'aof_enabled') === '1',
            evictedKeys: parseRedisInfoNumber(stats, 'evicted_keys'),
          };
        } catch { /* retain unknown metrics */ }
      }
    } catch { result.redisStatus = 'unavailable'; }
    finally { client.disconnect(); }
  }
  const outboxBacklog = result.postgresStatus === 'ready' ? result.pending > 0 : null;
  const deliveryBacklog = result.deliveries
    ? result.deliveries.some(row => row.status === 'PENDING' && row.count > 0) : null;
  result.state = {
    configured: Boolean(config?.enabled && config.workerEnabled),
    redisReachable: result.redisStatus === 'ready',
    workerProgressing: result.workerHeartbeat === 'ready',
    backlogActive: outboxBacklog === null || deliveryBacklog === null
      ? (outboxBacklog || deliveryBacklog ? true : null) : outboxBacklog || deliveryBacklog,
  };
  return result;
}
