import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = {
  create: vi.fn(),
  close: vi.fn(),
  fetch: vi.fn(),
  fetchAllPayments: vi.fn(),
};
vi.mock("razorpay", () => ({ default: class { qrCode = sdk; } }));

import { closeQr, createQr, fetchQr, fetchQrPayments } from "@/lib/razorpay-qr/client";
import { buildQrCreateBody } from "@/lib/razorpay-qr/request";

const keys = { keyId: "rzp_test_x", keySecret: "secret" };
const body = buildQrCreateBody({
  amountRupees: 100, invoiceId: "i", invoiceNumber: "INV-1", invoiceDate: new Date(), customerName: "A",
  businessGstin: null, gstAmountRupees: 0, supply: null, now: new Date(), closeByTarget: new Date(Date.now() + 86_400_000),
});

beforeEach(() => { vi.clearAllMocks(); vi.spyOn(console, "error").mockImplementation(() => undefined); vi.spyOn(console, "warn").mockImplementation(() => undefined); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("createQr", () => {
  it("returns the parsed QR", async () => {
    sdk.create.mockResolvedValue({ id: "qr_1", image_url: "https://rzp.io/i/a", status: "active", close_by: 1800000000 });
    expect(await createQr(keys, body)).toMatchObject({ id: "qr_1", imageUrl: "https://rzp.io/i/a" });
    expect(sdk.create).toHaveBeenCalledWith(body);
  });
  it("returns null when the SDK rejects, and never throws", async () => {
    sdk.create.mockRejectedValue(new Error("BAD_REQUEST_ERROR: QR codes not enabled"));
    await expect(createQr(keys, body)).resolves.toBeNull();
  });
  it("returns null on a malformed response", async () => {
    sdk.create.mockResolvedValue({ nope: true });
    expect(await createQr(keys, body)).toBeNull();
  });
  it("returns null without calling Razorpay when keys are empty", async () => {
    expect(await createQr({ keyId: "", keySecret: "" }, body)).toBeNull();
    expect(sdk.create).not.toHaveBeenCalled();
  });
  it("gives up after 8 seconds", async () => {
    vi.useFakeTimers();
    sdk.create.mockReturnValue(new Promise(() => undefined));
    const p = createQr(keys, body);
    await vi.advanceTimersByTimeAsync(8_100);
    await expect(p).resolves.toBeNull();
  });
  it("never logs the secret", async () => {
    sdk.create.mockRejectedValue(new Error("boom secret"));
    const err = vi.spyOn(console, "error");
    await createQr(keys, body);
    expect(JSON.stringify(err.mock.calls)).not.toContain("secret\"");
  });
});

describe("closeQr / fetchQr", () => {
  it("close reports success and failure as a boolean", async () => {
    sdk.close.mockResolvedValue({ id: "qr_1", status: "closed" });
    expect(await closeQr(keys, "qr_1")).toBe(true);
    sdk.close.mockRejectedValue(new Error("x"));
    expect(await closeQr(keys, "qr_1")).toBe(false);
  });
  it("fetch returns status and close reason, or null", async () => {
    sdk.fetch.mockResolvedValue({ id: "qr_1", status: "closed", close_reason: "paid" });
    expect(await fetchQr(keys, "qr_1")).toEqual({ status: "closed", closeReason: "paid" });
    sdk.fetch.mockRejectedValue(new Error("x"));
    expect(await fetchQr(keys, "qr_1")).toBeNull();
  });
});

describe("fetchQrPayments", () => {
  it("maps captured payments and pages through results", async () => {
    const page = (n: number, start: number) => ({ items: Array.from({ length: n }, (_, i) => ({ id: `pay_${start + i}`, amount: 100000, status: "captured", captured: true, created_at: 1800000000 + i })) });
    sdk.fetchAllPayments.mockResolvedValueOnce(page(100, 0)).mockResolvedValueOnce(page(3, 100));
    const out = await fetchQrPayments(keys, "qr_1");
    expect(out).toHaveLength(103);
    expect(out?.[0]).toEqual({ id: "pay_0", amountPaise: 100000, captured: true, status: "captured", createdAt: 1800000000 });
    expect(sdk.fetchAllPayments).toHaveBeenNthCalledWith(2, "qr_1", expect.objectContaining({ count: 100, skip: 100 }));
  });
  it("a payment that was captured and later refunded is not counted as captured", async () => {
    sdk.fetchAllPayments.mockResolvedValueOnce({ items: [{ id: "pay_r", amount: 100, status: "refunded", captured: true, created_at: 1 }] });
    expect((await fetchQrPayments(keys, "qr_1"))?.[0].captured).toBe(false);
  });
  it("treats a failed or authorized-only payment as not captured and a failed call as null", async () => {
    sdk.fetchAllPayments.mockResolvedValueOnce({ items: [{ id: "pay_a", amount: 5, status: "authorized", captured: false, created_at: 1 }] });
    expect((await fetchQrPayments(keys, "qr_1"))?.[0].captured).toBe(false);
    sdk.fetchAllPayments.mockRejectedValue(new Error("x"));
    expect(await fetchQrPayments(keys, "qr_1")).toBeNull();
  });
});
