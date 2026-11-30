import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

type QrRow = { amountPaise: number; id: string; workspaceId: string; invoiceId: string; razorpayQrId: string; status: string; closeBy: Date; closeReason: string | null; closedAt: Date | null; lastCheckedAt: Date | null; createdAt: Date };
let qrs: QrRow[] = [];
const dec = (n: number) => new Prisma.Decimal(n);
type Inv = { id: string; workspaceId: string; status: string; grandTotal: Prisma.Decimal; totalAmount: Prisma.Decimal; tdsAmount: Prisma.Decimal | null; tdsRatePercent: number | null; amountReceived: Prisma.Decimal | null };
let invoices: Record<string, Inv> = {};
const inv = (over: Partial<Inv> = {}): Inv => ({ id: "inv1", workspaceId: "ws1", status: "PENDING", grandTotal: dec(17280), totalAmount: dec(17280), tdsAmount: null, tdsRatePercent: null, amountReceived: null, ...over });
const addInvoiceEvent = vi.fn(async () => undefined);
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
vi.mock("@/lib/invoices/events", () => ({ addInvoiceEvent: (...a: unknown[]) => addInvoiceEvent(...(a as [])) }));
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

const row = (over: Partial<QrRow> = {}): QrRow => ({ amountPaise: 1728000, id: "r1", workspaceId: "ws1", invoiceId: "inv1", razorpayQrId: "qr_1", status: "ACTIVE", closeBy: new Date(Date.now() + 30 * 86_400_000), closeReason: null, closedAt: null, lastCheckedAt: null, createdAt: new Date(), ...over });
const pay = (id: string, over: Record<string, unknown> = {}) => ({ id, amountPaise: 1728000, captured: true, status: "captured", createdAt: 1_800_000_000, ...over });
const run = () => reconcileInvoiceQrs({ workspaceId: "ws1", invoiceId: "inv1" });

beforeEach(() => {
  qrs = [row()]; recorded.clear(); recordFailure = null;
  invoices = { inv1: inv() };
  addInvoiceEvent.mockClear(); closeQr.mockResolvedValue(true);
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
    expect(addInvoiceEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ invoiceId: "inv1", type: "QR_PAYMENT_UNRECORDED", metadata: expect.objectContaining({ paymentId: "pay_4", code: "INVOICE_VOID" }) }));
  });

  it("records nothing for a payment on an already paid invoice (overpayment) and does not retry it forever", async () => {
    invoices.inv1.status = "PAID";
    fetchQrPayments.mockResolvedValue([pay("pay_5")]);
    recordFailure = { status: 400, code: "OVERPAYMENT_NOT_ALLOWED" };
    const out = await run();
    expect(out.unrecorded).toBe(1);
    expect(qrs[0].status).toBe("CLOSED");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("pay_5"));
    expect(addInvoiceEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: "QR_PAYMENT_UNRECORDED", metadata: expect.objectContaining({ paymentId: "pay_5", code: "OVERPAYMENT_NOT_ALLOWED", amount: 17280 }) }));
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
    invoices.inv2 = inv({ id: "inv2" });
    qrs = [row(), row({ id: "r2", invoiceId: "inv2", razorpayQrId: "qr_2" })];
    fetchQrPayments.mockImplementation(async (_k: unknown, id: string) => { if (id === "qr_1") throw new Error("boom"); return [pay("pay_9")]; });
    const out = await reconcileAllActiveQrs();
    expect(out.invoices).toBe(2);
    expect(out.failed).toBeGreaterThanOrEqual(1);
    expect(recorded.has("rzp-qr:pay_9")).toBe(true);
  });

  it("stops when its time budget is spent, leaving the rest for the next run", async () => {
    invoices.inv2 = inv({ id: "inv2" });
    qrs = [row(), row({ id: "r2", invoiceId: "inv2", razorpayQrId: "qr_2" })];
    const out = await reconcileAllActiveQrs(200, 0);
    expect(out.invoices).toBe(0);
    expect(fetchQrPayments).not.toHaveBeenCalled();
  });
});

