-- Razorpay dynamic (fixed-amount, single-use) UPI QR per invoice, plus the per-workspace switch (off by default).
ALTER TABLE "BusinessProfile" ADD COLUMN "razorpayDynamicQr" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "InvoiceRazorpayQr" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "razorpayQrId" TEXT NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "upiUri" TEXT,
    "imagePath" TEXT,
    "closeBy" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "closeReason" TEXT,
    "lastCheckedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "InvoiceRazorpayQr_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InvoiceRazorpayQr_razorpayQrId_key" ON "InvoiceRazorpayQr"("razorpayQrId");
CREATE INDEX "InvoiceRazorpayQr_invoiceId_status_idx" ON "InvoiceRazorpayQr"("invoiceId", "status");
CREATE INDEX "InvoiceRazorpayQr_status_closeBy_idx" ON "InvoiceRazorpayQr"("status", "closeBy");
CREATE INDEX "InvoiceRazorpayQr_workspaceId_idx" ON "InvoiceRazorpayQr"("workspaceId");

-- At most one ACTIVE QR per invoice (Prisma cannot declare a partial unique index).
CREATE UNIQUE INDEX "InvoiceRazorpayQr_one_active_per_invoice" ON "InvoiceRazorpayQr"("invoiceId") WHERE "status" = 'ACTIVE';

ALTER TABLE "InvoiceRazorpayQr" ADD CONSTRAINT "InvoiceRazorpayQr_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InvoiceRazorpayQr" ADD CONSTRAINT "InvoiceRazorpayQr_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;
