"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";

type Props = {
  paymentsEnabled: boolean;
  paymentReference: string | null;
  renewal: boolean;
};

type VerificationState =
  | "idle"
  | "checking"
  | "pending"
  | "confirmed"
  | "error";

type Feedback = {
  type: "warning" | "error";
  message: string;
};

type ApiResponse = {
  error?: string;
  message?: string;
  status?: string;
  checkoutUrl?: string;
  paymentReference?: string;
  resumed?: boolean;
};

function parseApiResponse(value: unknown): ApiResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return value as ApiResponse;
}

function getCheckoutErrorMessage(errorCode?: string): string {
  switch (errorCode) {
    case "SUBSCRIPTION_ALREADY_ACTIVE":
      return "Votre abonnement Premium est déjà actif.";

    case "CHECKOUT_INITIALIZING":
    case "PAYMENT_ALREADY_IN_PROGRESS":
      return "Un paiement est déjà en cours de préparation. Patientez quelques instants, puis réessayez.";

    case "PAYMENT_STATUS_UNAVAILABLE":
      return "Nous ne pouvons pas vérifier votre paiement précédent pour le moment. Veuillez réessayer dans quelques instants.";

    case "PAYMENT_CONFIRMATION_PENDING":
      return "Votre paiement semble avoir réussi. Nous vérifions son activation Premium. Ne lancez pas un autre paiement.";

    case "PAYMENT_STATUS_UNRESOLVED":
      return "Votre paiement précédent nécessite une vérification supplémentaire. Aucun nouveau paiement ne doit être lancé pour le moment.";

    case "CHECKOUT_RECOVERY_PENDING":
      return "Nous recherchons votre paiement précédent. Patientez quelques instants avant de réessayer.";

    case "CHECKOUT_RECOVERY_FAILED":
      return "Nous ne pouvons pas récupérer votre paiement précédent pour le moment. Veuillez réessayer plus tard.";

    case "CHECKOUT_CREATION_UNCERTAIN":
      return "La création du paiement n'a pas pu être confirmée. Nous devons vérifier la tentative précédente avant de continuer.";

    case "CHECKOUT_PERSISTENCE_FAILED":
      return "La session de paiement a peut-être été créée. Nous devons la récupérer avant toute nouvelle tentative.";

    case "PAYMENT_STATE_CHANGED":
      return "Le statut de votre paiement vient de changer. Veuillez réessayer.";

    case "PAYMENTS_NOT_AVAILABLE":
      return "Le paiement Premium n'est pas encore disponible.";

    case "AUTH_REQUIRED":
      return "Votre session a expiré. Veuillez vous reconnecter.";

    case "SUBSCRIPTION_CHECK_FAILED":
    case "PAYMENT_LOOKUP_FAILED":
      return "Impossible de vérifier votre abonnement pour le moment.";

    default:
      return "Impossible de préparer le paiement. Veuillez réessayer dans quelques instants.";
  }
}

const waitingErrors = new Set([
  "CHECKOUT_INITIALIZING",
  "PAYMENT_ALREADY_IN_PROGRESS",
  "PAYMENT_STATUS_UNAVAILABLE",
  "PAYMENT_CONFIRMATION_PENDING",
  "PAYMENT_STATUS_UNRESOLVED",
  "CHECKOUT_RECOVERY_PENDING",
  "CHECKOUT_RECOVERY_FAILED",
  "CHECKOUT_CREATION_UNCERTAIN",
  "CHECKOUT_PERSISTENCE_FAILED",
  "PAYMENT_STATE_CHANGED",
]);

