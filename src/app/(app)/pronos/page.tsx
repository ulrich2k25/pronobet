import Link from "next/link";
import { cookies } from "next/headers";
import jwt from "jsonwebtoken";

import { getDailyProno } from "@/lib/dailyProno";
import { getPronoResults, type PronoResultItem } from "@/lib/pronoResults";
import { getDailyTicket, getYesterdayTicket } from "@/lib/dailyTicket";
import { getDb } from "@/lib/db";
import LockedMatches from "@/components/LockedMatches";
import { trackVisit } from "@/lib/trackVisit";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Pronos du jour | PronoBet",
  description:
    "Le prono du jour calculé à partir des résultats récents : probabilités de victoire, nul et défaite.",
};

function fmt(value: string) {
  return new Date(value).toLocaleString("fr-FR", {
    timeZone: "Africa/Douala",
    weekday: "long",
    day: "2-digit",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function odd(n: number) {
  return n.toFixed(2).replace(".", ",");
}

function legDate(value: string) {
  const s = new Date(value).toLocaleString("fr-FR", {
    timeZone: "Africa/Douala",
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function ResultRow({ r }: { r: PronoResultItem }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 break-words text-sm font-bold text-white">
          {r.homeName} {r.homeGoals} - {r.awayGoals} {r.awayName}
        </div>
        <span
          className={
            r.hit
              ? "shrink-0 rounded-full bg-[#C9F76B]/15 px-3 py-1 text-xs font-bold text-[#C9F76B]"
              : "shrink-0 rounded-full bg-white/10 px-3 py-1 text-xs font-bold text-white/70"
          }
        >
          {r.hit ? "Bien prévu" : "Raté"}
        </span>
      </div>
      <div className="mt-1 text-xs text-white/50">
        {r.matchDay.slice(8, 10)}/{r.matchDay.slice(5, 7)} · {r.outcomeLabel} · annoncé à {r.announced} %
      </div>
    </div>
  );
}
export default async function PronosPage({ searchParams }: { searchParams: Promise<{ src?: string }> }) {
  await trackVisit((await searchParams).src);
  const prono = await getDailyProno();
  const token = (await cookies()).get("pb_token")?.value;
  let userId: string | null = null;

  try {
    const secret = process.env.JWT_SECRET;
    const payload = token && secret ? jwt.verify(token, secret) : null;

    if (payload && typeof payload !== "string" && typeof payload.sub === "string") {
      userId = payload.sub;
    }
  } catch {
    userId = null;
  }

  const loggedIn = userId !== null;
  let fullAccess = false;

  if (userId) {
    try {
      const rows = await getDb()`
        SELECT
          EXISTS (SELECT 1 FROM public.admin_users WHERE user_id = ${userId}) AS is_admin,
          EXISTS (SELECT 1 FROM public.subscriptions WHERE user_id = ${userId} AND status = 'active'
                  AND current_period_start <= NOW() AND current_period_end > NOW()) AS premium
      `;
      const r = rows[0] as { is_admin: boolean; premium: boolean };
      fullAccess = r.is_admin || r.premium;
    } catch {
      fullAccess = false;
    }
  }

  if (!prono) {
    return (
      <main className="mx-auto w-full max-w-[760px] py-8 text-white">
        <h1 className="text-3xl font-black">Prono du jour</h1>
        <p className="mt-4 text-white/70">
          Le prono du jour n&apos;est pas encore disponible. Reviens dans quelques minutes.
        </p>
        <Link href="/matches" className="mt-6 inline-block font-bold text-[#C9F76B]">
          Analyser un match
        </Link>
      </main>
    );
  }

  const results = await getPronoResults();
  const ticket = loggedIn ? await getDailyTicket() : null;
  const yesterday = await getYesterdayTicket();
  const yHits = yesterday?.results?.filter((x) => x.hit).length ?? 0;
  const yTotal = yesterday?.results?.length ?? 0;
  const yWon = Boolean(yesterday?.settled) && yTotal > 0 && yHits === yTotal;

  const p = prono.prediction;

  const cards: Array<[string, string, number]> = [
    ["1", `Victoire ${prono.homeName}`, Math.round(p.probs.home * 100)],
    ["N", "Match nul", Math.round(p.probs.draw * 100)],
    ["2", `Victoire ${prono.awayName}`, Math.round(p.probs.away * 100)],
  ];

  return (
    <main className="mx-auto w-full max-w-[760px] py-6 text-white">
      <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#C9F76B]">
        Prono du jour
      </p>
      <h1 className="mt-2 text-3xl font-black leading-tight sm:text-4xl">
        {prono.homeName} - {prono.awayName}
      </h1>
      <p className="mt-2 text-sm text-white/60 first-letter:uppercase">{fmt(prono.kickoff)}</p>

      <section className="mt-6 rounded-3xl border border-[#354A3B] bg-[#142019] p-5 sm:p-7">
        <div className="flex items-center justify-around gap-4">
          {[
            { logo: prono.homeLogo, name: prono.homeName },
            { logo: prono.awayLogo, name: prono.awayName },
          ].map((t) => (
            <div key={t.name} className="flex min-w-0 flex-col items-center gap-2 text-center">
              {t.logo ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={t.logo} alt={`Logo ${t.name}`} className="h-14 w-14 object-contain" />
              ) : null}
              <span className="max-w-[140px] truncate text-sm font-bold">{t.name}</span>
            </div>
          ))}
        </div>

        <div className="mt-6 grid gap-3 sm:grid-cols-3">
          {cards.map(([tag, label, value]) => (
            <div key={tag} className="rounded-2xl border border-white/10 bg-black/20 p-4">
              <div className="text-xs text-white/60">{label}</div>
              <div className="mt-1 text-3xl font-black text-[#E2FFAD]">{value}%</div>
              <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/10">
                <div className="h-full rounded-full bg-[#C9F76B]" style={{ width: `${value}%` }} />
              </div>
            </div>
          ))}
        </div>

        <p className="mt-4 text-xs leading-5 text-white/55">
          Probabilités estimées à partir des résultats récents des deux équipes. Ce ne sont pas des
          certitudes : aucune issue n&apos;est garantie.
        </p>
      </section>

      {loggedIn && (
        <Link
          href={`/matches?${new URLSearchParams({ team1: prono.homeName, team2: prono.awayName, team1Id: String(prono.homeId), team2Id: String(prono.awayId), team1Logo: prono.homeLogo, team2Logo: prono.awayLogo }).toString()}`}
          className="mt-4 flex min-h-[52px] w-full items-center justify-center rounded-[15px] bg-[#C9F76B] px-5 text-center text-sm font-black text-[#0B170D] transition hover:bg-[#D9FF94]"
        >
          Analyser {prono.homeName} - {prono.awayName} en détail
        </Link>
      )}
      <section className="mt-8">
        <h2 className="text-lg font-extrabold">Ticket du jour</h2>
        {!loggedIn ? (
          <div className="mt-3 rounded-2xl border border-white/10 bg-white/5 p-4">
            <p className="text-sm leading-6 text-white/70">
              Notre sélection du jour : jusqu&apos;à 3 matchs, avec les cotes.
            </p>
            <Link
              href="/register"
              className="mt-4 flex min-h-[52px] w-full items-center justify-center rounded-[15px] bg-[#C9F76B] px-5 text-sm font-black text-[#0B170D] transition hover:bg-[#D9FF94]"
            >
              Créer un compte gratuit pour le voir
            </Link>
          </div>
        ) : !ticket ? (
          <p className="mt-3 text-sm text-white/60">
            Le ticket du jour n&apos;est pas encore prêt. Reviens dans la matinée.
          </p>
        ) : ticket.legs.length === 0 ? (
          <p className="mt-3 text-sm text-white/60">
            Pas de ticket aujourd&apos;hui : aucun match ne remplit nos critères.
          </p>
        ) : (
          <div className="mt-3 overflow-hidden rounded-2xl border border-[#5E7F43] bg-[linear-gradient(160deg,#1D321F_0%,#0E1A12_100%)] shadow-[0_14px_36px_rgba(0,0,0,0.30)]">
            <div className="divide-y divide-white/10">
              <div className="px-4 py-3.5">
                <div className="break-words text-sm font-bold text-white">
                  {ticket.legs[0].homeName} - {ticket.legs[0].awayName}
                </div>
                <div className="mt-1 text-xs text-white/50">{legDate(ticket.legs[0].kickoff)}</div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                  <span className="break-words text-sm text-white/80">{ticket.legs[0].pickLabel}</span>
                  <span className="shrink-0 rounded-full bg-[#C9F76B]/15 px-3 py-1 text-sm font-black text-[#C9F76B]">
                    {odd(ticket.legs[0].odd)}
                  </span>
                </div>
              </div>

              {!fullAccess &&
                ticket.legs.slice(1).map((l, i) => (
                  <Link
                    key={l.fixtureId}
                    href="/abonnement"
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5 transition hover:bg-white/[0.04]"
                  >
                    <span className="text-sm text-white/60">Match {i + 2} verrouillé</span>
                    <span className="shrink-0 rounded-full border border-[#C9F76B]/40 px-3 py-1 text-xs font-bold text-[#C9F76B]">
                      Débloquer avec Premium
                    </span>
                  </Link>
                ))}

              {fullAccess && ticket.legs.length > 1 && (
                <details className="group">
                  <summary className="flex min-h-[48px] cursor-pointer list-none items-center justify-center px-4 text-sm font-bold text-[#C9F76B] transition hover:bg-white/[0.04] [&::-webkit-details-marker]:hidden">
                    <span className="group-open:hidden">Voir les autres matchs ({ticket.legs.length - 1})</span>
                    <span className="hidden group-open:inline">Replier</span>
                  </summary>
                  <div className="divide-y divide-white/10 border-t border-white/10">
                    {ticket.legs.slice(1).map((l) => (
                      <div key={l.fixtureId} className="px-4 py-3.5">
                        <div className="break-words text-sm font-bold text-white">
                          {l.homeName} - {l.awayName}
                        </div>
                        <div className="mt-1 text-xs text-white/50">{legDate(l.kickoff)}</div>
                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                          <span className="break-words text-sm text-white/80">{l.pickLabel}</span>
                          <span className="shrink-0 rounded-full bg-[#C9F76B]/15 px-3 py-1 text-sm font-black text-[#C9F76B]">
                            {odd(l.odd)}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </div>

            <div className="border-t border-[#5E7F43]/60 bg-black/30 px-4 py-3.5">
              {fullAccess && ticket.totalOdd ? (
                <>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm text-white/70">
                      Cote totale ({ticket.legs.length} match{ticket.legs.length > 1 ? "s" : ""})
                    </span>
                    <span className="text-xl font-black text-[#E2FFAD]">{odd(ticket.totalOdd)}</span>
                  </div>
                  <p className="mt-1.5 text-xs leading-5 text-white/55">
                    Ta sélection du jour est prête. À toi de jouer sur 1xBet.
                  </p>
                </>
              ) : (
                <p className="text-sm leading-6 text-white/70">
                  Débloque tout le ticket et la cote totale avec Premium.
                </p>
              )}
            </div>

            <div className="p-4">
              <a
                href="https://reffpa.com/L?tag=d_6475494m_2896c_Pronobet&site=6475494&ad=2896"
                target="_blank"
                rel="sponsored noopener"
                aria-label="Parier ici (lien partenaire, nouvel onglet)"
                className="pb-bet-cta"
              >
                <span className="pb-bet-cta__label">PARIER ICI</span>
                <span className="pb-bet-cta__sub">+18 ans · Jouer comporte des risques</span>
              </a>
            </div>
          </div>
        )}
      </section>
      {yesterday && yesterday.legs.length > 0 && (
        <section className="mt-8">
          <h2 className="text-lg font-extrabold">Ticket d&apos;hier</h2>
          <p className={yesterday.settled ? (yWon ? "mt-1 text-sm font-bold text-[#C9F76B]" : "mt-1 text-sm font-bold text-white/70") : "mt-1 text-sm text-white/60"}>
            {yesterday.settled
              ? `${yWon ? "Ticket gagné" : "Ticket perdu"} · ${yHits} sur ${yTotal} bien prévus`
              : "Résultat en attente."}
          </p>
          <div className="mt-3 grid gap-3">
            {yesterday.legs.map((l) => {
              const r = yesterday.results?.find((x) => x.fixtureId === l.fixtureId);
              return (
                <div key={l.fixtureId} className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 break-words text-sm font-bold text-white">
                      {l.homeName} {r ? `${r.homeGoals} - ${r.awayGoals}` : "-"} {l.awayName}
                    </div>
                    <span
                      className={
                        r && r.hit
                          ? "shrink-0 rounded-full bg-[#C9F76B]/15 px-3 py-1 text-xs font-bold text-[#C9F76B]"
                          : "shrink-0 rounded-full bg-white/10 px-3 py-1 text-xs font-bold text-white/70"
                      }
                    >
                      {r ? (r.hit ? "Bien prévu" : "Raté") : "En attente"}
                    </span>
                  </div>
                  <div className="mt-1 break-words text-xs text-white/50">
                    {l.pickLabel} · cote {odd(l.odd)}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
      {results.items.length > 0 && (
        <section className="mt-8">
          <h2 className="text-lg font-extrabold">Dernier résultat</h2>
          <p className="mt-1 text-sm text-white/60">
            Bien prévu : l&apos;issue que nous donnions comme la plus probable s&apos;est réalisée.
          </p>
          {results.total >= 30 && (
            <p className="mt-2 text-sm font-bold text-[#C9F76B]">
              Bien prévu : {results.hits} sur {results.total}
            </p>
          )}
          <div className="mt-4">
            <ResultRow r={results.items[0]} />
          </div>
          {results.items.length > 1 && (
            <details className="mt-3">
              <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-center rounded-2xl border border-white/10 px-4 text-sm font-bold text-[#C9F76B] transition hover:bg-white/5 [&::-webkit-details-marker]:hidden">
                Voir les résultats précédents ({Math.min(results.items.length - 1, 9)})
              </summary>
              <div className="mt-3 grid gap-3">
                {results.items.slice(1, 10).map((r) => (
                  <ResultRow key={r.day} r={r} />
                ))}
              </div>
            </details>
          )}
        </section>
      )}

      <section className="mt-8">
        <h2 className="text-lg font-extrabold">Autres matchs à venir</h2>
        <p className="mt-1 text-sm text-white/60">
          {loggedIn
            ? "Choisis un match pour lancer son analyse complète."
            : "Crée un compte gratuit : 3 analyses complètes offertes (buts attendus, chance de marquer, matchs étudiés)."}
        </p>

        <LockedMatches
          excludeHomeId={prono.homeId}
          excludeAwayId={prono.awayId}
          loggedIn={loggedIn}
        />

        {!loggedIn && (
          <Link
            href="/register"
            className="mt-6 flex min-h-[52px] w-full items-center justify-center rounded-[15px] bg-[#C9F76B] px-5 text-sm font-black text-[#0B170D] transition hover:bg-[#D9FF94]"
          >
            S&apos;inscrire gratuitement
          </Link>
        )}
      </section>

      {!(loggedIn && ticket && ticket.legs.length > 0) && (<div className="mt-8">
        <a
          href="https://reffpa.com/L?tag=d_6475494m_2896c_Pronobet&site=6475494&ad=2896"
          target="_blank"
          rel="sponsored noopener"
          aria-label="Parier ici (lien partenaire, nouvel onglet)"
          className="pb-bet-cta"
        >
          <span className="pb-bet-cta__label">PARIER ICI</span>
          <span className="pb-bet-cta__sub">+18 ans · Jouer comporte des risques</span>
        </a>
      </div>)}
    </main>
  );
}