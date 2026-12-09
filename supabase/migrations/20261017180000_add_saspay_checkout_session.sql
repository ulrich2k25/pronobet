-- PREDIXFOOT - SasPay Checkout Integration

ALTER TABLE public.payments
ADD COLUMN IF NOT EXISTS checkout_session_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS
payments_checkout_session_id_unique_idx
ON public.payments (checkout_session_id)
WHERE checkout_session_id IS NOT NULL;