# Invoice Designs, Stage 4 Implementation Plan: Razorpay Dynamic QR

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (native execution) to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** A fixed-amount, single-use Razorpay UPI QR on Pay-Fast invoices that follows net payable (or the balance), is reconciled into `InvoicePayment` automatically, and degrades quietly to the payment-link QR and UPI QRs when anything goes wrong.

**Architecture:** A new `lib/razorpay-qr/` module (pure request builder, a never-throwing SDK client, a persistence service) stores each QR in a new `InvoiceRazorpayQr` table (several per invoice over time). QRs are created at invoice generation behind a per-workspace switch and drawn by Pay-Fast as a new `RAZORPAY_QR` source. Payments are found by **polling each active QR with the tenant's own keys inside the existing `sync-payments` cron** and recorded through `recordInvoicePayment`. The existing `/api/webhooks/razorpay` is **not** used: it is signed with one platform-wide secret for the platform's own account (subscriptions), so it never sees a tenant's QR events.

**Tech Stack:** `razorpay@2.9.8` (`qrCode.create/fetch/close/fetchAllPayments`), Prisma/PostgreSQL, `lib/redis` (lock only), pdf-lib. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-21-invoice-designs-design.md` ("Razorpay dynamic QR"). Earlier stages: `...-stage-1.md`, `-2.md`, `-3.md`. Differences from the spec are listed under "Decisions that depart from the spec".

## Decisions that depart from the spec

1. **Polling, not a webhook.** The spec says the existing webhook handler gains QR events. That handler verifies one `RAZORPAY_WEBHOOK_SECRET` for the platform's own Razorpay account; tenants use their own keys and their own accounts, so their events never arrive there, and a per-tenant webhook secret does not exist. Polling matches how tenant payment links already reconcile (`app/api/cron/sync-payments`). A per-tenant webhook is deferred (needs a stored secret and a public route per workspace).
2. **A table, not invoice columns.** A partly paid invoice gets a new QR for the balance, so one invoice has several QRs over time. Table `InvoiceRazorpayQr`, at most one `ACTIVE` per invoice.
3. **Per-workspace switch, default off** (`BusinessProfile.razorpayDynamicQr`). Razorpay QR Codes are an on-demand feature per account ("raise a request with Support"), so calling it on every invoice for accounts without it would add a failed API call and 8 seconds of latency each time.
4. **No public "regenerate on demand" page.** `/invoices/public/[token]/...` is a signed-file route, not a page. The PDF prints "valid until", and the payment-link QR remains the fallback that never expires.

## Verified from Razorpay's docs on 2026-11-29 (read before coding; the docs conflict in places)

- `type: "upi_qr"`, `usage: "single_use"` requires `fixed_amount: true`; `payment_amount` is integer paise. `notes`: max 15 pairs, 256 chars each. Fields can't be edited after creation.
- `close_by`: single-use only; the **GST create page** says min 15 minutes, max 2147483647; the **non-GST page** says max 2 hours (overridden). Treat the long expiry as unconfirmed: the canary (Task 7) decides it, and if Razorpay shortens it the QR is not used on the PDF (see Task 2).
- `image_url` is a short link to a PNG. **`image_content` is only returned when the `qr_image_content` feature is enabled on the account, and its format is not documented.** The code accepts it only if it is a string starting `upi://pay`; otherwise it falls back to downloading `image_url` (Task 6).
- Payments for a QR: `GET /v1/payments/qr_codes/:id/payments` (`from`, `to`, `count` ≤ 100, `skip`), items have `id`, `amount` (paise), `status`, `captured`, `vpa`.
- Webhook events `qr_code.created|credited|closed` exist, but their payload is not confirmed; not used here.
- `tax_invoice` (number, date, customer_name, business_gstin, gst_amount, cess_amount, supply_type) applies to `upi_qr` and is optional; absent means the non-GST UPI flow.

## Global Constraints

- Never throws, 8 s timeout, INR only, Pro entitlement only, tenant's own keys, returns `null` on any failure; invoice generation never fails because of a QR (copied from `lib/razorpay-links.ts`).
- Amounts: QR amount = **net payable** (balance due for a partly paid invoice), converted with `Math.round(rupees * 100)`.
- Payments are recorded only through `recordInvoicePayment` (idempotent, serializable); never write `Invoice.status` or `InvoicePayment` directly.
- A paid or void invoice never shows a pay-now QR (`canCollectInIndia` already encodes this).
- Secrets are never logged; Razorpay ids may be.
- One migration, additive only (`prisma/migrations/README.md`); `npm run check:migrations` must pass.
- New UI copy is translated in en-IN, hi, es and ar; `npm run check:locales` passes.
- Classic and Modern output unchanged (baseline test). Mocks of shared modules spread `importOriginal()`.

