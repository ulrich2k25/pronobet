import { NextRequest, NextResponse, after } from "next/server";
import { z } from "zod";

import { getDb } from "@/lib/db";
import { verifySasPayWebhook } from "@/lib/saspayWebhook";
import { getSasPayCheckoutStatus } from "@/lib/saspayStatus";
import { confirmSasPayPayment } from "@/lib/confirmSasPayPayment";
import { PREMIUM_PRICE_XAF } from "@/lib/saspay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const webhookSchema = z.object({
  event: z.string().min(1).max(100),
  data: z
    .object({
      id: z.string().optional(),
      reference: z.string().optional(),
      status: z.string().optional(),
      amount: z.union([z.string(), z.number()]).optional(),
      currency: z.string().optional(),
    })
    .passthrough(),
});

function respond(data: object, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

async function updateEvent(
  transactionId: string,
  status: "pending" | "processed" | "failed",
  errorMessage: string | null = null,
) {
  try {
    const sql = getDb();
    await sql`
      UPDATE public.saspay_webhook_events
      SET processing_status = ${status},
          last_error = ${errorMessage},
          processed_at = ${status === "processed" ? new Date().toISOString() : null}
      WHERE event_type = 'transaction.success'
        AND provider_transaction_id = ${transactionId}
    `;
  } catch (error) {
    console.error(
      "Webhook event update failed:",
      error instanceof Error ? error.message : error,
    );
  }
}

async function processSuccessfulTransaction(transactionId: string) {
  const sql = getDb();

  // 1. Transaction déjà confirmée ?
  let existing: Array<Record<string, unknown>>;

  try {
    existing = (await sql`
      SELECT id FROM public.payments
      WHERE provider = 'saspay'
        AND provider_transaction_id = ${transactionId}
        AND status = 'successful'
      LIMIT 1
    `) as Array<Record<string, unknown>>;
  } catch {
    throw new Error("EXISTING_PAYMENT_LOOKUP_FAILED");
  }

  if (existing[0]) {
    await updateEvent(transactionId, "processed");
    return;
  }

  // 2. Sessions locales en attente.
  let payments: Array<{
    external_reference: string;
    checkout_session_id: string | null;
  }>;

  try {
    payments = (await sql`
      SELECT external_reference, checkout_session_id
      FROM public.payments
      WHERE provider = 'saspay'
        AND status = 'pending'
        AND amount_xaf = ${PREMIUM_PRICE_XAF}
        AND currency = 'XAF'
        AND checkout_session_id IS NOT NULL
      ORDER BY created_at DESC
      LIMIT 15
    `) as typeof payments;
  } catch {
    throw new Error("PENDING_PAYMENTS_LOOKUP_FAILED");
  }

  // 3. Vérifier directement auprès de SasPay.
  const checked = await Promise.allSettled(
    payments.map(async (payment) => {
      if (!payment.checkout_session_id) {
        return null;
      }

      const status = await getSasPayCheckoutStatus(payment.checkout_session_id);

      if (
        status.id !== payment.checkout_session_id ||
        status.transaction_id !== transactionId ||
        status.status !== "PAID" ||
        status.transaction_status !== "SUCCESS"
      ) {
        return null;
      }

      return payment.external_reference;
    }),
  );

  const matchingReference = checked.find(
    (result): result is PromiseFulfilledResult<string> =>
      result.status === "fulfilled" && typeof result.value === "string",
  );

  // 4. Session non retrouvée : garder l'événement pour la réconciliation.
  if (!matchingReference) {
    await updateEvent(transactionId, "pending", "CHECKOUT_SESSION_NOT_MATCHED");
    return;
  }

  // 5. Vérifications définitives + activation atomique.
  const result = await confirmSasPayPayment(matchingReference.value);

  if (result.state !== "confirmed") {
    await updateEvent(transactionId, "pending", "PAYMENT_NOT_YET_CONFIRMED");
    return;
  }

  // 6. Événement traité.
  await updateEvent(transactionId, "processed");

  console.info("SasPay payment confirmed:", {
    transactionId,
    activatedNow: result.activated,
  });
}

export async function POST(req: NextRequest) {
  // 1. Lire le corps original.
  let rawBody: string;

  try {
    rawBody = await req.text();

    if (rawBody.length > 32768) {
      return respond({ error: "PAYLOAD_TOO_LARGE" }, 413);
    }
  } catch {
    return respond({ error: "INVALID_BODY" }, 400);
  }

  // 2. Vérifier la signature SasPay.
  const signature = req.headers.get("x-webhook-signature");
  const timestamp = req.headers.get("x-webhook-timestamp");
  const eventHeader = req.headers.get("x-webhook-event");

  if (!verifySasPayWebhook(rawBody, signature, timestamp)) {
    return respond({ error: "INVALID_WEBHOOK_SIGNATURE" }, 401);
  }

  // 3. Valider le contenu.
  let body: unknown;

  try {
    body = JSON.parse(rawBody);
  } catch {
    return respond({ error: "INVALID_JSON" }, 400);
  }

  const parsed = webhookSchema.safeParse(body);

  if (!parsed.success) {
    return respond({ error: "INVALID_EVENT" }, 400);
  }

  const { event, data } = parsed.data;

  if (!eventHeader || eventHeader !== event) {
    return respond({ error: "EVENT_HEADER_MISMATCH" }, 400);
  }

  // 4. Vérifier les identifiants de transaction.
  const isTransaction = event.startsWith("transaction.");

  if (isTransaction && !z.string().uuid().safeParse(data.id).success) {
    return respond({ error: "INVALID_TRANSACTION_ID" }, 400);
  }

  const transactionId = isTransaction ? data.id! : null;
  const amount = data.amount === undefined ? null : Number(data.amount);

  if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
    return respond({ error: "INVALID_AMOUNT" }, 400);
  }

  // 5. Enregistrer la notification authentifiée.
  const isSuccessful =
    event === "transaction.success" && data.status === "SUCCESS";

  const processingStatus = isSuccessful ? "pending" : "ignored";

  try {
    const sql = getDb();
    await sql`
      INSERT INTO public.saspay_webhook_events
        (event_type, provider_transaction_id, provider_reference,
         provider_status, amount, currency, processing_status)
      VALUES
        (${event}, ${transactionId}, ${data.reference ?? null},
         ${data.status ?? null}, ${amount}, ${data.currency ?? null},
         ${processingStatus})
    `;
  } catch (error) {
    // Accepter les doublons déjà enregistrés.
    if ((error as { code?: string })?.code !== "23505") {
      console.error(
        "Webhook storage failed:",
        error instanceof Error ? error.message : error,
      );

      return respond({ error: "WEBHOOK_STORAGE_FAILED" }, 503);
    }
  }

  // 6. Traitement après la réponse HTTP.
  if (
    isSuccessful &&
    transactionId &&
    process.env.SASPAY_PAYMENTS_ENABLED === "true"
  ) {
    after(async () => {
      try {
        await processSuccessfulTransaction(transactionId);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "UNKNOWN_PROCESSING_ERROR";

        console.error("SasPay automatic confirmation failed:", message);

        await updateEvent(transactionId, "pending", message);
      }
    });
  }

  // 7. Confirmer la réception à SasPay.
  return respond({ received: true, event });
}