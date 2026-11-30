import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

import { downloadQrImage, isAllowedQrImageUrl } from "@/lib/razorpay-qr/image";

let root: string;
let png: Buffer;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "rzp-qr-img-"));
  process.env.PRIVATE_UPLOADS_DIR = root;
  png = await sharp({ create: { width: 1200, height: 1200, channels: 3, background: "#000" } }).png().toBuffer();
});
afterAll(async () => fs.rm(root, { recursive: true, force: true }));

const fetchMock = vi.fn();
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal("fetch", fetchMock); vi.spyOn(console, "warn").mockImplementation(() => undefined); });

const ok = (body: Buffer, type = "image/png") => new Response(new Uint8Array(body), { status: 200, headers: { "content-type": type, "content-length": String(body.length) } });
const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });

describe("isAllowedQrImageUrl", () => {
  it.each([
    "https://rzp.io/i/abc123",
    "https://razorpay.com/x.png",
    "https://cdn.razorpay.com/qr/x.png",
  ])("accepts %s", (u) => expect(isAllowedQrImageUrl(u)).toBe(true));

  it.each([
    "http://rzp.io/i/abc",
    "https://evilrzp.io/i/abc",
    "https://rzp.io.evil.com/i/abc",
    "https://razorpay.com.evil.com/x.png",
    "https://notrazorpay.com/x.png",
    "https://user:pass@rzp.io/i/abc",
    "https://rzp.io:8443/i/abc",
    "https://127.0.0.1/x.png",
    "ftp://rzp.io/x",
    "not a url",
    "",
  ])("rejects %s", (u) => expect(isAllowedQrImageUrl(u)).toBe(false));

  it("accepts an operator-added host from the environment, and nothing else new", () => {
    process.env.RAZORPAY_QR_IMAGE_EXTRA_HOSTS = "qr-images.example-cdn.com , other.example.org";
    expect(isAllowedQrImageUrl("https://qr-images.example-cdn.com/a.png")).toBe(true);
    expect(isAllowedQrImageUrl("https://sub.qr-images.example-cdn.com/a.png")).toBe(false);
    delete process.env.RAZORPAY_QR_IMAGE_EXTRA_HOSTS;
  });
});

describe("downloadQrImage", () => {
  it("stores a bounded PNG privately under the workspace and returns its path", async () => {
    fetchMock.mockResolvedValueOnce(ok(png));
    const p = await downloadQrImage("https://rzp.io/i/abc123", "ws1", "qr_1");
    expect(p).toMatch(/^\/payment-qr\/ws1\/rzp-qr_1.*\.png$/);
    const stored = await fs.readFile(path.join(root, p!.replace(/^\//, "")));
    const meta = await sharp(stored).metadata();
    expect(meta.format).toBe("png");
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(800);
  });

  it("does not fetch a URL that is not allowed", async () => {
    expect(await downloadQrImage("https://evil.example/x.png", "ws1", "qr_1")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("follows a redirect only to another allowed host, a few hops at most", async () => {
    fetchMock.mockResolvedValueOnce(redirect("https://cdn.razorpay.com/q.png")).mockResolvedValueOnce(ok(png));
    expect(await downloadQrImage("https://rzp.io/i/abc", "ws1", "qr_2")).not.toBeNull();
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(redirect("https://evil.example/q.png"));
    expect(await downloadQrImage("https://rzp.io/i/abc", "ws1", "qr_3")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => redirect("https://rzp.io/i/loop"));
    expect(await downloadQrImage("https://rzp.io/i/abc", "ws1", "qr_4")).toBeNull();
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it("rejects something that is not an image, however it is labelled", async () => {
    fetchMock.mockResolvedValueOnce(ok(Buffer.from("<html>not an image</html>"), "image/png"));
    expect(await downloadQrImage("https://rzp.io/i/a", "ws1", "qr_5")).toBeNull();
    fetchMock.mockResolvedValueOnce(ok(png, "text/html"));
    expect(await downloadQrImage("https://rzp.io/i/a", "ws1", "qr_6")).toBeNull();
  });

  it("rejects a body over 1 MB, declared or not", async () => {
    const big = Buffer.concat([png.subarray(0, 8), Buffer.alloc(1_100_000)]);
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(big), { status: 200, headers: { "content-type": "image/png", "content-length": String(big.length) } }));
    expect(await downloadQrImage("https://rzp.io/i/a", "ws1", "qr_7")).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(big), { status: 200, headers: { "content-type": "image/png" } }));
    expect(await downloadQrImage("https://rzp.io/i/a", "ws1", "qr_8")).toBeNull();
  });

  it("returns null, never throws, on a network error, an error status or a timeout", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ECONNRESET"));
    expect(await downloadQrImage("https://rzp.io/i/a", "ws1", "qr_9")).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response("no", { status: 404 }));
    expect(await downloadQrImage("https://rzp.io/i/a", "ws1", "qr_10")).toBeNull();
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted")))));
    const p = downloadQrImage("https://rzp.io/i/a", "ws1", "qr_11");
    await vi.advanceTimersByTimeAsync(8_100);
    await expect(p).resolves.toBeNull();
    vi.useRealTimers();
  });

  it("keeps a path-unsafe QR id out of the file name", async () => {
    fetchMock.mockResolvedValueOnce(ok(png));
    const p = await downloadQrImage("https://rzp.io/i/a", "ws1", "../../etc/passwd");
    expect(p).not.toContain("..");
    expect(p).toMatch(/^\/payment-qr\/ws1\/[A-Za-z0-9._-]+$/);
  });
});
