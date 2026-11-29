import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/encryption";
import { canInjectGatewayPaymentLinks, loadWorkspaceBillingSnapshot } from "@/lib/entitlements";
import { effectiveTotal } from "@/lib/invoices/serialize";
import { getRedisClient } from "@/lib/redis/client";
import { loadRedisConfig, redisKey } from "@/lib/redis/config";
import { closeQr, createQr, type QrKeys } from "@/lib/razorpay-qr/client";
import { buildQrCreateBody, closeByFor, toPaise } from "@/lib/razorpay-qr/request";

export type EnsuredQr = { qrId: string; upiUri: string | null; imagePath: string | null; closeBy: Date };

/** A QR that Razorpay gives less than this to live is useless on a PDF that is read days later. */
const MIN_USEFUL_LIFE_MS = 24 * 3_600_000;
const LOCK_PX = 15_000;
const LOCK_WAIT_MS = 3_000;
const LOCK_POLL_MS = 150;

const inflight = new Map<string, Promise<EnsuredQr | null>>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type ProfileKeys = { razorpayKeyId?: string | null; razorpayKeySecret?: string | null };

export function keysFromProfile(profile: ProfileKeys | null): QrKeys | null {
  if (!profile?.razorpayKeyId || !profile.razorpayKeySecret) return null;
  let secret = profile.razorpayKeySecret;
  try { secret = decrypt(profile.razorpayKeySecret); } catch { /* legacy rows may hold the plaintext secret */ }
  return { keyId: profile.razorpayKeyId, keySecret: secret };
}

const toEnsured = (row: { razorpayQrId: string; upiUri: string | null; imagePath: string | null; closeBy: Date }): EnsuredQr =>
  ({ qrId: row.razorpayQrId, upiUri: row.upiUri, imagePath: row.imagePath, closeBy: row.closeBy });

/**
 * Returns a live, fixed-amount Razorpay UPI QR for the invoice, creating one only when needed. Never throws; null means "no
 * dynamic QR, use the payment link and UPI QRs". Concurrent callers share one creation (in-process, a short Redis lock when
 * Redis is on, and a partial unique index in the database as the backstop).
 */
export function ensureInvoiceQr(args: { workspaceId: string; invoiceId: string }): Promise<EnsuredQr | null> {
  const running = inflight.get(args.invoiceId);
  if (running) return running;
  const work = doEnsure(args).catch((err: unknown) => {
    console.error("[razorpay-qr] ensure failed (non-fatal):", err instanceof Error ? err.message.slice(0, 200) : "error");
    return null;
  }).finally(() => inflight.delete(args.invoiceId));
  inflight.set(args.invoiceId, work);
  return work;
}

