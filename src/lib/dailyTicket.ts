import "server-only";

import { getDb } from "@/lib/db";
import { footballGet } from "@/lib/football";
import { clubWeight, isExcludedCompetition } from "@/lib/bigClubs";
import {
  calculateStatisticalPrediction,
  type HistoricalFixture,
} from "@/lib/statisticalPrediction";

const BOOKMAKER_1XBET = 11;
const MAX_LEGS = 3;
const MIN_ODD = 1.01;
const MAX_ODD = 1.5;
const MIN_LEGS = 2;
const MAX_CANDIDATES = 10;

type Pick = "home" | "draw" | "away";

export type TicketLeg = {
  fixtureId: number;
  homeId: number;
  awayId: number;
  homeName: string;
  awayName: string;
  kickoff: string;
  pick: Pick;
  pickLabel: string;
  odd: number;
  chance: number;
};

export type TicketResult = {
  fixtureId: number;
  homeGoals: number;
  awayGoals: number;
  hit: boolean;
};

export type DailyTicket = {
  day: string;
  legs: TicketLeg[];
  totalOdd: number | null;
  chance: number | null;
  results: TicketResult[] | null;
  settled: boolean;
};

type ApiFixture = {
  fixture?: { id?: number; date?: string; status?: { short?: string } };
  league?: { id?: number; name?: string };
  teams?: {
    home?: { id?: number; name?: string };
    away?: { id?: number; name?: string };
  };
};

type Candidate = {
  fixtureId: number;
  homeId: number;
  awayId: number;
  homeName: string;
  awayName: string;
  kickoff: string;
  score: number;
};

type OddsData = {
  response?: Array<{
    bookmakers?: Array<{
      bets?: Array<{ name?: string; values?: Array<{ value?: string; odd?: string }> }>;
    }>;
  }>;
};

function utcDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
}

function parseWinnerOdds(data: OddsData): Record<Pick, number> | null {
  const bets = data?.response?.[0]?.bookmakers?.[0]?.bets;
  const winner = bets?.find((b) => b.name === "Match Winner");

  if (!winner?.values) return null;

  const get = (key: string) => Number(winner.values?.find((v) => v.value === key)?.odd);
  const home = get("Home");
  const draw = get("Draw");
  const away = get("Away");

  if (![home, draw, away].every((n) => Number.isFinite(n) && n > 1)) return null;

  return { home, draw, away };
}

async function findCandidates(): Promise<Candidate[]> {
  const found: Candidate[] = [];
  let reached = false;

  // Aujourd'hui, puis les 2 jours suivants s'il n'y a aucun match suivi.
  for (let offset = 0; offset < 3 && found.length === 0; offset++) {
    const date = utcDay(offset);

    let data: { response?: ApiFixture[] };

    try {
      data = (await footballGet("/fixtures", { date })) as { response?: ApiFixture[] };
      reached = true;
    } catch {
      continue;
    }

    for (const item of Array.isArray(data?.response) ? data.response : []) {
      const fixtureId = item.fixture?.id;
      const kickoff = item.fixture?.date;
      const leagueId = item.league?.id;
      const home = item.teams?.home;
      const away = item.teams?.away;
      const status = item.fixture?.status?.short;

      if (
        typeof fixtureId !== "number" ||
        typeof kickoff !== "string" ||
        Date.parse(kickoff) <= Date.now() ||
        typeof leagueId !== "number" ||
        isExcludedCompetition(item.league?.name) ||
        (status && !["NS", "TBD"].includes(status)) ||
        typeof home?.id !== "number" ||
        typeof away?.id !== "number" ||
        !home.name ||
        !away.name ||
        home.id === away.id
      ) {
        continue;
      }

      const h = clubWeight(home.id);
      const a = clubWeight(away.id);
      if (h + a === 0) continue;

      found.push({
        fixtureId,
        homeId: home.id,
        awayId: away.id,
        homeName: home.name,
        awayName: away.name,
        kickoff,
        score: h + a + (h && a ? 2 : 0) + (leagueId === 2 ? 1 : 0),
      });
    }
  }

  if (!reached) throw new Error("FOOTBALL_DATA_UNAVAILABLE");

  return found
    .sort((x, y) => y.score - x.score || Date.parse(x.kickoff) - Date.parse(y.kickoff))
    .slice(0, MAX_CANDIDATES);
}

async function buildLeg(c: Candidate): Promise<TicketLeg | null> {
  try {
    const [oddsData, homeData, awayData] = await Promise.all([
      footballGet("/odds", { fixture: c.fixtureId, bookmaker: BOOKMAKER_1XBET }),
      footballGet("/fixtures", { team: c.homeId, last: 20 }),
      footballGet("/fixtures", { team: c.awayId, last: 20 }),
    ]);

    const odds = parseWinnerOdds(oddsData as OddsData);
    if (!odds) return null;

    const homeFixtures: HistoricalFixture[] = Array.isArray(homeData?.response) ? homeData.response : [];
    const awayFixtures: HistoricalFixture[] = Array.isArray(awayData?.response) ? awayData.response : [];

    const prediction = calculateStatisticalPrediction({
      homeTeamId: c.homeId,
      awayTeamId: c.awayId,
      homeTeamName: c.homeName,
      awayTeamName: c.awayName,
      homeFixtures,
      awayFixtures,
    });

    if (!prediction) return null;

    const picks: Pick[] = ["home", "draw", "away"];
    const probs = prediction.probs;
    const model = picks.reduce((a, b) => (probs[b] > probs[a] ? b : a));
    const market = picks.reduce((a, b) => (odds[b] < odds[a] ? b : a));

    // On ne garde que les matchs ou notre calcul et le marche designent le meme favori.
    if (model !== market) return null;

    // Cotes comprises entre 1,01 et 1,50 : seulement des favoris nets.
    if (odds[model] < MIN_ODD || odds[model] > MAX_ODD) return null;

    return {
      fixtureId: c.fixtureId,
      homeId: c.homeId,
      awayId: c.awayId,
      homeName: c.homeName,
      awayName: c.awayName,
      kickoff: c.kickoff,
      pick: model,
      pickLabel:
        model === "draw"
          ? "Match nul"
          : model === "home"
            ? `Victoire ${c.homeName}`
            : `Victoire ${c.awayName}`,
      odd: odds[model],
      chance: probs[model],
    };
  } catch (error) {
    console.error("Ticket leg failed:", error instanceof Error ? error.message : error);
    return null;
  }
}

