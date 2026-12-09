import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";

import { getDailyProno } from "@/lib/dailyProno";
import { getPronoResults } from "@/lib/pronoResults";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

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

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  // 1. Calcule le prono du jour s'il n'existe pas encore.
  const prono = await getDailyProno();

  // 2. Va chercher les scores des matchs termines.
  const results = await getPronoResults();

  return NextResponse.json(
    {
      ok: true,
      prono: prono ? `${prono.homeName} - ${prono.awayName}` : null,
      finished: results.total,
      executedAt: new Date().toISOString(),
    },
    { headers: { "Cache-Control": "private, no-store" } }
  );
}