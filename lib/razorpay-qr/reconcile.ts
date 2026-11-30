import "server-only";
import { prisma } from "@/lib/prisma";
import { addInvoiceEvent } from "@/lib/invoices/events";
import { recordInvoicePayment } from "@/lib/invoices/payments";
import { effectiveTotal } from "@/lib/invoices/serialize";
import { closeQr, fetchQr, fetchQrPayments } from "@/lib/razorpay-qr/client";
import { toPaise } from "@/lib/razorpay-qr/request";
import { keysFromProfile } from "@/lib/razorpay-qr/service";

/** The acting user recorded on payments found by polling. */
export const QR_SYSTEM_USER = "system:razorpay-qr";

/** Failures that retrying can never fix: the QR is closed and the payment is reported on the invoice for a manual refund or entry. */
const PERMANENT = new Set(["INVOICE_VOID", "OVERPAYMENT_NOT_ALLOWED", "INVOICE_NOT_FOUND", "INVALID_AMOUNT", "INVALID_DATE", "IDEMPOTENCY_HASH_MISMATCH"]);

/** A QR that stays unreachable (no keys, the API keeps failing) this long past its close time is given up on. */
const UNREACHABLE_GRACE_MS = 86_400_000;

export type ReconcileResult = { recorded: number; closed: number; unrecorded: number; failed: number };
const empty = (): ReconcileResult => ({ recorded: 0, closed: 0, unrecorded: 0, failed: 0 });

/**
 * Finds payments made on an invoice's ACTIVE Razorpay QR codes with the tenant's own keys and records each captured one through
 * recordInvoicePayment (idempotency key "rzp-qr:<paymentId>", so polling twice, or a manual entry, never double counts). This is
 * the ONLY place a QR row is retired, and always after a payment poll, so a payment made just before a close or a void is never
 * lost. It then retires QR codes that are paid, closed, expired, for a stale amount, or belong to a settled or void invoice.
 * Never throws.
 */
export async function reconcileInvoiceQrs(args: { workspaceId: string; invoiceId: string }): Promise<ReconcileResult> {
  const out = empty();
  try {
    const rows = await prisma.invoiceRazorpayQr.findMany({ where: { invoiceId: args.invoiceId, status: "ACTIVE" } });
    if (rows.length === 0) return out;
    const now = new Date();
    const retire = (id: string, status: string, closeReason: string) => prisma.invoiceRazorpayQr.updateMany({ where: { id }, data: { status, closeReason, closedAt: now, lastCheckedAt: now } });
    const markChecked = (id: string) => prisma.invoiceRazorpayQr.updateMany({ where: { id }, data: { lastCheckedAt: now } });
    /** Cannot be polled right now: move it to the back of the queue, and give up on it once it is a day past its close time. */
    const unreachable = async (row: (typeof rows)[number]) => {
      if (row.closeBy.getTime() + UNREACHABLE_GRACE_MS < now.getTime()) { await retire(row.id, "EXPIRED", "unreachable"); out.closed += 1; } else await markChecked(row.id);
    };

    const keys = keysFromProfile(await prisma.businessProfile.findUnique({ where: { workspaceId: args.workspaceId }, select: { razorpayKeyId: true, razorpayKeySecret: true } }));
    if (!keys) { for (const row of rows) await unreachable(row); return out; }

    const invoice = await prisma.invoice.findFirst({
      where: { id: args.invoiceId, workspaceId: args.workspaceId },
      select: { id: true, workspaceId: true, status: true, grandTotal: true, totalAmount: true, tdsAmount: true, tdsRatePercent: true, amountReceived: true },
    });
    const total = invoice ? effectiveTotal(invoice).toNumber() : 0;
    const tdsAmount = invoice?.tdsAmount ? Number(invoice.tdsAmount) : 0;
    const settled = !invoice || invoice.status === "PAID" || invoice.status === "VOID";

    for (const row of rows) {
      try {
        const payments = await fetchQrPayments(keys, row.razorpayQrId);
        if (payments === null) { out.failed += 1; await unreachable(row); continue; }

        let paidHere = false;
        let permanent: string | null = null;
        let transient = false;
        for (const p of payments.filter((x) => x.captured)) {
          // The QR asked for the amount net of TDS. Paying exactly that means the client deducted TDS, so (like the manual route) the
          // payment is recorded as gross with the expected withholding, which settles the invoice. Decided from the row and the
          // invoice only, so a replay sends the identical request.
          const settlesWithTds = tdsAmount > 0 && p.amountPaise === row.amountPaise && row.amountPaise === toPaise(total - tdsAmount);
          const receivedAt = p.createdAt > 0 ? new Date(p.createdAt * 1000) : now;
          try {
            const res = await recordInvoicePayment({
              workspaceId: args.workspaceId, userId: QR_SYSTEM_USER, invoiceId: args.invoiceId,
              amount: ((settlesWithTds ? p.amountPaise + toPaise(tdsAmount) : p.amountPaise) / 100).toFixed(2),
              receivedAt, method: "UPI", reference: p.id, notes: `Razorpay QR ${row.razorpayQrId}`, idempotencyKey: `rzp-qr:${p.id}`,
              ...(settlesWithTds ? { withholding: { ratePercent: invoice?.tdsRatePercent ?? null, amount: tdsAmount, deductedAt: receivedAt, depositedAt: null, depositDueAt: null, returnPeriodKey: null } } : {}),
            });
            if (res.ok) { paidHere = true; if (!res.replayed) out.recorded += 1; continue; }
            out.unrecorded += 1;
            if (PERMANENT.has(res.code)) {
              permanent = res.code;
              console.error(`[razorpay-qr] Payment ${p.id} on QR ${row.razorpayQrId} could not be recorded (${res.code}); refund it or record it by hand.`);
              // Make it visible to the owner on the invoice timeline, not only in a server log.
              await addInvoiceEvent(prisma, {
                workspaceId: args.workspaceId, invoiceId: args.invoiceId, type: "QR_PAYMENT_UNRECORDED",
                message: `A payment of ${(p.amountPaise / 100).toFixed(2)} made on the Razorpay QR (${p.id}) could not be recorded (${res.code}). Refund it or record it by hand.`,
                metadata: { paymentId: p.id, qrId: row.razorpayQrId, amount: p.amountPaise / 100, code: res.code },
              }).catch(() => undefined);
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

        if (transient) { await markChecked(row.id); continue; } // leave it ACTIVE: the next run tries again
        if (permanent) {
          await closeQr(keys, row.razorpayQrId);
          await retire(row.id, "CLOSED", permanent === "INVOICE_VOID" ? "invoice void" : "payment not recordable");
          out.closed += 1;
          continue;
        }
        if (paidHere) { await retire(row.id, "PAID", "paid"); out.closed += 1; continue; }

        // Retire only once Razorpay has confirmed the QR is closed; a failed close is retried on the next run.
        if (settled) {
          if (await closeQr(keys, row.razorpayQrId)) { await retire(row.id, "CLOSED", invoice?.status === "VOID" ? "invoice void" : "invoice settled"); out.closed += 1; } else await markChecked(row.id);
          continue;
        }
        const due = total - tdsAmount - (invoice?.amountReceived ? Number(invoice.amountReceived) : 0);
        if (toPaise(due) !== row.amountPaise) {
          // Money arrived some other way (a bank match, a manual entry): the QR still asks for the old amount.
          if (await closeQr(keys, row.razorpayQrId)) { await retire(row.id, "CLOSED", "amount changed"); out.closed += 1; } else await markChecked(row.id);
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
          await markChecked(row.id);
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