export async function generateDailyTicket(): Promise<{ created: boolean; legs: number; reason?: string }> {
  const today = utcDay(0);
  const sql = getDb();

  const existing = await sql`SELECT 1 AS ok FROM public.daily_ticket WHERE day = ${today}::date LIMIT 1`;
  if (existing[0]) return { created: false, legs: 0, reason: "ALREADY_EXISTS" };

  const candidates = await findCandidates();
  const built = (await Promise.all(candidates.map(buildLeg))).filter((l): l is TicketLeg => l !== null);

  const picked = built
    .sort((a, b) => b.chance - a.chance)
    .slice(0, MAX_LEGS)
    .sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));

  // Un ticket combine au moins deux matchs : sinon, pas de ticket.
  const chosen = picked.length >= MIN_LEGS ? picked : [];

  const totalOdd = chosen.length ? Math.round(chosen.reduce((p, l) => p * l.odd, 1) * 100) / 100 : null;
  const chance = chosen.length ? chosen.reduce((p, l) => p * l.chance, 1) : null;

  await sql`
    INSERT INTO public.daily_ticket (day, legs, total_odd, chance)
    VALUES (${today}::date, ${JSON.stringify(chosen)}::jsonb, ${totalOdd}, ${chance})
    ON CONFLICT (day) DO NOTHING
  `;

  return { created: true, legs: chosen.length };
}

async function readTicket(day: string): Promise<DailyTicket | null> {
  try {
    const rows = (await getDb()`
      SELECT to_char(day, 'YYYY-MM-DD') AS day, legs, total_odd, chance, results, settled_at
      FROM public.daily_ticket WHERE day = ${day}::date LIMIT 1
    `) as Array<{
      day: string;
      legs: TicketLeg[];
      total_odd: string | null;
      chance: string | null;
      results: TicketResult[] | null;
      settled_at: string | Date | null;
    }>;

    const r = rows[0];
    if (!r) return null;

    return {
      day: r.day,
      legs: Array.isArray(r.legs) ? r.legs : [],
      totalOdd: r.total_odd === null ? null : Number(r.total_odd),
      chance: r.chance === null ? null : Number(r.chance),
      results: Array.isArray(r.results) ? r.results : null,
      settled: r.settled_at !== null,
    };
  } catch (error) {
    console.error("Ticket read failed:", error instanceof Error ? error.message : error);
    return null;
  }
}

export async function getDailyTicket(): Promise<DailyTicket | null> {
  return readTicket(utcDay(0));
}

export async function getYesterdayTicket(): Promise<DailyTicket | null> {
  return readTicket(utcDay(-1));
}

type ApiScore = {
  fixture?: { status?: { short?: string } };
  score?: { fulltime?: { home?: number | null; away?: number | null } };
};

const FINISHED = new Set(["FT", "AET", "PEN"]);

// Enregistre les scores des tickets passes (3 tickets maximum par passage).
export async function settleTickets(): Promise<number> {
  const sql = getDb();
  const today = utcDay(0);

  const rows = (await sql`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, legs
    FROM public.daily_ticket
    WHERE settled_at IS NULL
      AND day < ${today}::date
      AND day > ${today}::date - INTERVAL '7 days'
    ORDER BY day DESC
    LIMIT 3
  `) as Array<{ day: string; legs: TicketLeg[] }>;

  let done = 0;

  for (const r of rows) {
    const legs = Array.isArray(r.legs) ? r.legs : [];
    const results: TicketResult[] = [];
    let complete = true;

    for (const l of legs) {
      try {
        const data = (await footballGet("/fixtures", { id: l.fixtureId })) as { response?: ApiScore[] };
        const m = data?.response?.[0];
        const status = m?.fixture?.status?.short;
        const h = m?.score?.fulltime?.home;
        const a = m?.score?.fulltime?.away;

        if (status && FINISHED.has(status) && typeof h === "number" && typeof a === "number") {
          const actual: Pick = h > a ? "home" : h < a ? "away" : "draw";
          results.push({ fixtureId: l.fixtureId, homeGoals: h, awayGoals: a, hit: actual === l.pick });
        } else {
          complete = false;
          break;
        }
      } catch {
        complete = false;
        break;
      }
    }

    if (complete) {
      await sql`
        UPDATE public.daily_ticket
        SET results = ${JSON.stringify(results)}::jsonb, settled_at = NOW()
        WHERE day = ${r.day}::date AND settled_at IS NULL
      `;
      done += 1;
    }
  }

  return done;
}