import { afterEach, expect, it, vi } from "vitest";
import { CountryCode, Products } from "plaid/legacy";
import { getPlaidClient } from "@/lib/reconciliation/plaid-client";

afterEach(() => { vi.unstubAllEnvs(); });

it("keeps Plaid disabled without both credentials", () => {
  vi.stubEnv("PLAID_CLIENT_ID", "test-client");
  vi.stubEnv("PLAID_SECRET", "");
  expect(getPlaidClient()).toBeNull();
});

it.each([["unset", "sandbox"], ["production", "production"]])(
  "uses the expected Plaid endpoint and response shape for %s",
  async (env, host) => {
    vi.stubEnv("PLAID_CLIENT_ID", "test-client");
    vi.stubEnv("PLAID_SECRET", "test-secret");
    vi.stubEnv("PLAID_ENV", env);
    const client = getPlaidClient();
    if (!client) throw new Error("Expected a configured client");
    const adapter = vi.fn(async () => ({
      data: { link_token: "link-test" }, status: 200, statusText: "OK", headers: {}, config: {},
    }));
    const response = await client.linkTokenCreate({
      client_name: "ERP",
      user: { client_user_id: "workspace-1" },
      products: [Products.Transactions],
      country_codes: [CountryCode.Us, CountryCode.Ca],
      language: "en",
    }, { adapter });
    expect(adapter).toHaveBeenCalledWith(expect.objectContaining({
      url: `https://${host}.plaid.com/link/token/create`,
      headers: expect.objectContaining({ "PLAID-CLIENT-ID": "test-client", "PLAID-SECRET": "test-secret" }),
    }));
    expect(response.data.link_token).toBe("link-test");
  },
);
