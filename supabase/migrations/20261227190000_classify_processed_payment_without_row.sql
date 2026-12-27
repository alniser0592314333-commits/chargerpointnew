-- Verify an already-processed payment without exposing processed_commands.
-- The function is actor-scoped and read-only; it never mutates payment or ledger data.
CREATE OR REPLACE FUNCTION public.verify_processed_payment_for_sync_recovery(
    p_command_id UUID,
    p_payment_id TEXT,
    p_customer_id UUID,
    p_amount_minor BIGINT,
    p_payment_method TEXT,
    p_reference TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
    v_actor_id UUID;
    v_processed_result JSONB;
    v_processed_at TIMESTAMPTZ;
    v_payment RECORD;
    v_payment_count BIGINT;
    v_expected_payment_id UUID;
    v_deleted_customer_id UUID;
    v_ledger_count BIGINT;
    v_ledger_total BIGINT;
    v_ledger_rows_valid BOOLEAN;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required'
            USING ERRCODE = 'P0001';
    END IF;

    -- Match the active-session gate used by the canonical sync-command RPC.
    PERFORM public.assert_my_account_session_active();

    SELECT a.id
      INTO v_actor_id
      FROM public.admins a
     WHERE a.auth_user_id = auth.uid()
       AND a.is_active IS TRUE
     LIMIT 1;

    IF v_actor_id IS NULL THEN
        RAISE EXCEPTION 'Unauthorized active admin session required'
            USING ERRCODE = 'P0001';
    END IF;

    IF p_command_id IS NULL OR p_customer_id IS NULL OR p_amount_minor IS NULL OR p_amount_minor <= 0
       OR NULLIF(BTRIM(COALESCE(p_payment_method, '')), '') IS NULL THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'INVALID_REQUEST');
    END IF;

    SELECT pc.result_payload, pc.processed_at
      INTO v_processed_result, v_processed_at
      FROM public.processed_commands pc
     WHERE pc.command_id = p_command_id
       AND pc.command_type IN ('CREATE_PAYMENT', 'POST_PAYMENT')
       AND pc.actor_admin_id = v_actor_id;

    IF NOT FOUND THEN
        -- A missing idempotency record alone is not enough to prove the payment
        -- is absent. Check the actor-scoped payment row before allowing any retry.
        -- A globally reused command ID owned by another account is not proof
        -- of absence. Keep it protected rather than authorizing a colliding replay.
        IF EXISTS (
            SELECT 1
              FROM public.processed_commands pc
             WHERE pc.command_id = p_command_id
               AND (
                   pc.actor_admin_id <> v_actor_id
                   OR pc.command_type NOT IN ('CREATE_PAYMENT', 'POST_PAYMENT')
               )
        ) OR EXISTS (
            SELECT 1
              FROM public.payments p
             WHERE p.command_id = p_command_id
               AND p.actor_admin_id <> v_actor_id
        ) THEN
            RETURN jsonb_build_object(
                'verified', FALSE,
                'reason', 'PAYMENT_COMMAND_ID_NOT_VERIFIABLE'
            );
        END IF;

        SELECT COUNT(*) INTO v_payment_count
          FROM public.payments p
         WHERE p.command_id = p_command_id
           AND p.actor_admin_id = v_actor_id;

        IF v_payment_count = 0 THEN
            -- A ledger row or allocation can survive a partial/manual data repair
            -- even when the payment row and idempotency row are absent. Its
            -- presence is never proof that replay is safe.
            IF EXISTS (
                SELECT 1
                  FROM public.financial_ledger l
                 WHERE l.event_type = 'PAYMENT'
                   AND (
                       l.reference_id = p_command_id
                       OR (
                           NULLIF(BTRIM(COALESCE(p_payment_id, '')), '') IS NOT NULL
                           AND BTRIM(p_payment_id) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}
                IF EXISTS (
                    SELECT 1
                      FROM public.payments p
                     WHERE p.id = BTRIM(p_payment_id)::UUID
                ) THEN
                    RETURN jsonb_build_object(
                        'verified', FALSE,
                        'reason', 'PAYMENT_ID_COLLISION'
                    );
                END IF;
            END IF;

            RETURN jsonb_build_object(
                'verified', FALSE,
                'reason', 'PAYMENT_AND_PROCESSED_COMMAND_NOT_FOUND',
                'safeToRetry', TRUE
            );
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_EXISTS_WITHOUT_PROCESSED_COMMAND',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT COUNT(*) INTO v_payment_count
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF v_payment_count = 0 THEN
        -- A processed command with no payment row is a server-side integrity
        -- mismatch, not proof of absence. Never mark it safe to replay.
        v_expected_payment_id := CASE
            WHEN COALESCE(v_processed_result->>'paymentId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
                (v_processed_result->>'paymentId')::UUID
            ELSE NULL
        END;

        IF v_expected_payment_id IS NOT NULL THEN
            SELECT COUNT(*) INTO v_ledger_count
              FROM public.financial_ledger l
             WHERE l.event_type = 'PAYMENT'
               AND l.reference_id = v_expected_payment_id
               AND l.actor_admin_id = v_actor_id;

            -- Distinguish an intentional customer deep-delete from an unexplained
            -- payment loss. Keep the idempotency record as a replay barrier, and
            -- never recreate a payment for a customer whose deletion is recorded.
            SELECT NULLIF(cl.payload->>'customer_id', '')::UUID
              INTO v_deleted_customer_id
              FROM public.change_log cl
             WHERE cl.entity_type = 'payments'
               AND cl.entity_id = v_expected_payment_id
               AND cl.action = 'DELETE'
               AND cl.payload->>'customer_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}
             LIMIT 1;

            IF v_deleted_customer_id IS NOT NULL
               AND NOT EXISTS (
                   SELECT 1 FROM public.customers c WHERE c.id = v_deleted_customer_id
               )
               AND EXISTS (
                   SELECT 1
                     FROM public.change_log cl
                    WHERE cl.entity_type = 'customers'
                      AND cl.entity_id = v_deleted_customer_id
                      AND cl.action = 'DELETE'
               ) THEN
                RETURN jsonb_build_object(
                    'verified', FALSE,
                    'reason', 'PAYMENT_REMOVED_WITH_DELETED_CUSTOMER',
                    'processedCommandExists', TRUE,
                    'paymentRowCount', 0,
                    'ledgerEntryCount', v_ledger_count
                );
            END IF;
        ELSE
            v_ledger_count := 0;
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PROCESSED_COMMAND_WITHOUT_PAYMENT',
            'processedCommandExists', TRUE,
            'paymentRowCount', 0,
            'ledgerEntryCount', v_ledger_count
        );
    ELSIF v_payment_count > 1 THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_ROW_NOT_UNIQUE',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT p.id, p.command_id, p.customer_id, p.amount_minor,
           p.payment_method, p.reference, p.actor_admin_id, p.created_at
      INTO v_payment
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_ROW_NOT_FOUND');
    END IF;

    IF v_payment.customer_id <> p_customer_id
       OR v_payment.amount_minor <> p_amount_minor
       OR UPPER(v_payment.payment_method) <> UPPER(p_payment_method)
       OR COALESCE(v_payment.reference, '') <> COALESCE(p_reference, '')
       OR COALESCE(v_processed_result->>'paymentId', '') <> v_payment.id::TEXT THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_DETAILS_MISMATCH');
    END IF;

    SELECT COUNT(*), COALESCE(SUM(l.amount_minor), 0),
           COALESCE(BOOL_AND(
               l.actor_admin_id = v_actor_id
               AND l.customer_id = p_customer_id
               AND l.amount_minor = p_amount_minor
           ), FALSE)
      INTO v_ledger_count, v_ledger_total, v_ledger_rows_valid
      FROM public.financial_ledger l
     WHERE l.event_type = 'PAYMENT'
       AND l.reference_id = v_payment.id;

    IF v_ledger_count <> 1 OR v_ledger_total <> p_amount_minor OR NOT v_ledger_rows_valid THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_LEDGER_NOT_EXACTLY_ONCE',
            'ledgerEntryCount', v_ledger_count,
            'ledgerTotalMinor', v_ledger_total
        );
    END IF;

    RETURN jsonb_build_object(
        'verified', TRUE,
        'commandId', p_command_id,
        'paymentId', v_payment.id,
        'customerId', v_payment.customer_id,
        'amountMinor', v_payment.amount_minor,
        'paymentMethod', v_payment.payment_method,
        'reference', v_payment.reference,
        'processedAt', v_processed_at,
        'paymentCreatedAt', v_payment.created_at,
        'ledgerEntryCount', v_ledger_count,
        'ledgerTotalMinor', v_ledger_total
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT)
IS 'Read-only, actor-scoped proof that a CREATE_PAYMENT or POST_PAYMENT command already committed exactly once; used only for safe local outbox reconciliation.';

                           AND l.reference_id = BTRIM(p_payment_id)::UUID
                       )
                   )
            ) OR EXISTS (
                SELECT 1
                  FROM public.payment_allocations pa
                 WHERE pa.payment_id = p_command_id
                    OR (
                        NULLIF(BTRIM(COALESCE(p_payment_id, '')), '') IS NOT NULL
                        AND BTRIM(p_payment_id) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}
                IF EXISTS (
                    SELECT 1
                      FROM public.payments p
                     WHERE p.id = BTRIM(p_payment_id)::UUID
                ) THEN
                    RETURN jsonb_build_object(
                        'verified', FALSE,
                        'reason', 'PAYMENT_ID_COLLISION'
                    );
                END IF;
            END IF;

            RETURN jsonb_build_object(
                'verified', FALSE,
                'reason', 'PAYMENT_AND_PROCESSED_COMMAND_NOT_FOUND',
                'safeToRetry', TRUE
            );
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_EXISTS_WITHOUT_PROCESSED_COMMAND',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT COUNT(*) INTO v_payment_count
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF v_payment_count = 0 THEN
        -- A processed command with no payment row is a server-side integrity
        -- mismatch, not proof of absence. Never mark it safe to replay.
        v_expected_payment_id := CASE
            WHEN COALESCE(v_processed_result->>'paymentId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
                (v_processed_result->>'paymentId')::UUID
            ELSE NULL
        END;

        IF v_expected_payment_id IS NOT NULL THEN
            SELECT COUNT(*) INTO v_ledger_count
              FROM public.financial_ledger l
             WHERE l.event_type = 'PAYMENT'
               AND l.reference_id = v_expected_payment_id
               AND l.actor_admin_id = v_actor_id;
        ELSE
            v_ledger_count := 0;
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PROCESSED_COMMAND_WITHOUT_PAYMENT',
            'processedCommandExists', TRUE,
            'paymentRowCount', 0,
            'ledgerEntryCount', v_ledger_count
        );
    ELSIF v_payment_count > 1 THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_ROW_NOT_UNIQUE',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT p.id, p.command_id, p.customer_id, p.amount_minor,
           p.payment_method, p.reference, p.actor_admin_id, p.created_at
      INTO v_payment
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_ROW_NOT_FOUND');
    END IF;

    IF v_payment.customer_id <> p_customer_id
       OR v_payment.amount_minor <> p_amount_minor
       OR UPPER(v_payment.payment_method) <> UPPER(p_payment_method)
       OR COALESCE(v_payment.reference, '') <> COALESCE(p_reference, '')
       OR COALESCE(v_processed_result->>'paymentId', '') <> v_payment.id::TEXT THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_DETAILS_MISMATCH');
    END IF;

    SELECT COUNT(*), COALESCE(SUM(l.amount_minor), 0),
           COALESCE(BOOL_AND(
               l.actor_admin_id = v_actor_id
               AND l.customer_id = p_customer_id
               AND l.amount_minor = p_amount_minor
           ), FALSE)
      INTO v_ledger_count, v_ledger_total, v_ledger_rows_valid
      FROM public.financial_ledger l
     WHERE l.event_type = 'PAYMENT'
       AND l.reference_id = v_payment.id;

    IF v_ledger_count <> 1 OR v_ledger_total <> p_amount_minor OR NOT v_ledger_rows_valid THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_LEDGER_NOT_EXACTLY_ONCE',
            'ledgerEntryCount', v_ledger_count,
            'ledgerTotalMinor', v_ledger_total
        );
    END IF;

    RETURN jsonb_build_object(
        'verified', TRUE,
        'commandId', p_command_id,
        'paymentId', v_payment.id,
        'customerId', v_payment.customer_id,
        'amountMinor', v_payment.amount_minor,
        'paymentMethod', v_payment.payment_method,
        'reference', v_payment.reference,
        'processedAt', v_processed_at,
        'paymentCreatedAt', v_payment.created_at,
        'ledgerEntryCount', v_ledger_count,
        'ledgerTotalMinor', v_ledger_total
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT)
IS 'Read-only, actor-scoped proof that a CREATE_PAYMENT or POST_PAYMENT command already committed exactly once; used only for safe local outbox reconciliation.';

                        AND pa.payment_id = BTRIM(p_payment_id)::UUID
                    )
            ) THEN
                RETURN jsonb_build_object(
                    'verified', FALSE,
                    'reason', 'PAYMENT_LEDGER_EXISTS_WITHOUT_PAYMENT'
                );
            END IF;

            -- Do not declare absence safe if the local payment ID already belongs
            -- to another server row. Return no owner or payment details.
            IF NULLIF(BTRIM(COALESCE(p_payment_id, '')), '') IS NOT NULL
               AND BTRIM(p_payment_id) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}
                IF EXISTS (
                    SELECT 1
                      FROM public.payments p
                     WHERE p.id = BTRIM(p_payment_id)::UUID
                ) THEN
                    RETURN jsonb_build_object(
                        'verified', FALSE,
                        'reason', 'PAYMENT_ID_COLLISION'
                    );
                END IF;
            END IF;

            RETURN jsonb_build_object(
                'verified', FALSE,
                'reason', 'PAYMENT_AND_PROCESSED_COMMAND_NOT_FOUND',
                'safeToRetry', TRUE
            );
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_EXISTS_WITHOUT_PROCESSED_COMMAND',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT COUNT(*) INTO v_payment_count
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF v_payment_count = 0 THEN
        -- A processed command with no payment row is a server-side integrity
        -- mismatch, not proof of absence. Never mark it safe to replay.
        v_expected_payment_id := CASE
            WHEN COALESCE(v_processed_result->>'paymentId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
                (v_processed_result->>'paymentId')::UUID
            ELSE NULL
        END;

        IF v_expected_payment_id IS NOT NULL THEN
            SELECT COUNT(*) INTO v_ledger_count
              FROM public.financial_ledger l
             WHERE l.event_type = 'PAYMENT'
               AND l.reference_id = v_expected_payment_id
               AND l.actor_admin_id = v_actor_id;
        ELSE
            v_ledger_count := 0;
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PROCESSED_COMMAND_WITHOUT_PAYMENT',
            'processedCommandExists', TRUE,
            'paymentRowCount', 0,
            'ledgerEntryCount', v_ledger_count
        );
    ELSIF v_payment_count > 1 THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_ROW_NOT_UNIQUE',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT p.id, p.command_id, p.customer_id, p.amount_minor,
           p.payment_method, p.reference, p.actor_admin_id, p.created_at
      INTO v_payment
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_ROW_NOT_FOUND');
    END IF;

    IF v_payment.customer_id <> p_customer_id
       OR v_payment.amount_minor <> p_amount_minor
       OR UPPER(v_payment.payment_method) <> UPPER(p_payment_method)
       OR COALESCE(v_payment.reference, '') <> COALESCE(p_reference, '')
       OR COALESCE(v_processed_result->>'paymentId', '') <> v_payment.id::TEXT THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_DETAILS_MISMATCH');
    END IF;

    SELECT COUNT(*), COALESCE(SUM(l.amount_minor), 0),
           COALESCE(BOOL_AND(
               l.actor_admin_id = v_actor_id
               AND l.customer_id = p_customer_id
               AND l.amount_minor = p_amount_minor
           ), FALSE)
      INTO v_ledger_count, v_ledger_total, v_ledger_rows_valid
      FROM public.financial_ledger l
     WHERE l.event_type = 'PAYMENT'
       AND l.reference_id = v_payment.id;

    IF v_ledger_count <> 1 OR v_ledger_total <> p_amount_minor OR NOT v_ledger_rows_valid THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_LEDGER_NOT_EXACTLY_ONCE',
            'ledgerEntryCount', v_ledger_count,
            'ledgerTotalMinor', v_ledger_total
        );
    END IF;

    RETURN jsonb_build_object(
        'verified', TRUE,
        'commandId', p_command_id,
        'paymentId', v_payment.id,
        'customerId', v_payment.customer_id,
        'amountMinor', v_payment.amount_minor,
        'paymentMethod', v_payment.payment_method,
        'reference', v_payment.reference,
        'processedAt', v_processed_at,
        'paymentCreatedAt', v_payment.created_at,
        'ledgerEntryCount', v_ledger_count,
        'ledgerTotalMinor', v_ledger_total
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT)
IS 'Read-only, actor-scoped proof that a CREATE_PAYMENT or POST_PAYMENT command already committed exactly once; used only for safe local outbox reconciliation.';
 THEN
                IF EXISTS (
                    SELECT 1
                      FROM public.payments p
                     WHERE p.id = BTRIM(p_payment_id)::UUID
                ) THEN
                    RETURN jsonb_build_object(
                        'verified', FALSE,
                        'reason', 'PAYMENT_ID_COLLISION'
                    );
                END IF;
            END IF;

            RETURN jsonb_build_object(
                'verified', FALSE,
                'reason', 'PAYMENT_AND_PROCESSED_COMMAND_NOT_FOUND',
                'safeToRetry', TRUE
            );
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_EXISTS_WITHOUT_PROCESSED_COMMAND',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT COUNT(*) INTO v_payment_count
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF v_payment_count = 0 THEN
        -- A processed command with no payment row is a server-side integrity
        -- mismatch, not proof of absence. Never mark it safe to replay.
        v_expected_payment_id := CASE
            WHEN COALESCE(v_processed_result->>'paymentId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
                (v_processed_result->>'paymentId')::UUID
            ELSE NULL
        END;

        IF v_expected_payment_id IS NOT NULL THEN
            SELECT COUNT(*) INTO v_ledger_count
              FROM public.financial_ledger l
             WHERE l.event_type = 'PAYMENT'
               AND l.reference_id = v_expected_payment_id
               AND l.actor_admin_id = v_actor_id;
        ELSE
            v_ledger_count := 0;
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PROCESSED_COMMAND_WITHOUT_PAYMENT',
            'processedCommandExists', TRUE,
            'paymentRowCount', 0,
            'ledgerEntryCount', v_ledger_count
        );
    ELSIF v_payment_count > 1 THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_ROW_NOT_UNIQUE',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT p.id, p.command_id, p.customer_id, p.amount_minor,
           p.payment_method, p.reference, p.actor_admin_id, p.created_at
      INTO v_payment
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_ROW_NOT_FOUND');
    END IF;

    IF v_payment.customer_id <> p_customer_id
       OR v_payment.amount_minor <> p_amount_minor
       OR UPPER(v_payment.payment_method) <> UPPER(p_payment_method)
       OR COALESCE(v_payment.reference, '') <> COALESCE(p_reference, '')
       OR COALESCE(v_processed_result->>'paymentId', '') <> v_payment.id::TEXT THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_DETAILS_MISMATCH');
    END IF;

    SELECT COUNT(*), COALESCE(SUM(l.amount_minor), 0),
           COALESCE(BOOL_AND(
               l.actor_admin_id = v_actor_id
               AND l.customer_id = p_customer_id
               AND l.amount_minor = p_amount_minor
           ), FALSE)
      INTO v_ledger_count, v_ledger_total, v_ledger_rows_valid
      FROM public.financial_ledger l
     WHERE l.event_type = 'PAYMENT'
       AND l.reference_id = v_payment.id;

    IF v_ledger_count <> 1 OR v_ledger_total <> p_amount_minor OR NOT v_ledger_rows_valid THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_LEDGER_NOT_EXACTLY_ONCE',
            'ledgerEntryCount', v_ledger_count,
            'ledgerTotalMinor', v_ledger_total
        );
    END IF;

    RETURN jsonb_build_object(
        'verified', TRUE,
        'commandId', p_command_id,
        'paymentId', v_payment.id,
        'customerId', v_payment.customer_id,
        'amountMinor', v_payment.amount_minor,
        'paymentMethod', v_payment.payment_method,
        'reference', v_payment.reference,
        'processedAt', v_processed_at,
        'paymentCreatedAt', v_payment.created_at,
        'ledgerEntryCount', v_ledger_count,
        'ledgerTotalMinor', v_ledger_total
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT)
IS 'Read-only, actor-scoped proof that a CREATE_PAYMENT or POST_PAYMENT command already committed exactly once; used only for safe local outbox reconciliation.';

             ORDER BY cl.changed_at DESC
             LIMIT 1;

            IF v_deleted_customer_id IS NOT NULL
               AND NOT EXISTS (
                   SELECT 1 FROM public.customers c WHERE c.id = v_deleted_customer_id
               )
               AND EXISTS (
                   SELECT 1
                     FROM public.change_log cl
                    WHERE cl.entity_type = 'customers'
                      AND cl.entity_id = v_deleted_customer_id
                      AND cl.action = 'DELETE'
               ) THEN
                RETURN jsonb_build_object(
                    'verified', FALSE,
                    'reason', 'PAYMENT_REMOVED_WITH_DELETED_CUSTOMER',
                    'processedCommandExists', TRUE,
                    'paymentRowCount', 0,
                    'ledgerEntryCount', v_ledger_count
                );
            END IF;
        ELSE
            v_ledger_count := 0;
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PROCESSED_COMMAND_WITHOUT_PAYMENT',
            'processedCommandExists', TRUE,
            'paymentRowCount', 0,
            'ledgerEntryCount', v_ledger_count
        );
    ELSIF v_payment_count > 1 THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_ROW_NOT_UNIQUE',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT p.id, p.command_id, p.customer_id, p.amount_minor,
           p.payment_method, p.reference, p.actor_admin_id, p.created_at
      INTO v_payment
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_ROW_NOT_FOUND');
    END IF;

    IF v_payment.customer_id <> p_customer_id
       OR v_payment.amount_minor <> p_amount_minor
       OR UPPER(v_payment.payment_method) <> UPPER(p_payment_method)
       OR COALESCE(v_payment.reference, '') <> COALESCE(p_reference, '')
       OR COALESCE(v_processed_result->>'paymentId', '') <> v_payment.id::TEXT THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_DETAILS_MISMATCH');
    END IF;

    SELECT COUNT(*), COALESCE(SUM(l.amount_minor), 0),
           COALESCE(BOOL_AND(
               l.actor_admin_id = v_actor_id
               AND l.customer_id = p_customer_id
               AND l.amount_minor = p_amount_minor
           ), FALSE)
      INTO v_ledger_count, v_ledger_total, v_ledger_rows_valid
      FROM public.financial_ledger l
     WHERE l.event_type = 'PAYMENT'
       AND l.reference_id = v_payment.id;

    IF v_ledger_count <> 1 OR v_ledger_total <> p_amount_minor OR NOT v_ledger_rows_valid THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_LEDGER_NOT_EXACTLY_ONCE',
            'ledgerEntryCount', v_ledger_count,
            'ledgerTotalMinor', v_ledger_total
        );
    END IF;

    RETURN jsonb_build_object(
        'verified', TRUE,
        'commandId', p_command_id,
        'paymentId', v_payment.id,
        'customerId', v_payment.customer_id,
        'amountMinor', v_payment.amount_minor,
        'paymentMethod', v_payment.payment_method,
        'reference', v_payment.reference,
        'processedAt', v_processed_at,
        'paymentCreatedAt', v_payment.created_at,
        'ledgerEntryCount', v_ledger_count,
        'ledgerTotalMinor', v_ledger_total
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT)
IS 'Read-only, actor-scoped proof that a CREATE_PAYMENT or POST_PAYMENT command already committed exactly once; used only for safe local outbox reconciliation.';

                           AND l.reference_id = BTRIM(p_payment_id)::UUID
                       )
                   )
            ) OR EXISTS (
                SELECT 1
                  FROM public.payment_allocations pa
                 WHERE pa.payment_id = p_command_id
                    OR (
                        NULLIF(BTRIM(COALESCE(p_payment_id, '')), '') IS NOT NULL
                        AND BTRIM(p_payment_id) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}
                IF EXISTS (
                    SELECT 1
                      FROM public.payments p
                     WHERE p.id = BTRIM(p_payment_id)::UUID
                ) THEN
                    RETURN jsonb_build_object(
                        'verified', FALSE,
                        'reason', 'PAYMENT_ID_COLLISION'
                    );
                END IF;
            END IF;

            RETURN jsonb_build_object(
                'verified', FALSE,
                'reason', 'PAYMENT_AND_PROCESSED_COMMAND_NOT_FOUND',
                'safeToRetry', TRUE
            );
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_EXISTS_WITHOUT_PROCESSED_COMMAND',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT COUNT(*) INTO v_payment_count
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF v_payment_count = 0 THEN
        -- A processed command with no payment row is a server-side integrity
        -- mismatch, not proof of absence. Never mark it safe to replay.
        v_expected_payment_id := CASE
            WHEN COALESCE(v_processed_result->>'paymentId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
                (v_processed_result->>'paymentId')::UUID
            ELSE NULL
        END;

        IF v_expected_payment_id IS NOT NULL THEN
            SELECT COUNT(*) INTO v_ledger_count
              FROM public.financial_ledger l
             WHERE l.event_type = 'PAYMENT'
               AND l.reference_id = v_expected_payment_id
               AND l.actor_admin_id = v_actor_id;
        ELSE
            v_ledger_count := 0;
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PROCESSED_COMMAND_WITHOUT_PAYMENT',
            'processedCommandExists', TRUE,
            'paymentRowCount', 0,
            'ledgerEntryCount', v_ledger_count
        );
    ELSIF v_payment_count > 1 THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_ROW_NOT_UNIQUE',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT p.id, p.command_id, p.customer_id, p.amount_minor,
           p.payment_method, p.reference, p.actor_admin_id, p.created_at
      INTO v_payment
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_ROW_NOT_FOUND');
    END IF;

    IF v_payment.customer_id <> p_customer_id
       OR v_payment.amount_minor <> p_amount_minor
       OR UPPER(v_payment.payment_method) <> UPPER(p_payment_method)
       OR COALESCE(v_payment.reference, '') <> COALESCE(p_reference, '')
       OR COALESCE(v_processed_result->>'paymentId', '') <> v_payment.id::TEXT THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_DETAILS_MISMATCH');
    END IF;

    SELECT COUNT(*), COALESCE(SUM(l.amount_minor), 0),
           COALESCE(BOOL_AND(
               l.actor_admin_id = v_actor_id
               AND l.customer_id = p_customer_id
               AND l.amount_minor = p_amount_minor
           ), FALSE)
      INTO v_ledger_count, v_ledger_total, v_ledger_rows_valid
      FROM public.financial_ledger l
     WHERE l.event_type = 'PAYMENT'
       AND l.reference_id = v_payment.id;

    IF v_ledger_count <> 1 OR v_ledger_total <> p_amount_minor OR NOT v_ledger_rows_valid THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_LEDGER_NOT_EXACTLY_ONCE',
            'ledgerEntryCount', v_ledger_count,
            'ledgerTotalMinor', v_ledger_total
        );
    END IF;

    RETURN jsonb_build_object(
        'verified', TRUE,
        'commandId', p_command_id,
        'paymentId', v_payment.id,
        'customerId', v_payment.customer_id,
        'amountMinor', v_payment.amount_minor,
        'paymentMethod', v_payment.payment_method,
        'reference', v_payment.reference,
        'processedAt', v_processed_at,
        'paymentCreatedAt', v_payment.created_at,
        'ledgerEntryCount', v_ledger_count,
        'ledgerTotalMinor', v_ledger_total
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT)
IS 'Read-only, actor-scoped proof that a CREATE_PAYMENT or POST_PAYMENT command already committed exactly once; used only for safe local outbox reconciliation.';

                        AND pa.payment_id = BTRIM(p_payment_id)::UUID
                    )
            ) THEN
                RETURN jsonb_build_object(
                    'verified', FALSE,
                    'reason', 'PAYMENT_LEDGER_EXISTS_WITHOUT_PAYMENT'
                );
            END IF;

            -- Do not declare absence safe if the local payment ID already belongs
            -- to another server row. Return no owner or payment details.
            IF NULLIF(BTRIM(COALESCE(p_payment_id, '')), '') IS NOT NULL
               AND BTRIM(p_payment_id) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}
                IF EXISTS (
                    SELECT 1
                      FROM public.payments p
                     WHERE p.id = BTRIM(p_payment_id)::UUID
                ) THEN
                    RETURN jsonb_build_object(
                        'verified', FALSE,
                        'reason', 'PAYMENT_ID_COLLISION'
                    );
                END IF;
            END IF;

            RETURN jsonb_build_object(
                'verified', FALSE,
                'reason', 'PAYMENT_AND_PROCESSED_COMMAND_NOT_FOUND',
                'safeToRetry', TRUE
            );
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_EXISTS_WITHOUT_PROCESSED_COMMAND',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT COUNT(*) INTO v_payment_count
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF v_payment_count = 0 THEN
        -- A processed command with no payment row is a server-side integrity
        -- mismatch, not proof of absence. Never mark it safe to replay.
        v_expected_payment_id := CASE
            WHEN COALESCE(v_processed_result->>'paymentId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
                (v_processed_result->>'paymentId')::UUID
            ELSE NULL
        END;

        IF v_expected_payment_id IS NOT NULL THEN
            SELECT COUNT(*) INTO v_ledger_count
              FROM public.financial_ledger l
             WHERE l.event_type = 'PAYMENT'
               AND l.reference_id = v_expected_payment_id
               AND l.actor_admin_id = v_actor_id;
        ELSE
            v_ledger_count := 0;
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PROCESSED_COMMAND_WITHOUT_PAYMENT',
            'processedCommandExists', TRUE,
            'paymentRowCount', 0,
            'ledgerEntryCount', v_ledger_count
        );
    ELSIF v_payment_count > 1 THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_ROW_NOT_UNIQUE',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT p.id, p.command_id, p.customer_id, p.amount_minor,
           p.payment_method, p.reference, p.actor_admin_id, p.created_at
      INTO v_payment
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_ROW_NOT_FOUND');
    END IF;

    IF v_payment.customer_id <> p_customer_id
       OR v_payment.amount_minor <> p_amount_minor
       OR UPPER(v_payment.payment_method) <> UPPER(p_payment_method)
       OR COALESCE(v_payment.reference, '') <> COALESCE(p_reference, '')
       OR COALESCE(v_processed_result->>'paymentId', '') <> v_payment.id::TEXT THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_DETAILS_MISMATCH');
    END IF;

    SELECT COUNT(*), COALESCE(SUM(l.amount_minor), 0),
           COALESCE(BOOL_AND(
               l.actor_admin_id = v_actor_id
               AND l.customer_id = p_customer_id
               AND l.amount_minor = p_amount_minor
           ), FALSE)
      INTO v_ledger_count, v_ledger_total, v_ledger_rows_valid
      FROM public.financial_ledger l
     WHERE l.event_type = 'PAYMENT'
       AND l.reference_id = v_payment.id;

    IF v_ledger_count <> 1 OR v_ledger_total <> p_amount_minor OR NOT v_ledger_rows_valid THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_LEDGER_NOT_EXACTLY_ONCE',
            'ledgerEntryCount', v_ledger_count,
            'ledgerTotalMinor', v_ledger_total
        );
    END IF;

    RETURN jsonb_build_object(
        'verified', TRUE,
        'commandId', p_command_id,
        'paymentId', v_payment.id,
        'customerId', v_payment.customer_id,
        'amountMinor', v_payment.amount_minor,
        'paymentMethod', v_payment.payment_method,
        'reference', v_payment.reference,
        'processedAt', v_processed_at,
        'paymentCreatedAt', v_payment.created_at,
        'ledgerEntryCount', v_ledger_count,
        'ledgerTotalMinor', v_ledger_total
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT)
IS 'Read-only, actor-scoped proof that a CREATE_PAYMENT or POST_PAYMENT command already committed exactly once; used only for safe local outbox reconciliation.';
 THEN
                IF EXISTS (
                    SELECT 1
                      FROM public.payments p
                     WHERE p.id = BTRIM(p_payment_id)::UUID
                ) THEN
                    RETURN jsonb_build_object(
                        'verified', FALSE,
                        'reason', 'PAYMENT_ID_COLLISION'
                    );
                END IF;
            END IF;

            RETURN jsonb_build_object(
                'verified', FALSE,
                'reason', 'PAYMENT_AND_PROCESSED_COMMAND_NOT_FOUND',
                'safeToRetry', TRUE
            );
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_EXISTS_WITHOUT_PROCESSED_COMMAND',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT COUNT(*) INTO v_payment_count
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF v_payment_count = 0 THEN
        -- A processed command with no payment row is a server-side integrity
        -- mismatch, not proof of absence. Never mark it safe to replay.
        v_expected_payment_id := CASE
            WHEN COALESCE(v_processed_result->>'paymentId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
                (v_processed_result->>'paymentId')::UUID
            ELSE NULL
        END;

        IF v_expected_payment_id IS NOT NULL THEN
            SELECT COUNT(*) INTO v_ledger_count
              FROM public.financial_ledger l
             WHERE l.event_type = 'PAYMENT'
               AND l.reference_id = v_expected_payment_id
               AND l.actor_admin_id = v_actor_id;
        ELSE
            v_ledger_count := 0;
        END IF;

        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PROCESSED_COMMAND_WITHOUT_PAYMENT',
            'processedCommandExists', TRUE,
            'paymentRowCount', 0,
            'ledgerEntryCount', v_ledger_count
        );
    ELSIF v_payment_count > 1 THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_ROW_NOT_UNIQUE',
            'paymentRowCount', v_payment_count
        );
    END IF;

    SELECT p.id, p.command_id, p.customer_id, p.amount_minor,
           p.payment_method, p.reference, p.actor_admin_id, p.created_at
      INTO v_payment
      FROM public.payments p
     WHERE p.command_id = p_command_id
       AND p.actor_admin_id = v_actor_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_ROW_NOT_FOUND');
    END IF;

    IF v_payment.customer_id <> p_customer_id
       OR v_payment.amount_minor <> p_amount_minor
       OR UPPER(v_payment.payment_method) <> UPPER(p_payment_method)
       OR COALESCE(v_payment.reference, '') <> COALESCE(p_reference, '')
       OR COALESCE(v_processed_result->>'paymentId', '') <> v_payment.id::TEXT THEN
        RETURN jsonb_build_object('verified', FALSE, 'reason', 'PAYMENT_DETAILS_MISMATCH');
    END IF;

    SELECT COUNT(*), COALESCE(SUM(l.amount_minor), 0),
           COALESCE(BOOL_AND(
               l.actor_admin_id = v_actor_id
               AND l.customer_id = p_customer_id
               AND l.amount_minor = p_amount_minor
           ), FALSE)
      INTO v_ledger_count, v_ledger_total, v_ledger_rows_valid
      FROM public.financial_ledger l
     WHERE l.event_type = 'PAYMENT'
       AND l.reference_id = v_payment.id;

    IF v_ledger_count <> 1 OR v_ledger_total <> p_amount_minor OR NOT v_ledger_rows_valid THEN
        RETURN jsonb_build_object(
            'verified', FALSE,
            'reason', 'PAYMENT_LEDGER_NOT_EXACTLY_ONCE',
            'ledgerEntryCount', v_ledger_count,
            'ledgerTotalMinor', v_ledger_total
        );
    END IF;

    RETURN jsonb_build_object(
        'verified', TRUE,
        'commandId', p_command_id,
        'paymentId', v_payment.id,
        'customerId', v_payment.customer_id,
        'amountMinor', v_payment.amount_minor,
        'paymentMethod', v_payment.payment_method,
        'reference', v_payment.reference,
        'processedAt', v_processed_at,
        'paymentCreatedAt', v_payment.created_at,
        'ledgerEntryCount', v_ledger_count,
        'ledgerTotalMinor', v_ledger_total
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.verify_processed_payment_for_sync_recovery(UUID, TEXT, UUID, BIGINT, TEXT, TEXT)
IS 'Read-only, actor-scoped proof that a CREATE_PAYMENT or POST_PAYMENT command already committed exactly once; used only for safe local outbox reconciliation.';
