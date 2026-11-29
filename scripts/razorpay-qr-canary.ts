/**
 * Checks a workspace's own Razorpay account for dynamic QR support, without printing any secret.
 *
 *   npx tsx --conditions react-server scripts/razorpay-qr-canary.ts <workspaceId> [--yes]
 *
 * Creates a 1 rupee single-use QR with the workspace's saved Razorpay keys, reports the response shape (field names, whether the
 * UPI string is returned, the image host, how long close_by is accepted), and closes it. Test-mode keys work, but a test QR can
 * only be scanned in live mode, so this proves creation, not a payment. Refuses to run with NODE_ENV=production unless --yes.
 */
import Razorpay from "razorpay";
import { createPrismaClient } from "../lib/prisma-client";
import { decrypt } from "../lib/encryption";
import { runQrCanary, type CanarySdk } from "../lib/razorpay-qr/canary";

async function main() {
  const workspaceId = process.argv[2]?.trim();
  if (!workspaceId) {
    console.error("Usage: npx tsx --conditions react-server scripts/razorpay-qr-canary.ts <workspaceId> [--yes]");
    process.exit(1);
  }
  if (process.env.NODE_ENV === "production" && !process.argv.includes("--yes")) {
    console.error("Refusing to run with NODE_ENV=production without --yes.");
    process.exit(1);
  }
  const prisma = createPrismaClient();
  try {
    const profile = await prisma.businessProfile.findUnique({ where: { workspaceId }, select: { razorpayKeyId: true, razorpayKeySecret: true } });
    if (!profile?.razorpayKeyId || !profile.razorpayKeySecret) {
      console.error("This workspace has no saved Razorpay key id and secret.");
      process.exit(1);
    }
    let secret = profile.razorpayKeySecret;
    try { secret = decrypt(profile.razorpayKeySecret); } catch { /* legacy rows may hold the plaintext secret */ }
    const keys = { keyId: profile.razorpayKeyId, keySecret: secret };
    const sdk = new Razorpay({ key_id: keys.keyId, key_secret: keys.keySecret }).qrCode as unknown as CanarySdk;
    for (const line of await runQrCanary({ keys, sdk })) console.log(line);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("Canary failed:", err instanceof Error ? err.message.slice(0, 200) : "error");
  process.exit(1);
});
