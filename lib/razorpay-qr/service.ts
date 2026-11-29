import "server-only";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/encryption";
import { canInjectGatewayPaymentLinks, loadWorkspaceBillingSnapshot } from "@/lib/entitlements";
import { effectiveTotal } from "@/lib/invoices/serialize";
import { getRedisClient } from "@/lib/redis/client";
import { loadRedisConfig, redisKey } from "@/lib/redis/config";
import { closeQr, createQr, type QrKeys } from "@/lib/razorpay-qr/client";
import { downloadQrImage } from "@/lib/razorpay-qr/image";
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

/** intrastate when the place of supply is the supplier's own state; SEZ supplies are interstate; null when either is unknown. */
export function qrSupplyType(supplierStateCode: string | null | undefined, placeOfSupply: string | null | undefined, supplyOverride: string | null | undefined): "intrastate" | "interstate" | null {
  if (supplyOverride === "SEZ_WP" || supplyOverride === "SEZ_WOP") return "interstate";
  if (!supplierStateCode || !placeOfSupply) return null;
  return supplierStateCode === placeOfSupply ? "intrastate" : "interstate";
}

/** A QR created at Razorpay but not yet stored: used at generation time, before the invoice row exists. */
export type PendingQr = {
  workspaceId: string;
  invoiceId: string;
  razorpayQrId: string;
  amountPaise: number;
  upiUri: string | null;
  imagePath: string | null;
  closeBy: Date;
  keys: QrKeys;
};

type CreateCore = {
  keys: QrKeys; workspaceId: string; invoiceId: string; invoiceNumber: string; invoiceDate: Date; dueDate: Date; clientName: string;
  amountRupees: number; gstAmountRupees: number; businessGstin: string | null; supply: "intrastate" | "interstate" | null; now: Date;
};

const rowData = (q: PendingQr) => ({
  workspaceId: q.workspaceId, invoiceId: q.invoiceId, razorpayQrId: q.razorpayQrId, amountPaise: q.amountPaise, upiUri: q.upiUri, imagePath: q.imagePath, closeBy: q.closeBy,
});

/** Calls Razorpay and keeps the QR only if it is usable on a PDF (a UPI string, and at least a day of life). Closes it otherwise. */
async function createValidatedQr(c: CreateCore): Promise<PendingQr | null> {
  const target = closeByFor(c.dueDate, c.now);
  const created = await createQr(c.keys, buildQrCreateBody({
    amountRupees: c.amountRupees, invoiceId: c.invoiceId, invoiceNumber: c.invoiceNumber, invoiceDate: c.invoiceDate, customerName: c.clientName,
    businessGstin: c.businessGstin, gstAmountRupees: c.gstAmountRupees, supply: c.supply, now: c.now, closeByTarget: target,
  }));
  if (!created) return null;
  const closeBy = created.closeBy ?? target;
  if (closeBy.getTime() - c.now.getTime() < MIN_USEFUL_LIFE_MS) {
    console.warn("[razorpay-qr] Razorpay gave the QR a short life; not using it. Closing it.");
    await closeQr(c.keys, created.id);
    return null;
  }
  // No UPI string (qr_image_content is not enabled on the account): keep a private copy of the QR image instead.
  let imagePath: string | null = null;
  if (!created.upiUri && created.imageUrl) imagePath = await downloadQrImage(created.imageUrl, c.workspaceId, created.id);
  if (!created.upiUri && !imagePath) {
    console.warn("[razorpay-qr] Razorpay returned neither a UPI string nor a usable image; not using the QR. Closing it.");
    await closeQr(c.keys, created.id);
    return null;
  }
  return { workspaceId: c.workspaceId, invoiceId: c.invoiceId, razorpayQrId: created.id, amountPaise: toPaise(c.amountRupees), upiUri: created.upiUri, imagePath, closeBy, keys: c.keys };
}

/**
 * Generation-time creation. The invoice row does not exist yet (the PDF is drawn first), so the caller passes a pre-generated
 * invoice id, gets a PendingQr to draw on the PDF, stores it with saveInvoiceQr inside the invoice transaction, and calls
 * discardInvoiceQr if the invoice is not saved. Never throws.
 */
export async function prepareInvoiceQr(args: {
  workspaceId: string; invoiceId: string; invoiceNumber: string; invoiceDate: Date; dueDate: Date; clientName: string; currency: string;
  paidFeatures: boolean; amountRupees: number; gstAmountRupees: number; placeOfSupply: string | null; supplyOverride: string | null;
  profile: ProfileKeys & { razorpayDynamicQr?: boolean | null; gstin?: string | null; gstStateCode?: string | null };
}): Promise<PendingQr | null> {
  try {
    const keys = keysFromProfile(args.profile);
    if (args.currency !== "INR" || !args.paidFeatures || !args.profile.razorpayDynamicQr || !keys || args.amountRupees <= 0.004) return null;
    return await createValidatedQr({
      keys, workspaceId: args.workspaceId, invoiceId: args.invoiceId, invoiceNumber: args.invoiceNumber, invoiceDate: args.invoiceDate, dueDate: args.dueDate,
      clientName: args.clientName, amountRupees: args.amountRupees, gstAmountRupees: args.gstAmountRupees, businessGstin: args.profile.gstin ?? null,
      supply: qrSupplyType(args.profile.gstStateCode, args.placeOfSupply, args.supplyOverride), now: new Date(),
    });
  } catch (err) {
    console.error("[razorpay-qr] prepare failed (non-fatal):", err instanceof Error ? err.message.slice(0, 200) : "error");
    return null;
  }
}

/** Stores a prepared QR. Takes the invoice transaction client so the row exists only if the invoice does. */
export async function saveInvoiceQr(db: Pick<Prisma.TransactionClient, "invoiceRazorpayQr">, pending: PendingQr): Promise<void> {
  await db.invoiceRazorpayQr.create({ data: rowData(pending) });
}

/** Closes a prepared QR that was never stored (invoice number collision, failed save). Never throws. */
export async function discardInvoiceQr(pending: PendingQr | null): Promise<void> {
  if (!pending) return;
  await closeQr(pending.keys, pending.razorpayQrId).catch(() => false);
}

export const newInvoiceId = (): string => randomUUID();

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
    const created = await createValidatedQr({
      keys, workspaceId, invoiceId, invoiceNumber: invoice.invoiceNumber, invoiceDate: invoice.invoiceDate, dueDate: invoice.dueDate ?? invoice.invoiceDate,
      clientName: invoice.clientName, amountRupees, gstAmountRupees: Number(invoice.taxAmount ?? 0), businessGstin: profile.gstin ?? null,
      supply: qrSupplyType(profile.gstStateCode, invoice.gstPlaceOfSupply, invoice.gstSupplyOverride), now,
    });
    if (!created) return null;

    try {
      const row = await prisma.invoiceRazorpayQr.create({ data: rowData(created) });
      return toEnsured(row);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        // Someone else created the ACTIVE QR first. Ours would never be paid into the books: close it.
        await closeQr(keys, created.razorpayQrId);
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
