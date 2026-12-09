-- PREDIXFOOT : Smart Retry SasPay

-- Conserver le lien de paiement afin de pouvoir
-- reprendre une session déjà créée.

ALTER TABLE public.payments
ADD COLUMN IF NOT EXISTS checkout_url TEXT;


-- Empêcher plusieurs paiements SasPay en attente
-- pour un même utilisateur.
--
-- Cette contrainte protège aussi contre les
-- doubles clics et les requêtes simultanées.

CREATE UNIQUE INDEX IF NOT EXISTS
payments_saspay_one_pending_per_user_idx
ON public.payments (user_id)
WHERE provider = 'saspay'
AND status = 'pending';