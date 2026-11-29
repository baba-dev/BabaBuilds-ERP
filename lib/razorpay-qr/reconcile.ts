import "server-only";
import { prisma } from "@/lib/prisma";
import { recordInvoicePayment } from "@/lib/invoices/payments";
import { closeQr, fetchQr, fetchQrPayments } from "@/lib/razorpay-qr/client";
import { keysFromProfile } from "@/lib/razorpay-qr/service";

/** The acting user recorded on payments found by polling. */
export const QR_SYSTEM_USER = "system:razorpay-qr";

/** Failures that retrying can never fix: the QR is closed and the payment is reported for a manual refund or entry. */
const PERMANENT = new Set(["INVOICE_VOID", "OVERPAYMENT_NOT_ALLOWED", "INVOICE_NOT_FOUND", "INVALID_AMOUNT", "INVALID_DATE", "IDEMPOTENCY_HASH_MISMATCH"]);

export type ReconcileResult = { recorded: number; closed: number; unrecorded: number; failed: number };
const empty = (): ReconcileResult => ({ recorded: 0, closed: 0, unrecorded: 0, failed: 0 });

/**
 * Finds payments made on an invoice's ACTIVE Razorpay QR codes with the tenant's own keys and records each captured one through
 * recordInvoicePayment (idempotency key "rzp-qr:<paymentId>", so polling twice, or a manual entry, never double counts). Then it
 * retires QR codes that are paid, closed, expired, or belong to a settled or void invoice. Never throws.
 */
export async function reconcileInvoiceQrs(args: { workspaceId: string; invoiceId: string }): Promise<ReconcileResult> {
  const out = empty();
  try {
    const rows = await prisma.invoiceRazorpayQr.findMany({ where: { invoiceId: args.invoiceId, status: "ACTIVE" } });
    if (rows.length === 0) return out;
    const keys = keysFromProfile(await prisma.businessProfile.findUnique({ where: { workspaceId: args.workspaceId }, select: { razorpayKeyId: true, razorpayKeySecret: true } }));
    if (!keys) return out;
    const invoice = await prisma.invoice.findFirst({ where: { id: args.invoiceId, workspaceId: args.workspaceId }, select: { id: true, workspaceId: true, status: true } });
    const now = new Date();
    const retire = (id: string, status: string, closeReason: string) => prisma.invoiceRazorpayQr.updateMany({ where: { id }, data: { status, closeReason, closedAt: now, lastCheckedAt: now } });

    for (const row of rows) {
      try {
        const payments = await fetchQrPayments(keys, row.razorpayQrId);
        if (payments === null) { out.failed += 1; continue; }

        let paidHere = false;
        let permanent: string | null = null;
        let transient = false;
        for (const p of payments.filter((x) => x.captured)) {
          try {
            const res = await recordInvoicePayment({
              workspaceId: args.workspaceId, userId: QR_SYSTEM_USER, invoiceId: args.invoiceId, amount: (p.amountPaise / 100).toFixed(2),
              receivedAt: p.createdAt > 0 ? new Date(p.createdAt * 1000) : now, method: "UPI", reference: p.id,
              notes: `Razorpay QR ${row.razorpayQrId}`, idempotencyKey: `rzp-qr:${p.id}`,
            });
            if (res.ok) { paidHere = true; if (!res.replayed) out.recorded += 1; continue; }
            out.unrecorded += 1;
            if (PERMANENT.has(res.code)) {
              permanent = res.code;
              console.error(`[razorpay-qr] Payment ${p.id} on QR ${row.razorpayQrId} could not be recorded (${res.code}); refund it or record it by hand.`);
            } else {
              transient = true;
              console.error(`[razorpay-qr] Payment ${p.id} on QR ${row.razorpayQrId} not recorded yet (${res.code}); will retry.`);
            }
          } catch (err) {
            out.unrecorded += 1;
            transient = true;
            console.error(`[razorpay-qr] Payment ${p.id} on QR ${row.razorpayQrId} not recorded yet: ${err instanceof Error ? err.message.slice(0, 120) : "error"}; will retry.`);
          }
        }

        if (transient) continue; // leave it ACTIVE: the next run tries again
        if (permanent) {
          await closeQr(keys, row.razorpayQrId);
          await retire(row.id, "CLOSED", permanent === "INVOICE_VOID" ? "invoice void" : "payment not recordable");
          out.closed += 1;
          continue;
        }
        if (paidHere) { await retire(row.id, "PAID", "paid"); out.closed += 1; continue; }

        if (!invoice || invoice.status === "PAID" || invoice.status === "VOID") {
          await closeQr(keys, row.razorpayQrId);
          await retire(row.id, "CLOSED", invoice?.status === "VOID" ? "invoice void" : "invoice settled");
          out.closed += 1;
          continue;
        }

        const remote = await fetchQr(keys, row.razorpayQrId);
        if (remote?.status === "closed") {
          await retire(row.id, remote.closeReason === "paid" ? "PAID" : "CLOSED", remote.closeReason ?? "closed");
          out.closed += 1;
        } else if (row.closeBy.getTime() <= now.getTime()) {
          await retire(row.id, "EXPIRED", "expired");
          out.closed += 1;
        } else {
          await prisma.invoiceRazorpayQr.updateMany({ where: { id: row.id }, data: { lastCheckedAt: now } });
        }
      } catch (err) {
        out.failed += 1;
        console.error(`[razorpay-qr] reconcile of QR ${row.razorpayQrId} failed (non-fatal): ${err instanceof Error ? err.message.slice(0, 120) : "error"}`);
      }
    }
  } catch (err) {
    out.failed += 1;
    console.error("[razorpay-qr] reconcile failed (non-fatal):", err instanceof Error ? err.message.slice(0, 120) : "error");
  }
  return out;
}

/** One pass over every invoice that still has an ACTIVE QR, least recently checked first. One invoice's failure never stops the rest. */
export async function reconcileAllActiveQrs(limit = 200, budgetMs = 240_000): Promise<ReconcileResult & { invoices: number }> {
  const started = Date.now();
  const total = { ...empty(), invoices: 0 };
  const rows = await prisma.invoiceRazorpayQr.findMany({
    where: { status: "ACTIVE" },
    distinct: ["invoiceId"],
    orderBy: { lastCheckedAt: { sort: "asc", nulls: "first" } },
    take: limit,
  });
  for (const row of rows) {
    // The cron route stops at 300 s and each Razorpay call can take 8 s: leave the rest for the next 15 minute run.
    if (Date.now() - started >= budgetMs) break;
    total.invoices += 1;
    const r = await reconcileInvoiceQrs({ workspaceId: row.workspaceId, invoiceId: row.invoiceId });
    total.recorded += r.recorded; total.closed += r.closed; total.unrecorded += r.unrecorded; total.failed += r.failed;
  }
  return total;
}
