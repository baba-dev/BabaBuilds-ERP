import "server-only";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { buildPrivatePath, ensureDir, sniffAllowedContent } from "@/lib/uploads/private-storage";

/**
 * Fallback for Razorpay accounts that do not return the UPI string (`image_content`): download the QR PNG from the `image_url`
 * Razorpay returns, check it is really an image, re-encode it and keep a private copy for the PDF. Never throws; null means
 * "do not use this QR".
 *
 * The URL comes from a third party, so it is fetched only if it is https on rzp.io or razorpay.com (or an operator-added exact
 * host in RAZORPAY_QR_IMAGE_EXTRA_HOSTS), with no credentials or port, and a redirect is followed only to another such URL.
 */
const TIMEOUT_MS = 8_000;
const MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;
const STORED_SIDE = 800;
const MAX_INPUT_PIXELS = 4000 * 4000;
const TYPES = ["png", "jpeg", "webp"];

const extraHosts = () => (process.env.RAZORPAY_QR_IMAGE_EXTRA_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);

export function isAllowedQrImageUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  return host === "rzp.io" || host === "razorpay.com" || host.endsWith(".razorpay.com") || extraHosts().includes(host);
}

async function readLimited(res: Response): Promise<Buffer | null> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_BYTES) return null;
  const reader = res.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export async function downloadQrImage(imageUrl: string, workspaceId: string, qrId: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let url = imageUrl;
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!isAllowedQrImageUrl(url)) { console.warn("[razorpay-qr] QR image URL is not on an allowed host; not downloading."); return null; }
      res = await fetch(url, { redirect: "manual", signal: controller.signal, headers: { accept: "image/*" } });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) return null;
        url = new URL(location, url).toString();
        res = null;
        continue;
      }
      break;
    }
    if (!res || !res.ok || !(res.headers.get("content-type") ?? "").toLowerCase().startsWith("image/")) return null;

    const buffer = await readLimited(res);
    if (!buffer) return null;
    const detected = sniffAllowedContent(buffer);
    if (!detected || !TYPES.includes(detected)) return null;

    const sharp = (await import("sharp")).default;
    const normalized = await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate().resize({ width: STORED_SIDE, height: STORED_SIDE, fit: "inside", withoutEnlargement: true }).png().toBuffer();

    const safeId = qrId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "qr";
    const name = `rzp-${safeId}-${randomBytes(4).toString("hex")}.png`;
    const abs = buildPrivatePath("payment-qr", [workspaceId, name]);
    await ensureDir(path.dirname(abs));
    await fs.promises.writeFile(abs, normalized, { mode: 0o600 });
    return `/payment-qr/${workspaceId}/${name}`;
  } catch (err) {
    console.warn("[razorpay-qr] could not download the QR image (non-fatal):", err instanceof Error ? err.message.slice(0, 120) : "error");
    return null;
  } finally {
    clearTimeout(timer);
  }
}