## Review Focus

1. **Duplicate or concurrent creation** (double click, retry, two workers): at most one ACTIVE QR per invoice; the second caller reuses the first. Test in Task 3.
2. **Same Razorpay payment polled twice, or reported by the cron and recorded manually:** one `InvoicePayment`, idempotency key `rzp-qr:<paymentId>`. Test in Task 5.
3. **Payment arrives for a voided or already-paid invoice:** no new payment row is created; the QR is closed; the case is logged. Test in Task 5.
4. **Partial payment recorded by any route (manual, link):** the active QR is closed so a stale full-amount QR is never shown again; a new one is created for the balance only when next needed. Test in Task 5.
5. **QR whose `close_by` passed or that Razorpay already closed:** marked `EXPIRED`/`CLOSED`, never drawn on a new PDF, never polled again after final reconcile. Test in Task 3 and 5.

---

### Task 1: Schema, migration and workspace switch

**Files:**
- Modify: `prisma/schema.prisma` (new model; `BusinessProfile.razorpayDynamicQr Boolean @default(false)`; relation on `Invoice`)
- Create: `prisma/migrations/20261129120000_razorpay_dynamic_qr/migration.sql`
- Modify: `lib/settings/schemas.ts` (`paymentsSchema`: `razorpayDynamicQr: z.boolean().optional()`), `lib/settings/apply.ts`, `app/api/settings/route.ts` (return it), the Payment gateways section component under `app/(dashboard)/settings/_components/sections/`, and `messages/{en-IN,hi,es,ar}.json`
- Test: `tests/invoice/razorpay-qr-settings.test.ts`

**Interfaces:**
- Produces: model `InvoiceRazorpayQr { id, workspaceId, invoiceId, razorpayQrId @unique, amountPaise Int, upiUri String?, imagePath String?, closeBy DateTime, status String (ACTIVE | PAID | CLOSED | EXPIRED), closeReason String?, lastCheckedAt DateTime?, createdAt, closedAt DateTime? }` with `@@index([invoiceId, status])`, `@@index([status, closeBy])`, and a **partial unique index** `("invoiceId") WHERE status = 'ACTIVE'` (raw SQL in the migration; Prisma cannot express it, so add a comment in `schema.prisma` pointing to it).

- [ ] **Step 1: Failing test:** `razorpay-qr-settings.test.ts`: payments settings accept `razorpayDynamicQr: true`, reject a string, and the value round-trips through `applySection` (mirror `upi-settings.test.ts`).
- [ ] **Step 2:** Run it; expect FAIL.
- [ ] **Step 3:** Schema, SQL migration (table, indexes, the partial unique index, FK to `Invoice` and `Workspace` with `ON DELETE CASCADE`), schema field, apply/GET wiring, and a switch in the gateways section labelled "Razorpay dynamic QR" with a hint that QR Codes must be enabled on the Razorpay account (shown only when a Razorpay key is saved).
- [ ] **Step 4:** `npx prisma generate`, the test, `npm run check:migrations`, `npm run check:locales`: all pass.
- [ ] **Step 5: Commit.**

### Task 2: Pure request builder and response parsing

**Files:** Create `lib/razorpay-qr/request.ts`; Test `tests/invoice/razorpay-qr-request.unit.test.ts`

**Interfaces:**
- Produces:
  - `buildQrCreateBody(input: { amountRupees: number; invoiceId: string; invoiceNumber: string; invoiceDate: Date; customerName: string; businessGstin: string | null; gstAmountRupees: number; supply: "intrastate" | "interstate" | null; now: Date; closeByTarget: Date }): RazorpayQrBody` returns `{ type:"upi_qr", usage:"single_use", fixed_amount:true, payment_amount, name, description, close_by, notes:{invoiceId,invoiceNumber}, tax_invoice? }`.
  - `parseQrResponse(raw: unknown): { id: string; imageUrl: string | null; upiUri: string | null; closeBy: Date | null; status: "active" | "closed" } | null`.
  - `export type ParsedQr = NonNullable<ReturnType<typeof parseQrResponse>>` (used by Task 3).
  - `closeByFor(dueDate: Date, now: Date): Date` returns the due date plus 30 days, never below `now + 20 minutes`.

