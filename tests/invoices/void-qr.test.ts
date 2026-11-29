import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ transaction: vi.fn(), closeActiveQrs: vi.fn(async () => undefined) }));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: mocks.transaction } }));
vi.mock("@/lib/razorpay-qr/service", () => ({ closeActiveQrs: mocks.closeActiveQrs }));
vi.mock("@/lib/invoices/payments", () => ({ invalidateInvoiceCaches: vi.fn(async () => undefined) }));
vi.mock("@/lib/invoices/events", () => ({ addInvoiceEvent: vi.fn() }));
vi.mock("@/lib/invoices/stock", () => ({ restoreInvoiceStock: vi.fn() }));
vi.mock("@/lib/tax/audit", () => ({ appendTaxAuditEvent: vi.fn(), newTaxCorrelationId: () => "c" }));

import { voidInvoice } from "@/lib/invoices/void";

const input = { workspaceId: "ws1", userId: "u1", invoiceId: "inv1", reason: "Raised by mistake" };
beforeEach(() => { vi.clearAllMocks(); });

describe("voidInvoice and the Razorpay QR", () => {
  it("closes the invoice's active QR once the void is committed", async () => {
    mocks.transaction.mockResolvedValue({ ok: true, creditNoteNumber: "CN/26-27/001" });
    expect(await voidInvoice(input)).toMatchObject({ ok: true });
    expect(mocks.closeActiveQrs).toHaveBeenCalledWith("inv1", "invoice void");
  });

  it("leaves it alone when the void is refused", async () => {
    mocks.transaction.mockResolvedValue({ ok: false, status: 409, code: "PAYMENTS_EXIST", message: "x" });
    await voidInvoice(input);
    expect(mocks.closeActiveQrs).not.toHaveBeenCalled();
  });

  it("never fails the void when closing the QR fails", async () => {
    mocks.transaction.mockResolvedValue({ ok: true, creditNoteNumber: "CN/26-27/002" });
    mocks.closeActiveQrs.mockRejectedValueOnce(new Error("down"));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await voidInvoice(input)).toMatchObject({ ok: true });
  });
});
