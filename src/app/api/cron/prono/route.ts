import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";

import { getDailyProno } from "@/lib/dailyProno";
import { getPronoResults } from "@/lib/pronoResults";
import { generateDailyTicket, settleTickets } from "@/lib/dailyTicket";
import { postDailyProno, postNoPronoNotice, type TelegramResult } from "@/lib/telegramPost";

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

  // Annonce sur Telegram (test prive tant que TELEGRAM_POST_ENABLED n'est pas a true).
  let telegram: TelegramResult | null = null;
  try {
    const todayUtc = new Date().toISOString().slice(0, 10);
    telegram = prono && prono.day === todayUtc ? await postDailyProno(prono) : await postNoPronoNotice();
  } catch (error) {
    console.error("Telegram announce failed:", error instanceof Error ? error.message : "UNKNOWN_ERROR");
  }

  // 2. Va chercher les scores des matchs termines.
  // Scores des tickets passes, puis ticket du jour (3 matchs maximum, cotes 1xBet).
  let settled = 0;
  let ticket: { created: boolean; legs: number; reason?: string } | null = null;

  try {
    settled = await settleTickets();
  } catch (error) {
    console.error("Ticket settle failed:", error instanceof Error ? error.message : "UNKNOWN_ERROR");
  }

  try {
    ticket = await generateDailyTicket();
  } catch (error) {
    console.error("Daily ticket generation failed:", error instanceof Error ? error.message : "UNKNOWN_ERROR");
  }
  const results = await getPronoResults();

  return NextResponse.json(
    {
      ok: true,
      prono: prono ? `${prono.homeName} - ${prono.awayName}` : null,
      finished: results.total,
      ticket,
      settled,
      telegram,
      executedAt: new Date().toISOString(),
    },
    { headers: { "Cache-Control": "private, no-store" } }
  );
}