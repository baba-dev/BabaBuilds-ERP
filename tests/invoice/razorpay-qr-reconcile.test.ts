import { beforeEach, describe, expect, it, vi } from "vitest";

type QrRow = { id: string; workspaceId: string; invoiceId: string; razorpayQrId: string; status: string; closeBy: Date; closeReason: string | null; closedAt: Date | null; lastCheckedAt: Date | null; createdAt: Date };
let qrs: QrRow[] = [];
let invoices: Record<string, { id: string; workspaceId: string; status: string }> = {};
let profiles: Record<string, { razorpayKeyId: string | null; razorpayKeySecret: string | null }> = {};
const recorded = new Map<string, { amount: number; invoiceId: string }>();
let recordFailure: { status: number; code: string } | "throw" | null = null;

const recordInvoicePayment = vi.fn(async (input: { invoiceId: string; amount: string | number; idempotencyKey: string }) => {
  if (recordFailure === "throw") throw new Error("db down");
  if (recordFailure) return { ok: false as const, status: recordFailure.status, code: recordFailure.code, message: recordFailure.code };
  const replayed = recorded.has(input.idempotencyKey);
  if (!replayed) recorded.set(input.idempotencyKey, { amount: Number(input.amount), invoiceId: input.invoiceId });
  return { ok: true as const, replayed, invoiceId: input.invoiceId, paymentId: `p_${input.idempotencyKey}`, status: "PAID", becamePaid: !replayed };
});
const fetchQrPayments = vi.fn();
const fetchQr = vi.fn();
const closeQr = vi.fn(async () => true);

vi.mock("@/lib/invoices/payments", () => ({ recordInvoicePayment: (...a: unknown[]) => recordInvoicePayment(...(a as [never])) }));
vi.mock("@/lib/razorpay-qr/client", () => ({ fetchQrPayments: (...a: unknown[]) => fetchQrPayments(...a), fetchQr: (...a: unknown[]) => fetchQr(...a), closeQr: (...a: unknown[]) => closeQr(...(a as [])) }));
vi.mock("@/lib/encryption", () => ({ decrypt: (s: string) => s.replace(/^enc:/, "") }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findFirst: async ({ where }: { where: { id: string } }) => invoices[where.id] ?? null },
    businessProfile: { findUnique: async ({ where }: { where: { workspaceId: string } }) => profiles[where.workspaceId] ?? null },
    invoiceRazorpayQr: {
      findMany: async ({ where }: { where: { invoiceId?: string; status: string } }) => qrs.filter((q) => q.status === where.status && (!where.invoiceId || q.invoiceId === where.invoiceId)),
      updateMany: async ({ where, data }: { where: { id: string }; data: Partial<QrRow> }) => { const r = qrs.find((q) => q.id === where.id); if (r) Object.assign(r, data); return { count: r ? 1 : 0 }; },
    },
  },
}));

import { reconcileAllActiveQrs, reconcileInvoiceQrs } from "@/lib/razorpay-qr/reconcile";

const row = (over: Partial<QrRow> = {}): QrRow => ({ id: "r1", workspaceId: "ws1", invoiceId: "inv1", razorpayQrId: "qr_1", status: "ACTIVE", closeBy: new Date(Date.now() + 30 * 86_400_000), closeReason: null, closedAt: null, lastCheckedAt: null, createdAt: new Date(), ...over });
const pay = (id: string, over: Record<string, unknown> = {}) => ({ id, amountPaise: 1728000, captured: true, status: "captured", createdAt: 1_800_000_000, ...over });
const run = () => reconcileInvoiceQrs({ workspaceId: "ws1", invoiceId: "inv1" });

