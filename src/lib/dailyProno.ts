import "server-only";

import { getDb } from "@/lib/db";
import { footballGet } from "@/lib/football";
import {
  calculateStatisticalPrediction,
  type HistoricalFixture,
  type StatisticalPrediction,
} from "@/lib/statisticalPrediction";

// Championnats suivis : Ligue des champions, Premier League, Liga, Bundesliga, Serie A, Ligue 1.
const LEAGUE_IDS = new Set([2, 39, 140, 78, 135, 61]);

const TOP_CLUBS = new Set([
  33, 34, 40, 42, 47, 49, 50, 66, 529, 530, 541, 157, 165, 168, 489, 492, 496,
  497, 505, 81, 85, 91,
]);

export type DailyProno = {
  day: string;
  homeId: number;
  awayId: number;
  homeName: string;
  awayName: string;
  homeLogo: string;
  awayLogo: string;
  kickoff: string;
  prediction: StatisticalPrediction;
};

type ApiFixture = {
  fixture?: { date?: string; status?: { short?: string } };
  league?: { id?: number };
  teams?: {
    home?: { id?: number; name?: string; logo?: string };
    away?: { id?: number; name?: string; logo?: string };
  };
};

type Candidate = {
  homeId: number;
  awayId: number;
  homeName: string;
  awayName: string;
  homeLogo: string;
  awayLogo: string;
  kickoff: string;
  score: number;
};

async function findCandidates(): Promise<Candidate[]> {
  const found: Candidate[] = [];

  // Ne jamais reproposer un match deja annonce.
  const used = new Set<string>();

  try {
    const sql = getDb();
    const rows = (await sql`
      SELECT home_id, away_id FROM public.daily_prono
      WHERE kickoff > NOW() - INTERVAL '1 day'
    `) as Array<{ home_id: number; away_id: number }>;

    for (const r of rows) used.add(`${r.home_id}:${r.away_id}`);
  } catch {
    // En cas d'erreur, on continue sans filtre.
  }

  // Aujourd'hui, puis les 2 jours suivants si aucun match populaire.
  for (let offset = 0; offset < 3 && found.length === 0; offset++) {
    const date = new Date(Date.now() + offset * 86400000)
      .toISOString()
      .slice(0, 10);

    let data: { response?: ApiFixture[] };

    try {
      data = (await footballGet("/fixtures", { date })) as {
        response?: ApiFixture[];
      };
    } catch {
      continue;
    }

    for (const item of Array.isArray(data?.response) ? data.response : []) {
      const leagueId = item.league?.id;
      const kickoff = item.fixture?.date;
      const home = item.teams?.home;
      const away = item.teams?.away;
      const status = item.fixture?.status?.short;

      if (
        typeof leagueId !== "number" ||
        !LEAGUE_IDS.has(leagueId) ||
        typeof kickoff !== "string" ||
        Date.parse(kickoff) <= Date.now() ||
        (status && !["NS", "TBD"].includes(status)) ||
        typeof home?.id !== "number" ||
        typeof away?.id !== "number" ||
        !home.name ||
        !away.name ||
        home.id === away.id
      ) {
        continue;
      }

      if (used.has(`${home.id}:${away.id}`)) continue;

      const h = TOP_CLUBS.has(home.id) ? 1 : 0;
      const a = TOP_CLUBS.has(away.id) ? 1 : 0;
      const score = h + a + (h && a ? 2 : 0) + (leagueId === 2 ? 1 : 0);

      found.push({
        homeId: home.id,
        awayId: away.id,
        homeName: home.name,
        awayName: away.name,
        homeLogo: home.logo || "",
        awayLogo: away.logo || "",
        kickoff,
        score,
      });
    }
  }

  return found
    .sort((x, y) => y.score - x.score || Date.parse(x.kickoff) - Date.parse(y.kickoff))
    .slice(0, 3);
}

async function generate(today: string): Promise<void> {
  const candidates = await findCandidates();

  for (const c of candidates) {
    try {
      const [homeData, awayData] = await Promise.all([
        footballGet("/fixtures", { team: c.homeId, last: 20 }),
        footballGet("/fixtures", { team: c.awayId, last: 20 }),
      ]);

      const homeFixtures: HistoricalFixture[] = Array.isArray(homeData?.response)
        ? homeData.response
        : [];
      const awayFixtures: HistoricalFixture[] = Array.isArray(awayData?.response)
        ? awayData.response
        : [];

      const prediction = calculateStatisticalPrediction({
        homeTeamId: c.homeId,
        awayTeamId: c.awayId,
        homeTeamName: c.homeName,
        awayTeamName: c.awayName,
        homeFixtures,
        awayFixtures,
      });

      if (!prediction) continue;

      const sql = getDb();
      await sql`
        INSERT INTO public.daily_prono
          (day, home_id, away_id, home_name, away_name, home_logo, away_logo, kickoff, prediction)
        VALUES
          (${today}::date, ${c.homeId}, ${c.awayId}, ${c.homeName}, ${c.awayName},
           ${c.homeLogo}, ${c.awayLogo}, ${c.kickoff}::timestamptz,
           ${JSON.stringify(prediction)}::jsonb)
        ON CONFLICT (day) DO NOTHING
      `;
      return;
    } catch (error) {
      console.error(
        "Daily prono generation failed:",
        error instanceof Error ? error.message : error
      );
    }
  }
}

type Row = {
  day: string;
  home_id: number;
  away_id: number;
  home_name: string;
  away_name: string;
  home_logo: string | null;
  away_logo: string | null;
  kickoff: string | Date;
  prediction: StatisticalPrediction;
};

function toProno(r: Row): DailyProno {
  return {
    day: r.day,
    homeId: r.home_id,
    awayId: r.away_id,
    homeName: r.home_name,
    awayName: r.away_name,
    homeLogo: r.home_logo || "",
    awayLogo: r.away_logo || "",
    kickoff: new Date(r.kickoff).toISOString(),
    prediction: r.prediction,
  };
}

export async function getDailyProno(): Promise<DailyProno | null> {
  const today = new Date().toISOString().slice(0, 10);
  const sql = getDb();

  const read = async (latest: boolean) => {
    const rows = latest
      ? await sql`
          SELECT to_char(day, 'YYYY-MM-DD') AS day, home_id, away_id, home_name,
                 away_name, home_logo, away_logo, kickoff, prediction
          FROM public.daily_prono ORDER BY day DESC LIMIT 1`
      : await sql`
          SELECT to_char(day, 'YYYY-MM-DD') AS day, home_id, away_id, home_name,
                 away_name, home_logo, away_logo, kickoff, prediction
          FROM public.daily_prono WHERE day = ${today}::date LIMIT 1`;
    return rows[0] ? toProno(rows[0] as Row) : null;
  };

  try {
    const existing = await read(false);
    if (existing) return existing;

    await generate(today);

    // Si la generation echoue, on garde le dernier prono disponible.
    return (await read(false)) ?? (await read(true));
  } catch (error) {
    console.error(
      "Daily prono read failed:",
      error instanceof Error ? error.message : error
    );
    return null;
  }
}