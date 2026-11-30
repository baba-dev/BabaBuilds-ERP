import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), reconcileAll: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { invoice: { findMany: mocks.findMany } } }));
vi.mock("@/lib/security/cron-auth", () => ({ isCronAuthorized: (r: Request) => r.headers.get("authorization") === "Bearer ok", unauthorizedCronResponse: () => new Response("no", { status: 401 }) }));
vi.mock("@/lib/razorpay-qr/reconcile", () => ({ reconcileAllActiveQrs: mocks.reconcileAll }));
vi.mock("razorpay", () => ({ default: class {} }));
vi.mock("stripe", () => ({ default: class {} }));

import { GET } from "@/app/api/cron/sync-payments/route";

const call = (auth = "Bearer ok") => GET(new Request("http://x/api/cron/sync-payments", { headers: { authorization: auth } }));

beforeEach(() => { vi.clearAllMocks(); mocks.findMany.mockResolvedValue([]); mocks.reconcileAll.mockResolvedValue({ invoices: 2, recorded: 1, closed: 1, unrecorded: 0, failed: 0 }); vi.spyOn(console, "error").mockImplementation(() => undefined); });

describe("GET /api/cron/sync-payments, Razorpay QR step", () => {
  it("is not run for an unauthorised caller", async () => {
    expect((await call("Bearer nope")).status).toBe(401);
    expect(mocks.reconcileAll).not.toHaveBeenCalled();
  });

  it("polls active QR codes and reports what it did", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, qr: { invoices: 2, recorded: 1, closed: 1 } });
    expect(mocks.reconcileAll).toHaveBeenCalledTimes(1);
  });

  it("a failing QR step never breaks the payment-link sync", async () => {
    mocks.reconcileAll.mockRejectedValue(new Error("db down"));
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, qr: { error: true } });
  });
});
