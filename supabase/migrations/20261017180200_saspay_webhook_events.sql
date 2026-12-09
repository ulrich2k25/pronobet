-- PREDIXFOOT
-- Historique sécurisé des événements SasPay.

CREATE TABLE public.saspay_webhook_events (

    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    event_type TEXT NOT NULL,

    provider_transaction_id TEXT,

    provider_reference TEXT,

    provider_status TEXT,

    amount NUMERIC(14,2),

    currency TEXT,

    processing_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (
            processing_status IN (
                'pending',
                'processed',
                'failed',
                'ignored'
            )
        ),

    last_error TEXT,

    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    processed_at TIMESTAMPTZ
);

-- Empêcher le traitement en double
-- d'un même événement de transaction.

CREATE UNIQUE INDEX
saspay_webhook_event_unique_idx
ON public.saspay_webhook_events (
    event_type,
    provider_transaction_id
)
WHERE provider_transaction_id IS NOT NULL;

-- Faciliter le suivi des événements.

CREATE INDEX
saspay_webhook_events_status_idx
ON public.saspay_webhook_events (
    processing_status,
    received_at
);

-- Protéger les données.

ALTER TABLE public.saspay_webhook_events
ENABLE ROW LEVEL SECURITY;