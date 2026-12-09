-- PREDIXFOOT
-- Confirmation atomique des paiements SasPay.
-- Cette fonction doit être appelée uniquement après
-- vérification du paiement auprès de SasPay.

CREATE OR REPLACE FUNCTION public.confirm_saspay_payment(
    p_reference TEXT,
    p_session_id TEXT,
    p_transaction_id TEXT
)
RETURNS TABLE (
    activated BOOLEAN,
    period_end TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_payment public.payments%ROWTYPE;
    v_now TIMESTAMPTZ := statement_timestamp();
    v_period_end TIMESTAMPTZ;
BEGIN

    -- 1. Vérifier les paramètres.
    IF NULLIF(BTRIM(p_reference), '') IS NULL
       OR NULLIF(BTRIM(p_session_id), '') IS NULL
       OR NULLIF(BTRIM(p_transaction_id), '') IS NULL
    THEN
        RAISE EXCEPTION 'INVALID_PAYMENT_ARGUMENTS';
    END IF;

    -- 2. Verrouiller le paiement pendant son traitement.
    SELECT *
    INTO v_payment
    FROM public.payments
    WHERE external_reference = p_reference
      AND provider = 'saspay'
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'PAYMENT_NOT_FOUND';
    END IF;

    -- 3. Vérifier la correspondance avec notre paiement.
    IF v_payment.checkout_session_id IS DISTINCT FROM p_session_id
       OR v_payment.amount_xaf <> 500
       OR v_payment.currency <> 'XAF'
    THEN
        RAISE EXCEPTION 'PAYMENT_MISMATCH';
    END IF;

    -- 4. Empêcher une double activation.
    IF v_payment.status = 'successful' THEN

        IF v_payment.provider_transaction_id
           IS DISTINCT FROM p_transaction_id
        THEN
            RAISE EXCEPTION 'TRANSACTION_MISMATCH';
        END IF;

        SELECT current_period_end
        INTO v_period_end
        FROM public.subscriptions
        WHERE user_id = v_payment.user_id;

        RETURN QUERY SELECT FALSE, v_period_end;
        RETURN;
    END IF;

    -- Seuls les paiements en attente sont confirmables.
    IF v_payment.status <> 'pending' THEN
        RAISE EXCEPTION 'PAYMENT_NOT_PENDING';
    END IF;

    -- 5. Confirmer le paiement.
    UPDATE public.payments
    SET
        status = 'successful',
        provider_transaction_id = p_transaction_id,
        confirmed_at = v_now,
        updated_at = v_now
    WHERE id = v_payment.id;

    -- 6. Activer ou prolonger Premium.
    INSERT INTO public.subscriptions AS s (
        user_id,
        status,
        current_period_start,
        current_period_end
    )
    VALUES (
        v_payment.user_id,
        'active',
        v_now,
        v_now + INTERVAL '30 days'
    )
    ON CONFLICT (user_id)
    DO UPDATE SET
        status = 'active',

        current_period_start =
            CASE
                WHEN s.status = 'active'
                 AND s.current_period_end > v_now
                THEN s.current_period_start
                ELSE v_now
            END,

        current_period_end =
            CASE
                WHEN s.status = 'active'
                 AND s.current_period_end > v_now
                THEN s.current_period_end
                ELSE v_now
            END + INTERVAL '30 days',

        updated_at = v_now

    RETURNING current_period_end
    INTO v_period_end;

    -- 7. Retourner le résultat.
    RETURN QUERY SELECT TRUE, v_period_end;

END;
$$;

-- 8. Réserver cette opération au backend sécurisé.
REVOKE ALL ON FUNCTION
public.confirm_saspay_payment(TEXT, TEXT, TEXT)
FROM PUBLIC;

REVOKE ALL ON FUNCTION
public.confirm_saspay_payment(TEXT, TEXT, TEXT)
FROM anon, authenticated;

GRANT EXECUTE ON FUNCTION
public.confirm_saspay_payment(TEXT, TEXT, TEXT)
TO service_role;