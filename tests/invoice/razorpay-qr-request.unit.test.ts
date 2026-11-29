import { describe, expect, it } from "vitest";
import { buildQrCreateBody, closeByFor, parseQrResponse } from "@/lib/razorpay-qr/request";

const now = new Date("2026-11-29T10:00:00.000Z");
const base = {
  amountRupees: 17280,
  invoiceId: "inv_1",
  invoiceNumber: "INV/26-27/001",
  invoiceDate: new Date("2026-11-20T00:00:00.000Z"),
  customerName: "Acme Industries",
  businessGstin: "29ABCDE1234F1Z9",
  gstAmountRupees: 2880,
  supply: "intrastate" as const,
  now,
  closeByTarget: new Date("2026-12-31T00:00:00.000Z"),
};

describe("buildQrCreateBody", () => {
  it("is a fixed-amount single-use UPI QR in paise with the invoice in the notes", () => {
    const b = buildQrCreateBody(base);
    expect(b).toMatchObject({ type: "upi_qr", usage: "single_use", fixed_amount: true, payment_amount: 1728000 });
    expect(b.notes).toEqual({ invoiceId: "inv_1", invoiceNumber: "INV/26-27/001" });
    expect(b.close_by).toBe(Math.floor(base.closeByTarget.getTime() / 1000));
    expect(b.name).toContain("INV/26-27/001");
  });

  it("rounds half a paisa up without float drift", () => {
    expect(buildQrCreateBody({ ...base, amountRupees: 1234.565 }).payment_amount).toBe(123457);
    expect(buildQrCreateBody({ ...base, amountRupees: 0.1 + 0.2 }).payment_amount).toBe(30);
  });

  it("adds the GST block only when the GSTIN and the supply type are known", () => {
    expect(buildQrCreateBody(base).tax_invoice).toEqual({
      number: "INV/26-27/001",
      date: Math.floor(base.invoiceDate.getTime() / 1000),
      customer_name: "Acme Industries",
      business_gstin: "29ABCDE1234F1Z9",
      gst_amount: 288000,
      supply_type: "intrastate",
    });
    expect(buildQrCreateBody({ ...base, businessGstin: null }).tax_invoice).toBeUndefined();
    expect(buildQrCreateBody({ ...base, supply: null }).tax_invoice).toBeUndefined();
  });

  it("keeps notes and names within Razorpay's limits", () => {
    const long = "x".repeat(400);
    const b = buildQrCreateBody({ ...base, invoiceNumber: long, customerName: long });
    expect(Object.keys(b.notes ?? {}).length).toBeLessThanOrEqual(15);
    for (const v of Object.values(b.notes ?? {})) expect(String(v).length).toBeLessThanOrEqual(256);
    expect(b.tax_invoice?.customer_name.length).toBeLessThanOrEqual(256);
  });
});

describe("closeByFor", () => {
  it("is the due date plus 30 days", () => {
    expect(closeByFor(new Date("2026-12-04T00:00:00.000Z"), now).toISOString()).toBe("2027-01-03T00:00:00.000Z");
  });
  it("is never earlier than 20 minutes from now (Razorpay's 15 minute minimum)", () => {
    const old = new Date("2025-01-01T00:00:00.000Z");
    expect(closeByFor(old, now).getTime()).toBe(now.getTime() + 20 * 60 * 1000);
  });
});

describe("parseQrResponse", () => {
  const ok = { id: "qr_1", image_url: "https://rzp.io/i/abc", close_by: 1798675200, status: "active" };
  it("maps the fields", () => {
    expect(parseQrResponse(ok)).toEqual({ id: "qr_1", imageUrl: "https://rzp.io/i/abc", upiUri: null, closeBy: new Date(1798675200 * 1000), status: "active" });
  });
  it("keeps image_content only when it is a upi://pay string", () => {
    expect(parseQrResponse({ ...ok, image_content: "upi://pay?pa=a@b&am=1" })?.upiUri).toBe("upi://pay?pa=a@b&am=1");
    expect(parseQrResponse({ ...ok, image_content: "iVBORw0KGgo=" })?.upiUri).toBeNull();
    expect(parseQrResponse({ ...ok, image_content: 5 })?.upiUri).toBeNull();
  });
  it("returns null for junk and for a missing id", () => {
    expect(parseQrResponse(null)).toBeNull();
    expect(parseQrResponse("x")).toBeNull();
    expect(parseQrResponse({ image_url: "u" })).toBeNull();
    expect(parseQrResponse({ id: "" })).toBeNull();
  });
  it("treats a closed QR and a missing close_by honestly", () => {
    expect(parseQrResponse({ ...ok, status: "closed" })?.status).toBe("closed");
    expect(parseQrResponse({ id: "qr_2" })).toMatchObject({ closeBy: null, status: "active", imageUrl: null });
  });
});
