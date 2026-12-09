import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { z } from "zod";

import { getDb } from "@/lib/db";
import { createSasPayCheckout, PREMIUM_PRICE_XAF } from "@/lib/saspay";
import { getSasPayCheckoutStatus } from "@/lib/saspayStatus";
import { confirmSasPayPayment } from "@/lib/confirmSasPayPayment";
import { recoverSasPayCheckout } from "@/lib/saspayRecovery";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const checkoutSchema = z.object({
  email: z.string().trim().email().max(254),
});

type PendingPayment = {
  id: string;
  external_reference: string;
  checkout_session_id: string | null;
  checkout_url: string | null;
};

function respond(data: object, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function isTrustedCheckoutUrl(value: string): boolean {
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

/**
 * Retrouver une session SasPay lorsque son enregistrement local
 * est incomplet. Cette opération ne crée aucun paiement.
 */
async function recoverIncompleteCheckout(
  userId: string,
  payment: PendingPayment,
): Promise<{ sessionId: string; checkoutUrl: string } | null> {
  const recovered = await recoverSasPayCheckout(payment.external_reference);

  if (!recovered) {
    return null;
  }

  if (
    payment.checkout_session_id &&
    payment.checkout_session_id !== recovered.sessionId
  ) {
    throw new Error("SASPAY_RECOVERY_SESSION_MISMATCH");
  }

  if (!isTrustedCheckoutUrl(recovered.checkoutUrl)) {
    throw new Error("SASPAY_INVALID_RECOVERY_URL");
  }

  const sql = getDb();

  const rows = payment.checkout_session_id
    ? await sql`
        UPDATE public.payments
        SET checkout_session_id = ${recovered.sessionId},
            checkout_url = ${recovered.checkoutUrl},
            updated_at = NOW()
        WHERE id = ${payment.id}
          AND user_id = ${userId}
          AND provider = 'saspay'
          AND status = 'pending'
          AND checkout_session_id = ${payment.checkout_session_id}
        RETURNING id
      `
    : await sql`
        UPDATE public.payments
        SET checkout_session_id = ${recovered.sessionId},
            checkout_url = ${recovered.checkoutUrl},
            updated_at = NOW()
        WHERE id = ${payment.id}
          AND user_id = ${userId}
          AND provider = 'saspay'
          AND status = 'pending'
          AND checkout_session_id IS NULL
        RETURNING id
      `;

  if (!rows[0]) {
    throw new Error("SASPAY_RECOVERY_PERSISTENCE_FAILED");
  }

  return {
    sessionId: recovered.sessionId,
    checkoutUrl: recovered.checkoutUrl,
  };
}

/**
 * Traiter une tentative de paiement existante
 * avant d'autoriser une nouvelle session.
 */
async function handlePendingPayment(
  userId: string,
  payment: PendingPayment,
): Promise<NextResponse | null> {
  let sessionId = payment.checkout_session_id;
  let checkoutUrl = payment.checkout_url;

  // 1. Récupérer une session incomplète.
  if (!sessionId || !checkoutUrl || !isTrustedCheckoutUrl(checkoutUrl)) {
    try {
      const recovered = await recoverIncompleteCheckout(userId, payment);

      if (!recovered) {
        return respond(
          {
            error: "CHECKOUT_RECOVERY_PENDING",
            message:
              "Nous vérifions votre paiement précédent. Aucun nouveau paiement n'a été créé.",
          },
          409,
        );
      }

      sessionId = recovered.sessionId;
      checkoutUrl = recovered.checkoutUrl;
    } catch (error) {
      console.error(
        "SasPay recovery failed:",
        error instanceof Error ? error.message : "UNKNOWN_ERROR",
      );

      return respond(
        {
          error: "CHECKOUT_RECOVERY_FAILED",
          message:
            "Impossible de récupérer le paiement précédent pour le moment. Aucun nouveau paiement n'a été créé.",
        },
        503,
      );
    }
  }

  // 2. Vérifier le statut réel chez SasPay.
  let status: Awaited<ReturnType<typeof getSasPayCheckoutStatus>>;

  try {
    status = await getSasPayCheckoutStatus(sessionId);
  } catch (error) {
    console.error(
      "SasPay status check failed:",
      error instanceof Error ? error.message : "UNKNOWN_ERROR",
    );

    return respond(
      {
        error: "PAYMENT_STATUS_UNAVAILABLE",
        message:
          "Le statut de votre paiement est temporairement indisponible. Veuillez réessayer dans quelques instants.",
      },
      503,
    );
  }

  // 3. Paiement déjà réussi : confirmer Premium plutôt que facturer à nouveau.
  if (status.status === "PAID" && status.transaction_status === "SUCCESS") {
    try {
      const result = await confirmSasPayPayment(payment.external_reference);

      if (result.state === "confirmed") {
        return respond(
          {
            error: "SUBSCRIPTION_ALREADY_ACTIVE",
            message:
              "Votre paiement a été confirmé. Votre abonnement Premium est actif.",
          },
          409,
        );
      }

      return respond(
        {
          error: "PAYMENT_CONFIRMATION_PENDING",
          message:
            "Votre paiement a été détecté. L'activation Premium est en cours.",
        },
        409,
      );
    } catch (error) {
      console.error(
        "SasPay confirmation failed:",
        error instanceof Error ? error.message : "UNKNOWN_ERROR",
      );

      return respond(
        {
          error: "PAYMENT_CONFIRMATION_PENDING",
          message:
            "Votre paiement semble réussi. Nous devons finaliser sa confirmation avant toute nouvelle tentative.",
        },
        503,
      );
    }
  }

  // 4. Succès partiel ou incohérent : bloquer un nouveau paiement.
  if (status.status === "PAID" || status.transaction_status === "SUCCESS") {
    return respond(
      {
        error: "PAYMENT_STATUS_UNRESOLVED",
        message:
          "Une vérification supplémentaire de votre paiement est nécessaire.",
      },
      409,
    );
  }

  // 5. Paiement toujours en attente : reprendre la même session.
  if (status.status === "PENDING") {
    return respond({
      ok: true,
      resumed: true,
      paymentReference: payment.external_reference,
      checkoutUrl,
    });
  }

  // 6. Session annulée ou expirée, sans transaction associée.
  const failedTx = status.status === "FAILED" && status.transaction_status === "FAILED";
  const terminal = status.status === "CANCELLED" || status.status === "EXPIRED" || failedTx;

  if (!terminal || (status.transaction_id && !failedTx)) {
    return respond(
      {
        error: "PAYMENT_STATUS_UNRESOLVED",
        message:
          "Le paiement précédent doit encore être vérifié. Aucun nouveau paiement n'a été créé.",
      },
      409,
    );
  }

  const finalStatus = status.status === "CANCELLED" ? "canceled" : "failed";

  // 7. Finaliser l'ancien paiement (modification conditionnelle).
  let finalized: Array<Record<string, unknown>>;

  try {
    const sql = getDb();
    finalized = (await sql`
      UPDATE public.payments
      SET status = ${finalStatus}, updated_at = NOW()
      WHERE id = ${payment.id}
        AND user_id = ${userId}
        AND provider = 'saspay'
        AND status = 'pending'
      RETURNING id
    `) as Array<Record<string, unknown>>;
  } catch (error) {
    console.error(
      "Payment finalization failed:",
      error instanceof Error ? error.message : "UNKNOWN_ERROR",
    );

    return respond({ error: "PAYMENT_FINALIZATION_FAILED" }, 503);
  }

  if (!finalized[0]) {
    return respond(
      {
        error: "PAYMENT_STATE_CHANGED",
        message: "Le paiement vient de changer d'état. Veuillez réessayer.",
      },
      409,
    );
  }

  // Ancienne tentative terminée : une nouvelle session peut être créée.
  return null;
}

export async function POST(req: NextRequest) {
  // 1. Paiements désactivés pendant les tests.
  if (process.env.SASPAY_PAYMENTS_ENABLED !== "true") {
    return respond({ error: "PAYMENTS_NOT_AVAILABLE" }, 503);
  }

  // 2. Authentification.
  const token = req.cookies.get("pb_token")?.value;
  const secret = process.env.JWT_SECRET;

  if (!token) {
    return respond({ error: "AUTH_REQUIRED" }, 401);
  }

  if (!secret) {
    return respond({ error: "SERVER_CONFIGURATION_ERROR" }, 500);
  }

  let userId: string;

  try {
    const decoded = jwt.verify(token, secret);

    if (
      typeof decoded === "string" ||
      typeof decoded.sub !== "string" ||
      !decoded.sub
    ) {
      return respond({ error: "AUTH_REQUIRED" }, 401);
    }

    userId = decoded.sub;
  } catch {
    return respond({ error: "AUTH_REQUIRED" }, 401);
  }

  // 3. Valider l'adresse e-mail.
  let body: unknown;

  try {
    body = await req.json();
  } catch {
    return respond({ error: "INVALID_REQUEST" }, 400);
  }

  const parsed = checkoutSchema.safeParse(body);

  if (!parsed.success) {
    return respond({ error: "INVALID_EMAIL" }, 400);
  }

  const { email } = parsed.data;
  const sql = getDb();

  // 4. Vérifier le compte utilisateur.
  let user: { id: string; username: string } | undefined;

  try {
    const rows = await sql`
      SELECT id, username FROM public.users WHERE id = ${userId} LIMIT 1
    `;
    user = rows[0] as { id: string; username: string } | undefined;
  } catch {
    return respond({ error: "USER_NOT_FOUND" }, 404);
  }

  if (!user) {
    return respond({ error: "USER_NOT_FOUND" }, 404);
  }

  // 5. Vérifier l'abonnement actuel.
  let subscription:
    | {
        status: string;
        current_period_start: string | Date | null;
        current_period_end: string | Date | null;
      }
    | undefined;

  try {
    const rows = await sql`
      SELECT status, current_period_start, current_period_end
      FROM public.subscriptions
      WHERE user_id = ${userId}
      LIMIT 1
    `;
    subscription = rows[0] as typeof subscription;
  } catch {
    return respond({ error: "SUBSCRIPTION_CHECK_FAILED" }, 503);
  }

  const now = Date.now();

  const start = subscription?.current_period_start
    ? new Date(subscription.current_period_start).getTime()
    : NaN;

  const end = subscription?.current_period_end
    ? new Date(subscription.current_period_end).getTime()
    : NaN;

  const active =
    subscription?.status === "active" &&
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    start <= now &&
    end > now;

  if (active) {
    return respond({ error: "SUBSCRIPTION_ALREADY_ACTIVE" }, 409);
  }

  // 6. Vérifier l'URL du site.
  const configuredUrl = process.env.PREDIXFOOT_SITE_URL;

  if (!configuredUrl) {
    return respond({ error: "SITE_URL_NOT_CONFIGURED" }, 500);
  }

  let returnUrl: URL;

  try {
    const siteUrl = new URL(configuredUrl);

    const localDevelopment =
      process.env.NODE_ENV !== "production" &&
      siteUrl.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(siteUrl.hostname);

    if (siteUrl.protocol !== "https:" && !localDevelopment) {
      throw new Error("INVALID_SITE_URL");
    }

    returnUrl = new URL("/abonnement", siteUrl.origin);
  } catch {
    return respond({ error: "INVALID_SITE_CONFIGURATION" }, 500);
  }

  // 7. SMART RETRY : rechercher une ancienne tentative en attente.
  let pendingPayment: PendingPayment | undefined;

  try {
    const rows = await sql`
      SELECT id, external_reference, checkout_session_id, checkout_url
      FROM public.payments
      WHERE user_id = ${userId}
        AND provider = 'saspay'
        AND status = 'pending'
      LIMIT 1
    `;
    pendingPayment = rows[0] as PendingPayment | undefined;
  } catch (error) {
    console.error(
      "Pending payment lookup failed:",
      error instanceof Error ? error.message : "UNKNOWN_ERROR",
    );

    return respond({ error: "PAYMENT_LOOKUP_FAILED" }, 503);
  }

  if (pendingPayment) {
    const previousAttempt = await handlePendingPayment(userId, pendingPayment);

    if (previousAttempt) {
      return previousAttempt;
    }
  }

  // 8. Nouvelle tentative autorisée : réserver d'abord la transaction en base.
  const paymentReference = `pf_${randomUUID()}`;

  returnUrl.searchParams.set("payment_ref", paymentReference);

  try {
    await sql`
      INSERT INTO public.payments
        (user_id, provider, external_reference, amount_xaf, currency, status)
      VALUES
        (${userId}, 'saspay', ${paymentReference}, ${PREMIUM_PRICE_XAF}, 'XAF', 'pending')
    `;
  } catch (error) {
    // L'index unique empêche deux paiements simultanément en attente.
    if ((error as { code?: string })?.code === "23505") {
      return respond(
        {
          error: "PAYMENT_ALREADY_IN_PROGRESS",
          message: "Un paiement est déjà en cours. Veuillez patienter.",
        },
        409,
      );
    }

    console.error(
      "Payment creation failed:",
      error instanceof Error ? error.message : "UNKNOWN_ERROR",
    );

    return respond({ error: "PAYMENT_CREATION_FAILED" }, 503);
  }

  // 9. Créer la session SasPay.
  let checkout: Awaited<ReturnType<typeof createSasPayCheckout>>;

  try {
    checkout = await createSasPayCheckout({
      customerEmail: email,
      customerName: user.username,
      paymentReference,
      returnUrl: returnUrl.toString(),
    });
  } catch (error) {
    console.error(
      "SasPay checkout creation failed:",
      error instanceof Error ? error.message : "UNKNOWN_ERROR",
    );

    // Une erreur réseau ne garantit pas que la session n'a pas été créée.
    return respond(
      {
        error: "CHECKOUT_CREATION_UNCERTAIN",
        message:
          "La création du paiement n'a pas pu être confirmée. Veuillez patienter avant de réessayer.",
      },
      502,
    );
  }

  // 10. Vérifier le lien Checkout.
  if (!isTrustedCheckoutUrl(checkout.checkoutUrl)) {
    console.error("Invalid SasPay checkout URL");

    return respond({ error: "INVALID_CHECKOUT_URL" }, 502);
  }

  // 11. Enregistrer la session.
  let saved: Array<Record<string, unknown>> = [];
  let persistError: string | null = null;

  try {
    saved = (await sql`
      UPDATE public.payments
      SET checkout_session_id = ${checkout.sessionId},
          checkout_url = ${checkout.checkoutUrl},
          updated_at = NOW()
      WHERE user_id = ${userId}
        AND external_reference = ${paymentReference}
        AND status = 'pending'
        AND checkout_session_id IS NULL
      RETURNING id
    `) as Array<Record<string, unknown>>;
  } catch (error) {
    persistError = error instanceof Error ? error.message : "UNKNOWN_ERROR";
  }

  if (persistError || !saved[0]) {
    console.error(
      "Checkout persistence failed:",
      persistError ?? "Payment not updated",
    );

    return respond(
      {
        error: "CHECKOUT_PERSISTENCE_FAILED",
        message:
          "La session existe peut-être chez SasPay, mais sa sauvegarde doit être vérifiée.",
      },
      503,
    );
  }

  // 12. Paiement prêt. Aucun abonnement n'est activé ici.
  return respond(
    {
      ok: true,
      resumed: false,
      paymentReference,
      checkoutUrl: checkout.checkoutUrl,
    },
    201,
  );
}