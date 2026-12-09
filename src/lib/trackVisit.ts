import "server-only";

import { headers } from "next/headers";
import { getDb } from "@/lib/db";

// Ignore les robots (dont l'apercu de lien de Telegram) pour ne compter que de vraies visites.
const BOT = /bot|crawl|spider|preview|facebookexternalhit|slurp|curl|wget|headless/i;

export async function trackVisit(src: string | undefined): Promise<void> {
  if (!src) return;

  const clean = src.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 30);
  if (!clean) return;

  try {
    const ua = (await headers()).get("user-agent") || "";
    if (!ua || BOT.test(ua)) return;

    await getDb()`INSERT INTO public.visit_sources (src) VALUES (${clean})`;
  } catch (error) {
    console.error("Visit tracking failed:", error instanceof Error ? error.message : error);
  }
}