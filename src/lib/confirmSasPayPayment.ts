import { z } from "zod";

import { getDb } from "@/lib/db";

import { getSasPayCheckoutStatus } from "@/lib/saspayStatus";

import { getSasPayCheckoutDetails } from "@/lib/saspayCheckoutDetails";

import { PREMIUM_PRICE_XAF } from "@/lib/saspay";

type ConfirmationResult =
  | {
      state: "pending";
    }
  | {
      state: "not_confirmable";
    }
  | {
      state: "confirmed";
      activated: boolean;
    };

const referenceSchema = z.string().regex(/^pf_[0-9a-f-]{36}$/i);

export async function confirmSasPayPayment(
  paymentReference: string,
): Promise<ConfirmationResult> {
  // 1. Vérifier la référence locale.
  const parsedReference = referenceSchema.safeParse(paymentReference);

  if (!parsedReference.success) {
    throw new Error("INVALID_PAYMENT_REFERENCE");
  }

  const sql = getDb();

  // 2. Récupérer le paiement enregistré.
  const rows = await sql`
    SELECT id, user_id, provider, external_reference, checkout_session_id,
           amount_xaf, currency, status, provider_transaction_id
    FROM public.payments
    WHERE external_reference = ${paymentReference}
      AND provider = 'saspay'
    LIMIT 1
  `;

  const payment = rows[0];

  if (!payment) {
    throw new Error("PAYMENT_NOT_FOUND");
  }

  // 3. Empêcher une nouvelle activation.
  if (payment.status === "successful") {
    return {
      state: "confirmed",
      activated: false,
    };
  }

  if (payment.status !== "pending") {
    return {
      state: "not_confirmable",
    };
  }

  // 4. Vérifier les informations locales.
  if (
    payment.amount_xaf !== PREMIUM_PRICE_XAF ||
    payment.currency !== "XAF" ||
    !payment.checkout_session_id
  ) {
    throw new Error("INVALID_LOCAL_PAYMENT");
  }

  const sessionId = payment.checkout_session_id as string;

  // 5. Interroger directement SasPay.
  const [details, status] = await Promise.all([
    getSasPayCheckoutDetails(sessionId),
    getSasPayCheckoutStatus(sessionId),
  ]);

  // 6. Vérifier que les réponses correspondent.
  if (details.id !== sessionId || status.id !== sessionId) {
    throw new Error("SASPAY_SESSION_MISMATCH");
  }

  // 7. Vérifier la référence du paiement.
  if (details.metadata.payment_reference !== paymentReference) {
    throw new Error("SASPAY_REFERENCE_MISMATCH");
  }

  // 8. Vérifier le montant, la devise et le pays.
  if (
    Number(details.amount) !== PREMIUM_PRICE_XAF ||
    details.currency !== "XAF" ||
    details.country !== "CM"
  ) {
    throw new Error("SASPAY_AMOUNT_MISMATCH");
  }

  // 9. Exiger la confirmation définitive.
  if (
    details.status !== "PAID" ||
    status.status !== "PAID" ||
    status.transaction_status !== "SUCCESS"
  ) {
    return {
      state: "pending",
    };
  }

  // 10. Vérifier l'identifiant de transaction.
  const transactionId = status.transaction_id;

  if (!transactionId || !z.string().uuid().safeParse(transactionId).success) {
    throw new Error("SASPAY_TRANSACTION_ID_MISSING");
  }

  // 11. Confirmer le paiement et activer Premium
  // dans une transaction atomique (fonction SQL Neon).
  let data: Array<{ activated: boolean; period_end: string | null }>;

  try {
    data = (await sql`
      SELECT activated, period_end
      FROM public.confirm_saspay_payment(
        ${paymentReference},
        ${sessionId},
        ${transactionId}
      )
    `) as Array<{ activated: boolean; period_end: string | null }>;
  } catch (error) {
    console.error(
      "Premium activation failed:",
      error instanceof Error ? error.message : error,
    );

    throw new Error("PREMIUM_ACTIVATION_FAILED");
  }

  // 12. Vérifier la réponse.
  if (
    !Array.isArray(data) ||
    data.length !== 1 ||
    typeof data[0]?.activated !== "boolean"
  ) {
    throw new Error("INVALID_ACTIVATION_RESPONSE");
  }

  return {
    state: "confirmed",
    activated: data[0].activated,
  };
}