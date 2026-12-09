"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Lock } from "lucide-react";

type Fixture = {
  fixture: { date: string };
  teams: {
    home: { id: number; name: string; logo: string };
    away: { id: number; name: string; logo: string };
  };
};

export default function LockedMatches({
  excludeHomeId,
  excludeAwayId,
  loggedIn,
}: {
  excludeHomeId: number;
  excludeAwayId: number;
  loggedIn: boolean;
}) {
  const [items, setItems] = useState<Fixture[]>([]);

  useEffect(() => {
    let cancelled = false;

    fetch("/api/fixtures/popular")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !Array.isArray(data?.response)) return;

        const list = (data.response as Fixture[])
          .filter(
            (f) =>
              !(f.teams.home.id === excludeHomeId && f.teams.away.id === excludeAwayId)
          )
          .slice(0, 4);

        setItems(list);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [excludeHomeId, excludeAwayId]);

  if (items.length === 0) return null;

  const target = loggedIn ? "/matches" : "/register";
  const link = (f: Fixture) => {
    if (!loggedIn) return target;
    const q = new URLSearchParams({
      team1: f.teams.home.name,
      team2: f.teams.away.name,
      team1Id: String(f.teams.home.id),
      team2Id: String(f.teams.away.id),
      team1Logo: f.teams.home.logo || "",
      team2Logo: f.teams.away.logo || "",
    });
    return `/matches?${q.toString()}`;
  };
  const label = loggedIn ? "Analyser ce match" : "Voir l'analyse";

  return (
    <div className="mt-6 grid gap-3">
      {items.map((f) => (
        <Link
          key={`${f.teams.home.id}-${f.teams.away.id}-${f.fixture.date}`}
          href={link(f)}
          className="flex items-center gap-3 rounded-2xl border border-white/10 bg-white/5 px-4 py-3 transition hover:bg-white/10"
        >
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-bold text-white">
              {f.teams.home.name} - {f.teams.away.name}
            </div>
            <div className="text-xs text-white/50">
              {new Date(f.fixture.date).toLocaleString("fr-FR", {
                timeZone: "Africa/Douala",
                day: "2-digit",
                month: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
              })}
            </div>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-white/15 px-3 py-1.5 text-xs font-bold text-white/70">
            {!loggedIn && <Lock className="h-3.5 w-3.5" aria-hidden="true" />}
            {label}
          </span>
        </Link>
      ))}
    </div>
  );
}