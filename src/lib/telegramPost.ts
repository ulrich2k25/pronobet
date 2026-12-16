import "server-only";

import { getDb } from "@/lib/db";
import type { DailyProno } from "@/lib/dailyProno";
import { getPronoResults } from "@/lib/pronoResults";

export type TelegramResult = {
  sent: boolean;
  target: "channel" | "test" | "none";
  reason?: string;
};

function siteUrl(): string {
  const raw = process.env.PREDIXFOOT_SITE_URL || "https://pronobet.vercel.app";

  try {
    return new URL(raw).origin;
  } catch {
    return "https://pronobet.vercel.app";
  }
}

const TEASERS: Array<(match: string) => string> = [
  (m) => `\u26BD Prono du jour : ${m}\nLe favori est-il celui que tu crois ?`,
  (m) => `\uD83D\uDD25 ${m}\nTrois issues possibles, une seule est la plus probable. Laquelle ?`,
  (m) => `\uD83D\uDC40 Le prono du jour est en ligne\n${m}`,
  (m) => `\u26BD ${m} : le calcul est fait.\nDécouvre les probabilités avant le coup d'envoi.`,
  (m) => `\uD83C\uDFAF Prono du jour\n${m}\nVa voir ce que disent les chiffres.`,
];

async function buildMessage(p: DailyProno): Promise<string> {
  const when = new Date(p.kickoff).toLocaleString("fr-FR", {
    timeZone: "Africa/Douala",
    weekday: "long",
    day: "2-digit",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  });

  const index = Math.floor(Date.now() / 86400000) % TEASERS.length;
  const match = `${p.homeName} - ${p.awayName}`;

  // Dernier prono termine : affiche seulement s'il est reussi (un prono rate reste sur le site, pas sur Telegram).
  let last = "";

  try {
    const r = await getPronoResults();
    const x = r.items[0];

    if (x && x.hit) {
      last = `Dernier prono : ${x.homeName} ${x.homeGoals}-${x.awayGoals} ${x.awayName} ${
        x.hit ? "\u2705 bien prévu" : "\u274C raté"
      }`;
    }
  } catch {
    last = "";
  }

  const lines = [
    TEASERS[index](match),
    `Coup d'envoi : ${when.charAt(0).toUpperCase() + when.slice(1)}`,
  ];

  if (last) lines.push(last);

  lines.push("", "Prono du jour gratuit sur le site \uD83D\uDC47", `${siteUrl()}/pronos?src=telegram`);

  return lines.join("\n");
}
async function telegramSend(token: string, chatId: string, text: string): Promise<boolean> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      const data = await res.json().catch(() => null);
      console.error("Telegram send failed:", res.status, data?.description ?? "");
      return false;
    }

    return true;
  } catch (error) {
    console.error(
      "Telegram send error:",
      error instanceof Error ? error.message : "UNKNOWN_ERROR"
    );
    return false;
  }
}

export async function postDailyProno(prono: DailyProno): Promise<TelegramResult> {
  const token = process.env.TELEGRAM_BOT_TOKEN;

  if (!token) {
    return { sent: false, target: "none", reason: "TOKEN_MISSING" };
  }

  const today = new Date().toISOString().slice(0, 10);

  // On n'annonce que le prono calcule aujourd'hui, jamais un ancien.
  if (prono.day !== today) {
    return { sent: false, target: "none", reason: "NOT_TODAY" };
  }

  const text = await buildMessage(prono);

  // Mode test : le message va uniquement dans la conversation privee.
  if (process.env.TELEGRAM_POST_ENABLED !== "true") {
    const testId = process.env.TELEGRAM_TEST_CHAT_ID;

    if (!testId) {
      return { sent: false, target: "none", reason: "POST_DISABLED" };
    }

    const ok = await telegramSend(token, testId, "[TEST]\n" + text);
    return { sent: ok, target: "test" };
  }

  const channel = process.env.TELEGRAM_CHANNEL_ID;

  if (!channel) {
    return { sent: false, target: "none", reason: "CHANNEL_MISSING" };
  }

  // Reserve l'envoi avant de publier : pas de doublon, meme avec deux appels simultanes.
  const sql = getDb();
  const claimed = await sql`
    UPDATE public.daily_prono
    SET telegram_sent_at = NOW()
    WHERE day = ${today}::date AND telegram_sent_at IS NULL
    RETURNING day
  `;

  if (!claimed[0]) {
    return { sent: false, target: "channel", reason: "ALREADY_SENT" };
  }

  const ok = await telegramSend(token, channel, text);

  if (!ok) {
    await sql`UPDATE public.daily_prono SET telegram_sent_at = NULL WHERE day = ${today}::date`;
  }

  return { sent: ok, target: "channel" };
}

// Message de remplacement : seulement les jours sans prono.
const NO_PRONO_TEXT = "Pas de prono aujourd'hui : aucun grand match au programme. Retour demain \u26BD";

export async function postNoPronoNotice(): Promise<TelegramResult> {
  const token = process.env.TELEGRAM_BOT_TOKEN;

  if (!token) {
    return { sent: false, target: "none", reason: "TOKEN_MISSING" };
  }

  const today = new Date().toISOString().slice(0, 10);
  const sql = getDb();

  // Garde-fou : si un prono existe pour aujourd'hui, on n'envoie rien.
  const exists = await sql`SELECT 1 AS ok FROM public.daily_prono WHERE day = ${today}::date LIMIT 1`;
  if (exists[0]) {
    return { sent: false, target: "none", reason: "PRONO_EXISTS" };
  }

  // Mode test : le message va uniquement dans la conversation privee.
  if (process.env.TELEGRAM_POST_ENABLED !== "true") {
    const testId = process.env.TELEGRAM_TEST_CHAT_ID;

    if (!testId) {
      return { sent: false, target: "none", reason: "POST_DISABLED" };
    }

    const ok = await telegramSend(token, testId, "[TEST]\n" + NO_PRONO_TEXT);
    return { sent: ok, target: "test" };
  }

  const channel = process.env.TELEGRAM_CHANNEL_ID;

  if (!channel) {
    return { sent: false, target: "none", reason: "CHANNEL_MISSING" };
  }

  // Un seul envoi par jour, meme si la tache tourne deux fois.
  const claimed = await sql`
    INSERT INTO public.telegram_notice (day) VALUES (${today}::date)
    ON CONFLICT (day) DO NOTHING
    RETURNING day
  `;

  if (!claimed[0]) {
    return { sent: false, target: "channel", reason: "ALREADY_SENT" };
  }

  const ok = await telegramSend(token, channel, NO_PRONO_TEXT);

  if (!ok) {
    await sql`DELETE FROM public.telegram_notice WHERE day = ${today}::date`;
  }

  return { sent: ok, target: "channel" };
}