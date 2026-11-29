import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

type QrRow = { id: string; workspaceId: string; invoiceId: string; razorpayQrId: string; amountPaise: number; upiUri: string | null; imagePath: string | null; closeBy: Date; status: string; closeReason: string | null; closedAt: Date | null; lastCheckedAt: Date | null };
let qrs: QrRow[] = [];
let invoice: Record<string, unknown> | null;
let profile: Record<string, unknown> | null;
let snapshotPaid = true;
let nextId = 1;
let failNextCreateWithUnique = false;

const dec = (n: number) => new Prisma.Decimal(n);
const baseInvoice = () => ({
  id: "inv1", workspaceId: "ws1", invoiceNumber: "INV/26-27/001", invoiceDate: new Date("2026-11-20"), dueDate: new Date(Date.now() + 7 * 86_400_000),
  status: "PENDING", currency: "INR", grandTotal: dec(18880), totalAmount: dec(18880), tdsAmount: dec(1600), taxAmount: dec(2880),
  gstPlaceOfSupply: "29", gstSupplyOverride: null, clientName: "Acme", payments: [] as Array<{ amount: Prisma.Decimal; reversedAt: Date | null }>,
});
const baseProfile = () => ({ razorpayDynamicQr: true, razorpayKeyId: "rzp_test_k", razorpayKeySecret: "enc:secret", gstin: "29ABCDE1234F1Z9", gstStateCode: "29" });

const createQr = vi.fn();
const closeQr = vi.fn(async () => true);
vi.mock("@/lib/razorpay-qr/client", () => ({ createQr: (...a: unknown[]) => createQr(...a), closeQr: (...a: unknown[]) => closeQr(...(a as [])) }));
const downloadQrImage = vi.fn(async () => null as string | null);
vi.mock("@/lib/razorpay-qr/image", () => ({ downloadQrImage: (...a: unknown[]) => downloadQrImage(...(a as [])) }));
vi.mock("@/lib/encryption", () => ({ decrypt: (s: string) => s.replace(/^enc:/, "") }));
vi.mock("@/lib/entitlements", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/entitlements")>()), loadWorkspaceBillingSnapshot: async () => ({}), canInjectGatewayPaymentLinks: () => snapshotPaid }));
let redisOn = false;
let lockFree = true;
const redis = { set: vi.fn(async () => (lockFree ? "OK" : null)), del: vi.fn(async () => 1) };
vi.mock("@/lib/redis/client", () => ({ getRedisClient: async () => (redisOn ? redis : null) }));
vi.mock("@/lib/redis/config", () => ({ loadRedisConfig: () => ({ enabled: redisOn, namespace: "t", features: { cache: redisOn } }), redisKey: (_c: unknown, cat: string, ...s: string[]) => [cat, ...s].join(":") }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findFirst: async ({ where }: { where: { id: string; workspaceId: string } }) => (invoice && invoice.id === where.id && invoice.workspaceId === where.workspaceId ? invoice : null) },
    businessProfile: { findUnique: async () => profile },
    invoiceRazorpayQr: {
      findFirst: async ({ where }: { where: { invoiceId: string; status: string } }) => qrs.find((q) => q.invoiceId === where.invoiceId && q.status === where.status) ?? null,
      findMany: async ({ where }: { where: { invoiceId: string; status: string } }) => qrs.filter((q) => q.invoiceId === where.invoiceId && q.status === where.status),
      updateMany: async ({ where, data }: { where: { id: string }; data: Partial<QrRow> }) => { const r = qrs.find((q) => q.id === where.id); if (r) Object.assign(r, data); return { count: r ? 1 : 0 }; },
      create: async ({ data }: { data: Omit<QrRow, "id" | "closeReason" | "closedAt" | "lastCheckedAt" | "status"> & { status?: string } }) => {
        if (failNextCreateWithUnique) {
          failNextCreateWithUnique = false;
          qrs.push({ id: `q${nextId++}`, workspaceId: data.workspaceId, invoiceId: data.invoiceId, razorpayQrId: "qr_other", amountPaise: data.amountPaise, upiUri: "upi://pay?pa=o@b", imagePath: null, closeBy: new Date(Date.now() + 30 * 86_400_000), status: "ACTIVE", closeReason: null, closedAt: null, lastCheckedAt: null });
          throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "7" });
        }
        const row: QrRow = { id: `q${nextId++}`, status: "ACTIVE", closeReason: null, closedAt: null, lastCheckedAt: null, ...data } as QrRow;
        qrs.push(row);
        return row;
      },
    },
  },
}));

