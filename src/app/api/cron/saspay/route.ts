import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { getDb } from "@/lib/db";
import { confirmSasPayPayment } from "@/lib/confirmSasPayPayment";
import { getSasPayCheckoutStatus } from "@/lib/saspayStatus";
import { getSasPayCheckoutDetails } from "@/lib/saspayCheckoutDetails";
import { PREMIUM_PRICE_XAF, unwrapSasPayResponse } from "@/lib/saspay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const SASPAY_API_URL = "https://api.saspay.me/api/v1";
const REFERENCE_PATTERN = /^pf_[0-9a-f-]{36}$/i;
const MAX_RECOVERY_PAGES = 10;
const RECOVERY_BUDGET_MS = 18000;
const BATCH_SIZE = 5;

type PendingPayment = {
  id: string;
  user_id: string;
  external_reference: string;
  checkout_session_id: string | null;
  provider_transaction_id: string | null;
};

type FoundCheckout = {
  sessionId: string;
  checkoutUrl: string;
};

type Results = {
  checked: number;
  recovered: number;
  confirmed: number;
  expired: number;
  canceled: number;
  pending: number;
  failed: number;
};

function respond(data: object, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

function isAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  const authorization = req.headers.get("authorization");
  if (!secret || secret.length < 32 || !authorization?.startsWith("Bearer ")) {
    return false;
  }

  const expected = Buffer.from(secret);
  const received = Buffer.from(authorization.slice(7));
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function trustedCheckoutUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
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
 * One bounded, read-only scan for ALL missing-session references in this cron run.
 * Do not infer that a payment never existed when pagination is incomplete.
 */
async function findMissingCheckoutSessions(references: Set<string>) {
  const apiKey = process.env.SASPAY_SECRET_KEY;
  if (!apiKey) throw new Error("SASPAY_API_KEY_MISSING");

  const found = new Map<string, FoundCheckout>();
  const started = Date.now();
  let complete = false;

  for (let page = 1; page <= MAX_RECOVERY_PAGES; page++) {
    const remaining = RECOVERY_BUDGET_MS - (Date.now() - started);
    if (remaining < 1200) throw new Error("SASPAY_RECOVERY_TIME_BUDGET");

    const url = new URL(`${SASPAY_API_URL}/checkout-sessions/`);
    url.searchParams.set("page", String(page));
    url.searchParams.set("page_size", "100");

    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(Math.min(10000, remaining)),
    });
    if (!response.ok) throw new Error(`SASPAY_RECOVERY_HTTP_${response.status}`);

    const data = unwrapSasPayResponse(await response.json());
    if (
      !Array.isArray(data.results) ||
      (data.next !== null && typeof data.next !== "string")
    ) {
      throw new Error("SASPAY_RECOVERY_RESPONSE_INVALID");
    }

    for (const raw of data.results) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const metadata = entry.metadata;
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        continue;
      }
      const reference = (metadata as Record<string, unknown>).payment_reference;
      if (typeof reference !== "string" || !references.has(reference)) continue;

      if (
        !REFERENCE_PATTERN.test(reference) ||
        !z.string().uuid().safeParse(entry.id).success ||
        !trustedCheckoutUrl(entry.checkout_url) ||
        Number(entry.amount) !== PREMIUM_PRICE_XAF ||
        entry.currency !== "XAF" ||
        entry.country !== "CM"
      ) {
        throw new Error("SASPAY_RECOVERED_PAYMENT_MISMATCH");
      }
      if (found.has(reference)) {
        throw new Error("SASPAY_DUPLICATE_CHECKOUT_SESSIONS");
      }
      found.set(reference, {
        sessionId: entry.id as string,
        checkoutUrl: entry.checkout_url,
      });
    }

    if (data.next === null) {
      complete = true;
      break;
    }
  }

  if (!complete) throw new Error("SASPAY_RECOVERY_PAGINATION_LIMIT");
  return found;
}

