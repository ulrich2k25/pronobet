import { NextResponse } from "next/server";
import { z } from "zod";
import jwt from "jsonwebtoken";
import { getDb } from "@/lib/db";

const FREE_ANALYSES = 3;

const schema = z.object({
  teamA: z.string().min(2),
  teamB: z.string().min(2),
});

function getTokenFromCookie(cookie: string) {
  const m = cookie.match(/pb_token=([^;]+)/);
  return m?.[1];
}

function norm(s: string) {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

function pickRotatingPrediction(teamA: string, teamB: string, step: number) {
  // step: 0 => équipe A gagne, 1 => nul, 2 => équipe B gagne
  if (step === 0) {
    return {
      match: `${teamA} vs ${teamB}`,
      probs: { home: 0.55, draw: 0.25, away: 0.2 },
      tip: `Victoire ${teamA}`,
      confidence: 0.72,
    };
  }
  if (step === 1) {
    return {
      match: `${teamA} vs ${teamB}`,
      probs: { home: 0.33, draw: 0.4, away: 0.27 },
      tip: "Match nul",
      confidence: 0.62,
    };
  }
  return {
    match: `${teamA} vs ${teamB}`,
    probs: { home: 0.22, draw: 0.28, away: 0.5 },
    tip: `Victoire ${teamB}`,
    confidence: 0.7,
  };
}

// userKey -> { counter, cache(matchKey -> prediction) }
const store = new Map<
  string,
  { counter: number; cache: Map<string, any> }
>();

export async function POST(req: Request) {
  const cookie = req.headers.get("cookie") || "";
  const token = getTokenFromCookie(cookie);

  if (!token) {
    return NextResponse.json({ error: "AUTH_REQUIRED" }, { status: 401 });
  }

  let userId: string;

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET!);
    if (
      typeof payload === "string" ||
      typeof payload.sub !== "string" ||
      !payload.sub
    ) {
      return NextResponse.json({ error: "AUTH_REQUIRED" }, { status: 401 });
    }
    userId = payload.sub;
  } catch {
    return NextResponse.json({ error: "AUTH_REQUIRED" }, { status: 401 });
  }

  const body = await req.json();
  const { teamA, teamB } = schema.parse(body);

  // ✅ même match même si inversé (teamA/teamB)
  const a = norm(teamA);
  const b = norm(teamB);
  const matchKey = [a, b].sort().join("|");

  // ✅ Limite : 3 analyses gratuites, ensuite abonnement actif requis.
  const enforce = process.env.SASPAY_PAYMENTS_ENABLED === "true";

  try {
    const sql = getDb();
    const rows = await sql`
      SELECT
        (SELECT COUNT(*) FROM public.analysis_usage WHERE user_id = ${userId}) AS used,
        EXISTS (SELECT 1 FROM public.analysis_usage
                WHERE user_id = ${userId} AND match_key = ${matchKey}) AS seen,
        EXISTS (SELECT 1 FROM public.admin_users WHERE user_id = ${userId}) AS is_admin,
        EXISTS (SELECT 1 FROM public.subscriptions
                WHERE user_id = ${userId} AND status = 'active'
                  AND current_period_start <= NOW()
                  AND current_period_end > NOW()) AS premium
    `;
    const r = rows[0] as {
      used: string | number;
      seen: boolean;
      is_admin: boolean;
      premium: boolean;
    };

    if (
      enforce &&
      !r.seen &&
      !r.is_admin &&
      !r.premium &&
      Number(r.used) >= FREE_ANALYSES
    ) {
      return NextResponse.json(
        {
          error: "SUBSCRIPTION_REQUIRED",
          freeLimit: FREE_ANALYSES,
          freeUsed: Number(r.used),
          message:
            "Vos 3 analyses gratuites sont utilisées. Activez Premium pour continuer.",
        },
        { status: 402 }
      );
    }

    if (!r.seen) {
      await sql`
        INSERT INTO public.analysis_usage (user_id, match_key)
        VALUES (${userId}, ${matchKey})
        ON CONFLICT DO NOTHING
      `;
    }
  } catch (error) {
    console.error(
      "Analysis usage check failed:",
      error instanceof Error ? error.message : error
    );
    // Si la limite est active, on ne laisse pas passer sans vérification.
    if (enforce) {
      return NextResponse.json({ error: "USAGE_CHECK_FAILED" }, { status: 503 });
    }
  }

  const userKey = token.slice(0, 32);

  let entry = store.get(userKey);
  if (!entry) {
    entry = { counter: 0, cache: new Map() };
    store.set(userKey, entry);
  }

  // ✅ Si déjà analysé → même résultat
  const cached = entry.cache.get(matchKey);
  if (cached) {
    return NextResponse.json(
      { ok: true, mode: "mock-rotating", cached: true, prediction: cached },
      { status: 200 }
    );
  }

  // ✅ Nouveau match → rotation + cache
  const step = entry.counter % 3;
  entry.counter += 1;

  const prediction = pickRotatingPrediction(teamA, teamB, step);
  entry.cache.set(matchKey, prediction);

  return NextResponse.json(
    {
      ok: true,
      mode: "mock-rotating",
      cached: false,
      index: entry.counter,
      prediction,
    },
    { status: 200 }
  );
}