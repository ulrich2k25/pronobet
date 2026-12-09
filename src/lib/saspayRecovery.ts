import { z } from "zod";

import { PREMIUM_PRICE_XAF, unwrapSasPayResponse } from "@/lib/saspay";

const SASPAY_API_URL = "https://api.saspay.me/api/v1";

const PAGE_SIZE = 100;
const MAX_PAGES = 10;

const checkoutSchema = z.object({
  id: z.string().uuid(),

  checkout_url: z.string().url(),

  amount: z.union([z.string(), z.number()]),

  currency: z.string(),

  country: z.string(),

  status: z.enum(["PENDING", "PAID", "EXPIRED", "CANCELLED"]),

  metadata: z
    .object({
      payment_reference: z.string().optional(),
    })
    .passthrough(),
});

const listSchema = z.object({
  next: z.string().nullable(),

  results: z.array(z.unknown()),
});

export type RecoveredSasPayCheckout = {
  sessionId: string;

  checkoutUrl: string;

  status: "PENDING" | "PAID" | "EXPIRED" | "CANCELLED";
};

function isTrustedCheckoutUrl(value: string) {
  try {
    const url = new URL(value);

    return (
      url.protocol === "https:" &&
      url.hostname === "checkout.saspay.me" &&
      url.port === "" &&
      !url.username &&
      !url.password &&
      url.pathname.length > 1
    );
  } catch {
    return false;
  }
}

export async function recoverSasPayCheckout(
  paymentReference: string,
): Promise<RecoveredSasPayCheckout | null> {
  if (!/^pf_[0-9a-f-]{36}$/i.test(paymentReference)) {
    throw new Error("INVALID_PAYMENT_REFERENCE");
  }

  const apiKey = process.env.SASPAY_SECRET_KEY;

  if (!apiKey) {
    throw new Error("SASPAY_API_KEY_MISSING");
  }

  const matches: RecoveredSasPayCheckout[] = [];

  // Parcourir les sessions SasPay.
  // La documentation prévoit une pagination.

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = new URL(`${SASPAY_API_URL}/checkout-sessions/`);

    url.searchParams.set("page", String(page));

    url.searchParams.set("page_size", String(PAGE_SIZE));

    const response = await fetch(url, {
      method: "GET",

      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },

      cache: "no-store",

      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      throw new Error(`SASPAY_RECOVERY_FAILED_${response.status}`);
    }

    const payload: unknown = await response.json();

    const data = unwrapSasPayResponse(payload);

    const parsed = listSchema.safeParse(data);

    if (!parsed.success) {
      throw new Error("SASPAY_INVALID_RECOVERY_RESPONSE");
    }

    // Chercher la référence PREDIXFOOT.

    for (const item of parsed.data.results) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("SASPAY_INVALID_RECOVERY_ITEM");
      }

      const candidate = item as Record<string, unknown>;

      const metadata = candidate.metadata;

      if (
        !metadata ||
        typeof metadata !== "object" ||
        Array.isArray(metadata)
      ) {
        continue;
      }

      const reference = (metadata as Record<string, unknown>).payment_reference;

      if (reference !== paymentReference) {
        continue;
      }

      // Une session retrouvée doit être validée
      // avant d'être associée au compte.

      const session = checkoutSchema.safeParse(item);

      if (!session.success) {
        throw new Error("SASPAY_INVALID_RECOVERED_SESSION");
      }

      const checkout = session.data;

      if (
        Number(checkout.amount) !== PREMIUM_PRICE_XAF ||
        checkout.currency !== "XAF" ||
        checkout.country !== "CM"
      ) {
        throw new Error("SASPAY_RECOVERY_AMOUNT_MISMATCH");
      }

      if (!isTrustedCheckoutUrl(checkout.checkout_url)) {
        throw new Error("SASPAY_INVALID_RECOVERY_URL");
      }

      matches.push({
        sessionId: checkout.id,
        checkoutUrl: checkout.checkout_url,
        status: checkout.status,
      });
    }

    // Dernière page atteinte.

    if (parsed.data.next === null) {
      if (matches.length > 1) {
        throw new Error("SASPAY_DUPLICATE_CHECKOUT_SESSIONS");
      }

      return matches[0] ?? null;
    }
  }

  // Important :
  // ne jamais conclure qu'une session n'existe pas
  // si toutes les pages n'ont pas été consultées.

  throw new Error("SASPAY_RECOVERY_PAGINATION_LIMIT");
}