import { closeActiveQrs, discardInvoiceQr, ensureInvoiceQr, prepareInvoiceQr, qrSupplyType, saveInvoiceQr } from "@/lib/razorpay-qr/service";
import { prisma } from "@/lib/prisma";

const parsed = (over: Record<string, unknown> = {}) => ({ id: "qr_new", imageUrl: "https://rzp.io/i/x", upiUri: "upi://pay?pa=a@b&am=172.80", closeBy: new Date(Date.now() + 40 * 86_400_000), status: "active", ...over });

beforeEach(() => {
  redisOn = false; lockFree = true; redis.set.mockClear(); redis.del.mockClear();
  qrs = []; invoice = baseInvoice(); profile = baseProfile(); snapshotPaid = true; nextId = 1; failNextCreateWithUnique = false;
  createQr.mockReset(); closeQr.mockClear(); downloadQrImage.mockReset(); downloadQrImage.mockResolvedValue(null); createQr.mockResolvedValue(parsed());
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("ensureInvoiceQr", () => {
  it("creates one QR for the net payable (total less TDS) and stores it", async () => {
    const r = await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" });
    expect(r).toMatchObject({ qrId: "qr_new", upiUri: "upi://pay?pa=a@b&am=172.80" });
    const body = createQr.mock.calls[0][1];
    expect(body.payment_amount).toBe(1728000); // 18,880 - 1,600 TDS
    expect(body.tax_invoice).toMatchObject({ supply_type: "intrastate", gst_amount: 288000, business_gstin: "29ABCDE1234F1Z9" });
    expect(qrs).toHaveLength(1);
    expect(qrs[0]).toMatchObject({ status: "ACTIVE", amountPaise: 1728000 });
  });

  it("two concurrent calls make exactly one Razorpay call and one row", async () => {
    const [a, b] = await Promise.all([ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" }), ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" })]);
    expect(createQr).toHaveBeenCalledTimes(1);
    expect(qrs).toHaveLength(1);
    expect(a?.qrId).toBe(b?.qrId);
  });

  it("reuses an unexpired ACTIVE QR for the same amount", async () => {
    await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" });
    createQr.mockClear();
    expect((await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" }))?.qrId).toBe("qr_new");
    expect(createQr).not.toHaveBeenCalled();
  });

  it.each([
    ["a USD invoice", () => { (invoice as Record<string, unknown>).currency = "USD"; }],
    ["a non-paid plan", () => { snapshotPaid = false; }],
    ["the switch off", () => { (profile as Record<string, unknown>).razorpayDynamicQr = false; }],
    ["missing keys", () => { (profile as Record<string, unknown>).razorpayKeySecret = null; }],
    ["a paid invoice", () => { (invoice as Record<string, unknown>).status = "PAID"; }],
    ["a void invoice", () => { (invoice as Record<string, unknown>).status = "VOID"; }],
    ["nothing left to pay", () => { (invoice as Record<string, unknown>).payments = [{ amount: dec(17280), reversedAt: null }]; }],
    ["another workspace's invoice", () => { (invoice as Record<string, unknown>).workspaceId = "ws2"; }],
  ])("returns null and calls Razorpay zero times for %s", async (_n, arrange) => {
    arrange();
    expect(await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" })).toBeNull();
    expect(createQr).not.toHaveBeenCalled();
  });

  it("asks for the balance after a part payment and replaces the stale full-amount QR", async () => {
    await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" });
    (invoice as Record<string, unknown>).payments = [{ amount: dec(10000), reversedAt: null }];
    createQr.mockResolvedValue(parsed({ id: "qr_balance" }));
    const r = await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" });
    expect(r?.qrId).toBe("qr_balance");
    expect(createQr.mock.calls.at(-1)?.[1].payment_amount).toBe(728000);
    expect(qrs.find((q) => q.razorpayQrId === "qr_new")?.status).toBe("CLOSED");
    expect(closeQr).toHaveBeenCalled();
  });

  it("marks a QR past its close time EXPIRED and creates a new one", async () => {
    await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" });
    qrs[0].closeBy = new Date(Date.now() - 1000);
    createQr.mockResolvedValue(parsed({ id: "qr_fresh" }));
    expect((await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" }))?.qrId).toBe("qr_fresh");
    expect(qrs.find((q) => q.razorpayQrId === "qr_new")?.status).toBe("EXPIRED");
  });

  it("returns null when Razorpay fails", async () => {
    createQr.mockResolvedValue(null);
    expect(await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" })).toBeNull();
    expect(qrs).toHaveLength(0);
  });

  it("does not use a QR Razorpay gave a short life (under 24 hours): it is closed and null is returned", async () => {
    createQr.mockResolvedValue(parsed({ closeBy: new Date(Date.now() + 2 * 3_600_000) }));
    expect(await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" })).toBeNull();
    expect(closeQr).toHaveBeenCalledWith(expect.anything(), "qr_new");
    expect(qrs).toHaveLength(0);
  });

  it("when another process won the unique index, closes the QR it just made and returns the winner's", async () => {
    failNextCreateWithUnique = true;
    const r = await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" });
    expect(r?.qrId).toBe("qr_other");
    expect(closeQr).toHaveBeenCalledWith(expect.anything(), "qr_new");
    expect(qrs.filter((q) => q.status === "ACTIVE")).toHaveLength(1);
  });

  it("never throws, even when the database does", async () => {
    invoice = null;
    await expect(ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" })).resolves.toBeNull();
  });
});

describe("ensureInvoiceQr with Redis on", () => {
  it("takes the lock, creates, and releases it", async () => {
    redisOn = true;
    await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" });
    expect(redis.set).toHaveBeenCalledWith(expect.stringContaining("razorpay-qr"), "1", "PX", expect.any(Number), "NX");
    expect(redis.del).toHaveBeenCalled();
    expect(createQr).toHaveBeenCalledTimes(1);
  });

  it("when another worker holds the lock, waits for its row and creates nothing", async () => {
    redisOn = true; lockFree = false;
    setTimeout(() => qrs.push({ id: "q9", workspaceId: "ws1", invoiceId: "inv1", razorpayQrId: "qr_theirs", amountPaise: 1728000, upiUri: "upi://pay?pa=t@b", imagePath: null, closeBy: new Date(Date.now() + 40 * 86_400_000), status: "ACTIVE", closeReason: null, closedAt: null, lastCheckedAt: null }), 200);
    const r = await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" });
    expect(r?.qrId).toBe("qr_theirs");
    expect(createQr).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
  });
});

describe("closeActiveQrs", () => {
  it("closes active QRs remotely and locally, and is a no-op when there are none", async () => {
    await closeActiveQrs("inv1", "partial payment");
    expect(closeQr).not.toHaveBeenCalled();
    await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" });
    await closeActiveQrs("inv1", "partial payment");
    expect(qrs[0]).toMatchObject({ status: "CLOSED", closeReason: "partial payment" });
    expect(closeQr).toHaveBeenCalledWith(expect.anything(), "qr_new");
  });
});

describe("generation-time QR (the invoice row does not exist yet)", () => {
  const args = () => ({
    workspaceId: "ws1", invoiceId: "pre_1", invoiceNumber: "INV/26-27/002", invoiceDate: new Date("2026-11-29"), dueDate: new Date(Date.now() + 7 * 86_400_000),
    clientName: "Acme", currency: "INR", paidFeatures: true, amountRupees: 17280, gstAmountRupees: 2880, placeOfSupply: "29", supplyOverride: null as string | null,
    profile: baseProfile(),
  });

  it("creates the QR with the pre-generated invoice id in the notes and writes nothing to the database", async () => {
    const pending = await prepareInvoiceQr(args());
    expect(pending).toMatchObject({ razorpayQrId: "qr_new", invoiceId: "pre_1", amountPaise: 1728000, upiUri: "upi://pay?pa=a@b&am=172.80" });
    expect(createQr.mock.calls[0][1].notes).toMatchObject({ invoiceId: "pre_1", invoiceNumber: "INV/26-27/002" });
    expect(qrs).toHaveLength(0);
  });

  it.each([
    ["not INR", (a: ReturnType<typeof args>) => { a.currency = "USD"; }],
    ["no paid features", (a: ReturnType<typeof args>) => { a.paidFeatures = false; }],
    ["switch off", (a: ReturnType<typeof args>) => { a.profile.razorpayDynamicQr = false; }],
    ["no secret", (a: ReturnType<typeof args>) => { (a.profile as Record<string, unknown>).razorpayKeySecret = null; }],
    ["nothing to collect", (a: ReturnType<typeof args>) => { a.amountRupees = 0; }],
  ])("returns null and does not call Razorpay: %s", async (_n, arrange) => {
    const a = args(); arrange(a);
    expect(await prepareInvoiceQr(a)).toBeNull();
    expect(createQr).not.toHaveBeenCalled();
  });

  it("saveInvoiceQr stores the row as ACTIVE for the invoice", async () => {
    const pending = await prepareInvoiceQr(args());
    await saveInvoiceQr(prisma as never, pending!);
    expect(qrs).toHaveLength(1);
    expect(qrs[0]).toMatchObject({ invoiceId: "pre_1", razorpayQrId: "qr_new", status: "ACTIVE" });
  });

  it("discardInvoiceQr closes the orphan at Razorpay and never throws", async () => {
    const pending = await prepareInvoiceQr(args());
    await discardInvoiceQr(pending);
    expect(closeQr).toHaveBeenCalledWith(expect.anything(), "qr_new");
    await expect(discardInvoiceQr(null)).resolves.toBeUndefined();
  });
});

describe("qrSupplyType", () => {
  it("is intrastate for the same state, interstate otherwise, interstate for SEZ, null when unknown", () => {
    expect(qrSupplyType("29", "29", null)).toBe("intrastate");
    expect(qrSupplyType("29", "27", null)).toBe("interstate");
    expect(qrSupplyType("29", "29", "SEZ_WP")).toBe("interstate");
    expect(qrSupplyType(null, "27", null)).toBeNull();
    expect(qrSupplyType("29", null, null)).toBeNull();
  });
});

describe("when Razorpay returns only an image URL (no UPI string)", () => {
  const imageOnly = () => parsed({ upiUri: null, imageUrl: "https://rzp.io/i/img1" });

  it("keeps a private copy of the image and stores its path (generation path)", async () => {
    createQr.mockResolvedValue(imageOnly());
    downloadQrImage.mockResolvedValue("/payment-qr/ws1/rzp-qr_new-ab12.png");
    const pending = await prepareInvoiceQr({
      workspaceId: "ws1", invoiceId: "pre_2", invoiceNumber: "INV/26-27/003", invoiceDate: new Date("2026-11-29"), dueDate: new Date(Date.now() + 7 * 86_400_000),
      clientName: "Acme", currency: "INR", paidFeatures: true, amountRupees: 17280, gstAmountRupees: 2880, placeOfSupply: "29", supplyOverride: null, profile: baseProfile(),
    });
    expect(downloadQrImage).toHaveBeenCalledWith("https://rzp.io/i/img1", "ws1", "qr_new");
    expect(pending).toMatchObject({ upiUri: null, imagePath: "/payment-qr/ws1/rzp-qr_new-ab12.png" });
    await saveInvoiceQr(prisma as never, pending!);
    expect(qrs[0]).toMatchObject({ imagePath: "/payment-qr/ws1/rzp-qr_new-ab12.png", upiUri: null });
  });

  it("does the same when created lazily for an existing invoice", async () => {
    createQr.mockResolvedValue(imageOnly());
    downloadQrImage.mockResolvedValue("/payment-qr/ws1/rzp-qr_new-cd34.png");
    const r = await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" });
    expect(r).toMatchObject({ upiUri: null, imagePath: "/payment-qr/ws1/rzp-qr_new-cd34.png" });
    expect(qrs[0].imagePath).toBe("/payment-qr/ws1/rzp-qr_new-cd34.png");
  });

  it("closes the QR and returns null when the image cannot be kept", async () => {
    createQr.mockResolvedValue(imageOnly());
    downloadQrImage.mockResolvedValue(null);
    expect(await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" })).toBeNull();
    expect(closeQr).toHaveBeenCalledWith(expect.anything(), "qr_new");
    expect(qrs).toHaveLength(0);
  });

  it("closes the QR when it has neither a UPI string nor an image URL", async () => {
    createQr.mockResolvedValue(parsed({ upiUri: null, imageUrl: null }));
    expect(await ensureInvoiceQr({ workspaceId: "ws1", invoiceId: "inv1" })).toBeNull();
    expect(downloadQrImage).not.toHaveBeenCalled();
    expect(closeQr).toHaveBeenCalled();
  });
});