- [ ] **Step 1: Failing tests:** paise rounding (`1234.565` → `123457`); `tax_invoice` present only when `businessGstin` and `supply` are known, `gst_amount` in paise, omitted otherwise (non-GST flow); notes within 15 pairs/256 chars; `closeByFor` floor and 30-day rule; `parseQrResponse` accepts `image_content` only when it starts `upi://pay`, returns `null` for a missing id, and maps `close_by` seconds to a `Date`.
- [ ] **Step 2:** Run; FAIL. **Step 3:** implement as pure functions (no SDK import). **Step 4:** PASS. **Step 5: Commit.**

### Task 3: SDK client and idempotent persistence service

**Files:** Create `lib/razorpay-qr/client.ts`, `lib/razorpay-qr/service.ts`; Tests `tests/invoice/razorpay-qr-client.test.ts`, `tests/invoice/razorpay-qr-service.test.ts` (Prisma and the SDK mocked, Redis mocked as in `preview-cache.test.ts`)

**Interfaces:**
- `client.ts`: `createQr(keys: {keyId: string; keySecret: string}, body: RazorpayQrBody): Promise<ParsedQr | null>`; `closeQr(keys, qrId): Promise<boolean>`; `fetchQr(keys, qrId): Promise<{ status: "active"|"closed"; closeReason: string | null } | null>`; `fetchQrPayments(keys, qrId, sinceUnix?: number): Promise<Array<{ id: string; amountPaise: number; captured: boolean; status: string; createdAt: number }> | null>`. All never throw, 8 s race, log a short message without secrets.
- `service.ts`: `ensureInvoiceQr(args: { workspaceId: string; invoiceId: string }): Promise<{ qrId: string; upiUri: string | null; imagePath: string | null; closeBy: Date } | null>` (loads the invoice and profile, guards INR, Pro entitlement via `hasFullPaidFeatures`, `razorpayDynamicQr`, decrypted keys, amount = net payable minus recorded payments; reuses an unexpired ACTIVE row; otherwise creates one under a Redis lock `redisKey(config,'lock','razorpay-qr',invoiceId)` plus the partial unique index as the backstop). `closeActiveQrs(invoiceId: string, reason: string): Promise<void>` (best effort, never throws).

- [ ] **Step 1: Failing tests:** client returns `null` on SDK rejection, on 8 s timeout, and when keys are empty; service: two concurrent `ensureInvoiceQr` calls create exactly one SDK call and one row; a USD invoice, non-Pro workspace, switch off, missing keys, or fully paid invoice returns `null` and makes no SDK call; an ACTIVE row past `closeBy` is marked `EXPIRED` and a new one is created; a unique-index violation is treated as "someone else created it" and the existing row returned.
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS. **Step 5: Commit.**

### Task 4: Generation wiring and the Pay-Fast panel

**Files:**
- Modify: `lib/invoice/finalize-draft.ts` and `app/api/generate/route.ts` (after the payment link is created, call `ensureInvoiceQr`; failure is ignored), `lib/invoice/build-invoice-view-model.ts` (`InvoiceQrSource` gains `{ kind: "RAZORPAY_QR"; uri: string | null; imagePath: string | null; label: string; validUntil: Date }`, listed first), `lib/invoice/pdf-params.ts` (`toPdfPaymentQrs` and `PDFParams.razorpayQr?`), `lib/invoice-templates/shared/qr-panel.ts`, `lib/invoice-templates/pay-fast-template.ts`
- Test: extend `tests/invoice/payment-qr-render.test.ts` and `tests/invoice/pdf-params.unit.test.ts`

**Interfaces:**
- Consumes: `ensureInvoiceQr` (Task 3). Produces: `PDFParams.razorpayQr?: { uri: string | null; imagePath: string | null; validUntil: Date }`; Pay-Fast draws it as the primary QR with the caption "Valid until DD MMM YYYY · exact amount ₹X", and the payment-link QR moves to "More ways to pay" instead of being dropped.

- [ ] **Step 1: Failing tests:** with `razorpayQr` set, the Pay-Fast PDF decodes (OpenCV helper) to the `upi://pay` string and prints the valid-until text; without it the output equals today's; a PAID invoice shows no Razorpay QR; Classic and Modern baseline unchanged; `designUsesPaymentQrs` keeps the other designs untouched.
- [ ] **Step 2:** FAIL. **Step 3:** implement (`prepareQr` handles a UPI string vector; an `imagePath` goes through `loadPrivateImage`). **Step 4:** PASS, plus `npx vitest run tests/invoice/all-designs-render.test.ts`. **Step 5: Commit.**

### Task 5: Reconciliation in `sync-payments`, partial payments and voids

**Files:** Create `lib/razorpay-qr/reconcile.ts`; Modify `app/api/cron/sync-payments/route.ts`, `lib/invoices/payments.ts` (post-commit `closeActiveQrs` after a partial payment), `lib/invoices/void.ts` (post-commit `closeActiveQrs`); Tests `tests/invoice/razorpay-qr-reconcile.test.ts`