describe("final review fixes", () => {
  it("I2: closes a QR whose amount is no longer what is due (money received outside recordInvoicePayment, e.g. bank reconciliation)", async () => {
    invoices.inv1 = inv({ status: "PARTIALLY_PAID", amountReceived: dec(5000) });
    await run();
    expect(closeQr).toHaveBeenCalledWith(expect.anything(), "qr_1");
    expect(qrs[0]).toMatchObject({ status: "CLOSED", closeReason: "amount changed" });
  });

  it("I2/C1: leaves it ACTIVE, to retry, when the close fails, and keeps polling its payments", async () => {
    invoices.inv1 = inv({ status: "PARTIALLY_PAID", amountReceived: dec(5000) });
    closeQr.mockResolvedValue(false);
    await run();
    expect(qrs[0].status).toBe("ACTIVE");
    expect(fetchQrPayments).toHaveBeenCalled();
  });

  it("I3: a QR payment equal to the QR amount on a TDS invoice is recorded as gross plus the expected withholding", async () => {
    invoices.inv1 = inv({ grandTotal: dec(18880), totalAmount: dec(18880), tdsAmount: dec(1600), tdsRatePercent: 10 });
    fetchQrPayments.mockResolvedValue([pay("pay_t")]);
    await run();
    expect(recordInvoicePayment).toHaveBeenCalledWith(expect.objectContaining({
      amount: "18880.00", idempotencyKey: "rzp-qr:pay_t",
      withholding: expect.objectContaining({ ratePercent: 10, amount: 1600, deductedAt: new Date(1_800_000_000 * 1000) }),
    }));
  });

  it("I3: polling the TDS payment again sends the identical request, so a replay is idempotent", async () => {
    invoices.inv1 = inv({ grandTotal: dec(18880), totalAmount: dec(18880), tdsAmount: dec(1600), tdsRatePercent: 10 });
    fetchQrPayments.mockResolvedValue([pay("pay_t")]);
    await run();
    qrs[0].status = "ACTIVE";
    await run();
    expect(recordInvoicePayment.mock.calls[0][0]).toEqual(recordInvoicePayment.mock.calls[1][0]);
  });

  it("I3: a payment that is not the QR amount, or an invoice without TDS, is recorded as received with no withholding", async () => {
    invoices.inv1 = inv({ grandTotal: dec(18880), totalAmount: dec(18880), tdsAmount: dec(1600), tdsRatePercent: 10 });
    fetchQrPayments.mockResolvedValue([pay("pay_u", { amountPaise: 500000 })]);
    await run();
    expect(recordInvoicePayment).toHaveBeenLastCalledWith(expect.objectContaining({ amount: "5000.00" }));
    expect(recordInvoicePayment.mock.calls.at(-1)?.[0]).not.toHaveProperty("withholding");
    qrs = [row()]; invoices.inv1 = inv();
    fetchQrPayments.mockResolvedValue([pay("pay_v")]);
    await run();
    expect(recordInvoicePayment.mock.calls.at(-1)?.[0]).not.toHaveProperty("withholding");
  });

  it("I4: a QR that cannot be polled (no keys, or the fetch fails) is still marked checked, so it cannot hog the queue", async () => {
    profiles.ws1 = { razorpayKeyId: null, razorpayKeySecret: null };
    await run();
    expect(qrs[0].lastCheckedAt).toBeInstanceOf(Date);
    profiles.ws1 = { razorpayKeyId: "rzp_k", razorpayKeySecret: "enc:s" };
    qrs[0].lastCheckedAt = null;
    fetchQrPayments.mockResolvedValue(null);
    await run();
    expect(qrs[0].lastCheckedAt).toBeInstanceOf(Date);
  });

  it("I4: and one that stays unreachable a day past its close time is expired", async () => {
    qrs[0].closeBy = new Date(Date.now() - 2 * 86_400_000);
    profiles.ws1 = { razorpayKeyId: null, razorpayKeySecret: null };
    await run();
    expect(qrs[0]).toMatchObject({ status: "EXPIRED", closeReason: "unreachable" });
    qrs = [row({ closeBy: new Date(Date.now() - 2 * 86_400_000) })];
    profiles.ws1 = { razorpayKeyId: "rzp_k", razorpayKeySecret: "enc:s" };
    fetchQrPayments.mockResolvedValue(null);
    await run();
    expect(qrs[0]).toMatchObject({ status: "EXPIRED", closeReason: "unreachable" });
  });
});
