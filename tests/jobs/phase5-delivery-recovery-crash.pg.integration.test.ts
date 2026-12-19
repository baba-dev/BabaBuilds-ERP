import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Local provider doubles: no SMTP, no push service, no DNS, no network.
const doubles = vi.hoisted(() => ({
  sendMail: vi.fn(), sendPush: vi.fn(), lookup: vi.fn(), createTransport: vi.fn(),
}));
vi.mock('nodemailer', () => ({ default: { createTransport: doubles.createTransport } }));
vi.mock('web-push', () => ({
  default: { setVapidDetails: vi.fn(), sendNotification: doubles.sendPush },
}));
vi.mock('node:dns/promises', () => ({ lookup: doubles.lookup }));

import pg from 'pg';
import { prisma } from '@/lib/prisma';
import { processNotificationDelivery } from '../../ops/erp-worker/notification-delivery.mjs';
import { processReportDelivery } from '../../ops/erp-worker/report-delivery.mjs';
// @ts-expect-error plain ESM operator script
import { QUERIES, summarize } from '../../scripts/operations/erp-delivery-preflight.mjs';

const suite = process.env.CI_REDIS_JOBS_TESTS === '1' ? describe : describe.skip;
const recipientKey = (id: string) =>
  createHash('sha256').update('erp:delivery:v1:EMAIL:' + id.toLowerCase()).digest('hex');

