import Link from "next/link";
import { ArrowLeft, CalendarDays, ChevronDown, Crown, ReceiptText, ShieldCheck, Sparkles } from "lucide-react";
import { cookies } from "next/headers";
import jwt from "jsonwebtoken";
import { getDb } from "@/lib/db";
import SasPayCheckout from "@/components/SasPayCheckout";

export const dynamic = "force-dynamic";

type PageProps = {
  searchParams: Promise<{
    next?: string;
    payment_ref?: string;
  }>;
};

type SubscriptionStatus =
  | "active"
  | "expired"
  | "inactive"
  | "canceled"
  | "unavailable"
  | "guest";

type SubscriptionInfo = {
  status: SubscriptionStatus;
  start: string | null;
  end: string | null;
  remaining: string | null;
  lastPayment: {
    amount: number;
    status: string;
    date: string;
  } | null;
};

function formatDate(value: string | null) {
  if (!value) return "Non disponible";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "Non disponible";
  }

  return date.toLocaleString("fr-FR", {
    timeZone: "Africa/Douala",
    day: "2-digit",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatRemaining(end: number, now: number) {
  const diff = end - now;

  if (diff <= 0) return "Expiré";

  const day = 24 * 60 * 60 * 1000;
  const hour = 60 * 60 * 1000;
  const minute = 60 * 1000;

  if (diff >= day) {
    const count = Math.ceil(diff / day);
    return `${count} jour${count > 1 ? "s" : ""} restant${count > 1 ? "s" : ""}`;
  }

  if (diff >= hour) {
    const count = Math.ceil(diff / hour);
    return `${count} heure${count > 1 ? "s" : ""} restante${count > 1 ? "s" : ""}`;
  }

  const count = Math.ceil(diff / minute);

  return `${count} minute${count > 1 ? "s" : ""} restante${count > 1 ? "s" : ""}`;
}

function safeBackPath(next?: string) {
  if (
    !next ||
    !next.startsWith("/") ||
    next.startsWith("//") ||
    next.includes("\\")
  ) {
    return "/matches";
  }

  try {
    const url = new URL(next, "https://predixfoot.local");

    if (url.origin !== "https://predixfoot.local") {
      return "/matches";
    }

    if (url.pathname.startsWith("/abonnement")) {
      return "/matches";
    }

    // Ne pas relancer automatiquement une analyse au retour.
    url.searchParams.delete("from");

    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/matches";
  }
}

async function getSubscriptionInfo(): Promise<SubscriptionInfo> {
  const empty: SubscriptionInfo = {
    status: "guest",
    start: null,
    end: null,
    remaining: null,
    lastPayment: null,
  };

  const cookieStore = await cookies();
  const token = cookieStore.get("pb_token")?.value;

  if (!token) return empty;

  const secret = process.env.JWT_SECRET;

  if (!secret) {
    return { ...empty, status: "unavailable" };
  }

  let userId: string;

  try {
    const payload = jwt.verify(token, secret);

    if (
      typeof payload === "string" ||
      typeof payload.sub !== "string" ||
      !payload.sub
    ) {
      return empty;
    }

    userId = payload.sub;
  } catch {
    return empty;
  }

  try {
    const sql = getDb();

    const subRows = await sql`
      SELECT status, current_period_start, current_period_end
      FROM public.subscriptions
      WHERE user_id = ${userId}
      LIMIT 1
    `;
    const data = subRows[0] as
      | {
          status: string;
          current_period_start: string | Date | null;
          current_period_end: string | Date | null;
        }
      | undefined;

    const now = Date.now();

    const start = data?.current_period_start
      ? new Date(data.current_period_start).toISOString()
      : null;
    const end = data?.current_period_end
      ? new Date(data.current_period_end).toISOString()
      : null;

    const startMs = start ? Date.parse(start) : NaN;
    const endMs = end ? Date.parse(end) : NaN;

    const active =
      data?.status === "active" &&
      Number.isFinite(startMs) &&
      Number.isFinite(endMs) &&
      startMs <= now &&
      endMs > now;

    const expired =
      data?.status === "expired" ||
      (data?.status === "active" && Number.isFinite(endMs) && endMs <= now);

    const status: SubscriptionStatus = active
      ? "active"
      : expired
        ? "expired"
        : data?.status === "canceled"
          ? "canceled"
          : "inactive";

    let payment: { amount_xaf: number; status: string; created_at: string } | null = null;
    let paymentError = false;

    try {
      const payRows = await sql`
        SELECT amount_xaf, status, created_at
        FROM public.payments
        WHERE user_id = ${userId}
        ORDER BY created_at DESC
        LIMIT 1
      `;
      const row = payRows[0] as
        | { amount_xaf: number; status: string; created_at: string | Date }
        | undefined;
      if (row) {
        payment = {
          amount_xaf: row.amount_xaf,
          status: row.status,
          created_at: new Date(row.created_at).toISOString(),
        };
      }
    } catch (e) {
      paymentError = true;
      console.error("Payment lookup error:", e instanceof Error ? e.message : e);
    }
    return {
      status,
      start,
      end,
      remaining: active ? formatRemaining(endMs, now) : null,
      lastPayment:
        paymentError || !payment
          ? null
          : {
              amount: payment.amount_xaf,
              status: payment.status,
              date: payment.created_at,
            },
    };
  } catch (error) {
    console.error("Subscription page error:", error);
    return { ...empty, status: "unavailable" };
  }
}

export default async function AbonnementPage({ searchParams }: PageProps) {
  const params = await searchParams;
  const backHref = safeBackPath(params.next);

  const info = await getSubscriptionInfo();

  const active = info.status === "active";
  const expired = info.status === "expired";
  const guest = info.status === "guest";
  const unavailable = info.status === "unavailable";

  const statusLabel = active
    ? "Premium actif"
    : expired
      ? "Abonnement expiré"
      : info.status === "canceled"
        ? "Abonnement annulé"
        : unavailable
          ? "Statut indisponible"
          : guest
            ? "Connexion nécessaire"
            : "Aucun abonnement actif";

  const statusColor = active
    ? "border-[#779D52] bg-[#2B4327] text-[#DFFFAB]"
    : expired
      ? "border-[#985F56] bg-[#402724] text-[#FFC6B9]"
      : "border-[#57705A] bg-[#223226] text-[#CAD8C7]";

  return (
    <main className="mx-auto w-full max-w-[1050px] min-w-0 pb-8 text-[#F3F8EF]">
      <header className="relative mb-6 overflow-hidden rounded-[26px] border border-[#516640] bg-[linear-gradient(120deg,#263B24_0%,#142319_55%,#0D1912_100%)] px-5 py-7 shadow-[0_20px_50px_rgba(0,0,0,0.16)] sm:mb-8 sm:rounded-[30px] sm:px-9 sm:py-9">
        <div aria-hidden="true" className="pointer-events-none absolute -right-14 -top-28 h-80 w-80 rounded-full bg-[#C9F76B]/[0.10] blur-[75px]" />
        <div className="relative">
          <div className="inline-flex items-center gap-2 rounded-full border border-[#7FA15A] bg-[#C9F76B]/[0.10] px-3 py-1.5 text-[11px] font-extrabold uppercase tracking-[0.16em] text-[#C9F76B]"><Crown size={14} aria-hidden="true" /> MATCH LAB <span className="text-[#75926D]">/</span> PREMIUM</div>
          <h1 className="mt-5 text-[36px] font-black leading-[1.04] tracking-[-0.045em] sm:text-[50px]">Votre accès<span className="text-[#C9F76B]"> Premium.</span></h1>
          <p className="mt-3 max-w-[620px] text-sm leading-6 text-[#BED0BA] sm:text-[15px]">Retrouvez votre statut, votre période d&apos;accès et les moyens de paiement disponibles dans un espace clair et sécurisé.</p>
          <div className="mt-6 flex flex-wrap items-center gap-2.5">
            <span className="inline-flex items-center gap-2 rounded-full border border-[#688352] bg-[#29412A] px-3 py-2 text-xs font-bold text-[#E4F5CA]"><ShieldCheck size={15} aria-hidden="true" /> Activation après confirmation</span>
            <span className="inline-flex items-center gap-2 rounded-full border border-[#688352] bg-[#29412A] px-3 py-2 text-xs font-bold text-[#E4F5CA]"><CalendarDays size={15} aria-hidden="true" /> Renouvellement manuel</span>
          </div>
        </div>
      </header>

      <div className="flex min-w-0 flex-col">
      <div className="order-2 grid min-w-0 gap-4 md:order-none lg:grid-cols-[1.05fr_.95fr] lg:gap-5">
        <section className="min-w-0 rounded-[24px] border border-[#354B3A] bg-[#121F17] p-5 shadow-[0_12px_35px_rgba(0,0,0,.14)] sm:p-7" aria-labelledby="abonnement-statut">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div><p className="text-[10px] font-extrabold uppercase tracking-[0.16em] text-[#94AC96]">MON COMPTE</p><h2 id="abonnement-statut" className="mt-2 text-lg font-extrabold tracking-tight text-white sm:text-xl">Statut de l&apos;abonnement</h2></div>
            <span className={`inline-flex min-h-[34px] items-center rounded-full border px-3 py-1.5 text-xs font-bold ${statusColor}`}>{statusLabel}</span>
          </div>
          <div className="mt-5 h-px bg-[#334637]" />
          {active && (
            <div className="mt-5"><p className="text-[11px] font-extrabold uppercase tracking-[0.14em] text-[#A6BD9C]">DURÉE RESTANTE</p><div className="mt-2 break-words text-[28px] font-black tracking-[-0.035em] text-[#C9F76B] sm:text-[34px]">{info.remaining}</div><p className="mt-3 text-sm leading-6 text-[#ADBFAD]">Vous pouvez consulter les analyses Premium jusqu&apos;à l&apos;expiration de votre abonnement.</p></div>
          )}
          {expired && <p className="mt-5 text-sm leading-6 text-[#ADBFAD]">Votre accès Premium est terminé. Vous pouvez toujours utiliser votre compte et consulter les matchs.</p>}
          {info.status === "inactive" && <p className="mt-5 text-sm leading-6 text-[#ADBFAD]">Vous n&apos;avez pas encore d&apos;abonnement actif. Activez Premium pour accéder aux analyses des matchs.</p>}
          {info.status === "canceled" && <p className="mt-5 text-sm leading-6 text-[#ADBFAD]">Votre abonnement est annulé. Un nouvel abonnement sera nécessaire pour les analyses.</p>}
          {guest && <p className="mt-5 text-sm leading-6 text-[#ADBFAD]">Connectez-vous pour consulter votre abonnement personnel.</p>}
          {unavailable && <p className="mt-5 text-sm leading-6 text-[#ADBFAD]">Impossible de vérifier votre abonnement pour le moment. Réessayez dans quelques instants.</p>}
        </section>

        <section className="relative min-w-0 overflow-hidden rounded-[24px] border border-[#647E4C] bg-[linear-gradient(135deg,#293D25,#17281B)] p-5 sm:p-7" aria-labelledby="abonnement-formule">
          <div aria-hidden="true" className="pointer-events-none absolute -right-12 -top-12 h-44 w-44 rounded-full bg-[#C9F76B]/[0.08] blur-[42px]" />
          <div className="relative">
            <div className="flex items-center gap-2 text-xs font-extrabold uppercase tracking-[0.15em] text-[#C9F76B]"><Sparkles size={16} aria-hidden="true" /> LA FORMULE</div>
            <h2 id="abonnement-formule" className="mt-2 text-xl font-black text-white">PRONOBET Premium</h2>
            <div className="mt-5 flex flex-wrap items-baseline gap-2"><span className="text-[42px] font-black leading-none tracking-[-0.06em] tabular-nums text-[#E2FFAD] sm:text-[49px]">500</span><span className="text-xl font-extrabold text-[#E9F7D6]">FCFA</span><span className="text-sm text-[#B5C9B5]">/ 30 jours</span></div>
            <p className="mt-5 text-sm leading-6 text-[#C1D0C0]">Accès aux analyses statistiques des matchs pendant 30 jours. Renouvellement manuel, sans prélèvement automatique.</p>
            <div className="mt-5 flex items-center gap-2 border-t border-[#647E4C]/40 pt-4 text-xs font-semibold text-[#B8D0B2]"><ShieldCheck size={16} aria-hidden="true" /> Abonnement sans renouvellement automatique</div>
          </div>
        </section>
      </div>

      {(active || expired || info.status === "canceled") && (
        <section className="order-3 mt-4 grid gap-3 sm:grid-cols-2 md:order-none lg:mt-5" aria-label="Période de l’abonnement">
          <div className="min-w-0 rounded-[19px] border border-[#354B3A] bg-[#121F17] p-5"><div className="flex items-center gap-2 text-xs font-semibold text-[#99AD9C]"><CalendarDays size={17} className="text-[#C9F76B]" aria-hidden="true" /> Date d&apos;activation</div><div className="mt-2 break-words text-sm font-bold text-[#EEF5EA]">{formatDate(info.start)}</div></div>
          <div className="min-w-0 rounded-[19px] border border-[#354B3A] bg-[#121F17] p-5"><div className="flex items-center gap-2 text-xs font-semibold text-[#99AD9C]"><CalendarDays size={17} className="text-[#C9F76B]" aria-hidden="true" /> Date de fin de l&apos;accès</div><div className="mt-2 break-words text-sm font-bold text-[#EEF5EA]">{formatDate(info.end)}</div></div>
          <p className="px-1 text-[11px] text-[#91A793] sm:col-span-2">Dates affichées à l&apos;heure du Cameroun.</p>
        </section>
      )}

      {!guest && !unavailable && (
        <>
          {/* Mobile seulement : un résumé compact, replié par défaut.
              L'élément natif details fonctionne sans JavaScript et au clavier. */}
          <details className="group order-4 mt-4 overflow-hidden rounded-[18px] border border-[#354B3A] bg-[#121F17] md:hidden">
            <summary className="flex min-h-[60px] cursor-pointer list-none items-center gap-3 px-4 py-3 text-left text-sm font-bold text-[#F3F8EF] transition-colors hover:bg-white/[0.035] focus-visible:outline-2 focus-visible:outline-offset-[-3px] focus-visible:outline-[#C9F76B] [&::-webkit-details-marker]:hidden">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[#405A3E] bg-[#203323] text-[#C9F76B]">
                <ReceiptText size={18} aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1">Dernière transaction</span>
              <ChevronDown size={19} className="shrink-0 text-[#C9F76B] transition-transform duration-200 group-open:rotate-180" aria-hidden="true" />
            </summary>
            <div className="border-t border-[#354B3A] px-4 pb-4 pt-3">
              {info.lastPayment ? (
                <dl className="space-y-2.5 text-sm">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <dt className="text-[#A6B8A7]">Montant</dt>
                    <dd className="font-bold text-[#F0F5EC]">{info.lastPayment.amount.toLocaleString("fr-FR")} FCFA</dd>
                  </div>
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t border-[#2E4334] pt-2.5">
                    <dt className="text-[#A6B8A7]">Statut</dt>
                    <dd className="break-words font-bold text-[#F0F5EC]">{info.lastPayment.status}</dd>
                  </div>
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t border-[#2E4334] pt-2.5">
                    <dt className="text-[#A6B8A7]">Date</dt>
                    <dd className="break-words text-right font-bold text-[#F0F5EC]">{formatDate(info.lastPayment.date)}</dd>
                  </div>
                </dl>
              ) : (
                <p className="text-sm leading-6 text-[#A6B8A7]">Aucune transaction enregistrée pour le moment.</p>
              )}
            </div>
          </details>

          {/* Ordinateur : structure et styles originaux inchangés. */}
          <section className="mt-4 hidden rounded-[22px] border border-[#354B3A] bg-[#121F17] p-5 sm:mt-5 sm:p-6 md:block" aria-labelledby="abonnement-transaction">
          <div className="flex items-center gap-2"><ReceiptText size={18} className="text-[#C9F76B]" aria-hidden="true" /><h2 id="abonnement-transaction" className="text-base font-extrabold text-white">Dernière transaction</h2></div>
          {info.lastPayment ? (
            <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-3">
              <div className="min-w-0 rounded-[14px] border border-[#2E4334] bg-[#0C1710] p-3.5"><dt className="text-xs text-[#91A793]">Montant</dt><dd className="mt-1 break-words font-bold text-[#F0F5EC]">{info.lastPayment.amount.toLocaleString("fr-FR")} FCFA</dd></div>
              <div className="min-w-0 rounded-[14px] border border-[#2E4334] bg-[#0C1710] p-3.5"><dt className="text-xs text-[#91A793]">Statut</dt><dd className="mt-1 break-words font-bold text-[#F0F5EC]">{info.lastPayment.status}</dd></div>
              <div className="min-w-0 rounded-[14px] border border-[#2E4334] bg-[#0C1710] p-3.5"><dt className="text-xs text-[#91A793]">Date</dt><dd className="mt-1 break-words font-bold text-[#F0F5EC]">{formatDate(info.lastPayment.date)}</dd></div>
            </dl>
          ) : (
            <p className="mt-3 text-sm leading-6 text-[#A6B8A7]">Aucune transaction enregistrée pour le moment.</p>
          )}
          </section>
        </>
      )}

      {/* Mobile : la carte de paiement passe immédiatement après le bandeau Premium.
          Desktop : l'ordre d'origine est conservé grâce aux classes md:order-none.
          Une seule instance des checkouts reste montée pour les retours de paiement. */}
      {!active && !guest && !unavailable && (
        <div id="paiement" className="order-1 min-w-0 scroll-mt-20 md:order-none">
          <SasPayCheckout
            paymentsEnabled={process.env.SASPAY_PAYMENTS_ENABLED === "true"}
            paymentReference={params.payment_ref ?? null}
            renewal={expired || info.status === "canceled"}
          />        </div>
      )}
      </div>

      {active && (
        <p className="mt-5 rounded-[16px] border border-[#46613F] bg-[#1A2C1B] p-4 text-sm leading-6 text-[#C4D7B8]">Votre accès est actuellement actif. Vous pourrez renouveler votre abonnement ici à la fin de votre période d&apos;accès.</p>
      )}
      {guest && (
        <Link href={`/login?next=${encodeURIComponent("/abonnement")}`} className="mt-5 flex min-h-[52px] w-full items-center justify-center gap-2 rounded-[15px] bg-[#C9F76B] px-5 text-sm font-black text-[#0B170D] transition hover:bg-[#D9FF94] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C9F76B]">Se connecter</Link>
      )}
      <Link href={backHref} className="mt-5 inline-flex min-h-[50px] w-full items-center justify-center gap-2 rounded-[15px] border border-[#445B47] bg-[#192A1E] px-5 text-sm font-bold text-[#DDE9D9] transition hover:bg-[#24392A] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C9F76B]"><ArrowLeft size={17} aria-hidden="true" /> Retour aux matchs</Link>
    </main>
  );
}
