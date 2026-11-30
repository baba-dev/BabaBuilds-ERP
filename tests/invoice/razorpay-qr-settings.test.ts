import { describe, expect, it } from "vitest";
import { paymentsSchema } from "@/lib/settings/schemas";
import { buildSectionUpdate } from "@/lib/settings/apply";

describe("payments settings: Razorpay dynamic QR switch", () => {
  it("accepts a boolean and rejects anything else", () => {
    expect(paymentsSchema.parse({ razorpayDynamicQr: true }).razorpayDynamicQr).toBe(true);
    expect(paymentsSchema.parse({ razorpayDynamicQr: false }).razorpayDynamicQr).toBe(false);
    expect(paymentsSchema.safeParse({ razorpayDynamicQr: "yes" }).success).toBe(false);
  });

  it("leaves the column alone when the field is not sent", () => {
    expect(paymentsSchema.parse({}).razorpayDynamicQr).toBeUndefined();
    expect(buildSectionUpdate("payments", {}, null)).not.toHaveProperty("razorpayDynamicQr");
  });

  it("writes the column when sent, including false", () => {
    expect(buildSectionUpdate("payments", { razorpayDynamicQr: true }, null)).toMatchObject({ razorpayDynamicQr: true });
    expect(buildSectionUpdate("payments", { razorpayDynamicQr: false }, null)).toMatchObject({ razorpayDynamicQr: false });
  });
});