**Interfaces:**
- Produces: `reconcileInvoiceQrs(args: { workspaceId: string; invoiceId: string; keys }): Promise<{ recorded: number; closed: number }>`. For each ACTIVE row: `fetchQrPayments`, then for each `captured` payment call `recordInvoicePayment({ method: "UPI", reference: payment.id, amount: paise/100, receivedAt, idempotencyKey: "rzp-qr:" + payment.id, userId: <system user id used by the cron> })`; then `fetchQr` to sync `status`/`closeReason` (`paid` → `PAID`, other closed → `CLOSED`); mark `EXPIRED` when `closeBy` passed.
- The cron selects invoices that have an ACTIVE QR row **or** a link, and skips the legacy `markInvoicePaid` for an invoice whose QR already recorded the payment (check `InvoicePayment` first).

- [ ] **Step 1: Failing tests:** one captured payment → exactly one `InvoicePayment` (UPI, reference = payment id); running twice records once; a non-captured payment records nothing; a payment on a **void** invoice records nothing, closes the QR and logs; a payment on a fully **paid** invoice records nothing; a recorded **partial** payment closes the ACTIVE QR; a QR whose `closeBy` passed becomes `EXPIRED`; one invoice's API failure does not stop the others (`results.failed` counted).
- [ ] **Step 2:** FAIL. **Step 3:** implement. **Step 4:** PASS, plus existing `tests/invoice` payment tests. **Step 5: Commit.**

### Task 6: Fallback when `image_content` is absent

**Files:** Create `lib/razorpay-qr/image.ts`; Modify `lib/razorpay-qr/service.ts`; Test `tests/invoice/razorpay-qr-image.test.ts`

**Interfaces:** `downloadQrImage(url: string, workspaceId: string): Promise<string | null>` returns a private `imagePath` or `null`. Only `https` hosts `rzp.io` and `*.razorpay.com` (exact suffix match, no redirects to other hosts), 8 s, content-type `image/png|jpeg`, ≤ 1 MB, re-encoded with `sharp` and stored with the same private-storage helper as payment QR images (workspace-namespaced).

- [ ] **Step 1: Failing tests:** host allowlist (reject `http://`, `evilrzp.io`, `rzp.io.evil.com`, a redirect to another host); size and type limits; success returns a path under the workspace namespace.
- [ ] **Step 2:** FAIL. **Step 3:** implement; the service stores `imagePath` only when `upiUri` is null. **Step 4:** PASS. **Step 5: Commit.**

### Task 7: Live canary, docs and rollout notes

**Files:** Create `scripts/razorpay-qr-canary.ts`; Modify `docs/erp-invoice-designs-migration-runbook.md` (new migration, enabling QR Codes and `qr_image_content` with Razorpay Support), `content/docs/payment-gateways.md` (setting, requirement, fallback behaviour), `content/docs/invoice-designs.md` (QR priority now starts with the Razorpay QR)

**Interfaces:** `npx tsx scripts/razorpay-qr-canary.ts <workspaceId>` creates a 1-rupee single-use QR with that workspace's own saved keys, prints **only** the response *shape* (field names, whether `image_content` is a `upi://pay` string, the accepted `close_by` range found by trying 2 hours then 30 days), closes the QR, never prints keys or the UPI string. It refuses to run against `NODE_ENV=production` unless `--yes` is passed.

- [ ] **Step 1:** Write the script and its docs. **Step 2:** `tests/invoice/razorpay-qr-canary.unit.test.ts` asserts the output redacts keys and never prints the URI (SDK mocked). **Step 3: Commit.**

### Task 8: Verification and PR

- [ ] `npm run ci:fast`; `npm run build`; Classic/Modern baseline green; decode the Razorpay-QR Pay-Fast render; look at the rendered page; push; draft PR with a "Decisions that depart from the spec" section; watch CI; fix failures.
- [ ] Final message lists: what was verified only with mocks, the migration to apply on the VPS before deploy (reuse the runbook), and the open questions below.

## Open questions for the user (answers change Tasks 6 and 7)

1. Is **QR Codes** enabled on your Razorpay account, and is `qr_image_content` enabled? Without the second, Task 6's image fallback is what produces the PDF QR.
2. Do you want a **per-tenant webhook** later (needs a stored webhook secret per workspace)? This plan polls every 15 minutes instead, like payment links.
3. Can I use a Razorpay **test-mode key** for the Task 7 canary? Test-mode QRs can only be scanned in live mode, so I can verify creation and the response shape but not a real payment.