async function processPayment(
  payment: PendingPayment,
  sessionId: string,
  results: Results,
) {
  results.checked++;

  try {
    const status = await getSasPayCheckoutStatus(sessionId);

    if (status.status === "PAID" && status.transaction_status === "SUCCESS") {
      const confirmation = await confirmSasPayPayment(payment.external_reference);
      if (confirmation.state !== "confirmed") {
        results.pending++;
        return;
      }
      results.confirmed++;

      const sql = getDb();
      const confirmedRows = await sql`
        SELECT provider_transaction_id
        FROM public.payments
        WHERE id = ${payment.id}
        LIMIT 1
      `;
      const confirmedTx = confirmedRows[0]?.provider_transaction_id as
        | string
        | null
        | undefined;

      if (confirmedTx) {
        try {
          await sql`
            UPDATE public.saspay_webhook_events
            SET processing_status = 'processed',
                processed_at = NOW(),
                last_error = NULL
            WHERE event_type = 'transaction.success'
              AND provider_transaction_id = ${confirmedTx}
              AND processing_status = 'pending'
          `;
        } catch {
          throw new Error("WEBHOOK_EVENT_UPDATE_FAILED");
        }
      }      return;
    }

    // Close ONLY genuinely terminal checkouts with no transaction evidence.
    if (status.status === "EXPIRED" || status.status === "CANCELLED") {
      if (
        payment.provider_transaction_id ||
        status.transaction_id ||
        status.transaction_status ||
        status.transaction_reference
      ) {
        results.pending++;
        return;
      }

      const details = await getSasPayCheckoutDetails(sessionId);
      if (
        details.id !== sessionId ||
        details.status !== status.status ||
        details.metadata.payment_reference !== payment.external_reference
      ) {
        throw new Error("SASPAY_TERMINAL_DETAILS_MISMATCH");
      }

      const newStatus = status.status === "EXPIRED" ? "failed" : "canceled";
      const sql2 = getDb();
      let updated: Array<Record<string, unknown>>;
      try {
        updated = (await sql2`
          UPDATE public.payments
          SET status = ${newStatus}, updated_at = NOW()
          WHERE id = ${payment.id}
            AND user_id = ${payment.user_id}
            AND provider = 'saspay'
            AND status = 'pending'
            AND checkout_session_id = ${sessionId}
            AND provider_transaction_id IS NULL
          RETURNING id
        `) as Array<Record<string, unknown>>;
      } catch {
        throw new Error("SASPAY_TERMINAL_UPDATE_FAILED");
      }      if (!updated[0]) {
        results.pending++;
      } else if (newStatus === "failed") {
        results.expired++;
      } else {
        results.canceled++;
      }
      return;
    }

    // PENDING, partial PAID, or an unfamiliar provider status: do not guess.
    results.pending++;
  } catch (error) {
    results.failed++;
    console.error(
      "SasPay reconciliation failed:",
      payment.id,
      error instanceof Error ? error.message : "UNKNOWN_ERROR",
    );
  }
}

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) return respond({ error: "UNAUTHORIZED" }, 401);

  // Deux requêtes séparées : les paiements sans session ne masquent pas les autres.
  let linkedRows: PendingPayment[];
  let missingRows: PendingPayment[];

  try {
    const sql = getDb();
    const [l, m] = await Promise.all([
      sql`
        SELECT id, user_id, external_reference, checkout_session_id, provider_transaction_id
        FROM public.payments
        WHERE provider = 'saspay' AND status = 'pending'
          AND checkout_session_id IS NOT NULL
        ORDER BY created_at ASC
        LIMIT ${BATCH_SIZE}
      `,
      sql`
        SELECT id, user_id, external_reference, checkout_session_id, provider_transaction_id
        FROM public.payments
        WHERE provider = 'saspay' AND status = 'pending'
          AND checkout_session_id IS NULL
        ORDER BY created_at ASC
        LIMIT ${BATCH_SIZE}
      `,
    ]);
    linkedRows = l as PendingPayment[];
    missingRows = m as PendingPayment[];
  } catch (error) {
    console.error(
      "SasPay reconciliation lookup failed:",
      error instanceof Error ? error.message : "UNKNOWN_ERROR",
    );
    return respond({ error: "PAYMENT_LOOKUP_FAILED" }, 503);
  }
  const results: Results = {
    checked: 0,
    recovered: 0,
    confirmed: 0,
    expired: 0,
    canceled: 0,
    pending: 0,
    failed: 0,
  };

  const linked = linkedRows;
  const missing = missingRows;
  const recovered: Array<{ payment: PendingPayment; sessionId: string }> = [];

  if (missing.length > 0) {
    try {
      const refs = new Set(missing.map((p) => p.external_reference));
      const sessions = await findMissingCheckoutSessions(refs);

      for (const payment of missing) {
        const session = sessions.get(payment.external_reference);
        if (!session) {
          // Absence in the listing does not prove absence of a charge.
          results.pending++;
          continue;
        }

        let saved: Array<Record<string, unknown>> = [];
        let saveFailed = false;
        try {
          saved = (await getDb()`
            UPDATE public.payments
            SET checkout_session_id = ${session.sessionId},
                checkout_url = ${session.checkoutUrl},
                updated_at = NOW()
            WHERE id = ${payment.id}
              AND user_id = ${payment.user_id}
              AND provider = 'saspay'
              AND status = 'pending'
              AND checkout_session_id IS NULL
            RETURNING id
          `) as Array<Record<string, unknown>>;
        } catch {
          saveFailed = true;
        }
        if (saveFailed || !saved[0]) {
          results.failed++;
          console.error("SasPay recovery persistence failed:", payment.id);
          continue;
        }
        results.recovered++;
        recovered.push({ payment, sessionId: session.sessionId });
      }
    } catch (error) {
      results.failed++;
      console.error(
        "SasPay cron recovery unavailable:",
        error instanceof Error ? error.message : "UNKNOWN_ERROR",
      );
    }
  }

  // Two small batches, maintaining bounded concurrency on SasPay API calls.
  await Promise.all(
    linked.map((payment) => processPayment(payment, payment.checkout_session_id!, results)),
  );
  await Promise.all(
    recovered.map(({ payment, sessionId }) => processPayment(payment, sessionId, results)),
  );

  return respond({
    ok: results.failed === 0,
    ...results,
    executedAt: new Date().toISOString(),
  });
}

