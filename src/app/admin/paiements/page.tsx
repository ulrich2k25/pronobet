import Link from "next/link";
import { notFound } from "next/navigation";

import { getAdminSession } from "@/lib/adminAuth";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;
const STATUSES = ["pending", "successful", "failed", "canceled", "refunded"];

type Props = {
  searchParams: Promise<{ status?: string; q?: string; page?: string }>;
};

type PaymentRow = {
  id: string;
  username: string | null;
  external_reference: string;
  provider_transaction_id: string | null;
  amount_xaf: number;
  status: string;
  created_at: string | Date;
  confirmed_at: string | Date | null;
};

type EventRow = {
  id: string;
  event_type: string;
  provider_transaction_id: string | null;
  processing_status: string;
  last_error: string | null;
  received_at: string | Date;
};

function fmt(value: string | Date | null) {
  if (!value) return "-";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleString("fr-FR", {
    timeZone: "Africa/Douala",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default async function AdminPaiementsPage({ searchParams }: Props) {
  const admin = await getAdminSession();
  if (!admin) notFound();

  const params = await searchParams;
  const status = STATUSES.includes(params.status ?? "") ? params.status! : null;
  const q = (params.q ?? "").trim().slice(0, 100);
  const pattern = q ? `%${q}%` : null;
  const page = Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1);
  const offset = (page - 1) * PAGE_SIZE;

  const sql = getDb();

  let sources: Array<{ src: string; visits: number | string }> = [];

  try {
    sources = (await sql`
      SELECT src, COUNT(*) AS visits
      FROM public.visit_sources
      WHERE created_at > NOW() - INTERVAL '7 days'
      GROUP BY src
      ORDER BY visits DESC
      LIMIT 10
    `) as typeof sources;
  } catch {
    sources = [];
  }
  const [stats, payments, totalRows, events] = await Promise.all([
    sql`
      SELECT
        (SELECT COUNT(*) FROM public.users) AS users,
        (SELECT COUNT(*) FROM public.subscriptions
           WHERE status = 'active' AND current_period_end > NOW()) AS active_subs,
        (SELECT COUNT(*) FROM public.payments WHERE status = 'successful') AS successful,
        (SELECT COUNT(*) FROM public.payments WHERE status = 'pending') AS pending,
        (SELECT COALESCE(SUM(amount_xaf), 0) FROM public.payments
           WHERE status = 'successful') AS revenue
    `,
    sql`
      SELECT p.id, u.username, p.external_reference, p.provider_transaction_id,
             p.amount_xaf, p.status, p.created_at, p.confirmed_at
      FROM public.payments p
      LEFT JOIN public.users u ON u.id = p.user_id
      WHERE (${status}::text IS NULL OR p.status = ${status}::text)
        AND (${pattern}::text IS NULL
             OR p.external_reference ILIKE ${pattern}::text
             OR u.username ILIKE ${pattern}::text
             OR p.provider_transaction_id ILIKE ${pattern}::text)
      ORDER BY p.created_at DESC
      LIMIT ${PAGE_SIZE} OFFSET ${offset}
    `,
    sql`
      SELECT COUNT(*) AS total
      FROM public.payments p
      LEFT JOIN public.users u ON u.id = p.user_id
      WHERE (${status}::text IS NULL OR p.status = ${status}::text)
        AND (${pattern}::text IS NULL
             OR p.external_reference ILIKE ${pattern}::text
             OR u.username ILIKE ${pattern}::text
             OR p.provider_transaction_id ILIKE ${pattern}::text)
    `,
    sql`
      SELECT id, event_type, provider_transaction_id, processing_status,
             last_error, received_at
      FROM public.saspay_webhook_events
      ORDER BY received_at DESC
      LIMIT 20
    `,
  ]);

  const s = stats[0] as Record<string, string | number>;
  const total = Number((totalRows[0] as { total: string | number }).total);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const link = (p: number) => {
    const sp = new URLSearchParams();
    if (status) sp.set("status", status);
    if (q) sp.set("q", q);
    sp.set("page", String(p));
    return `/admin/paiements?${sp.toString()}`;
  };

  const cards: Array<[string, string]> = [
    ["Utilisateurs", Number(s.users).toLocaleString("fr-FR")],
    ["Abonnements actifs", Number(s.active_subs).toLocaleString("fr-FR")],
    ["Paiements réussis", Number(s.successful).toLocaleString("fr-FR")],
    ["En attente", Number(s.pending).toLocaleString("fr-FR")],
    ["Revenus (FCFA)", Number(s.revenue).toLocaleString("fr-FR")],
  ];

  return (
    <main className="mx-auto w-full max-w-[1100px] px-4 py-8 text-white">
      <div className="mb-6 flex items-center justify-between gap-3">
        <h1 className="text-2xl font-black">Paiements</h1>
        <Link href="/admin" className="text-sm text-lime-300 hover:underline">
          Retour admin
        </Link>
      </div>

      <section className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {cards.map(([label, value]) => (
          <div key={label} className="rounded-2xl border border-white/10 bg-white/5 p-4">
            <div className="text-xs text-white/60">{label}</div>
            <div className="mt-1 text-xl font-bold">{value}</div>
          </div>
        ))}
      </section>

      <section className="mt-6 rounded-2xl border border-white/10 bg-white/5 p-4">
        <h2 className="text-sm font-bold">Visites par source (7 jours)</h2>
        {sources.length === 0 ? (
          <p className="mt-2 text-xs text-white/60">Aucune visite enregistrée.</p>
        ) : (
          <ul className="mt-2 grid gap-1 text-sm">
            {sources.map((s) => (
              <li key={s.src} className="flex justify-between gap-3">
                <span className="break-all">{s.src}</span>
                <span className="font-bold">{Number(s.visits).toLocaleString("fr-FR")}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <form method="get" className="mt-6 flex flex-wrap gap-2">
        <input
          name="q"
          defaultValue={q}
          placeholder="Utilisateur, référence ou transaction"
          className="min-w-[240px] flex-1 rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-sm"
        />
        <select
          name="status"
          defaultValue={status ?? ""}
          className="rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-sm"
        >
          <option value="">Tous les statuts</option>
          {STATUSES.map((st) => (
            <option key={st} value={st}>
              {st}
            </option>
          ))}
        </select>
        <button className="rounded-xl bg-lime-400 px-4 py-2 text-sm font-bold text-black">
          Filtrer
        </button>
      </form>

      <p className="mt-3 text-xs text-white/60">{total} résultat(s)</p>

      <div className="mt-2 overflow-x-auto rounded-2xl border border-white/10">
        <table className="w-full min-w-[800px] text-left text-sm">
          <thead className="bg-white/5 text-xs text-white/60">
            <tr>
              <th className="p-3">Date</th>
              <th className="p-3">Utilisateur</th>
              <th className="p-3">Référence</th>
              <th className="p-3">Transaction</th>
              <th className="p-3">Montant</th>
              <th className="p-3">Statut</th>
              <th className="p-3">Confirmé le</th>
            </tr>
          </thead>
          <tbody>
            {(payments as PaymentRow[]).map((p) => (
              <tr key={p.id} className="border-t border-white/10">
                <td className="p-3">{fmt(p.created_at)}</td>
                <td className="p-3">{p.username ?? "-"}</td>
                <td className="p-3 font-mono text-xs">{p.external_reference}</td>
                <td className="p-3 font-mono text-xs">{p.provider_transaction_id ?? "-"}</td>
                <td className="p-3">{p.amount_xaf.toLocaleString("fr-FR")} FCFA</td>
                <td className="p-3 font-semibold">{p.status}</td>
                <td className="p-3">{fmt(p.confirmed_at)}</td>
              </tr>
            ))}
            {payments.length === 0 && (
              <tr>
                <td colSpan={7} className="p-6 text-center text-white/60">
                  Aucun paiement.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="mt-4 flex items-center justify-between text-sm">
        {page > 1 ? (
          <Link href={link(page - 1)} className="text-lime-300">
            Précédent
          </Link>
        ) : (
          <span />
        )}
        <span className="text-white/60">
          Page {page} / {pages}
        </span>
        {page < pages ? (
          <Link href={link(page + 1)} className="text-lime-300">
            Suivant
          </Link>
        ) : (
          <span />
        )}
      </div>

      <h2 className="mt-10 text-lg font-bold">Événements webhook SasPay (20 derniers)</h2>
      <div className="mt-2 overflow-x-auto rounded-2xl border border-white/10">
        <table className="w-full min-w-[700px] text-left text-sm">
          <thead className="bg-white/5 text-xs text-white/60">
            <tr>
              <th className="p-3">Reçu le</th>
              <th className="p-3">Événement</th>
              <th className="p-3">Transaction</th>
              <th className="p-3">Traitement</th>
              <th className="p-3">Erreur</th>
            </tr>
          </thead>
          <tbody>
            {(events as EventRow[]).map((e) => (
              <tr key={e.id} className="border-t border-white/10">
                <td className="p-3">{fmt(e.received_at)}</td>
                <td className="p-3">{e.event_type}</td>
                <td className="p-3 font-mono text-xs">{e.provider_transaction_id ?? "-"}</td>
                <td className="p-3 font-semibold">{e.processing_status}</td>
                <td className="p-3 text-xs text-white/60">{e.last_error ?? "-"}</td>
              </tr>
            ))}
            {events.length === 0 && (
              <tr>
                <td colSpan={5} className="p-6 text-center text-white/60">
                  Aucun événement.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </main>
  );
}