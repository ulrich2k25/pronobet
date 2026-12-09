import { NextRequest, NextResponse } from "next/server";
import jwt from "jsonwebtoken";
import { z } from "zod";

import { getDb } from "@/lib/db";
import { confirmSasPayPayment } from "@/lib/confirmSasPayPayment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  paymentReference: z.string().regex(/^pf_[0-9a-f-]{36}$/i),
});

function respond(data: object, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
    },
  });
}

export async function POST(req: NextRequest) {
  // 1. Vérifier que les paiements sont autorisés.
  if (process.env.SASPAY_PAYMENTS_ENABLED !== "true") {
    return respond({ error: "PAYMENTS_NOT_AVAILABLE" }, 503);
  }

  // 2. Vérifier l'authentification.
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

  // 3. Valider la référence du paiement.
  let body: unknown;

  try {
    body = await req.json();
  } catch {
    return respond({ error: "INVALID_REQUEST" }, 400);
  }

  const parsed = schema.safeParse(body);

  if (!parsed.success) {
    return respond({ error: "INVALID_PAYMENT_REFERENCE" }, 400);
  }

  const { paymentReference } = parsed.data;

  // 4. Vérifier que le paiement appartient
  // à l'utilisateur actuellement connecté.
  let payment: { id: string } | undefined;

  try {
    const sql = getDb();
    const rows = await sql`
      SELECT id
      FROM public.payments
      WHERE external_reference = ${paymentReference}
        AND user_id = ${userId}
        AND provider = 'saspay'
      LIMIT 1
    `;
    payment = rows[0] as { id: string } | undefined;
  } catch {
    return respond({ error: "PAYMENT_CHECK_FAILED" }, 503);
  }

  if (!payment) {
    return respond({ error: "PAYMENT_NOT_FOUND" }, 404);
  }
  // 5. Vérifier le paiement directement auprès
  // de SasPay avant toute activation Premium.
  try {
    const result = await confirmSasPayPayment(paymentReference);

    if (result.state === "confirmed") {
      return respond({
        ok: true,
        status: "confirmed",
        premiumActive: true,
        activatedNow: result.activated,
      });
    }

    if (result.state === "pending") {
      return respond({
        ok: true,
        status: "pending",
        premiumActive: false,
      });
    }

    return respond({
      ok: true,
      status: "not_confirmable",
      premiumActive: false,
    });
  } catch (error) {
    console.error(
      "SasPay verification failed:",
      error instanceof Error ? error.message : error,
    );

    return respond({ error: "PAYMENT_VERIFICATION_FAILED" }, 503);
  }
}
