import { buildQrCreateBody } from "@/lib/razorpay-qr/request";
import { isAllowedQrImageUrl } from "@/lib/razorpay-qr/image";
import type { QrKeys } from "@/lib/razorpay-qr/client";

/**
 * A one-off check against a real Razorpay account (test mode is fine; test QR codes can only be scanned in live mode, so this
 * proves creation and the response shape, not a payment). It creates a 1 rupee single-use QR, reports what Razorpay returned,
 * and closes it. It prints field NAMES, hosts and durations only: never keys, QR ids' UPI string, or its parameters.
 */
export type CanarySdk = { create(body: unknown): Promise<unknown>; close(id: string): Promise<unknown> };

const DAY = 86_400_000;
const redact = (text: string, keys: QrKeys) => text.split(keys.keySecret).join("[redacted]").split(keys.keyId).join("[redacted]");

async function imageHostChain(url: string, fetchFn: typeof fetch): Promise<string[]> {
  const lines: string[] = [];
  let current = url;
  for (let hop = 0; hop < 4; hop += 1) {
    const host = (() => { try { return new URL(current).hostname.toLowerCase(); } catch { return "(unparseable)"; } })();
    const allowed = isAllowedQrImageUrl(current);
    lines.push(allowed ? `image_url host: ${host} (allowed)` : `image_url host: ${host} (NOT allowed: add it to RAZORPAY_QR_IMAGE_EXTRA_HOSTS to use the image fallback)`);
    if (!allowed) break;
    const res = await fetchFn(current, { redirect: "manual", headers: { accept: "image/*" } });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) {
      lines.push(`image_url final: HTTP ${res.status}, content-type ${(res.headers.get("content-type") ?? "none").split(";")[0]}`);
      break;
    }
    current = new URL(location, current).toString();
  }
  return lines;
}

export async function runQrCanary(args: { keys: QrKeys; now?: Date; sdk: CanarySdk; fetchFn?: typeof fetch }): Promise<string[]> {
  const { keys, sdk } = args;
  const now = args.now ?? new Date();
  const fetchFn = args.fetchFn ?? fetch;
  const lines: string[] = [];
  const target = new Date(now.getTime() + 30 * DAY);
  const body = buildQrCreateBody({
    amountRupees: 1, invoiceId: "canary", invoiceNumber: `CANARY-${now.getTime()}`, invoiceDate: now, customerName: "Canary check",
    businessGstin: null, gstAmountRupees: 0, supply: null, now, closeByTarget: target,
  });

  let raw: Record<string, unknown>;
  try {
    raw = (await sdk.create(body)) as Record<string, unknown>;
  } catch (err) {
    const message = err instanceof Error ? err.message : typeof err === "object" && err && "error" in err ? String((err as { error?: { description?: string } }).error?.description ?? "error") : "error";
    lines.push(`create: FAILED (${redact(message, keys).slice(0, 200)})`);
    lines.push("Hint: QR Codes must be enabled on the Razorpay account (ask Razorpay Support), and the key must be for the right mode.");
    return lines;
  }

  const id = typeof raw?.id === "string" ? raw.id : null;
  try {
    lines.push("create: ok");
    lines.push(`fields: ${Object.keys(raw ?? {}).sort().join(", ")}`);
    const content = raw?.image_content;
    lines.push(typeof content === "string" ? (content.startsWith("upi://pay") ? "image_content: present, a upi://pay string" : `image_content: present, NOT a upi://pay string (${content.length} characters)`) : "image_content: absent (the image fallback will be used)");

    const closeBy = typeof raw?.close_by === "number" ? raw.close_by : null;
    if (closeBy === null) lines.push("close_by: not returned");
    else {
      const days = (closeBy * 1000 - now.getTime()) / DAY;
      lines.push(days >= 29 ? "close_by: accepted (30 days)" : `close_by: SHORTENED to about ${Math.max(0, Math.round(days * 10) / 10)} days${days < 1 ? " (not usable on a PDF: the QR is closed and not used)" : ""}`);
    }

    if (typeof raw?.image_url === "string") {
      try { lines.push(...(await imageHostChain(raw.image_url, fetchFn))); } catch (err) { lines.push(`image_url check: failed (${err instanceof Error ? err.message.slice(0, 80) : "error"})`); }
    } else lines.push("image_url: absent");
  } finally {
    if (id) {
      try { await sdk.close(id); lines.push("closed the test QR"); } catch { lines.push("WARNING: could not close the test QR; close it in the Razorpay dashboard"); }
    }
  }
  return lines;
}