function isTrustedCheckoutUrl(value: string): boolean {
  try {
    const url = new URL(value);

    return (
      url.protocol === "https:" &&
      url.hostname === "checkout.saspay.me" &&
      url.port === "" &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

export default function SasPayCheckout({
  paymentsEnabled,
  paymentReference,
  renewal,
}: Props) {
  const [email, setEmail] = useState("");

  const [loading, setLoading] = useState(false);

  const [retryMode, setRetryMode] = useState(false);

  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const [redirectMessage, setRedirectMessage] = useState<string | null>(null);

  const [verificationState, setVerificationState] =
    useState<VerificationState>("idle");

  const verificationRunning = useRef(false);

  // Vérifier un paiement après le retour de SasPay.

  const verifyPayment = useCallback(async () => {
    if (!paymentReference || verificationRunning.current) {
      return;
    }

    verificationRunning.current = true;

    setVerificationState("checking");

    try {
      const response = await fetch("/api/subscription/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({
          paymentReference,
        }),
      });

      const raw: unknown = await response.json().catch(() => ({}));

      const data = parseApiResponse(raw);

      if (!response.ok) {
        setVerificationState("error");
        return;
      }

      if (data.status === "confirmed") {
        setVerificationState("confirmed");

        window.setTimeout(() => {
          window.location.replace("/abonnement");
        }, 1800);

        return;
      }

      if (data.status === "pending") {
        setVerificationState("pending");
        return;
      }

      setVerificationState("error");
    } catch {
      setVerificationState("error");
    } finally {
      verificationRunning.current = false;
    }
  }, [paymentReference]);

  useEffect(() => {
    if (paymentReference) {
      void verifyPayment();
    }
  }, [paymentReference, verifyPayment]);

  // Relance automatique : toutes les 10 secondes, 5 minutes au maximum.
  const autoRetries = useRef(0);

  useEffect(() => {
    if (verificationState !== "pending" || !paymentReference) {
      return;
    }

    if (autoRetries.current >= 30) {
      return;
    }

    const timer = window.setTimeout(() => {
      autoRetries.current += 1;
      void verifyPayment();
    }, 10000);

    return () => window.clearTimeout(timer);
  }, [verificationState, paymentReference, verifyPayment]);

  // Démarrer ou reprendre un paiement.

  async function startCheckout(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (loading || !paymentsEnabled) {
      return;
    }

    setLoading(true);
    setFeedback(null);
    setRedirectMessage(null);

    try {
      const response = await fetch("/api/subscription/checkout", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({
          email: email.trim(),
        }),
      });

      const raw: unknown = await response.json().catch(() => ({}));

      const data = parseApiResponse(raw);

      // Gérer les situations de retry.

      if (!response.ok) {
        if (data.error === "SUBSCRIPTION_ALREADY_ACTIVE") {
          window.location.replace("/abonnement");
          return;
        }

        const errorCode = data.error;

        const isWaiting =
          typeof errorCode === "string" && waitingErrors.has(errorCode);

        setFeedback({
          type: isWaiting ? "warning" : "error",
          message: getCheckoutErrorMessage(errorCode),
        });

        setRetryMode(true);
        return;
      }

      // Vérifier la réponse Checkout.

      if (
        typeof data.checkoutUrl !== "string" ||
        !isTrustedCheckoutUrl(data.checkoutUrl)
      ) {
        setFeedback({
          type: "warning",
          message:
            "La session de paiement nécessite une vérification supplémentaire. Veuillez réessayer dans quelques instants.",
        });

        setRetryMode(true);
        return;
      }

      // La session précédente a été récupérée.

      if (data.resumed === true) {
        setRedirectMessage("Reprise de votre paiement sécurisé...");
      } else {
        setRedirectMessage("Redirection vers le paiement sécurisé...");
      }

      // Redirection vers la session validée.
      // Le backend a déjà décidé s'il fallait
      // reprendre ou créer une session.

      window.location.assign(data.checkoutUrl);
    } catch {
      setFeedback({
        type: "warning",
        message:
          "La connexion a été interrompue. Votre paiement précédent doit être vérifié avant toute nouvelle tentative.",
      });

      setRetryMode(true);
    } finally {
      setLoading(false);
    }
  }

  // ==================================================
  // RETOUR DE SASPAY : VÉRIFICATION DU PAIEMENT
  // ==================================================

  if (paymentReference) {
    return (
      <section className="mt-5 min-w-0 rounded-[24px] border border-[#475F41] bg-[#14241A] p-5 text-[#F3F8EF] shadow-[0_12px_40px_rgba(0,0,0,.13)] sm:p-7">
        <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-[#698756] bg-[#C9F76B]/[0.08] px-3 py-1.5 text-[10px] font-extrabold uppercase tracking-[0.15em] text-[#C9F76B]"><span className="h-1.5 w-1.5 rounded-full bg-[#C9F76B]" /> SasPay · Suivi du paiement</div>
        <h2 className="min-w-0 text-xl font-black leading-tight tracking-tight text-[#F3F8EF] sm:text-2xl">
          Vérification du paiement
        </h2>

        {verificationState === "idle" && (
          <p role="status" className="mt-3 text-sm text-white/65">
            Préparation de la vérification...
          </p>
        )}

        {verificationState === "checking" && (
          <p role="status" className="mt-3 text-sm text-white/65">
            Nous vérifions votre paiement auprès de SasPay...
          </p>
        )}

        {verificationState === "confirmed" && (
          <div
            role="status"
            className="mt-4 rounded-xl border border-emerald-400/25 bg-emerald-500/10 p-4"
          >
            <p className="font-bold text-emerald-300">Paiement confirmé !</p>

            <p className="mt-2 text-sm leading-6 text-white/65">
              Votre abonnement Premium a été activé. Actualisation de votre
              espace...
            </p>
          </div>
        )}

        {verificationState === "pending" && (
          <div
            role="status"
            className="mt-4 rounded-xl border border-amber-400/20 bg-amber-500/10 p-4"
          >
            <p className="font-semibold text-amber-300">
              Paiement en cours de vérification
            </p>

            <p className="mt-2 text-sm leading-6 text-white/65">
              Nous attendons la confirmation de SasPay. Il n'est pas nécessaire
              de lancer immédiatement un autre paiement.
            </p>

            <button
              type="button"
              onClick={() => void verifyPayment()}
              className="mt-4 inline-flex min-h-[48px] w-full items-center justify-center rounded-[13px] bg-[#C9F76B] px-5 text-sm font-black text-[#0B170D] transition hover:bg-[#D9FF94] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C9F76B] sm:w-auto"
            >
              Vérifier à nouveau
            </button>
          </div>
        )}

        {verificationState === "error" && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-red-400/20 bg-red-500/10 p-4"
          >
            <p className="font-semibold text-red-300">
              Vérification temporairement indisponible
            </p>

            <p className="mt-2 text-sm leading-6 text-white/65">
              Nous ne pouvons pas encore confirmer votre paiement. Cela ne
              signifie pas nécessairement qu'il a échoué.
            </p>

            <button
              type="button"
              onClick={() => void verifyPayment()}
              className="mt-4 inline-flex min-h-[48px] w-full items-center justify-center rounded-[13px] border border-[#8F6257] px-5 text-sm font-bold text-[#F8CFBF] transition hover:bg-[#3D2923] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F8CFBF] sm:w-auto"
            >
              Réessayer la vérification
            </button>
          </div>
        )}

        {(verificationState === "pending" || verificationState === "error") && (
          <a
            href="/abonnement"
            className="mt-5 inline-flex min-h-[44px] items-center text-sm font-bold text-[#C9F76B] underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C9F76B]"
          >
            Retour à mon abonnement
          </a>
        )}
      </section>
    );
  }

  // ==================================================
  // FORMULAIRE DE PAIEMENT
  // ==================================================

  return (
    <section className="mt-5 min-w-0 overflow-hidden rounded-[24px] border border-[#475F41] bg-[linear-gradient(135deg,#192A1D,#101F16)] p-5 text-[#F3F8EF] shadow-[0_12px_40px_rgba(0,0,0,.13)] sm:p-7">
      <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-[#698756] bg-[#C9F76B]/[0.08] px-3 py-1.5 text-[10px] font-extrabold uppercase tracking-[0.15em] text-[#C9F76B]"><span className="h-1.5 w-1.5 rounded-full bg-[#C9F76B]" /> Paiement sécurisé · SasPay</div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="min-w-0 text-xl font-black leading-tight tracking-tight text-[#F3F8EF] sm:text-2xl">
          {renewal ? "Renouveler mon abonnement" : "Activer PRONOBET Premium"}
        </h2>

        <span className="shrink-0 rounded-full border border-[#678350] bg-[#2C442B] px-3 py-1.5 text-xs font-extrabold text-[#D8FFA7]">
          30 jours
        </span>
      </div>

      <p className="mt-3 text-sm leading-6 text-[#B8C9B4]">
        Accédez aux analyses statistiques des matchs pendant 30 jours.
      </p>

      <div className="mt-5">
        <span className="text-[38px] font-black leading-none tracking-[-0.05em] tabular-nums text-[#DFFFAB] sm:text-[44px]">500 FCFA</span>

        <span className="ml-2 text-sm text-[#B0C5AC]">/ 30 jours</span>
      </div>

      <form onSubmit={startCheckout} className="mt-6">
        <label
          htmlFor="payment-email"
          className="block text-sm font-bold text-[#E8F1E4]"
        >
          Adresse e-mail pour le paiement
        </label>

        <input
          id="payment-email"
          type="email"
          required
          autoComplete="email"
          maxLength={254}
          placeholder="exemple@gmail.com"
          value={email}
          disabled={loading}
          onChange={(event) => setEmail(event.target.value)}
          className="mt-2 min-h-[54px] w-full min-w-0 rounded-[14px] border border-[#556B50] bg-[#0C1711] px-4 text-base text-[#F3F8EF] outline-none transition placeholder:text-[#778B79] focus:border-[#C9F76B] focus:ring-2 focus:ring-[#C9F76B]/20 disabled:opacity-60"
        />

        <p className="mt-2 text-xs leading-5 text-[#B3C3AE]">
          Cette adresse est utilisée uniquement pour préparer votre paiement.
          Votre compte PRONOBET reste inchangé.
        </p>

        {feedback && (
          <div
            role={feedback.type === "error" ? "alert" : "status"}
            className={`mt-5 rounded-xl border p-4 text-sm leading-6 ${
              feedback.type === "warning"
                ? "border-amber-400/20 bg-amber-500/10 text-amber-200"
                : "border-red-400/20 bg-red-500/10 text-red-300"
            }`}
          >
            {feedback.message}
          </div>
        )}

        {redirectMessage && (
          <p role="status" className="mt-4 text-sm text-emerald-300">
            {redirectMessage}
          </p>
        )}

        <button
          type="submit"
          disabled={loading || !paymentsEnabled}
          className="mt-6 flex min-h-[54px] w-full items-center justify-center rounded-[15px] bg-[#C9F76B] px-5 text-sm font-black text-[#0B170D] shadow-[0_9px_28px_rgba(201,247,107,.1)] transition hover:bg-[#D9FF94] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#C9F76B] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loading
            ? "Vérification du paiement..."
            : !paymentsEnabled
              ? "Paiement bientôt disponible"
              : retryMode
                ? "Vérifier / reprendre mon paiement"
                : "Payer 500 FCFA"}
        </button>
      </form>

      <div className="mt-5 border-t border-[#3B5340] pt-4">
        <p className="text-center text-xs leading-5 text-[#B3C5B1]">
          Paiement sécurisé via SasPay. Renouvellement manuel, sans prélèvement
          automatique.
        </p>
      </div>
    </section>
  );
}
