import Link from "next/link";
import { cookies } from "next/headers";

import { getDailyProno } from "@/lib/dailyProno";
import LockedMatches from "@/components/LockedMatches";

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

export default async function PronosPage() {
  const prono = await getDailyProno();
  const loggedIn = Boolean((await cookies()).get("pb_token")?.value);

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

        {loggedIn && (
          <Link
            href={`/matches?${new URLSearchParams({ team1: prono.homeName, team2: prono.awayName, team1Id: String(prono.homeId), team2Id: String(prono.awayId), team1Logo: prono.homeLogo, team2Logo: prono.awayLogo }).toString()}`}
            className="mt-6 flex min-h-[52px] w-full items-center justify-center rounded-[15px] bg-[#C9F76B] px-5 text-sm font-black text-[#0B170D] transition hover:bg-[#D9FF94]"
          >
            Analyser ce match en détail
          </Link>
        )}

        {!loggedIn && (
          <Link
            href="/register"
            className="mt-6 flex min-h-[52px] w-full items-center justify-center rounded-[15px] bg-[#C9F76B] px-5 text-sm font-black text-[#0B170D] transition hover:bg-[#D9FF94]"
          >
            S&apos;inscrire gratuitement
          </Link>
        )}
      </section>

      <div className="mt-8">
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
    </main>
  );
}