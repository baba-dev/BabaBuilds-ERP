import "server-only";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decrypt } from "@/lib/encryption";
import { closeQr, createQr, type QrKeys } from "@/lib/razorpay-qr/client";
import { downloadQrImage } from "@/lib/razorpay-qr/image";
import { buildQrCreateBody, closeByFor, toPaise } from "@/lib/razorpay-qr/request";

/** A QR that Razorpay gives less than this to live is useless on a PDF that is read days later. */
const MIN_USEFUL_LIFE_MS = 24 * 3_600_000;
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

/**
 * Asks Razorpay to close every ACTIVE QR of an invoice (after a payment was recorded, or a void). It deliberately does NOT retire
 * the rows: a customer may have paid the QR moments before, and the close may even fail. The rows stay ACTIVE and are moved to the
 * front of the polling queue, so the next sync-payments run makes the FINAL payment poll and retires each row itself (paid, invoice
 * void, closed). Best effort, never throws.
 */
export async function closeActiveQrs(invoiceId: string, reason: string): Promise<void> {
  try {
    const rows = await prisma.invoiceRazorpayQr.findMany({ where: { invoiceId, status: "ACTIVE" } });
    if (rows.length === 0) return;
    const profile = await prisma.businessProfile.findUnique({ where: { workspaceId: rows[0].workspaceId }, select: { razorpayKeyId: true, razorpayKeySecret: true } });
    const keys = keysFromProfile(profile);
    for (const row of rows) {
      if (keys) await closeQr(keys, row.razorpayQrId);
      await prisma.invoiceRazorpayQr.updateMany({ where: { id: row.id }, data: { lastCheckedAt: null } });
    }
    void reason; // kept for callers' intent and future audit; the retiring poll records the final reason
  } catch (err) {
    console.error("[razorpay-qr] closeActiveQrs failed (non-fatal):", err instanceof Error ? err.message.slice(0, 200) : "error");
  }
}
