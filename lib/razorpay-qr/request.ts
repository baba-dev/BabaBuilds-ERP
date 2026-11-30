/**
 * Pure helpers for Razorpay's QR Codes API: the create body for a fixed-amount, single-use UPI QR and a defensive parser for
 * the response. No SDK, no I/O, so everything here is testable directly.
 */

export type RazorpayTaxInvoice = {
  number: string;
  date: number;
  customer_name: string;
  business_gstin: string;
  gst_amount: number;
  supply_type: "interstate" | "intrastate";
};

export type RazorpayQrBody = {
  type: "upi_qr";
  usage: "single_use";
  fixed_amount: true;
  payment_amount: number;
  name: string;
  description: string;
  close_by: number;
  notes: Record<string, string>;
  tax_invoice?: RazorpayTaxInvoice;
};

export type QrCreateInput = {
  amountRupees: number;
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: Date;
  customerName: string;
  businessGstin: string | null;
  gstAmountRupees: number;
  supply: "intrastate" | "interstate" | null;
  now: Date;
  closeByTarget: Date;
};

const MAX_NOTE = 256;
const MAX_NAME = 100;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

/** Rupees to integer paise, rounding half up without binary float drift (1234.565 is 123456.49999999999 in IEEE). */
export const toPaise = (rupees: number): number => Math.round(Number((rupees * 100).toFixed(6)));

export function buildQrCreateBody(input: QrCreateInput): RazorpayQrBody {
  const number = clip(input.invoiceNumber, MAX_NOTE);
  const body: RazorpayQrBody = {
    type: "upi_qr",
    usage: "single_use",
    fixed_amount: true,
    payment_amount: toPaise(input.amountRupees),
    name: clip(`Invoice ${input.invoiceNumber}`, MAX_NAME),
    description: clip(`Payment for invoice ${input.invoiceNumber}`, MAX_NOTE),
    close_by: Math.floor(input.closeByTarget.getTime() / 1000),
    notes: { invoiceId: clip(input.invoiceId, MAX_NOTE), invoiceNumber: number },
  };
  if (input.businessGstin && input.supply) {
    body.tax_invoice = {
      number,
      date: Math.floor(input.invoiceDate.getTime() / 1000),
      customer_name: clip(input.customerName, MAX_NOTE),
      business_gstin: input.businessGstin,
      gst_amount: toPaise(input.gstAmountRupees),
      supply_type: input.supply,
    };
  }
  return body;
}

const DAY_MS = 86_400_000;

/** When to close the QR: the due date plus 30 days, never sooner than 20 minutes from now (Razorpay's minimum is 15). */
export function closeByFor(dueDate: Date, now: Date): Date {
  return new Date(Math.max(dueDate.getTime() + 30 * DAY_MS, now.getTime() + 20 * 60 * 1000));
}

export function parseQrResponse(raw: unknown): { id: string; imageUrl: string | null; upiUri: string | null; closeBy: Date | null; status: "active" | "closed" } | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id.length === 0) return null;
  return {
    id: r.id,
    imageUrl: typeof r.image_url === "string" && r.image_url ? r.image_url : null,
    // image_content is only returned on accounts with the qr_image_content feature, and its format is not documented.
    upiUri: typeof r.image_content === "string" && r.image_content.startsWith("upi://pay") ? r.image_content : null,
    closeBy: typeof r.close_by === "number" && Number.isFinite(r.close_by) ? new Date(r.close_by * 1000) : null,
    status: r.status === "closed" ? "closed" : "active",
  };
}

export type ParsedQr = NonNullable<ReturnType<typeof parseQrResponse>>;
