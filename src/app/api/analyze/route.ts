import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import jwt from "jsonwebtoken";

import { getDb } from "@/lib/db";
import { footballGet } from "@/lib/football";
import {
  calculateStatisticalPrediction,
  type HistoricalFixture,
  type StatisticalPrediction,
} from "@/lib/statisticalPrediction";

export const dynamic = "force-dynamic";

const FREE_ANALYSES = 3;

const schema = z.object({
  teamA: z.string().trim().min(2).max(120),
  teamB: z.string().trim().min(2).max(120),
  teamAId: z.number().int().positive(),
  teamBId: z.number().int().positive(),
});

type CacheEntry = {
  prediction: StatisticalPrediction;
  expiresAt: number;
};

// Cache temporaire : les positions domicile/exterieur restent distinctes.
const predictionCache = new Map<string, CacheEntry>();
const CACHE_DURATION = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 100;

function respond(data: object, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

export async function POST(req: NextRequest) {
  // 1. Verifier la connexion.
  const token = req.cookies.get("pb_token")?.value;

  if (!token) {
    return respond({ error: "AUTH_REQUIRED" }, 401);
  }

  const secret = process.env.JWT_SECRET;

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

  // 2. Verifier les equipes et leurs identifiants API-Football.
  let body: unknown;

  try {
    body = await req.json();
  } catch {
    return respond({ error: "INVALID_REQUEST" }, 400);
  }

  const parsed = schema.safeParse(body);

  if (!parsed.success) {
    return respond({ error: "INVALID_REQUEST" }, 400);
  }

  const { teamA, teamB, teamAId, teamBId } = parsed.data;

  if (teamAId === teamBId) {
    return respond({ error: "SAME_TEAM_NOT_ALLOWED" }, 400);
  }

  // Cle de comptage : meme rencontre, quel que soit l'ordre domicile/exterieur.
  const usageKey = [teamAId, teamBId].sort((a, b) => a - b).join(":");

  // 3. Limite : 3 analyses gratuites, ensuite abonnement actif requis.
  const enforce = process.env.SASPAY_PAYMENTS_ENABLED === "true";
  const sql = getDb();
  let seen = false;

  try {
    const rows = await sql`
      SELECT
        (SELECT COUNT(*) FROM public.analysis_usage WHERE user_id = ${userId}) AS used,
        EXISTS (SELECT 1 FROM public.analysis_usage
                WHERE user_id = ${userId} AND match_key = ${usageKey}) AS seen,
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

    seen = r.seen;

    if (
      enforce &&
      !r.seen &&
      !r.is_admin &&
      !r.premium &&
      Number(r.used) >= FREE_ANALYSES
    ) {
      return respond(
        {
          error: "SUBSCRIPTION_REQUIRED",
          freeLimit: FREE_ANALYSES,
          freeUsed: Number(r.used),
          message:
            "Vos 3 analyses gratuites sont utilisees. Activez Premium pour continuer.",
        },
        402
      );
    }
  } catch (error) {
    console.error(
      "Analysis usage check failed:",
      error instanceof Error ? error.message : error
    );

    if (enforce) {
      return respond({ error: "USAGE_CHECK_FAILED" }, 503);
    }
  }

  // Enregistre la rencontre comme analyse utilisee (apres un calcul reussi).
  async function recordUsage() {
    if (seen) return;
    try {
      await sql`
        INSERT INTO public.analysis_usage (user_id, match_key)
        VALUES (${userId}, ${usageKey})
        ON CONFLICT DO NOTHING
      `;
    } catch (error) {
      console.error(
        "Analysis usage record failed:",
        error instanceof Error ? error.message : error
      );
    }
  }

  // Team A = domicile ; Team B = exterieur. Ne jamais trier ces identifiants.
  const matchKey = `${teamAId}:home:${teamBId}:away`;

  // 4. Reutiliser une estimation recente si disponible.
  const cached = predictionCache.get(matchKey);

  if (cached && cached.expiresAt > Date.now()) {
    await recordUsage();

    return respond({
      ok: true,
      mode: "statistical-poisson",
      cached: true,
      prediction: cached.prediction,
    });
  }

  if (cached) {
    predictionCache.delete(matchKey);
  }

  // 5. Recuperer les vrais resultats historiques.
  let homeFixtures: HistoricalFixture[];
  let awayFixtures: HistoricalFixture[];

  try {
    const [homeData, awayData] = await Promise.all([
      footballGet("/fixtures", { team: teamAId, last: 20 }),
      footballGet("/fixtures", { team: teamBId, last: 20 }),
    ]);

    homeFixtures = Array.isArray(homeData?.response) ? homeData.response : [];
    awayFixtures = Array.isArray(awayData?.response) ? awayData.response : [];
  } catch (error) {
    console.error(
      "API-Football statistical data error:",
      error instanceof Error ? error.message : error
    );

    return respond(
      {
        error: "FOOTBALL_DATA_UNAVAILABLE",
        message: "Les donnees football sont temporairement indisponibles.",
      },
      502
    );
  }

  // 6. Calculer les vraies probabilites.
  const prediction = calculateStatisticalPrediction({
    homeTeamId: teamAId,
    awayTeamId: teamBId,
    homeTeamName: teamA,
    awayTeamName: teamB,
    homeFixtures,
    awayFixtures,
  });

  if (!prediction) {
    return respond(
      {
        error: "INSUFFICIENT_STATISTICAL_DATA",
        message: "Pas assez de matchs disponibles pour une estimation fiable.",
      },
      422
    );
  }

  // 7. Conserver temporairement le resultat calcule.
  if (predictionCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = predictionCache.keys().next().value;

    if (oldestKey !== undefined) {
      predictionCache.delete(oldestKey);
    }
  }

  predictionCache.set(matchKey, {
    prediction,
    expiresAt: Date.now() + CACHE_DURATION,
  });

  await recordUsage();

  return respond({
    ok: true,
    mode: "statistical-poisson",
    cached: false,
    prediction,
  });
}