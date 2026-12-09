import { createHmac, timingSafeEqual } from "node:crypto";

const WEBHOOK_TOLERANCE_SECONDS = 300;

export function verifySasPayWebhook(
  rawBody: string,
  signature: string | null,
  timestamp: string | null,
): boolean {
  const secret = process.env.SASPAY_WEBHOOK_SECRET;

  // Refuser toute notification si le secret est absent.
  if (!secret || !signature || !timestamp) {
    return false;
  }

  // Vérifier le format de l'horodatage.
  if (!/^\d+$/.test(timestamp)) {
    return false;
  }

  const timestampSeconds = Number(timestamp);

  if (!Number.isSafeInteger(timestampSeconds)) {
    return false;
  }

  const now = Math.floor(Date.now() / 1000);

  // Refuser les notifications trop anciennes ou futures.
  if (Math.abs(now - timestampSeconds) > WEBHOOK_TOLERANCE_SECONDS) {
    return false;
  }

  // Vérifier le format de la signature SHA-256.
  if (!/^[a-f0-9]{64}$/.test(signature)) {
    return false;
  }

  // Calculer la signature attendue.
  const expectedSignature = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest();

  const receivedSignature = Buffer.from(signature, "hex");

  // Comparaison sécurisée en temps constant.
  return (
    receivedSignature.length === expectedSignature.length &&
    timingSafeEqual(receivedSignature, expectedSignature)
  );
}
