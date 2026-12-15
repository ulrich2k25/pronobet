import "server-only";

import { getDb } from "@/lib/db";
import { footballGet } from "@/lib/football";

export type PronoResultItem = {
  day: string;
  matchDay: string;
  homeName: string;
  awayName: string;
  homeGoals: number;
  awayGoals: number;
  outcomeLabel: string;
  announced: number;
  hit: boolean;
};

export type PronoResults = {
  items: PronoResultItem[];
  total: number;
  hits: number;
};

type Outcome = "home" | "draw" | "away";

type ApiMatch = {
  fixture?: { status?: { short?: string } };
  teams?: { home?: { id?: number }; away?: { id?: number } };
  score?: { fulltime?: { home?: number | null; away?: number | null } };
};

const FINISHED = new Set(["FT", "AET", "PEN"]);

function outcomeOf(h: number, a: number): Outcome {
  if (h > a) return "home";
  if (h < a) return "away";
  return "draw";
}

// Cherche le score final des matchs termines (5 matchs maximum, 1 verification par heure).
async function refreshFinishedResults() {
  const sql = getDb();

  const rows = (await sql`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, home_id, away_id, kickoff
    FROM public.daily_prono
    WHERE home_goals IS NULL
      AND kickoff < NOW() - INTERVAL '3 hours'
      AND kickoff > NOW() - INTERVAL '7 days'
      AND (last_check IS NULL OR last_check < NOW() - INTERVAL '1 hour')
    ORDER BY day DESC
    LIMIT 5
  `) as Array<{
    day: string;
    home_id: number;
    away_id: number;
    kickoff: string | Date;
  }>;

  for (const r of rows) {
    try {
      await sql`UPDATE public.daily_prono SET last_check = NOW() WHERE day = ${r.day}::date`;

      const kick = new Date(r.kickoff);
      const date = kick.toISOString().slice(0, 10);
      // Saison europeenne : juillet a juin.
      const season = kick.getUTCMonth() >= 6 ? kick.getUTCFullYear() : kick.getUTCFullYear() - 1;

      const data = (await footballGet("/fixtures", {
        team: r.home_id,
        season,
        date,
      })) as { response?: ApiMatch[] };

      const match = (Array.isArray(data?.response) ? data.response : []).find(
        (m) => m.teams?.home?.id === r.home_id && m.teams?.away?.id === r.away_id
      );

      const status = match?.fixture?.status?.short;
      const h = match?.score?.fulltime?.home;
      const a = match?.score?.fulltime?.away;

      if (
        status &&
        FINISHED.has(status) &&
        typeof h === "number" &&
        typeof a === "number"
      ) {
        await sql`
          UPDATE public.daily_prono
          SET home_goals = ${h}, away_goals = ${a}, finished_at = NOW()
          WHERE day = ${r.day}::date AND home_goals IS NULL
        `;
      }
    } catch (error) {
      console.error(
        "Prono result refresh failed:",
        error instanceof Error ? error.message : error
      );
    }
  }
}

export async function getPronoResults(): Promise<PronoResults> {
  const empty: PronoResults = { items: [], total: 0, hits: 0 };

  try {
    await refreshFinishedResults();
  } catch (error) {
    console.error(
      "Prono results update failed:",
      error instanceof Error ? error.message : error
    );
  }

  try {
    const sql = getDb();

    const rows = (await sql`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, to_char(kickoff AT TIME ZONE 'Africa/Douala', 'YYYY-MM-DD') AS match_day, home_name, away_name,
             home_goals, away_goals, prediction
      FROM public.daily_prono
      WHERE home_goals IS NOT NULL AND away_goals IS NOT NULL
      ORDER BY day DESC
      LIMIT 400
    `) as Array<{
      day: string;
      match_day: string;
      home_name: string;
      away_name: string;
      home_goals: number;
      away_goals: number;
      prediction: { probs?: { home: number; draw: number; away: number } };
    }>;

    const items: PronoResultItem[] = [];
    let hits = 0;

    for (const r of rows) {
      const p = r.prediction?.probs;
      if (!p) continue;

      let favorite: Outcome = "home";
      if (p.draw > p[favorite]) favorite = "draw";
      if (p.away > p[favorite]) favorite = "away";

      const actual = outcomeOf(r.home_goals, r.away_goals);
      const hit = favorite === actual;
      if (hit) hits += 1;

      items.push({
        day: r.day,
        matchDay: r.match_day,
        homeName: r.home_name,
        awayName: r.away_name,
        homeGoals: r.home_goals,
        awayGoals: r.away_goals,
        outcomeLabel:
          actual === "draw"
            ? "Match nul"
            : actual === "home"
              ? `Victoire ${r.home_name}`
              : `Victoire ${r.away_name}`,
        announced: Math.round(p[actual] * 100),
        hit,
      });
    }

    return { items, total: items.length, hits };
  } catch (error) {
    console.error(
      "Prono results read failed:",
      error instanceof Error ? error.message : error
    );
    return empty;
  }
}