async function doEnsure({ workspaceId, invoiceId }: { workspaceId: string; invoiceId: string }): Promise<EnsuredQr | null> {
  const invoice = await prisma.invoice.findFirst({
    where: { id: invoiceId, workspaceId },
    select: {
      id: true, workspaceId: true, invoiceNumber: true, invoiceDate: true, dueDate: true, status: true, currency: true,
      grandTotal: true, totalAmount: true, tdsAmount: true, taxAmount: true, gstPlaceOfSupply: true, gstSupplyOverride: true, clientName: true,
      payments: { select: { amount: true, reversedAt: true } },
    },
  });
  if (!invoice || invoice.currency !== "INR" || invoice.status === "VOID" || invoice.status === "PAID") return null;

  const profile = await prisma.businessProfile.findUnique({
    where: { workspaceId },
    select: { razorpayDynamicQr: true, razorpayKeyId: true, razorpayKeySecret: true, gstin: true, gstStateCode: true },
  });
  const keys = keysFromProfile(profile);
  if (!profile?.razorpayDynamicQr || !keys) return null;
  const snapshot = await loadWorkspaceBillingSnapshot(workspaceId);
  if (!snapshot || !canInjectGatewayPaymentLinks(snapshot)) return null;

  const received = invoice.payments.filter((p) => !p.reversedAt).reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));
  const toCollect = effectiveTotal(invoice).minus(invoice.tdsAmount ?? 0).minus(received);
  if (toCollect.lte(0.004)) return null;
  const amountRupees = toCollect.toDecimalPlaces(2).toNumber();
  const now = new Date();

  const reuse = await settleExisting(invoiceId, toPaise(amountRupees), keys, now);
  if (reuse) return reuse;

  const config = loadRedisConfig();
  const lockKey = redisKey(config, "lock", "razorpay-qr", invoiceId);
  let client: Awaited<ReturnType<typeof getRedisClient>> = null;
  let lockHeld = false;
  if (config.enabled && config.features.cache) {
    try {
      client = await getRedisClient("dataCache", config);
      if (client) {
        lockHeld = (await client.set(lockKey, "1", "PX", LOCK_PX, "NX")) === "OK";
        if (!lockHeld) {
          // Another worker is creating this QR: wait for its row instead of creating a second one.
          const deadline = Date.now() + LOCK_WAIT_MS;
          while (Date.now() < deadline) {
            await sleep(LOCK_POLL_MS);
            const row = await prisma.invoiceRazorpayQr.findFirst({ where: { invoiceId, status: "ACTIVE" } });
            if (row) return toEnsured(row);
          }
        }
      }
    } catch { client = null; lockHeld = false; }
  }

  try {
    const pos = invoice.gstPlaceOfSupply;
    const sez = invoice.gstSupplyOverride === "SEZ_WP" || invoice.gstSupplyOverride === "SEZ_WOP";
    const supply = sez ? "interstate" : pos && profile.gstStateCode ? (pos === profile.gstStateCode ? "intrastate" : "interstate") : null;
    const target = closeByFor(invoice.dueDate ?? invoice.invoiceDate, now);
    const created = await createQr(keys, buildQrCreateBody({
      amountRupees, invoiceId, invoiceNumber: invoice.invoiceNumber, invoiceDate: invoice.invoiceDate, customerName: invoice.clientName,
      businessGstin: profile.gstin ?? null, gstAmountRupees: Number(invoice.taxAmount ?? 0), supply, now, closeByTarget: target,
    }));
    if (!created) return null;

    const closeBy = created.closeBy ?? target;
    if (closeBy.getTime() - now.getTime() < MIN_USEFUL_LIFE_MS) {
      console.warn("[razorpay-qr] Razorpay gave the QR a short life; not using it. Closing it.");
      await closeQr(keys, created.id);
      return null;
    }
    if (!created.upiUri) {
      console.warn("[razorpay-qr] No UPI string returned (qr_image_content not enabled?); not using it. Closing it.");
      await closeQr(keys, created.id);
      return null;
    }

    try {
      const row = await prisma.invoiceRazorpayQr.create({
        data: { workspaceId, invoiceId, razorpayQrId: created.id, amountPaise: toPaise(amountRupees), upiUri: created.upiUri, imagePath: null, closeBy },
      });
      return toEnsured(row);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        // Someone else created the ACTIVE QR first. Ours would never be paid into the books: close it.
        await closeQr(keys, created.id);
        const winner = await prisma.invoiceRazorpayQr.findFirst({ where: { invoiceId, status: "ACTIVE" } });
        return winner ? toEnsured(winner) : null;
      }
      throw err;
    }
  } finally {
    if (client && lockHeld) await client.del(lockKey).catch(() => undefined);
  }
}

/** Returns the ACTIVE row if it is still right (live and for the current amount); otherwise retires it and returns null. */
async function settleExisting(invoiceId: string, amountPaise: number, keys: QrKeys, now: Date): Promise<EnsuredQr | null> {
  const active = await prisma.invoiceRazorpayQr.findFirst({ where: { invoiceId, status: "ACTIVE" } });
  if (!active) return null;
  if (active.closeBy.getTime() <= now.getTime()) {
    await prisma.invoiceRazorpayQr.updateMany({ where: { id: active.id }, data: { status: "EXPIRED", closedAt: now, closeReason: "expired" } });
    return null;
  }
  if (active.amountPaise !== amountPaise) {
    await closeQr(keys, active.razorpayQrId);
    await prisma.invoiceRazorpayQr.updateMany({ where: { id: active.id }, data: { status: "CLOSED", closedAt: now, closeReason: "amount changed" } });
    return null;
  }
  return toEnsured(active);
}

/** Closes every ACTIVE QR of an invoice at Razorpay and locally (after a part payment or a void). Best effort, never throws. */
export async function closeActiveQrs(invoiceId: string, reason: string): Promise<void> {
  try {
    const rows = await prisma.invoiceRazorpayQr.findMany({ where: { invoiceId, status: "ACTIVE" } });
    if (rows.length === 0) return;
    const profile = await prisma.businessProfile.findUnique({ where: { workspaceId: rows[0].workspaceId }, select: { razorpayKeyId: true, razorpayKeySecret: true } });
    const keys = keysFromProfile(profile);
    for (const row of rows) {
      if (keys) await closeQr(keys, row.razorpayQrId);
      await prisma.invoiceRazorpayQr.updateMany({ where: { id: row.id }, data: { status: "CLOSED", closedAt: new Date(), closeReason: reason } });
    }
  } catch (err) {
    console.error("[razorpay-qr] closeActiveQrs failed (non-fatal):", err instanceof Error ? err.message.slice(0, 200) : "error");
  }
}
