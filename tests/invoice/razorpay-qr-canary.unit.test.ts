import { beforeEach, describe, expect, it, vi } from "vitest";
import { runQrCanary } from "@/lib/razorpay-qr/canary";

const keys = { keyId: "rzp_test_SUPERKEY", keySecret: "SUPERSECRET" };
const now = new Date("2026-11-29T10:00:00.000Z");
const inDays = (d: number) => Math.floor((now.getTime() + d * 86_400_000) / 1000);

const created = (over: Record<string, unknown> = {}) => ({
  id: "qr_canary1", entity: "qr_code", created_at: 1, name: "n", usage: "single_use", type: "upi_qr", fixed_amount: true, payment_amount: 100, status: "active",
  image_url: "https://rzp.io/i/abc", image_content: "upi://pay?pa=shop@vpa&am=1.00", close_by: inDays(30), ...over,
});

const sdk = { create: vi.fn(), close: vi.fn(async () => ({ id: "qr_canary1", status: "closed" })) };
const fetchFn = vi.fn();
const run = () => runQrCanary({ keys, now, sdk, fetchFn: fetchFn as unknown as typeof fetch });

beforeEach(() => {
  sdk.create.mockReset(); sdk.close.mockClear(); fetchFn.mockReset();
  fetchFn.mockResolvedValue(new Response(null, { status: 200, headers: { "content-type": "image/png" } }));
});

describe("runQrCanary", () => {
  it("reports the response shape and closes the test QR", async () => {
    sdk.create.mockResolvedValue(created());
    const text = (await run()).join("\n");
    expect(text).toContain("image_content: present, a upi://pay string");
    expect(text).toContain("close_by: accepted (30 days)");
    expect(text).toContain("image_url host: rzp.io (allowed)");
    expect(text).toMatch(/fields: .*image_url/);
    expect(sdk.close).toHaveBeenCalledWith("qr_canary1");
    expect(text).toContain("closed the test QR");
  });

  it("never prints keys, the UPI string or its parameters", async () => {
    sdk.create.mockResolvedValue(created());
    const text = (await run()).join("\n");
    for (const secret of ["SUPERKEY", "SUPERSECRET", "upi://pay?", "pa=shop", "shop@vpa"]) expect(text).not.toContain(secret);
  });

  it("says plainly when Razorpay shortened close_by to something unusable on a PDF", async () => {
    sdk.create.mockResolvedValue(created({ close_by: Math.floor(now.getTime() / 1000) + 7200 }));
    const text = (await run()).join("\n");
    expect(text).toContain("close_by: SHORTENED");
    expect(text).toContain("not usable on a PDF");
  });

  it("reports an absent image_content and checks the image URL's redirect hosts against the allowlist", async () => {
    sdk.create.mockResolvedValue(created({ image_content: undefined, image_url: "https://rzp.io/i/abc" }));
    fetchFn.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://qr-files.some-cdn.net/x.png" } }));
    const text = (await run()).join("\n");
    expect(text).toContain("image_content: absent");
    expect(text).toContain("qr-files.some-cdn.net (NOT allowed");
    expect(text).toContain("RAZORPAY_QR_IMAGE_EXTRA_HOSTS");
  });

  it("reports a failed create without throwing, with keys redacted", async () => {
    sdk.create.mockRejectedValue(new Error("BAD_REQUEST: QR codes not enabled for rzp_test_SUPERKEY with SUPERSECRET"));
    const lines = await run();
    const text = lines.join("\n");
    expect(text).toContain("create: FAILED");
    expect(text).toContain("QR Codes");
    expect(text).not.toContain("SUPERKEY");
    expect(sdk.close).not.toHaveBeenCalled();
  });

  it("still closes the QR when the image check blows up", async () => {
    sdk.create.mockResolvedValue(created());
    fetchFn.mockRejectedValue(new Error("network"));
    const text = (await run()).join("\n");
    expect(sdk.close).toHaveBeenCalled();
    expect(text).toContain("closed the test QR");
  });
});