beforeEach(() => {
  qrs = [row()]; recorded.clear(); recordFailure = null;
  invoices = { inv1: { id: "inv1", workspaceId: "ws1", status: "PENDING" } };
  profiles = { ws1: { razorpayKeyId: "rzp_k", razorpayKeySecret: "enc:s" } };
  recordInvoicePayment.mockClear(); fetchQrPayments.mockReset(); fetchQr.mockReset(); closeQr.mockClear();
  fetchQrPayments.mockResolvedValue([]); fetchQr.mockResolvedValue({ status: "active", closeReason: null });
  vi.spyOn(console, "error").mockImplementation(() => undefined); vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("reconcileInvoiceQrs", () => {
  it("records one captured payment through recordInvoicePayment (UPI, reference = payment id) and marks the QR PAID", async () => {
    fetchQrPayments.mockResolvedValue([pay("pay_1")]);
    fetchQr.mockResolvedValue({ status: "closed", closeReason: "paid" });
    const out = await run();
    expect(out).toMatchObject({ recorded: 1, unrecorded: 0 });
    expect(recordInvoicePayment).toHaveBeenCalledTimes(1);
    expect(recordInvoicePayment).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws1", invoiceId: "inv1", amount: "17280.00", method: "UPI", reference: "pay_1", idempotencyKey: "rzp-qr:pay_1" }));
    expect(qrs[0]).toMatchObject({ status: "PAID", closeReason: "paid" });
  });

  it("polling the same payment twice records it once", async () => {
    fetchQrPayments.mockResolvedValue([pay("pay_1")]);
    qrs[0].status = "ACTIVE";
    await run();
    qrs[0].status = "ACTIVE"; // e.g. the first run's status update was lost
    const second = await run();
    expect(recorded.size).toBe(1);
    expect(second.recorded).toBe(0);
  });

  it("ignores a payment that is not captured", async () => {
    fetchQrPayments.mockResolvedValue([pay("pay_2", { captured: false, status: "authorized" }), pay("pay_3", { captured: false, status: "failed" })]);
    await run();
    expect(recordInvoicePayment).not.toHaveBeenCalled();
    expect(qrs[0].status).toBe("ACTIVE");
  });

  it("records nothing for a payment on a voided invoice, closes the QR and reports it for manual refund", async () => {
    invoices.inv1.status = "VOID";
    fetchQrPayments.mockResolvedValue([pay("pay_4")]);
    recordFailure = { status: 409, code: "INVOICE_VOID" };
    const out = await run();
    expect(out.unrecorded).toBe(1);
    expect(recorded.size).toBe(0);
    expect(closeQr).toHaveBeenCalledWith(expect.anything(), "qr_1");
    expect(qrs[0]).toMatchObject({ status: "CLOSED", closeReason: "invoice void" });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("pay_4"));
  });

  it("records nothing for a payment on an already paid invoice (overpayment) and does not retry it forever", async () => {
    invoices.inv1.status = "PAID";
    fetchQrPayments.mockResolvedValue([pay("pay_5")]);
    recordFailure = { status: 400, code: "OVERPAYMENT_NOT_ALLOWED" };
    const out = await run();
    expect(out.unrecorded).toBe(1);
    expect(qrs[0].status).toBe("CLOSED");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("pay_5"));
  });

  it.each([
    ["a transient failure status", { status: 409, code: "WRITE_CONFLICT_RETRY" } as const],
    ["a thrown error", "throw" as const],
  ])("leaves the QR ACTIVE for another try after %s", async (_n, failure) => {
    fetchQrPayments.mockResolvedValue([pay("pay_6")]);
    recordFailure = failure;
    const out = await run();
    expect(out.unrecorded).toBe(1);
    expect(qrs[0].status).toBe("ACTIVE");
  });

  it("closes the QR of an invoice that is already settled or void, even with no payments", async () => {
    invoices.inv1.status = "PAID";
    await run();
    expect(closeQr).toHaveBeenCalledWith(expect.anything(), "qr_1");
    expect(qrs[0]).toMatchObject({ status: "CLOSED", closeReason: "invoice settled" });
  });

  it("marks a QR past its close time EXPIRED and one Razorpay closed CLOSED", async () => {
    qrs[0].closeBy = new Date(Date.now() - 1000);
    await run();
    expect(qrs[0].status).toBe("EXPIRED");
    qrs = [row({ id: "r2", razorpayQrId: "qr_2" })];
    fetchQr.mockResolvedValue({ status: "closed", closeReason: "on_demand" });
    await run();
    expect(qrs[0]).toMatchObject({ status: "CLOSED", closeReason: "on_demand" });
  });

  it("skips a QR whose payments could not be fetched, and reports the failure", async () => {
    fetchQrPayments.mockResolvedValue(null);
    const out = await run();
    expect(out.failed).toBe(1);
    expect(qrs[0].status).toBe("ACTIVE");
  });

  it("does nothing when the workspace has no keys", async () => {
    profiles.ws1 = { razorpayKeyId: null, razorpayKeySecret: null };
    const out = await run();
    expect(out).toMatchObject({ recorded: 0, failed: 0 });
    expect(fetchQrPayments).not.toHaveBeenCalled();
  });
});

describe("reconcileAllActiveQrs", () => {
  it("one invoice's failure does not stop the others", async () => {
    invoices.inv2 = { id: "inv2", workspaceId: "ws1", status: "PENDING" };
    qrs = [row(), row({ id: "r2", invoiceId: "inv2", razorpayQrId: "qr_2" })];
    fetchQrPayments.mockImplementation(async (_k: unknown, id: string) => { if (id === "qr_1") throw new Error("boom"); return [pay("pay_9")]; });
    const out = await reconcileAllActiveQrs();
    expect(out.invoices).toBe(2);
    expect(out.failed).toBeGreaterThanOrEqual(1);
    expect(recorded.has("rzp-qr:pay_9")).toBe(true);
  });

  it("stops when its time budget is spent, leaving the rest for the next run", async () => {
    invoices.inv2 = { id: "inv2", workspaceId: "ws1", status: "PENDING" };
    qrs = [row(), row({ id: "r2", invoiceId: "inv2", razorpayQrId: "qr_2" })];
    const out = await reconcileAllActiveQrs(200, 0);
    expect(out.invoices).toBe(0);
    expect(fetchQrPayments).not.toHaveBeenCalled();
  });
});