suite('Phase 5 delivery recovery on real PostgreSQL with provider doubles', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
  const created: { workspaceId: string; userId: string }[] = [];
  const flags = { workspaceId: null as string | null, sitewide: false, email: true, push: false };

  afterAll(async () => {
    for (const row of created) {
      await prisma.workspace.delete({ where: { id: row.workspaceId } }).catch(() => null);
      await prisma.user.delete({ where: { id: row.userId } }).catch(() => null);
    }
    await pool.end();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    doubles.lookup.mockResolvedValue([{ address: '8.8.8.8' }]);
    doubles.createTransport.mockReturnValue({ sendMail: doubles.sendMail });
    doubles.sendMail.mockImplementation(async (message: { to: string }) =>
      ({ accepted: [message.to], rejected: [], messageId: 'ack-1' }));
  });

  async function seed(over: Record<string, unknown> = {}) {
    const rand = Math.random().toString(36).slice(2, 10);
    const user = await prisma.user.create({
      data: { email: 'owner-' + rand + '@example.invalid', notifyEmail: true, transactionalAlerts: true },
    });
    const ws = await prisma.workspace.create({
      data: { name: 'Recovery CI ' + rand, users: { create: { userId: user.id, role: 'OWNER' } } },
    });
    created.push({ workspaceId: ws.id, userId: user.id });
    await prisma.businessProfile.create({ data: {
      workspaceId: ws.id, companyName: 'CI', proprietorName: 'CI', panNumber: 'AAAAA0000A', address: 'x',
      bankName: 'b', accountName: 'a', accountNumber: '1', ifscCode: 'X', email: 'ci@example.invalid',
      smtpHost: 'smtp.example.net', smtpPort: 587, smtpUser: 'owner@example.invalid',
      smtpPassword: 'legacy-plain', smtpFromEmail: 'owner@example.invalid',
    } as never });
    const occurrenceKey = 'notification_ci_' + rand;
    await prisma.erpJobOutbox.create({ data: {
      workspaceId: ws.id, kind: 'notification_delivery_source_v1', dedupeKey: occurrenceKey, status: 'DONE',
      payloadJson: { schema: 1, email: { subject: 'S', html: '<p>h</p>', text: 't' }, push: { title: 't', body: 'b', url: '/' } },
    } });
    const delivery = await prisma.erpJobDelivery.create({ data: {
      workspaceId: ws.id, eventKind: 'notification_email_v1', occurrenceKey, channel: 'EMAIL',
      recipientKey: recipientKey(user.id), status: 'PENDING', ...over,
    } as never });
    return { ws, user, delivery, scope: { ...flags, workspaceId: ws.id } };
  }
  const row = (id: string) => prisma.erpJobDelivery.findUniqueOrThrow({ where: { id } });

  it('a normal delivery sends once; a repeat after acceptance sends nothing (crash after acceptance)', async () => {
    const s = await seed();
    await processNotificationDelivery(pool, s.delivery.id, s.scope);
    expect(doubles.sendMail).toHaveBeenCalledTimes(1);
    expect((await row(s.delivery.id)).status).toBe('PROVIDER_ACCEPTED');
    await processNotificationDelivery(pool, s.delivery.id, s.scope); // redelivered job id after a crash
    expect(doubles.sendMail).toHaveBeenCalledTimes(1);
  });

  it('concurrent duplicate jobs for one delivery cause at most one external attempt', async () => {
    const s = await seed();
    await Promise.all(Array.from({ length: 8 }, () => processNotificationDelivery(pool, s.delivery.id, s.scope)));
    expect(doubles.sendMail).toHaveBeenCalledTimes(1);
  });

  it('a corrupted PENDING row that already has an external attempt is never claimed or sent', async () => {
    const s = await seed({ externalAttemptedAt: new Date(Date.now() - 60_000) });
    await processNotificationDelivery(pool, s.delivery.id, s.scope);
    expect(doubles.sendMail).not.toHaveBeenCalled();
    const after = await row(s.delivery.id);
    expect(after.status).toBe('PENDING');
    expect(after.attempts).toBe(0);
  });

  it('crash after claim, after attempt marker, and with an expired lease: no replay, nothing reset', async () => {
    const claimed = await seed({ status: 'CLAIMED', claimToken: 'tok-1', leaseExpiresAt: new Date(Date.now() + 90_000) });
    const attempted = await seed({ status: 'CLAIMED', claimToken: 'tok-2', leaseExpiresAt: new Date(Date.now() + 90_000),
      externalAttemptedAt: new Date() });
    const expired = await seed({ status: 'CLAIMED', claimToken: 'tok-3', leaseExpiresAt: new Date(Date.now() - 90_000) });
    for (const s of [claimed, attempted, expired]) await processNotificationDelivery(pool, s.delivery.id, s.scope);
    expect(doubles.sendMail).not.toHaveBeenCalled();
    for (const s of [claimed, attempted, expired]) expect((await row(s.delivery.id)).status).toBe('CLAIMED');
    expect((await row(expired.delivery.id)).leaseExpiresAt!.getTime()).toBeLessThan(Date.now()); // lease untouched
  });

  it('UNCERTAIN, SUPPRESSED, FAILED and ACCEPTED rows are terminal for the worker', async () => {
    for (const status of ['UNCERTAIN', 'SUPPRESSED', 'FAILED', 'PROVIDER_ACCEPTED']) {
      const s = await seed({ status, externalAttemptedAt: status === 'FAILED' ? null : new Date() });
      await processNotificationDelivery(pool, s.delivery.id, s.scope);
      expect((await row(s.delivery.id)).status).toBe(status);
    }
    expect(doubles.sendMail).not.toHaveBeenCalled();
  });

  it('a recipient removed after enqueue is suppressed without any provider call', async () => {
    const s = await seed();
    await prisma.workspaceUser.update({ where: { userId_workspaceId: { userId: s.user.id, workspaceId: s.ws.id } },
      data: { isActive: false } });
    await processNotificationDelivery(pool, s.delivery.id, s.scope);
    expect(doubles.sendMail).not.toHaveBeenCalled();
    expect((await row(s.delivery.id)).status).toBe('SUPPRESSED');
  });

  it('a suspended workspace is suppressed without any provider call', async () => {
    const s = await seed();
    await prisma.workspace.update({ where: { id: s.ws.id }, data: { subscriptionStatus: 'SUSPENDED' } });
    await processNotificationDelivery(pool, s.delivery.id, s.scope);
    expect(doubles.sendMail).not.toHaveBeenCalled();
    expect((await row(s.delivery.id)).status).toBe('SUPPRESSED');
  });

  it('an ambiguous provider outcome becomes UNCERTAIN once and is never replayed', async () => {
    const s = await seed();
    doubles.sendMail.mockRejectedValue(new Error('socket hang up'));
    await processNotificationDelivery(pool, s.delivery.id, s.scope);
    await processNotificationDelivery(pool, s.delivery.id, s.scope);
    expect(doubles.sendMail).toHaveBeenCalledTimes(1);
    expect((await row(s.delivery.id)).status).toBe('UNCERTAIN');
  });

  it('a report delivery with a prior attempt is not claimed and never rendered or sent', async () => {
    const s = await seed({ eventKind: 'scheduled_report_email_v1', channel: 'REPORT_EMAIL',
      externalAttemptedAt: new Date(Date.now() - 1000) });
    await processReportDelivery(pool, s.delivery.id, s.ws.id);
    expect(doubles.sendMail).not.toHaveBeenCalled();
    expect((await row(s.delivery.id)).status).toBe('PENDING');
  });

  it('the preflight is read-only, aggregate-only and reports blockers and review items', async () => {
    const s = await seed({ status: 'CLAIMED', claimToken: 'tok-9', leaseExpiresAt: new Date(Date.now() + 90_000) });
    await seed({ externalAttemptedAt: new Date(), status: 'UNCERTAIN' });
    await seed(); // due PENDING, no attempt
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const results = [];
      for (const sql of Object.values(QUERIES as Record<string, string>)) results.push(await client.query(sql));
      await client.query('ROLLBACK');
      const [ledger, due, claims, outbox] = results.map((r) => r.rows);
      const report = summarize({ ledger, due, claims, outbox: outbox[0] });
      expect(report.blockers).toContain('ACTIVE_CLAIMS');
      expect(report.review).toContain('UNCERTAIN_DELIVERIES');
      expect(report.dueNow.find((r: { channel: string }) => r.channel === 'EMAIL').due).toBeGreaterThan(0);
      const text = JSON.stringify(report);
      for (const secret of [s.delivery.id, s.ws.id, s.user.id, 'example.invalid', 'tok-9']) {
        expect(text).not.toContain(secret);
      }
    } finally { client.release(); }
  });
});
