import { z } from "zod";
import { unwrapSasPayResponse } from "@/lib/saspay";

const SASPAY_API_URL = "https://api.saspay.me/api/v1";

const checkoutStatusSchema = z.object({
  id: z.string().uuid(),
  status: z.string(),
  transaction_id: z.string().nullable().optional(),
  transaction_status: z.string().nullable().optional(),
  transaction_reference: z.string().nullable().optional(),
});

export type SasPayCheckoutStatus = z.infer<typeof checkoutStatusSchema>;

export async function getSasPayCheckoutStatus(
  sessionId: string,
): Promise<SasPayCheckoutStatus> {
  if (!z.string().uuid().safeParse(sessionId).success) {
    throw new Error("SASPAY_INVALID_SESSION_ID");
  }

  const apiKey = process.env.SASPAY_SECRET_KEY;

  if (!apiKey) {
    throw new Error("SASPAY_API_KEY_MISSING");
  }

  const response = await fetch(
    `${SASPAY_API_URL}/checkout-sessions/${sessionId}/status/`,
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
    throw new Error(`SASPAY_STATUS_CHECK_FAILED_${response.status}`);
  }

  const payload: unknown = await response.json();
  const data = unwrapSasPayResponse(payload);

  const parsed = checkoutStatusSchema.safeParse(data);

  if (!parsed.success) {
    throw new Error("SASPAY_INVALID_STATUS_RESPONSE");
  }

  if (parsed.data.id !== sessionId) {
    throw new Error("SASPAY_SESSION_MISMATCH");
  }

  return parsed.data;
}
