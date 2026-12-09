import { z } from "zod";

import { PREMIUM_PRICE_XAF, unwrapSasPayResponse } from "@/lib/saspay";

const SASPAY_API_URL = "https://api.saspay.me/api/v1";

const checkoutDetailsSchema = z.object({
  id: z.string().uuid(),
  status: z.string(),
  amount: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
  currency: z.string(),
  country: z.string(),
  metadata: z.object({
    payment_reference: z.string().min(1),
  }),
});

export type SasPayCheckoutDetails = z.infer<typeof checkoutDetailsSchema>;

export async function getSasPayCheckoutDetails(
  sessionId: string,
): Promise<SasPayCheckoutDetails> {
  if (!z.string().uuid().safeParse(sessionId).success) {
    throw new Error("SASPAY_INVALID_SESSION_ID");
  }

  const apiKey = process.env.SASPAY_SECRET_KEY;

  if (!apiKey) {
    throw new Error("SASPAY_API_KEY_MISSING");
  }

  const response = await fetch(
    `${SASPAY_API_URL}/checkout-sessions/${sessionId}/`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!response.ok) {
    throw new Error(`SASPAY_DETAILS_FAILED_${response.status}`);
  }

  const payload: unknown = await response.json();
  const data = unwrapSasPayResponse(payload);

  const parsed = checkoutDetailsSchema.safeParse(data);

  if (!parsed.success) {
    throw new Error("SASPAY_INVALID_DETAILS_RESPONSE");
  }

  const details = parsed.data;

  if (details.id !== sessionId) {
    throw new Error("SASPAY_SESSION_MISMATCH");
  }

  if (
    Number(details.amount) !== PREMIUM_PRICE_XAF ||
    details.currency !== "XAF" ||
    details.country !== "CM"
  ) {
    throw new Error("SASPAY_PAYMENT_AMOUNT_MISMATCH");
  }

  return details;
}
