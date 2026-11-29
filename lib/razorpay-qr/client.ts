import "server-only";
import Razorpay from "razorpay";
import { parseQrResponse, type ParsedQr, type RazorpayQrBody } from "@/lib/razorpay-qr/request";

/**
 * Thin, never-throwing wrapper over the Razorpay SDK's QR Codes API, using a TENANT'S own keys. Every function returns null
 * (or false) on any failure, times out after 8 seconds, and never logs a key or secret.
 */
export type QrKeys = { keyId: string; keySecret: string };
export type QrPayment = { id: string; amountPaise: number; captured: boolean; status: string; createdAt: number };

const TIMEOUT_MS = 8_000;
const PAGE = 100;
const MAX_PAGES = 5;

type Sdk = {
  create(body: unknown): Promise<unknown>;
  close(id: string): Promise<unknown>;
  fetch(id: string): Promise<unknown>;
  fetchAllPayments(id: string, params: Record<string, unknown>): Promise<unknown>;
};

const sdkFor = (keys: QrKeys): Sdk => new Razorpay({ key_id: keys.keyId, key_secret: keys.keySecret }).qrCode as unknown as Sdk;

async function guarded<T>(label: string, keys: QrKeys, call: (sdk: Sdk) => Promise<T>): Promise<T | null> {
  if (!keys.keyId || !keys.keySecret) {
    console.warn(`[razorpay-qr] ${label} skipped: key id or secret missing.`);
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${TIMEOUT_MS / 1000}s`)), TIMEOUT_MS); });
    return await Promise.race([call(sdkFor(keys)), timeout]);
  } catch (err) {
    // Razorpay errors carry a description, never the credentials; log only a short message.
    const message = err instanceof Error ? err.message : typeof err === "object" && err && "error" in err ? String((err as { error?: { description?: string } }).error?.description ?? "error") : "error";
    const safe = message.split(keys.keySecret).join("[redacted]").split(keys.keyId).join("[redacted]");
    console.error(`[razorpay-qr] ${label} failed (non-fatal): ${safe.slice(0, 200)}`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function createQr(keys: QrKeys, body: RazorpayQrBody): Promise<ParsedQr | null> {
  const raw = await guarded("create", keys, (sdk) => sdk.create(body));
  return parseQrResponse(raw);
}

export async function closeQr(keys: QrKeys, qrId: string): Promise<boolean> {
  return (await guarded("close", keys, (sdk) => sdk.close(qrId))) !== null;
}

export async function fetchQr(keys: QrKeys, qrId: string): Promise<{ status: "active" | "closed"; closeReason: string | null } | null> {
  const raw = (await guarded("fetch", keys, (sdk) => sdk.fetch(qrId))) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return null;
  return { status: raw.status === "closed" ? "closed" : "active", closeReason: typeof raw.close_reason === "string" ? raw.close_reason : null };
}

export async function fetchQrPayments(keys: QrKeys, qrId: string, sinceUnix?: number): Promise<QrPayment[] | null> {
  const out: QrPayment[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const raw = (await guarded("fetch payments", keys, (sdk) =>
      sdk.fetchAllPayments(qrId, { count: PAGE, skip: page * PAGE, ...(sinceUnix ? { from: sinceUnix } : {}) }),
    )) as { items?: unknown } | null;
    if (!raw || !Array.isArray(raw.items)) return null;
    for (const item of raw.items as Array<Record<string, unknown>>) {
      if (typeof item.id !== "string" || typeof item.amount !== "number") continue;
      const status = typeof item.status === "string" ? item.status : "";
      out.push({ id: item.id, amountPaise: item.amount, captured: item.captured === true || status === "captured", status, createdAt: typeof item.created_at === "number" ? item.created_at : 0 });
    }
    if (raw.items.length < PAGE) break;
  }
  return out;
}
