const SASPAY_API_URL = "https://api.saspay.me/api/v1";

export const PREMIUM_PRICE_XAF = 500;
export const PREMIUM_DURATION_DAYS = 30;

type CreateCheckoutParams = {
  customerEmail: string;
  customerName: string;
  paymentReference: string;
  returnUrl: string;
};

type CheckoutResult = {
  sessionId: string;
  checkoutUrl: string;
};

export function unwrapSasPayResponse(
  payload: unknown,
): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("SASPAY_INVALID_RESPONSE");
  }

  const response = payload as Record<string, unknown>;

  if (response.success === false) {
    throw new Error("SASPAY_REQUEST_REJECTED");
  }

  const result = response.data ?? response;

  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("SASPAY_INVALID_RESPONSE");
  }

  return result as Record<string, unknown>;
}

export async function createSasPayCheckout({
  customerEmail,
  customerName,
  paymentReference,
  returnUrl,
}: CreateCheckoutParams): Promise<CheckoutResult> {
  if (process.env.SASPAY_PAYMENTS_ENABLED !== "true") {
    throw new Error("SASPAY_PAYMENTS_DISABLED");
  }

  const apiKey = process.env.SASPAY_SECRET_KEY;

  if (!apiKey) {
    throw new Error("SASPAY_API_KEY_MISSING");
  }

  const response = await fetch(`${SASPAY_API_URL}/checkout-sessions/`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      amount: PREMIUM_PRICE_XAF.toFixed(2),
      currency: "XAF",
      country: "CM",
      description: "PREDIXFOOT Premium - 30 jours",
      customer_email: customerEmail,
      customer_name: customerName,
      return_url: returnUrl,
      metadata: {
        payment_reference: paymentReference,
      },
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    throw new Error(`SASPAY_CHECKOUT_FAILED_${response.status}`);
  }

  const payload: unknown = await response.json();

  const data = unwrapSasPayResponse(payload);

  if (typeof data.id !== "string" || typeof data.checkout_url !== "string") {
    throw new Error("SASPAY_INVALID_CHECKOUT_RESPONSE");
  }

  let checkoutUrl: URL;

  try {
    checkoutUrl = new URL(data.checkout_url);
  } catch {
    throw new Error("SASPAY_INVALID_CHECKOUT_URL");
  }

  if (
    checkoutUrl.protocol !== "https:" ||
    checkoutUrl.hostname !== "checkout.saspay.me" ||
    checkoutUrl.username ||
    checkoutUrl.password
  ) {
    throw new Error("SASPAY_INVALID_CHECKOUT_URL");
  }

  return {
    sessionId: data.id,
    checkoutUrl: checkoutUrl.toString(),
  };
}

