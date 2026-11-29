BEGIN;

CREATE OR REPLACE FUNCTION public.execute_canonical_sync_command_unlocked_internal(p_command_id uuid, p_command_type text, p_payload jsonb, p_payload_hash text DEFAULT 'no_hash'::text, p_device_id text DEFAULT 'default_device'::text, p_actor_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_existing_cmd RECORD;
    v_actor_id UUID := NULL;
    v_admin_role VARCHAR(50) := NULL;
    v_is_active BOOLEAN := TRUE;
    v_result JSONB := '{}'::jsonb;
    v_change_seq BIGINT;
    v_server_gen BIGINT;
    v_cmd_gen BIGINT;
    v_required_perm VARCHAR(100);

    -- Entity IDs & working variables
    v_entity_uuid UUID;
    v_current_version INT;
    v_expected_version INT;
    v_day_uuid UUID;
    v_order_uuid UUID;
    v_item_uuid UUID;
    v_customer_uuid UUID;
    v_device_type_uuid UUID;
    v_payment_uuid UUID;
    v_ledger_uuid UUID;
    v_alloc_uuid UUID;

    -- Financial & calculation variables
    v_customer_status VARCHAR(20);
    v_base_price BIGINT;
    v_manual_price BIGINT;
    v_is_other_item BOOLEAN := FALSE;
    v_dev_name_ar VARCHAR(200);
    v_dev_name_en VARCHAR(200);
    v_charger_applicable BOOLEAN;
    v_customer_exempt BOOLEAN;
    v_has_charger BOOLEAN;
    v_setting_charger_fee BIGINT;
    v_authoritative_charger_fee BIGINT;
    v_authoritative_discount BIGINT;
    v_authoritative_final_charge BIGINT;
    v_current_balance BIGINT;
    v_projected_balance BIGINT;
    v_debt_limit BIGINT;
    v_unallocated_amount BIGINT;
    v_item_charge_due BIGINT;
    v_alloc_amount BIGINT;
    v_rec_item RECORD;
    v_rec_goal RECORD;
    v_rec_goal_request RECORD;
    v_current_status TEXT;
    v_orig_charge_amount BIGINT;
    v_dev_name VARCHAR(200);
    v_dev_icon VARCHAR(100);
    v_bin TEXT;
    v_rec_order RECORD;
    v_change_count BIGINT;
    v_payload_order_count BIGINT;
    v_distinct_number_count BIGINT;
    v_min_new_number INTEGER;
    v_max_new_number INTEGER;
    v_requested_display_number INTEGER;
    v_order_change_payload JSONB;
    v_order_exists BOOLEAN := FALSE;
BEGIN
    -- Serialize concurrent retries of the same logical command before
    -- checking/inserting processed_commands. This closes the race where two
    -- identical requests could both pass the initial SELECT.
    PERFORM pg_advisory_xact_lock(hashtextextended(p_command_id::TEXT, 0));

    -- ==========================================
    -- 0. AUTHENTICATION & IDENTITY RESOLUTION
    -- ==========================================
    -- Authenticate BEFORE any idempotency lookup. A known command_id must
    -- never become a side-channel for unauthenticated callers.
    IF COALESCE(auth.role(), '') = 'service_role'
       AND p_command_type = 'DELIVER_ORDER_ITEM'
       AND COALESCE((p_payload->>'autoDelivery')::boolean, false) THEN
        v_actor_id := NULL;
        v_admin_role := 'SUPER_ADMIN';
        v_is_active := TRUE;
    ELSIF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Authentication required: caller must be signed in via Supabase Auth'
            USING ERRCODE = 'P0001';
    ELSE
        v_actor_id := auth.uid();
        SELECT id, role, is_active INTO v_actor_id, v_admin_role, v_is_active
        FROM public.admins WHERE auth_user_id = auth.uid() LIMIT 1;
        IF v_actor_id IS NULL THEN
            RAISE EXCEPTION 'Unauthorized: Caller is not a registered admin profile'
                USING ERRCODE = 'P0001';
        END IF;
        IF v_is_active IS NOT TRUE THEN
            RAISE EXCEPTION 'Forbidden: Admin account is inactive or disabled'
                USING ERRCODE = 'P0001';
        END IF;
    END IF;

    -- ==========================================
    -- 1. RESET GENERATION VALIDATION (STALE OUTBOX PROTECTION)
    -- ==========================================
    SELECT COALESCE(value_number, 1) INTO v_server_gen
    FROM public.system_settings
    WHERE key = 'server_reset_generation';

    v_cmd_gen := COALESCE((p_payload->>'resetGeneration')::BIGINT, (p_payload->>'reset_generation')::BIGINT, 1);

    IF v_cmd_gen < v_server_gen THEN
        RAISE EXCEPTION 'Reset Generation Mismatch: Command generation % is older than server reset generation %. Stale pre-reset command rejected.', v_cmd_gen, v_server_gen
        USING ERRCODE = 'P0002';
    END IF;

    -- ==========================================
    -- 2. STRICT IDEMPOTENCY CHECK
    -- ==========================================
    SELECT command_id, payload_hash, result_payload
    INTO v_existing_cmd
    FROM public.processed_commands
    WHERE command_id = p_command_id;

    IF v_existing_cmd.command_id IS NOT NULL THEN
        IF v_existing_cmd.payload_hash = p_payload_hash OR p_payload_hash = 'no_hash' THEN
            RETURN jsonb_build_object(
                'success', TRUE,
                'idempotent', TRUE,
                'commandId', p_command_id,
                'result', v_existing_cmd.result_payload
            );
        ELSE
            RAISE EXCEPTION 'Idempotency Conflict: Command ID % already executed with different payload', p_command_id
                USING ERRCODE = '23505';
        END IF;
    END IF;

    -- ==========================================
    -- 3. RBAC AUTHORIZATION
    -- ==========================================
    IF v_admin_role NOT IN ('SUPER_ADMIN', 'Super Admin') THEN
        -- Protected customer fields have their own permission boundary.
        IF p_command_type = 'UPDATE_CUSTOMER'
           AND (p_payload ? 'debtLimitMinor' OR p_payload ? 'debt_limit_minor') THEN
            v_required_perm := 'customers:debt-limit';
        ELSIF p_command_type = 'UPDATE_CUSTOMER'
           AND (p_payload ? 'chargerFeeExempt' OR p_payload ? 'charger_fee_exempt') THEN
            v_required_perm := 'customers:charger-exemption';
        ELSE
            v_required_perm := NULL;
        END IF;

        IF v_required_perm IS NULL THEN
            CASE p_command_type
            WHEN 'SAVE_PURCHASE_SUPPLIER', 'SAVE_PURCHASE_ITEM',
                 'SAVE_PURCHASE_PAYMENT_METHOD', 'SAVE_PURCHASE_MONTH',
                 'SAVE_PURCHASE_WEEK', 'SAVE_PURCHASE_DAY',
                 'SAVE_PURCHASE_ORDER', 'MARK_PURCHASE_ORDER_PAID' THEN
                v_required_perm := 'purchases:manage';
            WHEN 'OPEN_DAY', 'CREATE_BUSINESS_DAY', 'UPDATE_DAY' THEN
                v_required_perm := 'settings:manage';
            WHEN 'CREATE_CUSTOMER' THEN
                v_required_perm := 'customers:create';
            WHEN 'UPDATE_CUSTOMER', 'EDIT_CUSTOMER' THEN
                v_required_perm := 'customers:edit';
            WHEN 'CREATE_DEVICE_TYPE', 'UPDATE_DEVICE_TYPE', 'RETIRE_DEVICE_TYPE', 'DELETE_DEVICE_TYPE' THEN
                v_required_perm := 'devices:manage';
            WHEN 'CREATE_ORDER' THEN
                v_required_perm := 'orders:create';
            WHEN 'RENUMBER_DAY_ORDERS' THEN
                v_required_perm := 'orders:renumber-day';
            WHEN 'ADD_ORDER_ITEM', 'UPDATE_ORDER_ITEM' THEN
                v_required_perm := 'orders:edit';
        WHEN 'DELIVER_ORDER_ITEM' THEN
                v_required_perm := 'orders:deliver';
            WHEN 'CANCEL_ORDER', 'CANCEL_ORDER_ITEM' THEN
                v_required_perm := 'orders:cancel';
            WHEN 'POST_PAYMENT', 'CREATE_PAYMENT' THEN
                v_required_perm := 'finance:create-payment';
            WHEN 'CREATE_CUSTOMER_CREDIT', 'CONSUME_CUSTOMER_CREDIT' THEN
                v_required_perm := 'finance:credit-adjustment';
            WHEN 'REFUND_PAYMENT', 'CREATE_REFUND' THEN
                v_required_perm := 'finance:refund';
            WHEN 'CREATE_GOAL', 'UPDATE_GOAL_CONFIG', 'UPDATE_GOAL_PROGRESS' THEN
                v_required_perm := 'goals:manage';
            WHEN 'RECORD_GOAL_REQUEST' THEN
                v_required_perm := 'goals:manage';
            WHEN 'APPROVE_GOAL_REQUEST', 'REJECT_GOAL_REQUEST' THEN
                v_required_perm := 'goals:approve';
            WHEN 'CLOSE_DAY' THEN
                v_required_perm := 'settings:manage';
            ELSE
                v_required_perm := 'settings:manage';
            END CASE;
        END IF;

        IF v_required_perm IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM public.get_effective_permissions(v_actor_id) WHERE permission = v_required_perm
        ) THEN
            RAISE EXCEPTION 'Forbidden: Admin lacks required permission % for command %', v_required_perm, p_command_type
                USING ERRCODE = 'P4003';
        END IF;
    END IF;

    -- ==========================================
    -- 4. BIN VERIFICATION / DEFERRED AUTHORIZATION
    -- ==========================================
    v_bin := NULLIF(TRIM(COALESCE(p_payload->>'bin', p_payload->>'adminBin', '')), '');

    IF (
        p_command_type IN ('DELIVER_ORDER_ITEM','CANCEL_ORDER','CANCEL_ORDER_ITEM','CREATE_CUSTOMER_CREDIT','CREATE_REFUND')
        AND NOT (
            p_command_type = 'DELIVER_ORDER_ITEM'
            AND COALESCE((p_payload->>'autoDelivery')::BOOLEAN, FALSE)
            AND v_admin_role IN ('SUPER_ADMIN', 'Super Admin')
        )
       )
       OR (p_command_type = 'UPDATE_CUSTOMER'
           AND ((p_payload ? 'debtLimitMinor') OR (p_payload ? 'debt_limit_minor')
             OR (p_payload ? 'chargerFeeExempt') OR (p_payload ? 'charger_fee_exempt'))) THEN
        IF v_bin IS NULL THEN
            RAISE EXCEPTION 'Authorization required: BIN is required for %', p_command_type USING ERRCODE = 'P4004';
        END IF;
        IF public.verify_admin_bin(v_bin) IS NOT TRUE THEN
            RAISE EXCEPTION 'Invalid BIN: Security verification failed' USING ERRCODE = 'P0003';
        END IF;
    ELSIF v_bin IS NOT NULL AND public.verify_admin_bin(v_bin) IS NOT TRUE THEN
        RAISE EXCEPTION 'Invalid BIN: Security verification failed' USING ERRCODE = 'P0003';
    END IF;

    -- ==========================================
    -- 5. ROUTE BY CANONICAL COMMAND TYPE
    -- ==========================================
    CASE p_command_type

        -- ----------------------------------------------------
        -- A. CUSTOMER OPERATIONS
        -- ----------------------------------------------------
        WHEN 'CREATE_CUSTOMER' THEN
            v_entity_uuid := COALESCE((p_payload->>'id')::UUID, p_command_id);
            INSERT INTO public.customers (
                id, name, phone, status, is_active, notes, debt_limit_minor, charger_fee_exempt, version, created_at, updated_at
            )
            VALUES (
                v_entity_uuid,
                TRIM(p_payload->>'name'),
                NULLIF(TRIM(p_payload->>'phone'), ''),
                'ACTIVE',
                TRUE,
                COALESCE(p_payload->>'notes', ''),
                COALESCE((p_payload->>'debtLimitMinor')::BIGINT, (p_payload->>'debt_limit_minor')::BIGINT, 0),
                COALESCE((p_payload->>'chargerFeeExempt')::BOOLEAN, (p_payload->>'charger_fee_exempt')::BOOLEAN, FALSE),
                1,
                NOW(),
                NOW()
            )
            ON CONFLICT (id) DO UPDATE SET
                name = EXCLUDED.name,
                phone = EXCLUDED.phone,
                debt_limit_minor = EXCLUDED.debt_limit_minor,
                charger_fee_exempt = EXCLUDED.charger_fee_exempt,
                updated_at = NOW(),
                version = public.customers.version + 1;

            PERFORM public.record_canonical_change('customers', v_entity_uuid, 'INSERT', p_payload, 1);
            v_result := jsonb_build_object('customerId', v_entity_uuid);

        WHEN 'SOFT_DELETE_CUSTOMER' THEN
            v_entity_uuid := (p_payload->>'id')::UUID;
            UPDATE public.customers
            SET status = 'DELETED',
                is_active = FALSE,
                deleted_at = NOW(),
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_entity_uuid;

            PERFORM public.record_canonical_change('customers', v_entity_uuid, 'TOMBSTONE', jsonb_build_object('id', v_entity_uuid, 'status', 'DELETED'), 1);
            v_result := jsonb_build_object('customerId', v_entity_uuid, 'status', 'DELETED');

        -- ----------------------------------------------------
        -- B. DEVICE TYPE OPERATIONS
        -- ----------------------------------------------------
        WHEN 'UPDATE_CUSTOMER', 'EDIT_CUSTOMER' THEN
            v_entity_uuid := (p_payload->>'id')::UUID;
            IF v_entity_uuid IS NULL THEN
                RAISE EXCEPTION 'Validation Error: Customer ID must be a valid UUID'
                    USING ERRCODE = 'P2201';
            END IF;

            SELECT version INTO v_current_version
            FROM public.customers
            WHERE id = v_entity_uuid
            FOR UPDATE;

            IF v_current_version IS NULL THEN
                RAISE EXCEPTION 'Customer Not Found: ID %', v_entity_uuid
                    USING ERRCODE = '23503';
            END IF;

            v_expected_version := COALESCE((p_payload->>'expectedVersion')::INTEGER,(p_payload->>'expected_version')::INTEGER);
            IF v_expected_version IS NOT NULL AND v_current_version <> v_expected_version THEN
                RAISE EXCEPTION 'VERSION_CONFLICT [409]: Aggregate version mismatch on customer %. Expected version %, current server version is %', v_entity_uuid, v_expected_version, v_current_version
                    USING ERRCODE='P0409';
            END IF;

            UPDATE public.customers
            SET name = COALESCE(p_payload->>'name', name),
                phone = COALESCE(p_payload->>'phone', phone),
                notes = COALESCE(p_payload->>'notes', notes),
                debt_limit_minor = COALESCE((p_payload->>'debtLimitMinor')::BIGINT, (p_payload->>'debt_limit_minor')::BIGINT, debt_limit_minor),
                charger_fee_exempt = COALESCE((p_payload->>'chargerFeeExempt')::BOOLEAN, (p_payload->>'charger_fee_exempt')::BOOLEAN, charger_fee_exempt),
                is_active = COALESCE((p_payload->>'isActive')::BOOLEAN, (p_payload->>'is_active')::BOOLEAN, is_active),
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_entity_uuid;

            PERFORM public.record_canonical_change('customers', v_entity_uuid, 'UPDATE', p_payload, v_current_version + 1);
            v_result := jsonb_build_object('customerId', v_entity_uuid, 'version', v_current_version + 1);

        WHEN 'CREATE_DEVICE_TYPE' THEN
            v_entity_uuid := COALESCE((p_payload->>'id')::UUID, p_command_id);
            INSERT INTO public.device_types (
                id, name, name_ar, name_en, icon, base_price_minor, charger_fee_enabled, charger_fee_applicable, is_active, status, sort_order, version
            )
            VALUES (
                v_entity_uuid,
                TRIM(p_payload->>'name'),
                COALESCE(p_payload->>'nameAr', p_payload->>'name_ar', p_payload->>'name'),
                COALESCE(p_payload->>'nameEn', p_payload->>'name_en', p_payload->>'name'),
                COALESCE(p_payload->>'icon', 'smartphone'),
                COALESCE((p_payload->>'basePriceMinor')::BIGINT, (p_payload->>'base_price_minor')::BIGINT, 0),
                COALESCE((p_payload->>'chargerFeeEnabled')::BOOLEAN, (p_payload->>'charger_fee_enabled')::BOOLEAN, TRUE),
                COALESCE((p_payload->>'chargerFeeApplicable')::BOOLEAN, (p_payload->>'charger_fee_applicable')::BOOLEAN, TRUE),
                TRUE,
                'ACTIVE',
                COALESCE((p_payload->>'sortOrder')::INTEGER, (p_payload->>'sort_order')::INTEGER, 0),
                1
            )
            ON CONFLICT (id) DO UPDATE SET
                name = EXCLUDED.name,
                name_ar = EXCLUDED.name_ar,
                name_en = EXCLUDED.name_en,
                base_price_minor = EXCLUDED.base_price_minor,
                charger_fee_enabled = EXCLUDED.charger_fee_enabled,
                charger_fee_applicable = EXCLUDED.charger_fee_applicable,
                sort_order = EXCLUDED.sort_order,
                updated_at = NOW(),
                version = public.device_types.version + 1;

            PERFORM public.record_canonical_change('device_types', v_entity_uuid, 'INSERT', p_payload, 1);
            v_result := jsonb_build_object('deviceTypeId', v_entity_uuid);

        WHEN 'UPDATE_DEVICE_TYPE' THEN
            v_entity_uuid := (p_payload->>'id')::UUID;

            -- 1. Validate UUID format
            IF v_entity_uuid IS NULL THEN
                RAISE EXCEPTION 'Validation Error: Device Type ID must be a valid UUID'
                    USING ERRCODE = 'P2201';
            END IF;

            -- 2. Fetch current version with lock
            SELECT version INTO v_current_version
            FROM public.device_types
            WHERE id = v_entity_uuid FOR UPDATE;

            -- 3. Validate existence
            IF v_current_version IS NULL THEN
                RAISE EXCEPTION 'Device Type Not Found: ID %', v_entity_uuid
                    USING ERRCODE = '23503';
            END IF;

            -- 4. Optimistic concurrency check
            v_expected_version := (COALESCE(p_payload->>'expectedVersion', p_payload->>'expected_version'))::INTEGER;
            IF v_expected_version IS NOT NULL THEN
                IF v_current_version <> v_expected_version THEN
                    RAISE EXCEPTION 'VERSION_CONFLICT [409]: Aggregate version mismatch on device type %. Expected version %, current server version is %', v_entity_uuid, v_expected_version, v_current_version
                        USING ERRCODE = 'P0409';
                END IF;
            END IF;

            -- 5. Perform server-authoritative update preserving unchanged fields
            UPDATE public.device_types
            SET name = COALESCE(TRIM(p_payload->>'name'), name),
                name_ar = COALESCE(p_payload->>'nameAr', p_payload->>'name_ar', p_payload->>'name', name_ar),
                name_en = COALESCE(p_payload->>'nameEn', p_payload->>'name_en', name_en),
                base_price_minor = COALESCE((p_payload->>'basePriceMinor')::BIGINT, (p_payload->>'base_price_minor')::BIGINT, base_price_minor),
                charger_fee_enabled = COALESCE((p_payload->>'chargerFeeEnabled')::BOOLEAN, (p_payload->>'charger_fee_enabled')::BOOLEAN, charger_fee_enabled),
                charger_fee_applicable = COALESCE((p_payload->>'chargerFeeApplicable')::BOOLEAN, (p_payload->>'charger_fee_applicable')::BOOLEAN, charger_fee_applicable),
                is_active = COALESCE((p_payload->>'isActive')::BOOLEAN, (p_payload->>'is_active')::BOOLEAN, is_active),
                sort_order = COALESCE((p_payload->>'sortOrder')::INTEGER, (p_payload->>'sort_order')::INTEGER, sort_order),
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_entity_uuid;

            -- 6. Record canonical change (UPDATE type)
            PERFORM public.record_canonical_change('device_types', v_entity_uuid, 'UPDATE', p_payload, v_current_version + 1);

            v_result := jsonb_build_object('deviceTypeId', v_entity_uuid, 'version', v_current_version + 1);

        WHEN 'RETIRE_DEVICE_TYPE', 'DELETE_DEVICE_TYPE' THEN
            v_entity_uuid := (p_payload->>'id')::UUID;
            UPDATE public.device_types
            SET status = 'RETIRED',
                is_active = FALSE,
                deleted_at = NOW(),
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_entity_uuid;

            PERFORM public.record_canonical_change('device_types', v_entity_uuid, 'UPDATE', jsonb_build_object('id', v_entity_uuid, 'status', 'RETIRED'), 1);
            v_result := jsonb_build_object('deviceTypeId', v_entity_uuid, 'status', 'RETIRED');

        -- ----------------------------------------------------
        -- C. BUSINESS DAYS
        -- ----------------------------------------------------
        WHEN 'CREATE_BUSINESS_DAY', 'OPEN_DAY' THEN
            v_entity_uuid := COALESCE((p_payload->>'id')::UUID, p_command_id);
            INSERT INTO public.business_days (id, business_date, display_number, status, is_closed, opened_at, version)
            VALUES (
                v_entity_uuid,
                (COALESCE(p_payload->>'businessDate', p_payload->>'business_date', p_payload->>'date'))::DATE,
                COALESCE((p_payload->>'displayNumber')::INTEGER, 1),
                'OPEN',
                FALSE,
                NOW(),
                1
            )
            ON CONFLICT (business_date) DO UPDATE SET
                status = 'OPEN',
                is_closed = FALSE,
                updated_at = NOW()
            RETURNING id INTO v_entity_uuid;

            PERFORM public.record_canonical_change('business_days', v_entity_uuid, 'INSERT', p_payload, 1);
            v_result := jsonb_build_object('businessDayId', v_entity_uuid);

        WHEN 'CLOSE_BUSINESS_DAY', 'CLOSE_DAY' THEN
            v_day_uuid := (COALESCE(p_payload->>'dayId', p_payload->>'day_id', p_payload->>'id'))::UUID;
            
            IF NOT EXISTS (SELECT 1 FROM public.business_days WHERE id = v_day_uuid) THEN
                RAISE EXCEPTION 'Business Day Not Found: ID %', v_day_uuid;
            END IF;

            UPDATE public.business_days
            SET status = 'CLOSED',
                is_closed = TRUE,
                closed_at = NOW(),
                closed_by = v_actor_id,
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_day_uuid;

            PERFORM public.record_canonical_change('business_days', v_day_uuid, 'UPDATE', jsonb_build_object('id', v_day_uuid, 'status', 'CLOSED'), 1);
            v_result := jsonb_build_object('businessDayId', v_day_uuid, 'status', 'CLOSED');

        -- ----------------------------------------------------
        -- D. ORDERS & ORDER ITEMS
        -- ----------------------------------------------------
        WHEN 'CREATE_ORDER' THEN
            v_entity_uuid := COALESCE((p_payload->>'id')::UUID, p_command_id);
            v_customer_uuid := (COALESCE(p_payload->>'customerId', p_payload->>'customer_id'))::UUID;
            v_day_uuid := (COALESCE(p_payload->>'dayId', p_payload->>'day_id'))::UUID;
            v_requested_display_number := NULLIF(COALESCE(
                p_payload->>'displayNumber',
                p_payload->>'display_number',
                p_payload->>'orderNumber'
            ), '')::INTEGER;
            v_order_exists := FALSE;

            -- The local-first client assigns a number exactly once. The server serializes
            -- creates per day, verifies the assigned number against a durable high-water mark,
            -- and never silently substitutes another customer-facing number.
            PERFORM pg_advisory_xact_lock(hashtextextended(v_day_uuid::TEXT, 1));

            SELECT status INTO v_customer_status FROM public.customers WHERE id = v_customer_uuid;
            IF v_customer_status IS NULL THEN
                RAISE EXCEPTION 'Customer Not Found: ID %', v_customer_uuid USING ERRCODE = '23503';
            END IF;
            IF v_customer_status = 'DELETED' THEN
                RAISE EXCEPTION 'Customer Is Deleted/Frozen: Cannot create order for soft-deleted customer %', v_customer_uuid;
            END IF;

            PERFORM id FROM public.business_days WHERE id = v_day_uuid FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Business Day Not Found: ID %', v_day_uuid USING ERRCODE = '23503';
            END IF;

            IF EXISTS (SELECT 1 FROM public.orders WHERE id = v_entity_uuid) THEN
                SELECT display_number INTO v_min_new_number
                FROM public.orders
                WHERE id = v_entity_uuid AND day_id = v_day_uuid AND customer_id = v_customer_uuid;
                IF NOT FOUND THEN
                    RAISE EXCEPTION 'Order identity already belongs to a different day or customer: %', v_entity_uuid
                        USING ERRCODE = '23505';
                END IF;
                IF v_requested_display_number IS NOT NULL
                   AND v_requested_display_number > 0
                   AND v_requested_display_number <> v_min_new_number THEN
                    RAISE EXCEPTION 'ORDER_NUMBER_IMMUTABLE [409]: Order % was already assigned number %, refusing requested number %',
                        v_entity_uuid, v_min_new_number, v_requested_display_number
                        USING ERRCODE = 'P0409';
                END IF;
                v_requested_display_number := v_min_new_number;
                v_order_exists := TRUE;
            ELSE
                IF v_requested_display_number IS NULL OR v_requested_display_number < 1 THEN
                    RAISE EXCEPTION 'ORDER_NUMBER_REQUIRED: client must persist a positive customer-facing order number before sync'
                        USING ERRCODE = 'P2201';
                END IF;

                -- Initialize newly opened days at their current maximum. Existing gaps are
                -- deliberately preserved; the next number is above the high-water mark.
                INSERT INTO public.business_day_order_sequences (day_id, last_assigned_number)
                SELECT v_day_uuid, COALESCE(MAX(display_number), 0)::INTEGER
                FROM public.orders
                WHERE day_id = v_day_uuid
                ON CONFLICT (day_id) DO NOTHING;

                SELECT last_assigned_number INTO v_max_new_number
                FROM public.business_day_order_sequences
                WHERE day_id = v_day_uuid
                FOR UPDATE;

                SELECT GREATEST(v_max_new_number, COALESCE(MAX(display_number), 0))::INTEGER
                INTO v_max_new_number
                FROM public.orders
                WHERE day_id = v_day_uuid;

                IF v_requested_display_number <= v_max_new_number THEN
                    -- A different device may already have claimed this offline reservation.
                    -- Preserve the first accepted order's number and assign the conflicting
                    -- offline order the next never-issued number. The authoritative change
                    -- feed returns this replacement number to the originating device.
                    v_requested_display_number := v_max_new_number + 1;
                END IF;

                INSERT INTO public.orders (
                    id, day_id, customer_id, display_number, status, notes, version, created_at, updated_at
                )
                VALUES (
                    v_entity_uuid,
                    v_day_uuid,
                    v_customer_uuid,
                    v_requested_display_number,
                    'charging',
                    COALESCE(p_payload->>'notes', ''),
                    1,
                    NOW(),
                    NOW()
                );

                UPDATE public.business_day_order_sequences
                SET last_assigned_number = GREATEST(last_assigned_number, v_requested_display_number),
                    updated_at = NOW()
                WHERE day_id = v_day_uuid;

                v_order_change_payload := jsonb_set(
                    jsonb_set(COALESCE(p_payload, '{}'::JSONB), '{displayNumber}', to_jsonb(v_requested_display_number), TRUE),
                    '{display_number}', to_jsonb(v_requested_display_number), TRUE
                );
                PERFORM public.record_canonical_change('orders', v_entity_uuid, 'INSERT', v_order_change_payload, 1);
            END IF;

            -- A replay of an existing order retains its stored number and never mutates it.
            v_result := jsonb_build_object('orderId', v_entity_uuid, 'displayNumber', v_requested_display_number);

        WHEN 'RENUMBER_DAY_ORDERS' THEN
            v_day_uuid := COALESCE((p_payload->>'dayId')::UUID, (p_payload->>'id')::UUID);
            IF v_day_uuid IS NULL OR COALESCE(jsonb_typeof(p_payload->'changes'), '') <> 'array' THEN
                RAISE EXCEPTION 'Renumber validation failed: dayId and changes array are required' USING ERRCODE = 'P2201';
            END IF;
            SELECT COUNT(*) INTO v_change_count FROM jsonb_array_elements(p_payload->'changes');
            IF v_change_count < 1 THEN
                RAISE EXCEPTION 'Renumber validation failed: at least one order is required' USING ERRCODE = 'P2201';
            END IF;
            -- Share the exact same per-day lock with CREATE_ORDER.
            PERFORM pg_advisory_xact_lock(hashtextextended(v_day_uuid::TEXT, 1));
            PERFORM id FROM public.business_days WHERE id = v_day_uuid FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Business Day Not Found: ID %', v_day_uuid USING ERRCODE = '23503';
            END IF;
            PERFORM id FROM public.orders WHERE day_id = v_day_uuid ORDER BY id FOR UPDATE;

            SELECT COUNT(*) INTO v_payload_order_count FROM public.orders WHERE day_id = v_day_uuid;
            IF v_payload_order_count <> v_change_count THEN
                RAISE EXCEPTION 'Renumber conflict: payload must include every order in the selected day' USING ERRCODE = 'P0409';
            END IF;
            IF EXISTS (
                SELECT 1 FROM jsonb_array_elements(p_payload->'changes') c
                WHERE NULLIF(c->>'id','') IS NULL OR NULLIF(c->>'expectedVersion','') IS NULL
                   OR NULLIF(c->>'oldNumber','') IS NULL OR NULLIF(c->>'newNumber','') IS NULL
            ) OR (
                SELECT COUNT(DISTINCT (c->>'id')::UUID) FROM jsonb_array_elements(p_payload->'changes') c
            ) <> v_change_count THEN
                RAISE EXCEPTION 'Renumber validation failed: duplicate IDs or incomplete change rows' USING ERRCODE = 'P2201';
            END IF;
            IF EXISTS (
                SELECT 1 FROM jsonb_array_elements(p_payload->'changes') c
                WHERE (c->>'newNumber')::INTEGER < 1 OR (c->>'newNumber')::INTEGER > v_change_count
            ) THEN
                RAISE EXCEPTION 'Renumber validation failed: new numbers must be 1..N' USING ERRCODE = 'P2201';
            END IF;
            SELECT COUNT(DISTINCT (c->>'newNumber')::INTEGER),
                   MIN((c->>'newNumber')::INTEGER), MAX((c->>'newNumber')::INTEGER)
            INTO v_distinct_number_count, v_min_new_number, v_max_new_number
            FROM jsonb_array_elements(p_payload->'changes') c;
            IF v_distinct_number_count <> v_change_count OR v_min_new_number <> 1 OR v_max_new_number <> v_change_count THEN
                RAISE EXCEPTION 'Renumber validation failed: new numbers must be unique and contiguous from 1' USING ERRCODE = 'P2201';
            END IF;
            IF EXISTS (
                SELECT 1 FROM public.orders o
                WHERE o.day_id = v_day_uuid
                  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_payload->'changes') c WHERE (c->>'id')::UUID = o.id)
            ) OR EXISTS (
                SELECT 1 FROM jsonb_array_elements(p_payload->'changes') c
                WHERE NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.id = (c->>'id')::UUID AND o.day_id = v_day_uuid)
            ) THEN
                RAISE EXCEPTION 'Renumber conflict: order set changed; reload the day and review again' USING ERRCODE = 'P0409';
            END IF;
            FOR v_rec_order IN
                SELECT o.id, o.display_number, o.version, c.value AS change_row
                FROM public.orders o
                JOIN LATERAL jsonb_array_elements(p_payload->'changes') c(value) ON (c.value->>'id')::UUID = o.id
                WHERE o.day_id = v_day_uuid ORDER BY o.id
            LOOP
                IF v_rec_order.version <> (v_rec_order.change_row->>'expectedVersion')::INTEGER
                   OR v_rec_order.display_number <> (v_rec_order.change_row->>'oldNumber')::INTEGER THEN
                    RAISE EXCEPTION 'Renumber conflict: order % changed on server; reload and review again', v_rec_order.id
                        USING ERRCODE = 'P0409';
                END IF;
            END LOOP;

            -- The live canonical schema has no unique (day_id, display_number) constraint.
            -- One UPDATE per order prevents temporary values from entering change_log.
            UPDATE public.orders o
            SET display_number = (c.value->>'newNumber')::INTEGER,
                updated_at = NOW(),
                version = o.version + 1
            FROM jsonb_array_elements(p_payload->'changes') c(value)
            WHERE o.id = (c.value->>'id')::UUID AND o.day_id = v_day_uuid;

            -- The validated renumber is the only operation allowed to reset the
            -- issued-number watermark. The per-day advisory lock makes this atomic
            -- relative to CREATE_ORDER, and the transaction rolls both changes back
            -- together if audit/change capture or command recording fails.
            INSERT INTO public.business_day_order_sequences (day_id, last_assigned_number, updated_at)
            VALUES (v_day_uuid, v_max_new_number, NOW())
            ON CONFLICT (day_id) DO UPDATE
            SET last_assigned_number = EXCLUDED.last_assigned_number,
                updated_at = NOW();

            FOR v_rec_order IN
                SELECT (c.value->>'id')::UUID AS id,
                       (c.value->>'oldNumber')::INTEGER AS old_number,
                       (c.value->>'newNumber')::INTEGER AS new_number,
                       (c.value->>'expectedVersion')::INTEGER AS old_version
                FROM jsonb_array_elements(p_payload->'changes') c(value)
                ORDER BY (c.value->>'id')::UUID
            LOOP
                INSERT INTO public.order_renumber_audit (
                    command_id, day_id, order_id, actor_admin_id, old_number, new_number, old_version, new_version, created_at
                ) VALUES (
                    p_command_id, v_day_uuid, v_rec_order.id, v_actor_id,
                    v_rec_order.old_number, v_rec_order.new_number, v_rec_order.old_version, v_rec_order.old_version + 1, NOW()
                );
            END LOOP;
            v_result := jsonb_build_object('dayId', v_day_uuid, 'count', v_change_count, 'renumbered', TRUE);

        WHEN 'UPDATE_ORDER' THEN
            v_order_uuid := COALESCE((p_payload->>'id')::UUID, (p_payload->>'orderId')::UUID);
            IF v_order_uuid IS NULL THEN
                RAISE EXCEPTION 'Validation Error: Order ID must be a valid UUID' USING ERRCODE = 'P2201';
            END IF;

            SELECT version INTO v_current_version
            FROM public.orders WHERE id = v_order_uuid FOR UPDATE;

            IF v_current_version IS NULL THEN
                RAISE EXCEPTION 'Order Not Found: ID %', v_order_uuid USING ERRCODE = '23503';
            END IF;

            v_expected_version := COALESCE(
                (p_payload->>'expectedVersion')::INTEGER,
                (p_payload->>'expected_version')::INTEGER
            );
            IF v_expected_version IS NOT NULL AND v_current_version <> v_expected_version THEN
                RAISE EXCEPTION 'VERSION_CONFLICT [409]: Aggregate version mismatch on order %. Expected version %, current server version is %',
                    v_order_uuid, v_expected_version, v_current_version USING ERRCODE='P0409';
            END IF;

            UPDATE public.orders
            SET notes = CASE WHEN p_payload ? 'notes' THEN p_payload->>'notes' ELSE notes END,
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_order_uuid;

            PERFORM public.record_canonical_change(
                'orders', v_order_uuid, 'UPDATE',
                jsonb_build_object('id', v_order_uuid, 'notes', (SELECT notes FROM public.orders WHERE id=v_order_uuid)),
                v_current_version + 1
            );
            v_result := jsonb_build_object('orderId', v_order_uuid, 'version', v_current_version + 1);

        WHEN 'ADD_ORDER_ITEM' THEN
            v_item_uuid := COALESCE((p_payload->>'id')::UUID, p_command_id);
            v_order_uuid := (COALESCE(p_payload->>'orderId', p_payload->>'order_id'))::UUID;
            v_device_type_uuid := (COALESCE(p_payload->>'deviceTypeId', p_payload->>'device_type_id'))::UUID;

            IF NOT EXISTS (SELECT 1 FROM public.orders WHERE id = v_order_uuid) THEN
                RAISE EXCEPTION 'Order Not Found: ID %', v_order_uuid USING ERRCODE = '23503';
            END IF;

            SELECT name, icon, base_price_minor, charger_fee_applicable, name_ar, name_en
            INTO v_dev_name, v_dev_icon, v_base_price, v_charger_applicable, v_dev_name_ar, v_dev_name_en
            FROM public.device_types
            WHERE id = v_device_type_uuid;

            IF v_base_price IS NULL THEN
                RAISE EXCEPTION 'Device Type Not Found: ID %', v_device_type_uuid USING ERRCODE = '23503';
            END IF;

            SELECT c.charger_fee_exempt
            INTO v_customer_exempt
            FROM public.orders o
            JOIN public.customers c ON o.customer_id = c.id
            WHERE o.id = v_order_uuid;

            SELECT value_number INTO v_setting_charger_fee
            FROM public.system_settings
            WHERE key = 'default_charger_fee_minor';
            v_setting_charger_fee := COALESCE(v_setting_charger_fee, 50);

            v_has_charger := COALESCE((p_payload->>'hasCharger')::BOOLEAN, (p_payload->>'has_charger')::BOOLEAN, FALSE);
            v_is_other_item := lower(trim(COALESCE(v_dev_name_ar, ''))) IN ('أخرى', 'اخرى')
                OR lower(trim(COALESCE(v_dev_name_en, ''))) = 'other'
                OR lower(trim(COALESCE(v_dev_name, ''))) IN ('أخرى', 'اخرى', 'other');
            v_manual_price := NULLIF(p_payload->>'manualPriceMinor', '')::BIGINT;

            IF v_manual_price IS NOT NULL THEN
                IF NOT v_is_other_item THEN
                    RAISE EXCEPTION 'Manual price is only allowed for the Other device type' USING ERRCODE = 'P2201';
                END IF;
                IF v_manual_price <= 0 THEN
                    RAISE EXCEPTION 'Manual price must be greater than zero' USING ERRCODE = '22023';
                END IF;
                v_authoritative_charger_fee := 0;
                v_authoritative_discount := 0;
                -- For Other, the entered amount is the item's price snapshot as well as its final charge.
                -- Delivery must never fall back to the catalog's default price.
                v_base_price := v_manual_price;
                v_authoritative_final_charge := v_manual_price;
            ELSE
                IF v_charger_applicable AND (NOT v_customer_exempt) AND (NOT v_has_charger) THEN
                    v_authoritative_charger_fee := COALESCE(v_setting_charger_fee, 50);
                ELSE
                    v_authoritative_charger_fee := 0;
                END IF;
                v_authoritative_discount := COALESCE((p_payload->>'discountSnapshotMinor')::BIGINT, (p_payload->>'discount_snapshot_minor')::BIGINT, 0);
                v_authoritative_final_charge := GREATEST(0, v_base_price + v_authoritative_charger_fee - v_authoritative_discount);
            END IF;

            UPDATE public.orders
            SET status = 'charging', updated_at = NOW(), version = version + 1
            WHERE id = v_order_uuid AND status = 'delivered';

            INSERT INTO public.order_items (
                id, order_id, device_type_id, item_sequence,
                operational_status, financial_status, payment_status,
                device_name_snapshot, device_icon_snapshot,
                base_price_snapshot_minor, charger_fee_snapshot_minor, discount_snapshot_minor, final_charge_snapshot_minor,
                has_charger, charger_fee_enabled_snapshot, customer_charger_fee_exempt_snapshot,
                unit_price_minor, total_price_minor, financially_recognized_at, version, created_at, updated_at
            )
            VALUES (
                v_item_uuid,
                v_order_uuid,
                v_device_type_uuid,
                COALESCE((p_payload->>'itemSequence')::INTEGER, (p_payload->>'item_sequence')::INTEGER, (SELECT COALESCE(MAX(item_sequence), 0) + 1 FROM public.order_items WHERE order_id = v_order_uuid)),
                'CHARGING',
                'UNRECOGNIZED',
                'UNPAID',
                COALESCE(v_dev_name, ''),
                COALESCE(v_dev_icon, 'smartphone'),
                v_base_price,
                v_authoritative_charger_fee,
                v_authoritative_discount,
                v_authoritative_final_charge,
                v_has_charger,
                v_charger_applicable,
                v_customer_exempt,
                v_authoritative_final_charge,
                v_authoritative_final_charge,
                NULL,
                1,
                NOW(),
                NOW()
            )
            ON CONFLICT (id) DO UPDATE SET
                base_price_snapshot_minor = EXCLUDED.base_price_snapshot_minor,
                charger_fee_snapshot_minor = EXCLUDED.charger_fee_snapshot_minor,
                discount_snapshot_minor = EXCLUDED.discount_snapshot_minor,
                final_charge_snapshot_minor = EXCLUDED.final_charge_snapshot_minor,
                total_price_minor = EXCLUDED.total_price_minor,
                updated_at = NOW(),
                version = public.order_items.version + 1;

            PERFORM public.record_canonical_change('order_items', v_item_uuid, 'INSERT', p_payload, 1);
            v_result := jsonb_build_object('orderItemId', v_item_uuid, 'provisionalFinalChargeMinor', v_authoritative_final_charge);

        WHEN 'UPDATE_ORDER_ITEM' THEN
            v_expected_version := COALESCE((p_payload->>'expectedVersion')::INTEGER,(p_payload->>'expected_version')::INTEGER);
            v_item_uuid := COALESCE((p_payload->>'itemId')::UUID, (p_payload->>'orderItemId')::UUID, (p_payload->>'id')::UUID);
            SELECT oi.*, o.customer_id, o.status AS order_status, c.charger_fee_exempt, c.status AS cust_status
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON o.id = oi.order_id
            JOIN public.customers c ON c.id = o.customer_id
            WHERE oi.id = v_item_uuid
            FOR UPDATE OF oi;

            IF v_rec_item.id IS NULL THEN
                RAISE EXCEPTION 'Order Item Not Found: ID %', v_item_uuid USING ERRCODE = '23503';
            END IF;
            IF v_expected_version IS NOT NULL AND v_rec_item.version <> v_expected_version THEN
                RAISE EXCEPTION 'VERSION_CONFLICT [409]: Order item %. Expected version %, current server version is %', v_item_uuid, v_expected_version, v_rec_item.version USING ERRCODE='P0409';
            END IF;
            IF v_rec_item.order_status = 'cancelled' THEN
                RAISE EXCEPTION 'Cannot edit an item in a cancelled order' USING ERRCODE='P2201';
            END IF;
            IF v_rec_item.operational_status IS DISTINCT FROM 'CHARGING' OR v_rec_item.financial_status IS DISTINCT FROM 'UNRECOGNIZED' THEN
                RAISE EXCEPTION 'Only undelivered, financially unrecognized order items can be edited' USING ERRCODE='P2201';
            END IF;
            IF v_rec_item.cust_status = 'DELETED' THEN
                RAISE EXCEPTION 'Customer is frozen/deleted. Cannot edit order item' USING ERRCODE='P2201';
            END IF;

            v_order_uuid := v_rec_item.order_id;
            v_device_type_uuid := (COALESCE(p_payload->>'deviceTypeId', p_payload->>'device_type_id'))::UUID;
            SELECT name, icon, base_price_minor, charger_fee_applicable, name_ar, name_en
            INTO v_dev_name, v_dev_icon, v_base_price, v_charger_applicable, v_dev_name_ar, v_dev_name_en
            FROM public.device_types
            WHERE id = v_device_type_uuid AND is_active = TRUE;
            IF v_base_price IS NULL THEN
                RAISE EXCEPTION 'Device Type Not Found or inactive: ID %', v_device_type_uuid USING ERRCODE='23503';
            END IF;

            v_customer_exempt := COALESCE(v_rec_item.charger_fee_exempt, FALSE);
            SELECT value_number INTO v_setting_charger_fee
            FROM public.system_settings
            WHERE key = 'default_charger_fee_minor';
            v_setting_charger_fee := COALESCE(v_setting_charger_fee, 50);
            v_is_other_item := lower(trim(COALESCE(v_dev_name_ar, ''))) IN ('أخرى', 'اخرى')
                OR lower(trim(COALESCE(v_dev_name_en, ''))) = 'other'
                OR lower(trim(COALESCE(v_dev_name, ''))) IN ('أخرى', 'اخرى', 'other');
            v_manual_price := NULLIF(p_payload->>'manualPriceMinor', '')::BIGINT;
            v_has_charger := CASE WHEN v_charger_applicable THEN COALESCE((p_payload->>'hasCharger')::BOOLEAN, (p_payload->>'has_charger')::BOOLEAN, FALSE) ELSE FALSE END;
            v_authoritative_discount := COALESCE(v_rec_item.discount_snapshot_minor, 0);

            IF v_manual_price IS NOT NULL THEN
                IF NOT v_is_other_item THEN
                    RAISE EXCEPTION 'Manual price is only allowed for the Other device type' USING ERRCODE = 'P2201';
                END IF;
                IF v_manual_price <= 0 THEN
                    RAISE EXCEPTION 'Manual price must be greater than zero' USING ERRCODE = '22023';
                END IF;
                v_has_charger := FALSE;
                v_authoritative_charger_fee := 0;
                -- Manual price is the item's persisted price and final customer charge.
                -- Keep the old discount snapshot for audit, but never subtract it twice.
                v_base_price := v_manual_price;
                v_authoritative_final_charge := v_manual_price;
            ELSE
                IF v_charger_applicable AND NOT v_customer_exempt AND NOT v_has_charger THEN
                    v_authoritative_charger_fee := COALESCE(v_setting_charger_fee, 50);
                ELSE
                    v_authoritative_charger_fee := 0;
                END IF;
                v_authoritative_final_charge := GREATEST(0, v_base_price + v_authoritative_charger_fee - v_authoritative_discount);
            END IF;

            UPDATE public.order_items
            SET device_type_id = v_device_type_uuid,
                device_name_snapshot = COALESCE(v_dev_name, ''),
                device_icon_snapshot = COALESCE(v_dev_icon, 'smartphone'),
                base_price_snapshot_minor = v_base_price,
                charger_fee_enabled_snapshot = v_charger_applicable,
                customer_charger_fee_exempt_snapshot = v_customer_exempt,
                charger_fee_snapshot_minor = v_authoritative_charger_fee,
                has_charger = v_has_charger,
                final_charge_snapshot_minor = v_authoritative_final_charge,
                unit_price_minor = v_authoritative_final_charge,
                total_price_minor = v_authoritative_final_charge,
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_item_uuid;

            PERFORM public.record_canonical_change('order_items', v_item_uuid, 'UPDATE', jsonb_build_object(
                'id', v_item_uuid,
                'order_id', v_order_uuid,
                'device_type_id', v_device_type_uuid,
                'device_name_snapshot', COALESCE(v_dev_name, ''),
                'device_icon_snapshot', COALESCE(v_dev_icon, 'smartphone'),
                'base_price_snapshot_minor', v_base_price,
                'charger_fee_enabled_snapshot', v_charger_applicable,
                'customer_charger_fee_exempt_snapshot', v_customer_exempt,
                'charger_fee_snapshot_minor', v_authoritative_charger_fee,
                'has_charger', v_has_charger,
                'final_charge_snapshot_minor', v_authoritative_final_charge,
                'unit_price_minor', v_authoritative_final_charge,
                'total_price_minor', v_authoritative_final_charge
            ), v_rec_item.version + 1);
            v_result := jsonb_build_object('orderItemId', v_item_uuid, 'version', v_rec_item.version + 1, 'finalChargeMinor', v_authoritative_final_charge);

        WHEN 'DELIVER_ORDER_ITEM' THEN
            v_expected_version := COALESCE((p_payload->>'expectedVersion')::INTEGER,(p_payload->>'expected_version')::INTEGER);
            v_item_uuid := (COALESCE(p_payload->>'itemId', p_payload->>'orderItemId', p_payload->>'id'))::UUID;

            SELECT oi.*, o.customer_id, c.status AS cust_status, c.debt_limit_minor, c.charger_fee_exempt
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON oi.order_id = o.id
            JOIN public.customers c ON o.customer_id = c.id
            WHERE oi.id = v_item_uuid;

            IF v_rec_item.id IS NULL THEN
                RAISE EXCEPTION 'Order Item Not Found: ID %', v_item_uuid USING ERRCODE = '23503';
            END IF;
            IF v_expected_version IS NOT NULL AND v_rec_item.version <> v_expected_version THEN
                RAISE EXCEPTION 'VERSION_CONFLICT [409]: Aggregate version mismatch on order item %. Expected version %, current server version is %', v_item_uuid, v_expected_version, v_rec_item.version USING ERRCODE='P0409';
            END IF;

            IF v_rec_item.cust_status = 'DELETED' THEN
                RAISE EXCEPTION 'Customer is soft-deleted/frozen. Cannot deliver item';
            END IF;

            -- A recognized item is idempotently complete only when its financial
            -- effect actually exists. Do not silently accept a half-committed state
            -- (RECOGNIZED without a charge), because that is exactly how the local
            -- and server financial models drift apart.
            IF v_rec_item.financial_status = 'RECOGNIZED' THEN
                SELECT COUNT(*), (array_agg(id ORDER BY id))[1], MIN(amount_minor)
                INTO v_change_seq, v_ledger_uuid, v_orig_charge_amount
                FROM public.financial_ledger
                WHERE order_item_id = v_item_uuid
                  AND event_type IN ('CHARGE', 'ORDER_ITEM_CHARGE');

                IF v_change_seq = 1 THEN
                    v_result := jsonb_build_object(
                        'orderItemId', v_item_uuid,
                        'status', 'DELIVERED',
                        'financialStatus', 'RECOGNIZED',
                        'alreadyRecognized', TRUE,
                        'ledgerEntryId', v_ledger_uuid,
                        'finalChargeMinor', ABS(COALESCE(v_orig_charge_amount, 0))
                    );
                    -- The command is a replay of an already committed delivery.
                    -- Nothing else must be inserted.
                ELSIF v_change_seq > 1 THEN
                    RAISE EXCEPTION 'FINANCIAL_INVARIANT [409]: Order item % has % charge ledger entries',
                        v_item_uuid, v_change_seq;
                ELSE
                    -- Fall through to the authoritative recognition path below.
                    -- This repairs an inconsistent legacy/server state exactly once.
                    NULL;
                END IF;

            END IF;

            -- Only a missing financial effect enters the recognition path.
            IF COALESCE(v_change_seq, 0) <> 1 THEN
                SELECT base_price_minor, charger_fee_applicable, name, name_ar, name_en
                INTO v_base_price, v_charger_applicable, v_dev_name, v_dev_name_ar, v_dev_name_en
                FROM public.device_types
                WHERE id = v_rec_item.device_type_id;

                IF v_base_price IS NULL THEN
                    RAISE EXCEPTION 'Device Type Not Found for Item: ID %', v_rec_item.device_type_id USING ERRCODE = '23503';
                END IF;

                v_is_other_item := lower(trim(COALESCE(v_dev_name_ar, ''))) IN ('أخرى', 'اخرى')
                    OR lower(trim(COALESCE(v_dev_name_en, ''))) = 'other'
                    OR lower(trim(COALESCE(v_dev_name, ''))) IN ('أخرى', 'اخرى', 'other');

                v_authoritative_discount := COALESCE(v_rec_item.discount_snapshot_minor, 0);

                IF v_is_other_item THEN
                    -- The Other item's saved final snapshot is authoritative. It is a manual final price,
                    -- not a catalog base price to be recalculated with fees or discounts at delivery.
                    v_authoritative_charger_fee := 0;
                    v_authoritative_final_charge := COALESCE(
                        v_rec_item.final_charge_snapshot_minor,
                        v_rec_item.total_price_minor,
                        v_rec_item.unit_price_minor,
                        v_rec_item.base_price_snapshot_minor,
                        v_base_price
                    );
                    v_base_price := v_authoritative_final_charge;
                ELSE
                    SELECT COALESCE(value_number, 50)
                    INTO v_setting_charger_fee
                    FROM public.system_settings
                    WHERE key = 'default_charger_fee_minor';
                    IF v_setting_charger_fee IS NULL THEN v_setting_charger_fee := 50; END IF;

                    IF v_charger_applicable AND (NOT v_rec_item.charger_fee_exempt) AND (NOT v_rec_item.has_charger) THEN
                        v_authoritative_charger_fee := v_setting_charger_fee;
                    ELSE
                        v_authoritative_charger_fee := 0;
                    END IF;

                    v_authoritative_final_charge := GREATEST(0, v_base_price + v_authoritative_charger_fee - v_authoritative_discount);
                END IF;

                v_current_balance := public.calculate_customer_authoritative_balance(v_rec_item.customer_id);
                v_projected_balance := v_current_balance - v_authoritative_final_charge;

                IF COALESCE(v_admin_role, '') NOT IN ('SUPER_ADMIN', 'Super Admin') AND (
                    (v_rec_item.debt_limit_minor > 0 AND v_projected_balance < (-v_rec_item.debt_limit_minor))
                    OR
                    (v_rec_item.debt_limit_minor < 0 AND v_projected_balance < v_rec_item.debt_limit_minor)
                    OR
                    (v_rec_item.debt_limit_minor = 0 AND v_projected_balance < 0)
                ) THEN
                    RAISE EXCEPTION 'Debt Limit Exceeded: Customer debt limit % exceeded by projected balance %',
                        v_rec_item.debt_limit_minor, v_projected_balance;
                END IF;

                UPDATE public.order_items
                SET operational_status = 'DELIVERED',
                    financial_status = 'RECOGNIZED',
                    status = 'delivered',
                    base_price_snapshot_minor = v_base_price,
                    charger_fee_snapshot_minor = v_authoritative_charger_fee,
                    final_charge_snapshot_minor = v_authoritative_final_charge,
                    unit_price_minor = v_authoritative_final_charge,
                    total_price_minor = v_authoritative_final_charge,
                    delivered_at = NOW(),
                    financially_recognized_at = NOW(),
                    updated_at = NOW(),
                    version = version + 1
                WHERE id = v_item_uuid;

                INSERT INTO public.financial_ledger (
                    event_type, amount_minor, order_id, order_item_id, customer_id, actor_admin_id, metadata, created_at
                )
                VALUES (
                    'ORDER_ITEM_CHARGE',
                    -v_authoritative_final_charge,
                    v_rec_item.order_id,
                    v_item_uuid,
                    v_rec_item.customer_id,
                    v_actor_id,
                    jsonb_build_object(
                        'itemSequence', v_rec_item.item_sequence,
                        'basePrice', v_base_price,
                        'chargerFee', v_authoritative_charger_fee,
                        'discount', v_authoritative_discount,
                        'deliveredAt', NOW()
                    ),
                    NOW()
                )
                RETURNING id INTO v_ledger_uuid;

                IF NOT EXISTS (
                    SELECT 1 FROM public.order_items
                    WHERE order_id = v_rec_item.order_id
                      AND operational_status NOT IN ('DELIVERED', 'CANCELLED')
                ) THEN
                    UPDATE public.orders
                    SET status = 'delivered',
                        delivered_at = COALESCE(
                            delivered_at,
                            (SELECT max(oi.delivered_at)
                             FROM public.order_items oi
                             WHERE oi.order_id = v_rec_item.order_id
                               AND oi.operational_status = 'DELIVERED'),
                            NOW()
                        ),
                        updated_at = NOW(),
                        version = version + 1
                    WHERE id = v_rec_item.order_id;
                    PERFORM public.record_canonical_change(
                        'orders',
                        v_rec_item.order_id,
                        'UPDATE',
                        jsonb_build_object(
                            'status', 'delivered',
                            'deliveredAt', (SELECT delivered_at FROM public.orders WHERE id = v_rec_item.order_id)
                        ),
                        (SELECT version FROM public.orders WHERE id = v_rec_item.order_id)
                    );
                END IF;

                PERFORM public.record_canonical_change('order_items', v_item_uuid, 'UPDATE', jsonb_build_object(
                    'operational_status', 'DELIVERED',
                    'financial_status', 'RECOGNIZED',
                    'base_price_snapshot_minor', v_base_price,
                    'charger_fee_snapshot_minor', v_authoritative_charger_fee,
                    'final_charge_snapshot_minor', v_authoritative_final_charge,
                    'financially_recognized_at', NOW()
                ), v_rec_item.version + 1);

                PERFORM public.record_canonical_change('financial_ledger', v_ledger_uuid, 'INSERT', jsonb_build_object(
                    'event_type', 'ORDER_ITEM_CHARGE',
                    'amount_minor', -v_authoritative_final_charge,
                    'order_item_id', v_item_uuid,
                    'customer_id', v_rec_item.customer_id
                ), 1);

                v_result := jsonb_build_object(
                    'orderItemId', v_item_uuid,
                    'status', 'DELIVERED',
                    'financialStatus', 'RECOGNIZED',
                    'finalChargeMinor', v_authoritative_final_charge,
                    'ledgerEntryId', v_ledger_uuid
                );
            END IF;

        WHEN 'CANCEL_ORDER' THEN
            v_order_uuid := (COALESCE(p_payload->>'orderId', p_payload->>'id'))::UUID;
            SELECT o.customer_id INTO v_customer_uuid FROM public.orders o WHERE o.id = v_order_uuid FOR UPDATE;
            IF v_customer_uuid IS NULL THEN RAISE EXCEPTION 'Order Not Found: ID %', v_order_uuid USING ERRCODE = '23503'; END IF;
            IF EXISTS (SELECT 1 FROM public.orders WHERE id = v_order_uuid AND status = 'cancelled') THEN
                v_result := jsonb_build_object('orderId', v_order_uuid, 'status', 'CANCELLED', 'alreadyCancelled', TRUE);
            ELSE
                FOR v_rec_item IN SELECT oi.*, o.customer_id FROM public.order_items oi JOIN public.orders o ON o.id = oi.order_id WHERE oi.order_id = v_order_uuid AND oi.operational_status <> 'CANCELLED' FOR UPDATE OF oi LOOP
                    IF v_rec_item.financial_status = 'RECOGNIZED' THEN
                        SELECT id, amount_minor INTO v_ledger_uuid, v_orig_charge_amount
                        FROM public.financial_ledger WHERE order_item_id = v_rec_item.id AND event_type IN ('CHARGE','ORDER_ITEM_CHARGE')
                        ORDER BY created_at DESC LIMIT 1;
                        UPDATE public.order_items
                        SET operational_status='CANCELLED', financial_status='REVERSED', status='cancelled', cancelled_at=NOW(), updated_at=NOW(), version=version+1
                        WHERE id=v_rec_item.id;
                        INSERT INTO public.financial_ledger(event_type,amount_minor,order_id,order_item_id,customer_id,actor_admin_id,linked_ledger_id,metadata,created_at)
                        VALUES('REVERSAL',ABS(COALESCE(v_orig_charge_amount,v_rec_item.final_charge_snapshot_minor,0)),v_rec_item.order_id,v_rec_item.id,v_rec_item.customer_id,v_actor_id,v_ledger_uuid,
                               jsonb_build_object('reason',COALESCE(p_payload->>'reason','Order cancellation'),'cancelledAt',NOW()),NOW())
                        RETURNING id INTO v_entity_uuid;
                        PERFORM public.record_canonical_change('order_items',v_rec_item.id,'UPDATE',jsonb_build_object('status','cancelled','financial_status','REVERSED'),
                            (SELECT version FROM public.order_items WHERE id=v_rec_item.id));
                        PERFORM public.record_canonical_change('financial_ledger',v_entity_uuid,'INSERT',jsonb_build_object('event_type','REVERSAL','amount_minor',ABS(COALESCE(v_orig_charge_amount,v_rec_item.final_charge_snapshot_minor,0)),'order_item_id',v_rec_item.id),1);
                    ELSE
                        UPDATE public.order_items SET operational_status='CANCELLED', status='cancelled', cancelled_at=NOW(), updated_at=NOW(), version=version+1 WHERE id=v_rec_item.id;
                        PERFORM public.record_canonical_change('order_items',v_rec_item.id,'UPDATE',jsonb_build_object('status','cancelled'),
                            (SELECT version FROM public.order_items WHERE id=v_rec_item.id));
                    END IF;
                END LOOP;
                UPDATE public.orders SET status='cancelled', cancelled_at=NOW(), updated_at=NOW(), version=version+1 WHERE id=v_order_uuid;
                PERFORM public.record_canonical_change('orders',v_order_uuid,'UPDATE',jsonb_build_object('id',v_order_uuid,'status','cancelled'),
                    (SELECT version FROM public.orders WHERE id=v_order_uuid));
                v_result := jsonb_build_object('orderId',v_order_uuid,'status','CANCELLED');
            END IF;

        WHEN 'CANCEL_ORDER_ITEM' THEN
            v_expected_version := COALESCE((p_payload->>'expectedVersion')::INTEGER,(p_payload->>'expected_version')::INTEGER);
            v_item_uuid := (COALESCE(p_payload->>'itemId', p_payload->>'orderItemId', p_payload->>'id'))::UUID;

            SELECT oi.*, o.customer_id
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON oi.order_id = o.id
            WHERE oi.id = v_item_uuid;

            IF v_rec_item.id IS NULL THEN
                RAISE EXCEPTION 'Order Item Not Found: ID %', v_item_uuid USING ERRCODE = '23503';
            END IF;
            IF v_expected_version IS NOT NULL AND v_rec_item.version <> v_expected_version THEN
                RAISE EXCEPTION 'VERSION_CONFLICT [409]: Aggregate version mismatch on order item %. Expected version %, current server version is %', v_item_uuid, v_expected_version, v_rec_item.version USING ERRCODE='P0409';
            END IF;

            IF v_rec_item.operational_status = 'CANCELLED' THEN
                v_result := jsonb_build_object('orderItemId', v_item_uuid, 'status', 'CANCELLED', 'alreadyCancelled', TRUE);
            ELSIF v_rec_item.financial_status = 'UNRECOGNIZED' THEN
                UPDATE public.order_items
                SET operational_status = 'CANCELLED',
                    status = 'cancelled',
                    cancelled_at = NOW(),
                    updated_at = NOW(),
                    version = version + 1
                WHERE id = v_item_uuid;

                PERFORM public.record_canonical_change('order_items', v_item_uuid, 'UPDATE', jsonb_build_object(
                    'operational_status', 'CANCELLED',
                    'status', 'cancelled'
                ), (SELECT version FROM public.order_items WHERE id = v_item_uuid));

                v_result := jsonb_build_object('orderItemId', v_item_uuid, 'status', 'CANCELLED', 'reversalCreated', FALSE);
            ELSIF v_rec_item.financial_status = 'RECOGNIZED' THEN
                IF EXISTS (
                    SELECT 1 FROM public.financial_ledger
                    WHERE order_item_id = v_item_uuid AND event_type = 'REVERSAL'
                ) THEN
                    RAISE EXCEPTION 'Financial Invariant Violation: Order item charge % has already been reversed', v_item_uuid;
                END IF;

                SELECT id, amount_minor
                INTO v_ledger_uuid, v_orig_charge_amount
                FROM public.financial_ledger
                WHERE order_item_id = v_item_uuid AND event_type IN ('CHARGE', 'ORDER_ITEM_CHARGE')
                ORDER BY created_at DESC
                LIMIT 1;

                v_orig_charge_amount := COALESCE(ABS(v_orig_charge_amount), v_rec_item.final_charge_snapshot_minor, 0);

                UPDATE public.order_items
                SET operational_status = 'CANCELLED',
                    financial_status = 'REVERSED',
                    status = 'cancelled',
                    cancelled_at = NOW(),
                    updated_at = NOW(),
                    version = version + 1
                WHERE id = v_item_uuid;

                INSERT INTO public.financial_ledger (
                    event_type, amount_minor, order_id, order_item_id, customer_id, actor_admin_id, linked_ledger_id, metadata, created_at
                )
                VALUES (
                    'REVERSAL',
                    v_orig_charge_amount,
                    v_rec_item.order_id,
                    v_item_uuid,
                    v_rec_item.customer_id,
                    v_actor_id,
                    v_ledger_uuid,
                    jsonb_build_object('reason', COALESCE(p_payload->>'reason', 'Cancellation after recognition'), 'cancelledAt', NOW()),
                    NOW()
                )
                RETURNING id INTO v_entity_uuid;

                PERFORM public.record_canonical_change('order_items', v_item_uuid, 'UPDATE', jsonb_build_object(
                    'operational_status', 'CANCELLED',
                    'financial_status', 'REVERSED',
                    'status', 'cancelled'
                ), (SELECT version FROM public.order_items WHERE id = v_item_uuid));

                PERFORM public.record_canonical_change('financial_ledger', v_entity_uuid, 'INSERT', jsonb_build_object(
                    'event_type', 'REVERSAL',
                    'amount_minor', ABS(v_orig_charge_amount),
                    'order_item_id', v_item_uuid,
                    'linked_ledger_id', v_ledger_uuid
                ), 1);

                v_result := jsonb_build_object('orderItemId', v_item_uuid, 'status', 'CANCELLED', 'financialStatus', 'REVERSED', 'reversalLedgerId', v_entity_uuid);
            END IF;

        WHEN 'CREATE_CUSTOMER_CREDIT' THEN
            v_customer_uuid := (p_payload->>'customerId')::UUID;
            v_unallocated_amount := (p_payload->>'amountMinor')::BIGINT;
            IF v_customer_uuid IS NULL OR v_unallocated_amount IS NULL OR v_unallocated_amount <= 0 THEN RAISE EXCEPTION 'Invalid customer credit adjustment'; END IF;
            IF NOT EXISTS (SELECT 1 FROM public.customers WHERE id=v_customer_uuid AND status <> 'DELETED') THEN RAISE EXCEPTION 'Customer Not Found or inactive: ID %',v_customer_uuid USING ERRCODE='23503'; END IF;
            v_payment_uuid := COALESCE((p_payload->>'id')::UUID,p_command_id);
            INSERT INTO public.payments(id,customer_id,amount_minor,payment_method,reference,actor_admin_id,command_id,created_at)
            VALUES(v_payment_uuid,v_customer_uuid,v_unallocated_amount,'CASH',COALESCE(p_payload->>'reference','Customer credit'),v_actor_id,p_command_id,NOW())
            ON CONFLICT(id) DO NOTHING;
            INSERT INTO public.financial_ledger(id,event_type,amount_minor,customer_id,actor_admin_id,reference_id,created_at)
            VALUES(gen_random_uuid(),'CREDIT_ADJUSTMENT',v_unallocated_amount,v_customer_uuid,v_actor_id,v_payment_uuid,NOW())
            RETURNING id INTO v_ledger_uuid;
            PERFORM public.record_canonical_change('payments',v_payment_uuid,'INSERT',p_payload,1);
            PERFORM public.record_canonical_change('financial_ledger',v_ledger_uuid,'INSERT',jsonb_build_object('event_type','CREDIT_ADJUSTMENT','amount_minor',v_unallocated_amount,'customer_id',v_customer_uuid),1);
            v_result:=jsonb_build_object('paymentId',v_payment_uuid,'ledgerEntryId',v_ledger_uuid,'amountMinor',v_unallocated_amount);

        WHEN 'CONSUME_CUSTOMER_CREDIT' THEN
            v_customer_uuid := (p_payload->>'customerId')::UUID;
            v_unallocated_amount := (p_payload->>'amountMinor')::BIGINT;
            IF v_customer_uuid IS NULL OR v_unallocated_amount IS NULL OR v_unallocated_amount <= 0 THEN RAISE EXCEPTION 'Invalid credit consumption'; END IF;
            INSERT INTO public.financial_ledger(id,event_type,amount_minor,customer_id,order_id,actor_admin_id,created_at)
            VALUES(COALESCE((p_payload->>'id')::UUID,p_command_id),'CREDIT_USED',-v_unallocated_amount,v_customer_uuid,
                   CASE WHEN p_payload->>'orderId' IS NULL THEN NULL ELSE (p_payload->>'orderId')::UUID END,v_actor_id,NOW())
            ON CONFLICT(id) DO NOTHING
            RETURNING id INTO v_ledger_uuid;
            PERFORM public.record_canonical_change('financial_ledger',COALESCE(v_ledger_uuid,COALESCE((p_payload->>'id')::UUID,p_command_id)),'INSERT',
                jsonb_build_object('event_type','CREDIT_USED','amount_minor',-v_unallocated_amount,'customer_id',v_customer_uuid),1);
            v_result:=jsonb_build_object('ledgerEntryId',COALESCE(v_ledger_uuid,COALESCE((p_payload->>'id')::UUID,p_command_id)),'amountMinor',-v_unallocated_amount);

        WHEN 'CREATE_REFUND' THEN
            v_customer_uuid := (p_payload->>'customerId')::UUID;
            v_unallocated_amount := (p_payload->>'amountMinor')::BIGINT;
            v_entity_uuid := (p_payload->>'referenceEventId')::UUID;
            IF v_customer_uuid IS NULL OR v_unallocated_amount IS NULL OR v_unallocated_amount <= 0 OR v_entity_uuid IS NULL THEN RAISE EXCEPTION 'Invalid refund payload'; END IF;
            IF NOT EXISTS (SELECT 1 FROM public.financial_ledger WHERE id=v_entity_uuid AND customer_id=v_customer_uuid) THEN RAISE EXCEPTION 'Referenced financial event not found for this customer'; END IF;
            INSERT INTO public.financial_ledger(id,event_type,amount_minor,customer_id,actor_admin_id,reference_id,created_at)
            VALUES(COALESCE((p_payload->>'id')::UUID,p_command_id),'REFUND',-v_unallocated_amount,v_customer_uuid,v_actor_id,v_entity_uuid,NOW())
            ON CONFLICT(id) DO NOTHING
            RETURNING id INTO v_ledger_uuid;
            PERFORM public.record_canonical_change('financial_ledger',COALESCE(v_ledger_uuid,COALESCE((p_payload->>'id')::UUID,p_command_id)),'INSERT',
                jsonb_build_object('event_type','REFUND','amount_minor',-v_unallocated_amount,'customer_id',v_customer_uuid,'reference_id',v_entity_uuid),1);
            v_result:=jsonb_build_object('ledgerEntryId',COALESCE(v_ledger_uuid,COALESCE((p_payload->>'id')::UUID,p_command_id)),'amountMinor',-v_unallocated_amount);

        WHEN 'POST_PAYMENT', 'CREATE_PAYMENT' THEN
            v_payment_uuid := COALESCE((p_payload->>'id')::UUID, p_command_id);
            v_customer_uuid := (COALESCE(p_payload->>'customerId', p_payload->>'customer_id'))::UUID;
            v_unallocated_amount := (COALESCE(p_payload->>'amountMinor', p_payload->>'amount_minor'))::BIGINT;

            IF v_unallocated_amount <= 0 THEN
                RAISE EXCEPTION 'Invalid Payment: Amount must be positive';
            END IF;

            INSERT INTO public.payments (id, customer_id, amount_minor, payment_method, reference, actor_admin_id, command_id, created_at)
            VALUES (
                v_payment_uuid,
                v_customer_uuid,
                v_unallocated_amount,
                COALESCE(p_payload->>'paymentMethod', p_payload->>'payment_method', 'CASH'),
                COALESCE(p_payload->>'reference', ''),
                v_actor_id,
                p_command_id,
                NOW()
            );

            INSERT INTO public.financial_ledger (
                event_type, amount_minor, customer_id, actor_admin_id, reference_id, created_at
            )
            VALUES (
                'PAYMENT',
                v_unallocated_amount,
                v_customer_uuid,
                v_actor_id,
                v_payment_uuid,
                NOW()
            )
            RETURNING id INTO v_ledger_uuid;

            FOR v_rec_item IN
                SELECT oi.id, oi.order_id, oi.final_charge_snapshot_minor,
                       COALESCE(SUM(pa.allocated_amount_minor), 0) AS paid_so_far
                FROM public.order_items oi
                JOIN public.orders o ON oi.order_id = o.id
                LEFT JOIN public.payment_allocations pa ON oi.id = pa.order_item_id
                WHERE o.customer_id = v_customer_uuid
                  AND o.deleted_at IS NULL
                  AND oi.deleted_at IS NULL
                  AND oi.financial_status = 'RECOGNIZED'
                  AND oi.operational_status <> 'CANCELLED'
                GROUP BY oi.id, oi.order_id, oi.final_charge_snapshot_minor, oi.created_at
                HAVING COALESCE(SUM(pa.allocated_amount_minor), 0) < oi.final_charge_snapshot_minor
                ORDER BY oi.created_at ASC, oi.id ASC
            LOOP
                EXIT WHEN v_unallocated_amount <= 0;

                v_item_charge_due := v_rec_item.final_charge_snapshot_minor - v_rec_item.paid_so_far;
                IF v_item_charge_due > 0 THEN
                    IF v_unallocated_amount >= v_item_charge_due THEN
                        v_alloc_amount := v_item_charge_due;
                        v_unallocated_amount := v_unallocated_amount - v_item_charge_due;

                        UPDATE public.order_items SET payment_status = 'PAID', updated_at = NOW(), version = version + 1
                        WHERE id = v_rec_item.id;

                        PERFORM public.record_canonical_change('order_items', v_rec_item.id, 'UPDATE', jsonb_build_object('id', v_rec_item.id, 'payment_status', 'PAID'), 1);
                    ELSE
                        v_alloc_amount := v_unallocated_amount;
                        v_unallocated_amount := 0;

                        UPDATE public.order_items SET payment_status = 'PARTIALLY_PAID', updated_at = NOW(), version = version + 1
                        WHERE id = v_rec_item.id;

                        PERFORM public.record_canonical_change('order_items', v_rec_item.id, 'UPDATE', jsonb_build_object('id', v_rec_item.id, 'payment_status', 'PARTIALLY_PAID'), 1);
                    END IF;

                    INSERT INTO public.payment_allocations (
                        id, payment_id, order_item_id, order_id, allocated_amount_minor, created_at
                    )
                    VALUES (
                        gen_random_uuid(),
                        v_payment_uuid,
                        v_rec_item.id,
                        v_rec_item.order_id,
                        v_alloc_amount,
                        NOW()
                    )
                    RETURNING id INTO v_alloc_uuid;

                    PERFORM public.record_canonical_change('payment_allocations', v_alloc_uuid, 'INSERT', jsonb_build_object(
                        'id', v_alloc_uuid,
                        'payment_id', v_payment_uuid,
                        'order_item_id', v_rec_item.id,
                        'allocated_amount_minor', v_alloc_amount
                    ), 1);
                END IF;
            END LOOP;

            PERFORM public.record_canonical_change('payments', v_payment_uuid, 'INSERT', p_payload, 1);
            PERFORM public.record_canonical_change('financial_ledger', v_ledger_uuid, 'INSERT', jsonb_build_object(
                'event_type', 'PAYMENT',
                'amount_minor', (COALESCE(p_payload->>'amountMinor', p_payload->>'amount_minor'))::BIGINT,
                'customer_id', v_customer_uuid
            ), 1);

            v_result := jsonb_build_object(
                'paymentId', v_payment_uuid,
                'totalAmountMinor', (COALESCE(p_payload->>'amountMinor', p_payload->>'amount_minor'))::BIGINT,
                'customerCreditRemainder', v_unallocated_amount
            );

        WHEN 'RECORD_GOAL_REQUEST' THEN
            v_entity_uuid := COALESCE((p_payload->>'id')::UUID, p_command_id);
            v_customer_uuid := (p_payload->>'customerId')::UUID;
            IF v_customer_uuid IS NULL THEN
                RAISE EXCEPTION 'Invalid goal request: customerId is required' USING ERRCODE='P2201';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM public.customers WHERE id = v_customer_uuid AND status <> 'DELETED') THEN
                RAISE EXCEPTION 'Customer Not Found: ID %', v_customer_uuid USING ERRCODE='23503';
            END IF;

            INSERT INTO public.goal_requests (
                id, customer_id, requested_target, status, version, created_at, updated_at
            )
            VALUES (
                v_entity_uuid,
                v_customer_uuid,
                (p_payload->>'requestedTarget')::INTEGER,
                'PENDING',
                1,
                NOW(),
                NOW()
            )
            ON CONFLICT (id) DO NOTHING;

            PERFORM public.record_canonical_change('goal_requests', v_entity_uuid, 'INSERT', p_payload, 1);
            v_result := jsonb_build_object('requestId', v_entity_uuid, 'status', 'PENDING');

        WHEN 'APPROVE_GOAL_REQUEST' THEN
            v_entity_uuid := (p_payload->>'requestId')::UUID;
            IF v_entity_uuid IS NULL THEN
                RAISE EXCEPTION 'Invalid goal approval: requestId is required' USING ERRCODE='P2201';
            END IF;

            SELECT * INTO v_rec_goal_request
            FROM public.goal_requests
            WHERE id = v_entity_uuid
            FOR UPDATE;

            IF v_rec_goal_request.id IS NULL THEN
                RAISE EXCEPTION 'Goal request not found: ID %', v_entity_uuid USING ERRCODE='23503';
            END IF;
            IF v_rec_goal_request.status <> 'PENDING' THEN
                RAISE EXCEPTION 'Goal request is already %', v_rec_goal_request.status USING ERRCODE='P0001';
            END IF;

            IF p_payload->>'targetQuantity' IS NULL
               OR p_payload->>'bonusAmountMinor' IS NULL
               OR p_payload->>'durationDays' IS NULL
               OR (p_payload->>'targetQuantity')::INTEGER <= 0
               OR (p_payload->>'bonusAmountMinor')::BIGINT < 0
               OR (p_payload->>'durationDays')::INTEGER NOT BETWEEN 3 AND 15 THEN
                RAISE EXCEPTION 'Goal approval requires valid reviewed target, bonus, and duration values' USING ERRCODE = 'P2201';
            END IF;

            v_entity_uuid := COALESCE((p_payload->>'resultingGoalId')::UUID, gen_random_uuid());
            IF EXISTS (
                SELECT 1 FROM public.goals
                WHERE customer_id = v_rec_goal_request.customer_id AND status = 'ACTIVE'
            ) THEN
                RAISE EXCEPTION 'Customer already has an active goal' USING ERRCODE='P0001';
            END IF;

            INSERT INTO public.goals (
                id, customer_id, target_quantity, current_progress, bonus_amount_minor,
                duration_days, status, started_at, expires_at, version, created_at, updated_at
            )
            VALUES (
                v_entity_uuid,
                v_rec_goal_request.customer_id,
                (p_payload->>'targetQuantity')::INTEGER,
                0,
                (p_payload->>'bonusAmountMinor')::BIGINT,
                (p_payload->>'durationDays')::INTEGER,
                'ACTIVE',
                NOW(),
                COALESCE((p_payload->>'expiresAt')::TIMESTAMPTZ, NOW() + make_interval(days => (p_payload->>'durationDays')::INTEGER)),
                1,
                NOW(),
                NOW()
            );

            UPDATE public.goal_requests
            SET status = 'APPROVED',
                reviewed_by = v_actor_id,
                reviewed_at = NOW(),
                resulting_goal_id = v_entity_uuid,
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_rec_goal_request.id;

            PERFORM public.record_canonical_change('goals', v_entity_uuid, 'INSERT', jsonb_build_object('id', v_entity_uuid, 'customer_id', v_rec_goal_request.customer_id), 1);
            PERFORM public.record_canonical_change('goal_requests', v_rec_goal_request.id, 'UPDATE', jsonb_build_object('id', v_rec_goal_request.id, 'status', 'APPROVED', 'resulting_goal_id', v_entity_uuid), v_rec_goal_request.version + 1);
            v_result := jsonb_build_object('requestId', v_rec_goal_request.id, 'goalId', v_entity_uuid, 'status', 'APPROVED');

        WHEN 'REJECT_GOAL_REQUEST' THEN
            v_entity_uuid := (p_payload->>'requestId')::UUID;
            IF v_entity_uuid IS NULL THEN
                RAISE EXCEPTION 'Invalid goal rejection: requestId is required' USING ERRCODE='P2201';
            END IF;

            SELECT status, version INTO v_current_status, v_current_version
            FROM public.goal_requests
            WHERE id = v_entity_uuid
            FOR UPDATE;

            IF v_current_status IS NULL THEN
                RAISE EXCEPTION 'Goal request not found: ID %', v_entity_uuid USING ERRCODE='23503';
            END IF;
            IF v_current_status <> 'PENDING' THEN
                RAISE EXCEPTION 'Goal request is already %', v_current_status USING ERRCODE='P0001';
            END IF;

            UPDATE public.goal_requests
            SET status = 'REJECTED',
                reviewed_by = v_actor_id,
                reviewed_at = NOW(),
                rejection_reason = p_payload->>'rejectionReason',
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_entity_uuid;

            PERFORM public.record_canonical_change('goal_requests', v_entity_uuid, 'UPDATE',
                jsonb_build_object('id', v_entity_uuid, 'status', 'REJECTED', 'rejection_reason', p_payload->>'rejectionReason'),
                v_current_version + 1);
            v_result := jsonb_build_object('requestId', v_entity_uuid, 'status', 'REJECTED');

        WHEN 'UPDATE_GOAL_CONFIG' THEN
            v_entity_uuid := (p_payload->>'id')::UUID;
            IF v_entity_uuid IS NULL THEN
                RAISE EXCEPTION 'Invalid goal update: id is required' USING ERRCODE='P2201';
            END IF;

            SELECT * INTO v_rec_goal
            FROM public.goals
            WHERE id = v_entity_uuid
            FOR UPDATE;

            IF v_rec_goal.id IS NULL THEN
                RAISE EXCEPTION 'Goal not found: ID %', v_entity_uuid USING ERRCODE='23503';
            END IF;

            v_expected_version := COALESCE((p_payload->>'expectedVersion')::INTEGER,(p_payload->>'expected_version')::INTEGER);
            IF v_expected_version IS NOT NULL AND v_rec_goal.version <> v_expected_version THEN
                RAISE EXCEPTION 'VERSION_CONFLICT [409]: Goal version mismatch. Expected %, current %', v_expected_version, v_rec_goal.version USING ERRCODE='P0409';
            END IF;

            UPDATE public.goals
            SET target_quantity = COALESCE((p_payload->>'targetQuantity')::INTEGER, target_quantity),
                duration_days = COALESCE((p_payload->>'durationDays')::INTEGER, duration_days),
                bonus_amount_minor = COALESCE((p_payload->>'bonusAmountMinor')::BIGINT, bonus_amount_minor),
                expires_at = COALESCE((p_payload->>'expiresAt')::TIMESTAMPTZ, expires_at),
                status = COALESCE(p_payload->>'status', status),
                completed_at = COALESCE((p_payload->>'completedAt')::TIMESTAMPTZ, completed_at),
                bonus_ledger_id = COALESCE((p_payload->>'bonusLedgerId')::UUID, bonus_ledger_id),
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_entity_uuid;

            PERFORM public.record_canonical_change('goals', v_entity_uuid, 'UPDATE', p_payload, v_rec_goal.version + 1);
            v_result := jsonb_build_object('goalId', v_entity_uuid, 'version', v_rec_goal.version + 1);

        WHEN 'UPDATE_GOAL_PROGRESS' THEN
            v_entity_uuid := COALESCE((p_payload->>'goalId')::UUID, (p_payload->>'id')::UUID);
            IF v_entity_uuid IS NULL THEN
                RAISE EXCEPTION 'Invalid goal progress update: goalId is required' USING ERRCODE='P2201';
            END IF;

            SELECT * INTO v_rec_goal
            FROM public.goals
            WHERE id = v_entity_uuid
            FOR UPDATE;

            IF v_rec_goal.id IS NULL THEN
                RAISE EXCEPTION 'Goal not found: ID %', v_entity_uuid USING ERRCODE='23503';
            END IF;

            v_expected_version := COALESCE((p_payload->>'expectedVersion')::INTEGER,(p_payload->>'expected_version')::INTEGER);
            IF v_expected_version IS NOT NULL AND v_rec_goal.version <> v_expected_version THEN
                RAISE EXCEPTION 'VERSION_CONFLICT [409]: Goal version mismatch. Expected %, current %', v_expected_version, v_rec_goal.version USING ERRCODE='P0409';
            END IF;

            IF COALESCE((p_payload->>'bonusGranted')::BOOLEAN, FALSE)
               AND p_payload->>'bonusLedgerId' IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM public.financial_ledger WHERE id = (p_payload->>'bonusLedgerId')::UUID) THEN
                INSERT INTO public.financial_ledger (
                    id, event_type, amount_minor, customer_id, actor_admin_id, reference_id, metadata, created_at
                )
                VALUES (
                    (p_payload->>'bonusLedgerId')::UUID,
                    'BONUS',
                    COALESCE((p_payload->>'bonusAmountMinor')::BIGINT, v_rec_goal.bonus_amount_minor),
                    v_rec_goal.customer_id,
                    v_actor_id,
                    v_entity_uuid,
                    jsonb_build_object('reason','GOAL_COMPLETED','goalId',v_entity_uuid),
                    NOW()
                );
            END IF;

            UPDATE public.goals
            SET current_progress = COALESCE((p_payload->>'currentProgress')::INTEGER, current_progress),
                status = COALESCE(p_payload->>'status', status),
                completed_at = COALESCE((p_payload->>'completedAt')::TIMESTAMPTZ, completed_at),
                bonus_ledger_id = COALESCE((p_payload->>'bonusLedgerId')::UUID, bonus_ledger_id),
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_entity_uuid;

            PERFORM public.record_canonical_change('goals', v_entity_uuid, 'UPDATE', p_payload, v_rec_goal.version + 1);
            IF COALESCE((p_payload->>'bonusGranted')::BOOLEAN, FALSE) THEN
                PERFORM public.record_canonical_change('financial_ledger', (p_payload->>'bonusLedgerId')::UUID, 'INSERT',
                    jsonb_build_object('event_type','BONUS','amount_minor',COALESCE((p_payload->>'bonusAmountMinor')::BIGINT, v_rec_goal.bonus_amount_minor),'customer_id',v_rec_goal.customer_id,'reference_id',v_entity_uuid),1);
            END IF;
            v_result := jsonb_build_object('goalId', v_entity_uuid, 'version', v_rec_goal.version + 1);

        WHEN 'CREATE_PAYMENT', 'POST_PAYMENT' THEN
            v_payment_uuid := COALESCE((p_payload->>'id')::UUID, p_command_id);
            v_customer_uuid := COALESCE((p_payload->>'customerId'), (p_payload->>'customer_id'))::UUID;
            IF v_customer_uuid IS NULL THEN
                RAISE EXCEPTION 'Validation Error: Customer ID is required for payment' USING ERRCODE = 'P2201';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM public.customers WHERE id = v_customer_uuid AND is_active = TRUE) THEN
                RAISE EXCEPTION 'Customer Not Found/Inactive: Cannot record payment for customer %', v_customer_uuid USING ERRCODE = '23503';
            END IF;
            IF COALESCE((p_payload->>'amountMinor')::BIGINT, (p_payload->>'amount_minor')::BIGINT, 0) <= 0 THEN
                RAISE EXCEPTION 'Validation Error: Payment amount must be positive' USING ERRCODE = '22023';
            END IF;

            INSERT INTO public.payments (
                id, customer_id, amount_minor, payment_method, reference, actor_admin_id, command_id, notes, created_at
            )
            VALUES (
                v_payment_uuid,
                v_customer_uuid,
                COALESCE((p_payload->>'amountMinor')::BIGINT, (p_payload->>'amount_minor')::BIGINT),
                COALESCE(p_payload->>'paymentMethod', p_payload->>'payment_method', 'CASH'),
                COALESCE(p_payload->>'reference', ''),
                v_actor_id,
                p_command_id,
                COALESCE(p_payload->>'notes', ''),
                NOW()
            )
            ON CONFLICT (id) DO NOTHING;

            INSERT INTO public.financial_ledger (
                event_type, amount_minor, customer_id, actor_admin_id, reference_id, metadata, created_at
            )
            SELECT
                'PAYMENT',
                COALESCE((p_payload->>'amountMinor')::BIGINT, (p_payload->>'amount_minor')::BIGINT),
                v_customer_uuid,
                v_actor_id,
                v_payment_uuid,
                jsonb_build_object('paymentId', v_payment_uuid, 'commandId', p_command_id),
                NOW()
            WHERE NOT EXISTS (
                SELECT 1 FROM public.financial_ledger
                WHERE event_type = 'PAYMENT' AND reference_id = v_payment_uuid
            )
            RETURNING id INTO v_ledger_uuid;

            PERFORM public.record_canonical_change('payments', v_payment_uuid, 'INSERT', p_payload, 1);
            IF v_ledger_uuid IS NOT NULL THEN
                PERFORM public.record_canonical_change('financial_ledger', v_ledger_uuid, 'INSERT', jsonb_build_object(
                    'id', v_ledger_uuid, 'eventType', 'PAYMENT', 'amountMinor', COALESCE((p_payload->>'amountMinor')::BIGINT, (p_payload->>'amount_minor')::BIGINT),
                    'customerId', v_customer_uuid, 'referenceId', v_payment_uuid
                ), 1);
            END IF;

            v_result := jsonb_build_object('paymentId', v_payment_uuid, 'ledgerEntryId', v_ledger_uuid, 'customerId', v_customer_uuid);

        WHEN 'SET_SYSTEM_SETTING' THEN
            INSERT INTO public.system_settings (key, value_type, value_string, value_number, value_boolean, value_json, updated_at, updated_by)
            VALUES (
                p_payload->>'key',
                p_payload->>'valueType',
                p_payload->>'valueString',
                (p_payload->>'valueNumber')::BIGINT,
                (p_payload->>'valueBoolean')::BOOLEAN,
                p_payload->'valueJson',
                NOW(),
                v_actor_id
            )
            ON CONFLICT (key) DO UPDATE SET
                value_string = EXCLUDED.value_string,
                value_number = EXCLUDED.value_number,
                value_boolean = EXCLUDED.value_boolean,
                value_json = EXCLUDED.value_json,
                updated_at = NOW(),
                updated_by = v_actor_id;

            PERFORM public.record_canonical_change('system_settings', p_command_id, 'UPDATE', p_payload, 1);
            v_result := jsonb_build_object('key', p_payload->>'key', 'updated', TRUE);

        WHEN 'SAVE_PURCHASE_SUPPLIER',
             'SAVE_PURCHASE_ITEM',
             'SAVE_PURCHASE_PAYMENT_METHOD',
             'SAVE_PURCHASE_MONTH',
             'SAVE_PURCHASE_WEEK',
             'SAVE_PURCHASE_DAY',
             'SAVE_PURCHASE_ORDER',
             'MARK_PURCHASE_ORDER_PAID' THEN
            v_entity_uuid := NULLIF(p_payload->>'id', '')::UUID;
            IF v_entity_uuid IS NULL THEN
                RAISE EXCEPTION 'Purchase book validation: entity id is required' USING ERRCODE='P2201';
            END IF;

            IF p_command_type = 'SAVE_PURCHASE_SUPPLIER' THEN
                SELECT version INTO v_current_version FROM public.purchase_suppliers WHERE id=v_entity_uuid FOR UPDATE;
                IF v_current_version IS NOT NULL AND NULLIF(p_payload->>'expectedVersion','') IS NOT NULL AND v_current_version <> (p_payload->>'expectedVersion')::INTEGER THEN
                    RAISE EXCEPTION 'VERSION_CONFLICT [409]: Purchase entity version mismatch' USING ERRCODE='P0409';
                END IF;
                IF v_current_version IS NULL THEN
                    INSERT INTO public.purchase_suppliers(id,name,is_active,deleted_at,version)
                    VALUES(v_entity_uuid,TRIM(p_payload->>'name'),COALESCE((p_payload->>'isActive')::BOOLEAN,TRUE),(p_payload->>'deletedAt')::TIMESTAMPTZ,1);
                    v_current_version := 1;
                ELSE
                    UPDATE public.purchase_suppliers SET name=TRIM(p_payload->>'name'),is_active=COALESCE((p_payload->>'isActive')::BOOLEAN,is_active),deleted_at=(p_payload->>'deletedAt')::TIMESTAMPTZ,updated_at=NOW(),version=version+1 WHERE id=v_entity_uuid RETURNING version INTO v_current_version;
                END IF;
                PERFORM public.record_canonical_change('purchase_suppliers',v_entity_uuid,CASE WHEN v_current_version=1 THEN 'INSERT' ELSE 'UPDATE' END,p_payload,v_current_version);
            ELSIF p_command_type = 'SAVE_PURCHASE_ITEM' THEN
                SELECT version INTO v_current_version FROM public.purchase_items WHERE id=v_entity_uuid FOR UPDATE;
                IF v_current_version IS NOT NULL AND NULLIF(p_payload->>'expectedVersion','') IS NOT NULL AND v_current_version <> (p_payload->>'expectedVersion')::INTEGER THEN
                    RAISE EXCEPTION 'VERSION_CONFLICT [409]: Purchase entity version mismatch' USING ERRCODE='P0409';
                END IF;
                IF v_current_version IS NULL THEN
                    INSERT INTO public.purchase_items(id,name,is_active,deleted_at,version)
                    VALUES(v_entity_uuid,TRIM(p_payload->>'name'),COALESCE((p_payload->>'isActive')::BOOLEAN,TRUE),(p_payload->>'deletedAt')::TIMESTAMPTZ,1);
                    v_current_version := 1;
                ELSE
                    UPDATE public.purchase_items SET name=TRIM(p_payload->>'name'),is_active=COALESCE((p_payload->>'isActive')::BOOLEAN,is_active),deleted_at=(p_payload->>'deletedAt')::TIMESTAMPTZ,updated_at=NOW(),version=version+1 WHERE id=v_entity_uuid RETURNING version INTO v_current_version;
                END IF;
                PERFORM public.record_canonical_change('purchase_items',v_entity_uuid,CASE WHEN v_current_version=1 THEN 'INSERT' ELSE 'UPDATE' END,p_payload,v_current_version);
            ELSIF p_command_type = 'SAVE_PURCHASE_PAYMENT_METHOD' THEN
                SELECT version INTO v_current_version FROM public.purchase_payment_methods WHERE id=v_entity_uuid FOR UPDATE;
                IF v_current_version IS NOT NULL AND NULLIF(p_payload->>'expectedVersion','') IS NOT NULL AND v_current_version <> (p_payload->>'expectedVersion')::INTEGER THEN
                    RAISE EXCEPTION 'VERSION_CONFLICT [409]: Purchase entity version mismatch' USING ERRCODE='P0409';
                END IF;
                IF v_current_version IS NULL THEN
                    INSERT INTO public.purchase_payment_methods(id,name,is_active,deleted_at,version)
                    VALUES(v_entity_uuid,TRIM(p_payload->>'name'),COALESCE((p_payload->>'isActive')::BOOLEAN,TRUE),(p_payload->>'deletedAt')::TIMESTAMPTZ,1);
                    v_current_version := 1;
                ELSE
                    UPDATE public.purchase_payment_methods SET name=TRIM(p_payload->>'name'),is_active=COALESCE((p_payload->>'isActive')::BOOLEAN,is_active),deleted_at=(p_payload->>'deletedAt')::TIMESTAMPTZ,updated_at=NOW(),version=version+1 WHERE id=v_entity_uuid RETURNING version INTO v_current_version;
                END IF;
                PERFORM public.record_canonical_change('purchase_payment_methods',v_entity_uuid,CASE WHEN v_current_version=1 THEN 'INSERT' ELSE 'UPDATE' END,p_payload,v_current_version);
            ELSIF p_command_type = 'SAVE_PURCHASE_MONTH' THEN
                SELECT version INTO v_current_version FROM public.purchase_months WHERE id=v_entity_uuid FOR UPDATE;
                IF v_current_version IS NOT NULL AND NULLIF(p_payload->>'expectedVersion','') IS NOT NULL AND v_current_version <> (p_payload->>'expectedVersion')::INTEGER THEN
                    RAISE EXCEPTION 'VERSION_CONFLICT [409]: Purchase entity version mismatch' USING ERRCODE='P0409';
                END IF;
                IF v_current_version IS NULL THEN
                    INSERT INTO public.purchase_months(id,year,month_number,start_date,end_date,is_closed,version)
                    VALUES(v_entity_uuid,(p_payload->>'year')::INTEGER,(p_payload->>'month')::INTEGER,(p_payload->>'startDate')::DATE,(p_payload->>'endDate')::DATE,COALESCE((p_payload->>'isClosed')::BOOLEAN,FALSE),1);
                    v_current_version := 1;
                ELSE
                    UPDATE public.purchase_months SET year=(p_payload->>'year')::INTEGER,month_number=(p_payload->>'month')::INTEGER,start_date=(p_payload->>'startDate')::DATE,end_date=(p_payload->>'endDate')::DATE,is_closed=COALESCE((p_payload->>'isClosed')::BOOLEAN,is_closed),updated_at=NOW(),version=version+1 WHERE id=v_entity_uuid RETURNING version INTO v_current_version;
                END IF;
                PERFORM public.record_canonical_change('purchase_months',v_entity_uuid,CASE WHEN v_current_version=1 THEN 'INSERT' ELSE 'UPDATE' END,p_payload,v_current_version);
            ELSIF p_command_type = 'SAVE_PURCHASE_WEEK' THEN
                SELECT version INTO v_current_version FROM public.purchase_weeks WHERE id=v_entity_uuid FOR UPDATE;
                IF v_current_version IS NOT NULL AND NULLIF(p_payload->>'expectedVersion','') IS NOT NULL AND v_current_version <> (p_payload->>'expectedVersion')::INTEGER THEN
                    RAISE EXCEPTION 'VERSION_CONFLICT [409]: Purchase entity version mismatch' USING ERRCODE='P0409';
                END IF;
                IF v_current_version IS NULL THEN
                    INSERT INTO public.purchase_weeks(id,month_id,start_date,end_date,is_closed,version)
                    VALUES(v_entity_uuid,(p_payload->>'monthId')::UUID,(p_payload->>'startDate')::DATE,(p_payload->>'endDate')::DATE,COALESCE((p_payload->>'isClosed')::BOOLEAN,FALSE),1);
                    v_current_version := 1;
                ELSE
                    UPDATE public.purchase_weeks SET month_id=(p_payload->>'monthId')::UUID,start_date=(p_payload->>'startDate')::DATE,end_date=(p_payload->>'endDate')::DATE,is_closed=COALESCE((p_payload->>'isClosed')::BOOLEAN,is_closed),updated_at=NOW(),version=version+1 WHERE id=v_entity_uuid RETURNING version INTO v_current_version;
                END IF;
                PERFORM public.record_canonical_change('purchase_weeks',v_entity_uuid,CASE WHEN v_current_version=1 THEN 'INSERT' ELSE 'UPDATE' END,p_payload,v_current_version);
            ELSIF p_command_type = 'SAVE_PURCHASE_DAY' THEN
                SELECT version INTO v_current_version FROM public.purchase_days WHERE id=v_entity_uuid FOR UPDATE;
                IF v_current_version IS NOT NULL AND NULLIF(p_payload->>'expectedVersion','') IS NOT NULL AND v_current_version <> (p_payload->>'expectedVersion')::INTEGER THEN
                    RAISE EXCEPTION 'VERSION_CONFLICT [409]: Purchase entity version mismatch' USING ERRCODE='P0409';
                END IF;
                IF v_current_version IS NULL THEN
                    INSERT INTO public.purchase_days(id,week_id,purchase_date,is_closed,version)
                    VALUES(v_entity_uuid,(p_payload->>'weekId')::UUID,(p_payload->>'purchaseDate')::DATE,COALESCE((p_payload->>'isClosed')::BOOLEAN,FALSE),1);
                    v_current_version := 1;
                ELSE
                    UPDATE public.purchase_days SET week_id=(p_payload->>'weekId')::UUID,purchase_date=(p_payload->>'purchaseDate')::DATE,is_closed=COALESCE((p_payload->>'isClosed')::BOOLEAN,is_closed),updated_at=NOW(),version=version+1 WHERE id=v_entity_uuid RETURNING version INTO v_current_version;
                END IF;
                PERFORM public.record_canonical_change('purchase_days',v_entity_uuid,CASE WHEN v_current_version=1 THEN 'INSERT' ELSE 'UPDATE' END,p_payload,v_current_version);
            ELSIF p_command_type = 'SAVE_PURCHASE_ORDER' THEN
                IF COALESCE((p_payload->>'amountMinor')::BIGINT,0) <= 0 THEN
                    RAISE EXCEPTION 'Purchase amount must be positive' USING ERRCODE='22023';
                END IF;
                IF COALESCE(p_payload->>'currency','') NOT IN ('ILS','USD','JOD') THEN
                    RAISE EXCEPTION 'Purchase currency must be ILS, USD or JOD' USING ERRCODE='22023';
                END IF;
                IF COALESCE(p_payload->>'paymentStatus','UNPAID') NOT IN ('PAID','UNPAID') THEN
                    RAISE EXCEPTION 'Invalid purchase payment status' USING ERRCODE='22023';
                END IF;
                IF COALESCE(p_payload->>'paymentStatus','UNPAID')='PAID' AND NULLIF(p_payload->>'paymentMethodId','') IS NULL THEN
                    RAISE EXCEPTION 'Payment method is required for a paid purchase' USING ERRCODE='22023';
                END IF;
                IF NOT EXISTS (SELECT 1 FROM public.purchase_days d WHERE d.id=(p_payload->>'purchaseDayId')::UUID AND d.is_closed IS FALSE) THEN
                    RAISE EXCEPTION 'Purchase day is missing or closed' USING ERRCODE='P0001';
                END IF;
                IF NOT EXISTS (SELECT 1 FROM public.purchase_suppliers s WHERE s.id=(p_payload->>'supplierId')::UUID AND s.is_active IS TRUE) THEN
                    RAISE EXCEPTION 'Purchase supplier is missing or inactive' USING ERRCODE='P0001';
                END IF;
                IF NOT EXISTS (SELECT 1 FROM public.purchase_items i WHERE i.id=(p_payload->>'itemId')::UUID AND i.is_active IS TRUE) THEN
                    RAISE EXCEPTION 'Purchase item is missing or inactive' USING ERRCODE='P0001';
                END IF;
                IF NULLIF(p_payload->>'paymentMethodId','') IS NOT NULL AND NOT EXISTS (
                    SELECT 1 FROM public.purchase_payment_methods m WHERE m.id=(p_payload->>'paymentMethodId')::UUID AND m.is_active IS TRUE
                ) THEN
                    RAISE EXCEPTION 'Purchase payment method is missing or inactive' USING ERRCODE='P0001';
                END IF;
                SELECT version INTO v_current_version FROM public.purchase_orders WHERE id=v_entity_uuid FOR UPDATE;
                IF v_current_version IS NOT NULL AND NULLIF(p_payload->>'expectedVersion','') IS NOT NULL AND v_current_version <> (p_payload->>'expectedVersion')::INTEGER THEN
                    RAISE EXCEPTION 'VERSION_CONFLICT [409]: Purchase entity version mismatch' USING ERRCODE='P0409';
                END IF;
                IF v_current_version IS NULL THEN
                    INSERT INTO public.purchase_orders(id,purchase_day_id,supplier_id,item_id,payment_method_id,amount_minor,currency,payment_status,purchased_at,paid_at,version)
                    VALUES(v_entity_uuid,(p_payload->>'purchaseDayId')::UUID,(p_payload->>'supplierId')::UUID,(p_payload->>'itemId')::UUID,NULLIF(p_payload->>'paymentMethodId','')::UUID,(p_payload->>'amountMinor')::BIGINT,p_payload->>'currency',COALESCE(p_payload->>'paymentStatus','UNPAID'),COALESCE((p_payload->>'purchasedAt')::TIMESTAMPTZ,NOW()),(p_payload->>'paidAt')::TIMESTAMPTZ,1);
                    v_current_version := 1;
                ELSE
                    UPDATE public.purchase_orders SET purchase_day_id=(p_payload->>'purchaseDayId')::UUID,supplier_id=(p_payload->>'supplierId')::UUID,item_id=(p_payload->>'itemId')::UUID,payment_method_id=NULLIF(p_payload->>'paymentMethodId','')::UUID,amount_minor=(p_payload->>'amountMinor')::BIGINT,currency=p_payload->>'currency',payment_status=COALESCE(p_payload->>'paymentStatus',payment_status),purchased_at=(p_payload->>'purchasedAt')::TIMESTAMPTZ,paid_at=(p_payload->>'paidAt')::TIMESTAMPTZ,updated_at=NOW(),version=version+1 WHERE id=v_entity_uuid RETURNING version INTO v_current_version;
                END IF;
                PERFORM public.record_canonical_change('purchase_orders',v_entity_uuid,CASE WHEN v_current_version=1 THEN 'INSERT' ELSE 'UPDATE' END,p_payload,v_current_version);
            ELSE
                IF NULLIF(p_payload->>'paymentMethodId','') IS NULL THEN
                    RAISE EXCEPTION 'Payment method is required before marking a purchase paid' USING ERRCODE='22023';
                END IF;
                IF NOT EXISTS (SELECT 1 FROM public.purchase_payment_methods m WHERE m.id=(p_payload->>'paymentMethodId')::UUID AND m.is_active IS TRUE) THEN
                    RAISE EXCEPTION 'Purchase payment method is missing or inactive' USING ERRCODE='P0001';
                END IF;
                SELECT version INTO v_current_version FROM public.purchase_orders WHERE id=v_entity_uuid AND payment_status='UNPAID' FOR UPDATE;
                IF NULLIF(p_payload->>'expectedVersion','') IS NOT NULL AND v_current_version <> (p_payload->>'expectedVersion')::INTEGER THEN
                    RAISE EXCEPTION 'VERSION_CONFLICT [409]: Purchase order version mismatch' USING ERRCODE='P0409';
                END IF;
                IF v_current_version IS NULL THEN
                    RAISE EXCEPTION 'Purchase order not found or already paid' USING ERRCODE='P0001';
                END IF;
                UPDATE public.purchase_orders SET payment_status='PAID',payment_method_id=(p_payload->>'paymentMethodId')::UUID,paid_at=NOW(),updated_at=NOW(),version=version+1 WHERE id=v_entity_uuid RETURNING version INTO v_current_version;
                PERFORM public.record_canonical_change('purchase_orders',v_entity_uuid,'UPDATE',jsonb_build_object('id',v_entity_uuid,'paymentStatus','PAID','paymentMethodId',p_payload->>'paymentMethodId','paidAt',NOW()),v_current_version);
            END IF;
            v_result := jsonb_build_object('entityId',v_entity_uuid,'version',v_current_version,'commandType',p_command_type);




        ELSE
            RAISE EXCEPTION 'Unknown Canonical Command Type: %', p_command_type;
    END CASE;

    -- ==========================================
    -- 6. RECORD IN PROCESSED COMMANDS
    -- ==========================================
    INSERT INTO public.processed_commands (
        command_id, command_type, actor_admin_id, payload_hash, result_payload, created_at
    )
    VALUES (
        p_command_id, p_command_type, v_actor_id, p_payload_hash, v_result, NOW()
    );

    RETURN jsonb_build_object(
        'success', TRUE,
        'commandId', p_command_id,
        'commandType', p_command_type,
        'result', v_result,
        'serverProcessedAt', NOW()
    );
END;
$function$
;

CREATE OR REPLACE FUNCTION public.review_qr_payment_submission(p_submission_id uuid, p_action text, p_bin text DEFAULT NULL::text, p_rejection_reason text DEFAULT NULL::text, p_approved_amount_minor bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_submission public.qr_payment_submissions%ROWTYPE;
  v_payment_id uuid;
  v_payload jsonb;
  v_command_result jsonb;
  v_balance_before_minor bigint;
  v_balance_after_minor bigint;
  v_due_before_minor bigint;
  v_payment_amount_minor bigint;
  v_allocated_minor bigint;
  v_unallocated_minor bigint;
  v_expected_allocated_minor bigint;
  v_command_remainder_minor bigint;
  v_invalid_allocations integer := 0;
  v_overallocated_items integer := 0;
  v_status_mismatches integer := 0;
  v_fifo_mismatches integer := 0;
  v_allocation_count integer := 0;
  v_action text := upper(trim(coalesce(p_action, '')));
BEGIN
  IF auth.uid() IS NULL OR public.is_my_account_session_active() IS NOT TRUE THEN
    RAISE EXCEPTION 'Active admin session required' USING ERRCODE = 'P0001';
  END IF;

  SELECT a.id INTO v_admin_id
  FROM public.admins a
  WHERE a.auth_user_id = auth.uid() AND a.is_active = true
  LIMIT 1;

  IF v_admin_id IS NULL OR (
    NOT EXISTS (
      SELECT 1 FROM public.get_effective_permissions(v_admin_id)
      WHERE permission = 'finance:approve-payment'
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.admins a
      WHERE a.id = v_admin_id
        AND a.role IN ('SUPER_ADMIN', 'Super Admin')
    )
  ) THEN
    RAISE EXCEPTION 'Missing payment review permission' USING ERRCODE = 'P0001';
  END IF;

  IF v_action NOT IN ('APPROVE', 'REJECT') THEN
    RAISE EXCEPTION 'Action must be APPROVE or REJECT' USING ERRCODE = '22023';
  END IF;

  IF v_action = 'APPROVE'
     AND (p_approved_amount_minor IS NULL OR p_approved_amount_minor <= 0 OR p_approved_amount_minor > 99999999999) THEN
    RAISE EXCEPTION 'A verified payment amount greater than zero is required for approval' USING ERRCODE = '22023';
  END IF;

  IF v_action = 'APPROVE' AND nullif(trim(coalesce(p_bin, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Admin PIN/BIN is required to approve a payment notification' USING ERRCODE = '22023';
  END IF;

  IF v_action = 'APPROVE'
     AND NOT EXISTS (
       SELECT 1 FROM public.get_effective_permissions(v_admin_id)
       WHERE permission = 'finance:create-payment'
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.admins a
       WHERE a.id = v_admin_id AND a.role IN ('SUPER_ADMIN', 'Super Admin')
     ) THEN
    RAISE EXCEPTION 'Missing payment creation permission required by the canonical POST_PAYMENT command' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_submission
  FROM public.qr_payment_submissions
  WHERE id = p_submission_id
  FOR UPDATE;

  IF v_submission.id IS NULL THEN
    RAISE EXCEPTION 'Payment notification not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_submission.status <> 'PENDING' THEN
    RAISE EXCEPTION 'Payment notification already reviewed' USING ERRCODE = 'P0001';
  END IF;

  IF v_action = 'REJECT' THEN
    UPDATE public.qr_payment_submissions
    SET status = 'REJECTED',
        rejection_reason = nullif(left(trim(coalesce(p_rejection_reason, '')), 500), ''),
        reviewed_by = v_admin_id,
        reviewed_at = now(),
        updated_at = now(),
        version = version + 1
    WHERE id = v_submission.id AND status = 'PENDING';

    RETURN jsonb_build_object('success', true, 'status', 'REJECTED', 'submission_id', v_submission.id);
  END IF;

  -- Hold the same transaction-scoped commit-order lock as the canonical command wrapper
  -- so before/after balance snapshots bracket this payment without racing another financial command.
  PERFORM pg_advisory_xact_lock(hashtextextended('chargerpointnew:change_log:commit_order', 0));

  SELECT coalesce(sum(fl.amount_minor), 0)::bigint
  INTO v_balance_before_minor
  FROM public.financial_ledger fl
  WHERE fl.customer_id = v_submission.customer_id;

  SELECT COALESCE(sum(greatest(
    oi.final_charge_snapshot_minor - COALESCE(a.allocated_minor, 0), 0
  )), 0)::bigint
  INTO v_due_before_minor
  FROM public.orders o
  JOIN public.order_items oi ON oi.order_id = o.id
  LEFT JOIN LATERAL (
    SELECT sum(pa.allocated_amount_minor)::bigint AS allocated_minor
    FROM public.payment_allocations pa
    WHERE pa.order_item_id = oi.id
  ) a ON true
  WHERE o.customer_id = v_submission.customer_id
    AND o.deleted_at IS NULL
    AND oi.deleted_at IS NULL
    AND oi.financial_status = 'RECOGNIZED'
    AND oi.operational_status <> 'CANCELLED';

  v_payment_id := gen_random_uuid();
  v_payload := jsonb_build_object(
    'id', v_payment_id,
    'customerId', v_submission.customer_id,
    'amountMinor', p_approved_amount_minor,
    'paymentMethod', v_submission.payment_method,
    'reference', 'QR_PAYMENT_SUBMISSION:' || v_submission.id::text,
    'resetGeneration', coalesce((SELECT value_number FROM public.system_settings WHERE key = 'server_reset_generation'), 1),
    'bin', coalesce(p_bin, '')
  );

  v_command_result := public.execute_canonical_sync_command_unlocked_internal(
    v_submission.id,
    'POST_PAYMENT',
    v_payload,
    md5(v_payload::text),
    'qr-payment-review',
    v_admin_id
  );

  IF coalesce((v_command_result->>'success')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Canonical payment command failed; notification remains pending' USING ERRCODE = 'P0001';
  END IF;

  SELECT p.amount_minor, COALESCE(sum(pa.allocated_amount_minor), 0)::bigint
  INTO v_payment_amount_minor, v_allocated_minor
  FROM public.payments p
  LEFT JOIN public.payment_allocations pa ON pa.payment_id = p.id
  WHERE p.id = v_payment_id
    AND p.customer_id = v_submission.customer_id
  GROUP BY p.amount_minor;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: approved payment row was not persisted' USING ERRCODE = 'P0001';
  END IF;

  v_unallocated_minor := v_payment_amount_minor - v_allocated_minor;
  v_expected_allocated_minor := LEAST(p_approved_amount_minor, v_due_before_minor);
  v_command_remainder_minor := NULLIF(v_command_result #>> '{result,customerCreditRemainder}', '')::bigint;

  IF v_payment_amount_minor IS DISTINCT FROM p_approved_amount_minor
     OR v_allocated_minor IS DISTINCT FROM v_expected_allocated_minor
     OR v_unallocated_minor IS DISTINCT FROM (p_approved_amount_minor - v_expected_allocated_minor)
     OR v_command_remainder_minor IS DISTINCT FROM v_unallocated_minor
     OR v_allocated_minor < 0
     OR v_unallocated_minor < 0 THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: payment amount and FIFO allocation totals do not reconcile' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::integer
  INTO v_allocation_count
  FROM public.payment_allocations pa
  WHERE pa.payment_id = v_payment_id;

  SELECT count(*)::integer
  INTO v_invalid_allocations
  FROM public.payment_allocations pa
  LEFT JOIN public.order_items oi ON oi.id = pa.order_item_id
  LEFT JOIN public.orders item_order ON item_order.id = oi.order_id
  LEFT JOIN public.orders direct_order ON direct_order.id = pa.order_id
  WHERE pa.payment_id = v_payment_id
    AND (
      pa.allocated_amount_minor <= 0
      OR pa.order_item_id IS NULL
      OR COALESCE(direct_order.customer_id, item_order.customer_id) IS DISTINCT FROM v_submission.customer_id
      OR (pa.order_id IS NOT NULL AND oi.id IS NOT NULL AND pa.order_id IS DISTINCT FROM oi.order_id)
      OR (oi.id IS NOT NULL AND (
        oi.financial_status IS DISTINCT FROM 'RECOGNIZED'
        OR oi.operational_status = 'CANCELLED'
        OR oi.deleted_at IS NOT NULL
      ))
      OR item_order.deleted_at IS NOT NULL
    );

  SELECT count(*)::integer
  INTO v_overallocated_items
  FROM public.order_items oi
  WHERE EXISTS (
    SELECT 1 FROM public.payment_allocations new_pa
    WHERE new_pa.payment_id = v_payment_id AND new_pa.order_item_id = oi.id
  )
  AND (
    SELECT COALESCE(sum(all_pa.allocated_amount_minor), 0)::bigint
    FROM public.payment_allocations all_pa
    WHERE all_pa.order_item_id = oi.id
  ) > oi.final_charge_snapshot_minor;

  SELECT count(*)::integer
  INTO v_status_mismatches
  FROM public.order_items oi
  WHERE EXISTS (
    SELECT 1 FROM public.payment_allocations new_pa
    WHERE new_pa.payment_id = v_payment_id AND new_pa.order_item_id = oi.id
  )
    AND oi.payment_status IS DISTINCT FROM (
      SELECT CASE
        WHEN COALESCE(sum(all_pa.allocated_amount_minor), 0) >= oi.final_charge_snapshot_minor THEN 'PAID'
        WHEN COALESCE(sum(all_pa.allocated_amount_minor), 0) > 0 THEN 'PARTIALLY_PAID'
        ELSE 'UNPAID'
      END
      FROM public.payment_allocations all_pa
      WHERE all_pa.order_item_id = oi.id
    );

  WITH eligible_items AS (
    SELECT
      oi.id,
      oi.created_at,
      GREATEST(
        oi.final_charge_snapshot_minor - COALESCE(sum(pa.allocated_amount_minor), 0),
        0
      )::bigint AS due_minor
    FROM public.orders o
    JOIN public.order_items oi ON oi.order_id = o.id
    LEFT JOIN public.payment_allocations pa
      ON pa.order_item_id = oi.id
     AND pa.payment_id <> v_payment_id
    WHERE o.customer_id = v_submission.customer_id
      AND o.deleted_at IS NULL
      AND oi.deleted_at IS NULL
      AND oi.financial_status = 'RECOGNIZED'
      AND oi.operational_status <> 'CANCELLED'
    GROUP BY oi.id, oi.created_at, oi.final_charge_snapshot_minor
    HAVING GREATEST(
      oi.final_charge_snapshot_minor - COALESCE(sum(pa.allocated_amount_minor), 0),
      0
    ) > 0
  ),
  expected_fifo AS (
    SELECT
      id,
      LEAST(
        due_minor,
        GREATEST(
          p_approved_amount_minor - COALESCE(
            sum(due_minor) OVER (
              ORDER BY created_at ASC, id ASC
              ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ),
            0
          ),
          0
        )
      )::bigint AS expected_allocated_minor
    FROM eligible_items
  ),
  actual_fifo AS (
    SELECT pa.order_item_id, sum(pa.allocated_amount_minor)::bigint AS actual_allocated_minor
    FROM public.payment_allocations pa
    WHERE pa.payment_id = v_payment_id
    GROUP BY pa.order_item_id
  )
  SELECT count(*)::integer
  INTO v_fifo_mismatches
  FROM expected_fifo expected
  LEFT JOIN actual_fifo actual ON actual.order_item_id = expected.id
  WHERE COALESCE(actual.actual_allocated_minor, 0) IS DISTINCT FROM expected.expected_allocated_minor;

  IF v_invalid_allocations > 0 OR v_overallocated_items > 0
     OR v_status_mismatches > 0 OR v_fifo_mismatches > 0 THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: allocation integrity, FIFO distribution, or item payment status mismatch' USING ERRCODE = 'P0001';
  END IF;

  SELECT coalesce(sum(fl.amount_minor), 0)::bigint
  INTO v_balance_after_minor
  FROM public.financial_ledger fl
  WHERE fl.customer_id = v_submission.customer_id;

  IF v_balance_after_minor IS DISTINCT FROM (v_balance_before_minor + p_approved_amount_minor) THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: authoritative balance delta does not equal approved payment amount' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.qr_payment_submissions
  SET status = 'APPROVED',
      amount_minor = p_approved_amount_minor,
      payment_id = v_payment_id,
      balance_before_minor = v_balance_before_minor,
      balance_after_minor = v_balance_after_minor,
      reviewed_by = v_admin_id,
      reviewed_at = now(),
      updated_at = now(),
      version = version + 1
  WHERE id = v_submission.id AND status = 'PENDING';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment notification review conflict' USING ERRCODE = 'P0001';
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'status', 'APPROVED',
    'submission_id', v_submission.id,
    'payment_id', v_payment_id,
    'amount_minor', p_approved_amount_minor,
    'balance_before_minor', v_balance_before_minor,
    'balance_after_minor', v_balance_after_minor,
    'allocation_count', v_allocation_count,
    'allocated_minor', v_allocated_minor,
    'unallocated_minor', v_unallocated_minor,
    'allocation_verified', true,
    'postcondition_verified', true
  );
END;
$function$
;

CREATE OR REPLACE FUNCTION public.sarah_ai_adjust_customer_finances(p_request_id uuid, p_action text, p_customer_code text, p_name_hint text, p_amount_minor bigint, p_reference_event_id uuid DEFAULT NULL::uuid, p_note text DEFAULT NULL::text, p_bin text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_action text;
  v_session_id uuid;
  v_customer_id uuid;
  v_match_count integer;
  v_command_type text;
  v_aggregate_type text;
  v_aggregate_id uuid;
  v_payload jsonb;
  v_original_amount bigint;
  v_refunded_amount bigint;
  v_result jsonb;
  v_quota jsonb;
  v_existing_session_id uuid;
  v_request_payload jsonb;
  v_existing_action text;
  v_existing_payload jsonb;
  v_saved_result jsonb;
  v_balance_before_minor bigint;
  v_balance_after_minor bigint;
  v_expected_event_type text;
  v_expected_event_amount bigint;
  v_ledger_entry_id uuid;
  v_payment_id uuid;
  v_actual_event_type text;
  v_actual_event_amount bigint;
  v_actual_customer_id uuid;
  v_actual_reference_id uuid;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public.assert_my_account_session_active();
  PERFORM public._cp_assert_active_admin_permission('customers:view');
  PERFORM public._cp_assert_active_admin_permission('customers:financial-view');

  v_action:=pg_catalog.upper(pg_catalog.btrim(COALESCE(p_action,'')));
  IF p_request_id IS NULL OR v_action NOT IN ('ADD_CREDIT','USE_CREDIT','REFUND')
     OR p_customer_code IS NULL OR pg_catalog.btrim(p_customer_code) !~* '^[A-F0-9]{4}$'
     OR p_name_hint IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_name_hint))<2
     OR pg_catalog.char_length(p_name_hint)>64 OR p_name_hint ~ '[[:cntrl:]]'
     OR p_amount_minor IS NULL OR p_amount_minor<=0
     OR (p_note IS NOT NULL AND (pg_catalog.char_length(p_note)>500 OR p_note ~ '[[:cntrl:]]')) THEN
    RAISE EXCEPTION 'Invalid customer financial adjustment' USING ERRCODE='22023';
  END IF;

  IF v_action IN ('ADD_CREDIT','USE_CREDIT') THEN
    PERFORM public._cp_assert_active_admin_permission('finance:credit-adjustment');
    v_command_type:=CASE WHEN v_action='ADD_CREDIT' THEN 'CREATE_CUSTOMER_CREDIT' ELSE 'CONSUME_CUSTOMER_CREDIT' END;
    v_aggregate_type:=CASE WHEN v_action='ADD_CREDIT' THEN 'payments' ELSE 'financial_ledger' END;
  ELSE
    PERFORM public._cp_assert_active_admin_permission('finance:refund');
    IF p_reference_event_id IS NULL THEN
      RAISE EXCEPTION 'A source payment ledger event is required for a refund' USING ERRCODE='22023';
    END IF;
    v_command_type:='CREATE_REFUND';
    v_aggregate_type:='financial_ledger';
  END IF;

  IF COALESCE(auth.jwt()->>'session_id','')='' THEN
    RAISE EXCEPTION 'Authenticated admin session required' USING ERRCODE='28000';
  END IF;
  v_session_id:=(auth.jwt()->>'session_id')::uuid;

  SELECT count(*)::integer,(array_agg(c.id ORDER BY c.name,c.id))[1]
  INTO v_match_count,v_customer_id
  FROM public.customers c
  JOIN public.sarah_ai_customer_lookup_proofs proof
    ON proof.customer_id=c.id AND proof.auth_user_id=auth.uid()
   AND proof.auth_session_id=v_session_id
   AND proof.customer_code=pg_catalog.upper(pg_catalog.btrim(p_customer_code))
   AND proof.expires_at>now()
  WHERE c.is_active IS TRUE AND c.deleted_at IS NULL
    AND COALESCE(c.status,'')<>'DELETED'
    AND pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text,'-',''),4))=pg_catalog.upper(pg_catalog.btrim(p_customer_code))
    AND pg_catalog.strpos(pg_catalog.lower(c.name),pg_catalog.lower(pg_catalog.btrim(p_name_hint)))>0;

  IF v_match_count=0 THEN
    RAISE EXCEPTION 'Customer lookup proof expired or customer not found' USING ERRCODE='P0002';
  ELSIF v_match_count>1 THEN
    RAISE EXCEPTION 'Customer code is ambiguous; provide a more specific name hint' USING ERRCODE='22023';
  END IF;

  v_request_payload:=jsonb_build_object(
    'action',v_action,'customer_id',v_customer_id,'amount_minor',p_amount_minor,
    'reference_event_id',p_reference_event_id,'note',p_note
  );
  INSERT INTO public.sarah_ai_action_idempotency(
    auth_user_id,auth_session_id,request_id,action_name,request_payload
  )
  VALUES(auth.uid(),v_session_id,p_request_id,'adjust_customer_finances',v_request_payload)
  ON CONFLICT(auth_user_id,request_id) DO NOTHING;
  SELECT auth_session_id,action_name,request_payload,result
  INTO v_existing_session_id,v_existing_action,v_existing_payload,v_saved_result
  FROM public.sarah_ai_action_idempotency
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id
  FOR UPDATE;
  IF v_existing_session_id IS DISTINCT FROM v_session_id
     OR v_existing_action IS DISTINCT FROM 'adjust_customer_finances' THEN
    RAISE EXCEPTION 'Request id belongs to another session or action' USING ERRCODE='P0409';
  END IF;
  IF v_existing_payload IS DISTINCT FROM v_request_payload THEN
    RAISE EXCEPTION 'Completed request id cannot be reused with different financial input' USING ERRCODE='P0409';
  END IF;
  IF v_saved_result IS NOT NULL THEN
    RETURN v_saved_result || jsonb_build_object('idempotent_replay',true);
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(hashtextextended('chargerpointnew:change_log:commit_order', 0));
  v_balance_before_minor := public.calculate_customer_authoritative_balance(v_customer_id);

  IF v_action='USE_CREDIT'
     AND (v_balance_before_minor <= 0 OR p_amount_minor > v_balance_before_minor) THEN
    RAISE EXCEPTION 'INSUFFICIENT_CUSTOMER_CREDIT: available credit is lower than the requested amount' USING ERRCODE='P0001';
  END IF;

  v_quota:=public.sarah_ai_consume_my_quota('tool_hour');
  IF COALESCE((v_quota->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'AI_TOOL_QUOTA_EXCEEDED' USING ERRCODE='P0001';
  END IF;
  v_quota:=public.sarah_ai_consume_my_quota('tool_day');
  IF COALESCE((v_quota->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'AI_TOOL_DAILY_LIMIT_REACHED' USING ERRCODE='P0001';
  END IF;

  v_aggregate_id:=p_request_id;
  v_payload:=pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
    'id',p_request_id,
    'customerId',v_customer_id,
    'amountMinor',p_amount_minor,
    'reference',p_note,
    'referenceEventId',p_reference_event_id,
    'resetGeneration',COALESCE(
      (SELECT value_number FROM public.system_settings WHERE key='server_reset_generation'),
      1
    ),
    'bin',CASE WHEN v_action IN ('ADD_CREDIT','REFUND') THEN p_bin ELSE NULL END
  ));

  IF v_action='REFUND' THEN
    SELECT fl.amount_minor INTO v_original_amount
    FROM public.financial_ledger fl
    WHERE fl.id=p_reference_event_id
      AND fl.customer_id=v_customer_id
      AND upper(fl.event_type)='PAYMENT'
      AND fl.amount_minor>0
    FOR UPDATE;
    IF v_original_amount IS NULL THEN
      RAISE EXCEPTION 'Refund source must be a positive payment event belonging to this customer' USING ERRCODE='P0002';
    END IF;
    SELECT COALESCE(sum(-fl.amount_minor),0)::bigint INTO v_refunded_amount
    FROM public.financial_ledger fl
    WHERE upper(fl.event_type)='REFUND' AND fl.reference_id=p_reference_event_id;
    IF p_amount_minor>v_original_amount-v_refunded_amount THEN
      RAISE EXCEPTION 'Refund amount exceeds the remaining refundable payment amount' USING ERRCODE='22023';
    END IF;
  END IF;

  -- Call the private canonical dispatcher installed by this migration.
  -- The public legacy wrapper still targets the pre-extraction dispatcher and
  -- rejects these financial command types; this private function retains the
  -- same authentication, permission, BIN, idempotency, and canonical-write gates.
  v_result:=public.execute_canonical_sync_command_unlocked_internal(
    p_request_id,
    v_command_type,
    v_payload,
    pg_catalog.md5(v_payload::text),
    'sarah-ai-financial-adjustment',
    auth.uid()
  );
  IF COALESCE((v_result->>'success')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Canonical financial command did not confirm success' USING ERRCODE='P0001';
  END IF;

  v_ledger_entry_id := NULLIF(v_result #>> '{result,ledgerEntryId}', '')::uuid;
  v_payment_id := NULLIF(v_result #>> '{result,paymentId}', '')::uuid;
  v_expected_event_type := CASE v_action
    WHEN 'ADD_CREDIT' THEN 'CREDIT_ADJUSTMENT'
    WHEN 'USE_CREDIT' THEN 'CREDIT_USED'
    ELSE 'REFUND'
  END;
  v_expected_event_amount := CASE WHEN v_action='ADD_CREDIT' THEN p_amount_minor ELSE -p_amount_minor END;

  IF v_ledger_entry_id IS NULL THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: canonical command omitted the ledger entry identifier' USING ERRCODE='P0001';
  END IF;

  SELECT fl.event_type, fl.amount_minor, fl.customer_id, fl.reference_id
  INTO v_actual_event_type, v_actual_event_amount, v_actual_customer_id, v_actual_reference_id
  FROM public.financial_ledger fl
  WHERE fl.id = v_ledger_entry_id
  FOR SHARE;

  IF NOT FOUND
     OR v_actual_event_type IS DISTINCT FROM v_expected_event_type
     OR v_actual_event_amount IS DISTINCT FROM v_expected_event_amount
     OR v_actual_customer_id IS DISTINCT FROM v_customer_id
     OR (v_action='REFUND' AND v_actual_reference_id IS DISTINCT FROM p_reference_event_id) THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: ledger event does not match the requested adjustment' USING ERRCODE='P0001';
  END IF;

  IF v_action='ADD_CREDIT' AND (
    v_payment_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.payments p
      WHERE p.id=v_payment_id AND p.customer_id=v_customer_id AND p.amount_minor=p_amount_minor
    )
  ) THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: credit payment row does not match the ledger event' USING ERRCODE='P0001';
  END IF;

  v_balance_after_minor := public.calculate_customer_authoritative_balance(v_customer_id);
  IF v_balance_after_minor IS DISTINCT FROM (
    v_balance_before_minor + CASE WHEN v_action='ADD_CREDIT' THEN p_amount_minor ELSE -p_amount_minor END
  ) THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: authoritative customer balance did not change by the requested amount' USING ERRCODE='P0001';
  END IF;

  v_result := v_result || jsonb_build_object(
    'postcondition_verified', true,
    'postcondition', jsonb_build_object(
      'ledger_entry_id', v_ledger_entry_id,
      'event_type', v_expected_event_type,
      'amount_minor', v_expected_event_amount,
      'customer_id', v_customer_id
    ),
    'balance_before_minor', v_balance_before_minor,
    'balance_after_minor', v_balance_after_minor
  );

  UPDATE public.sarah_ai_action_idempotency
  SET result=v_result
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id;
  RETURN v_result;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.sarah_ai_record_and_approve_payment(p_request_id uuid, p_customer_code text, p_name_hint text, p_amount_minor bigint, p_note text, p_bin text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_session_id uuid;
  v_admin_id uuid;
  v_code text;
  v_name_hint text;
  v_customer_id uuid;
  v_customer_name text;
  v_customer_count integer;
  v_customer_matches jsonb;
  v_request_payload jsonb;
  v_existing_session_id uuid;
  v_existing_action text;
  v_existing_payload jsonb;
  v_saved_result jsonb;
  v_pending_result jsonb;
  v_review_result jsonb;
  v_submission_id uuid;
  v_result jsonb;
  v_quota jsonb;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public.assert_my_account_session_active();

  IF p_request_id IS NULL THEN
    RAISE EXCEPTION 'A stable request id is required' USING ERRCODE = '22023';
  END IF;
  IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'session_id','') = '' THEN
    RAISE EXCEPTION 'Authenticated session required' USING ERRCODE = '28000';
  END IF;
  v_session_id := (auth.jwt()->>'session_id')::uuid;

  PERFORM public._cp_assert_active_admin_permission('customers:view');
  PERFORM public._cp_assert_active_admin_permission('finance:create-payment');
  PERFORM public._cp_assert_active_admin_permission('finance:approve-payment');

  IF p_customer_code IS NULL OR pg_catalog.btrim(p_customer_code) !~* '^[A-F0-9]{4}$' THEN
    RAISE EXCEPTION 'Customer code must be exactly four hexadecimal characters' USING ERRCODE = '22023';
  END IF;
  v_code := pg_catalog.upper(pg_catalog.btrim(p_customer_code));
  IF p_name_hint IS NOT NULL AND pg_catalog.btrim(p_name_hint) <> '' THEN
    IF pg_catalog.char_length(p_name_hint)>64 OR p_name_hint ~ '[[:cntrl:]]'
       OR pg_catalog.char_length(pg_catalog.btrim(p_name_hint))<2 THEN
      RAISE EXCEPTION 'Customer name hint must be 2 to 64 printable characters' USING ERRCODE = '22023';
    END IF;
    v_name_hint:=pg_catalog.regexp_replace(pg_catalog.btrim(p_name_hint),'\s+',' ','g');
  END IF;
  IF p_amount_minor IS NULL OR p_amount_minor<=0 OR p_amount_minor>99999999999 THEN
    RAISE EXCEPTION 'Payment amount must be positive ILS minor units within supported range' USING ERRCODE = '22023';
  END IF;
  IF p_note IS NOT NULL AND (pg_catalog.char_length(p_note)>500 OR p_note ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'Payment note is too long or contains control characters' USING ERRCODE = '22023';
  END IF;
  v_request_payload:=jsonb_build_object(
    'customer_code',v_code,
    'name_hint',v_name_hint,
    'amount_minor',p_amount_minor,
    'note',p_note
  );
  INSERT INTO public.sarah_ai_action_idempotency(auth_user_id,auth_session_id,request_id,action_name,request_payload)
  VALUES(auth.uid(),v_session_id,p_request_id,'record_and_approve_payment',v_request_payload)
  ON CONFLICT(auth_user_id,request_id) DO NOTHING;
  SELECT auth_session_id,action_name,request_payload,result
  INTO v_existing_session_id,v_existing_action,v_existing_payload,v_saved_result
  FROM public.sarah_ai_action_idempotency
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id
  FOR UPDATE;
  IF v_saved_result IS NULL AND v_existing_session_id IS DISTINCT FROM v_session_id THEN
    RAISE EXCEPTION 'Payment request belongs to another Auth session' USING ERRCODE='P0409';
  END IF;
  IF v_existing_action IS DISTINCT FROM 'record_and_approve_payment' THEN
    RAISE EXCEPTION 'Request id was already used for a different action' USING ERRCODE = 'P0409';
  END IF;
  IF v_saved_result IS NOT NULL THEN
    IF v_existing_payload IS DISTINCT FROM v_request_payload THEN
      RAISE EXCEPTION 'Completed request id cannot be reused with different input' USING ERRCODE = 'P0409';
    END IF;
    RETURN v_saved_result || jsonb_build_object('idempotent_replay',true);
  END IF;
  IF v_existing_payload IS DISTINCT FROM v_request_payload THEN
    RAISE EXCEPTION 'Pending request id cannot be reused with different payment input' USING ERRCODE='P0409';
  END IF;

  v_quota:=public.sarah_ai_consume_my_quota('tool_hour');
  IF COALESCE((v_quota->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'AI_TOOL_QUOTA_EXCEEDED' USING ERRCODE='P0001';
  END IF;
  v_quota:=public.sarah_ai_consume_my_quota('tool_day');
  IF COALESCE((v_quota->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'AI_TOOL_DAILY_LIMIT_REACHED' USING ERRCODE='P0001';
  END IF;

  WITH matches AS (
    SELECT c.id,c.name
    FROM public.customers c
    JOIN public.sarah_ai_customer_lookup_proofs proof
      ON proof.customer_id=c.id
     AND proof.auth_user_id=auth.uid()
     AND proof.auth_session_id=v_session_id
     AND proof.customer_code=v_code
     AND proof.expires_at>now()
    WHERE c.is_active IS TRUE AND c.deleted_at IS NULL
      AND COALESCE(c.status,'')<>'DELETED'
      AND pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text,'-',''),4))=v_code
      AND (v_name_hint IS NULL OR pg_catalog.strpos(pg_catalog.lower(c.name),pg_catalog.lower(v_name_hint))>0)
    ORDER BY c.name,c.id
    LIMIT 6
  )
  SELECT count(*)::integer,
         (array_agg(id ORDER BY name,id))[1],
         (array_agg(name ORDER BY name,id))[1],
         COALESCE(jsonb_agg(jsonb_build_object('customer_name',pg_catalog.left(name,80),'customer_code',v_code) ORDER BY name,id),'[]'::jsonb)
  INTO v_customer_count,v_customer_id,v_customer_name,v_customer_matches
  FROM matches;

  IF v_customer_count=0 THEN
    RETURN jsonb_build_object('ok',false,'error','CUSTOMER_LOOKUP_REQUIRED');
  ELSIF v_customer_count>1 THEN
    RETURN jsonb_build_object('ok',false,'error','CUSTOMER_NEEDS_DISAMBIGUATION','matches',v_customer_matches);
  END IF;

  IF p_bin IS NULL OR pg_catalog.btrim(p_bin)='' THEN
    RETURN jsonb_build_object('requires_bin',true,'status','AWAITING_BIN');
  END IF;

  v_pending_result:=public.create_admin_pending_customer_payment(v_customer_id,p_amount_minor,p_note);
  IF COALESCE((v_pending_result->>'success')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Could not create the pending payment submission' USING ERRCODE='P0001';
  END IF;
  v_submission_id:=(v_pending_result->>'id')::uuid;

  v_review_result:=public.review_qr_payment_submission(
    v_submission_id,'APPROVE',p_bin,p_note,p_amount_minor
  );
  IF COALESCE((v_review_result->>'success')::boolean,false) IS NOT TRUE
     OR v_review_result->>'status'<>'APPROVED' THEN
    RAISE EXCEPTION 'Canonical payment approval did not complete' USING ERRCODE='P0001';
  END IF;

  v_result:=jsonb_build_object(
    'ok',true,
    'customer_name',pg_catalog.left(v_customer_name,80),
    'customer_code',v_code,
    'submission_id',v_submission_id,
    'payment_id',v_review_result->>'payment_id',
    'amount_minor',p_amount_minor,
    'balance_before_minor',v_review_result->'balance_before_minor',
    'balance_after_minor',v_review_result->'balance_after_minor',
    'allocated_minor',v_review_result->'allocated_minor',
    'unallocated_minor',v_review_result->'unallocated_minor',
    'allocation_count',v_review_result->'allocation_count',
    'allocation_verified',v_review_result->'allocation_verified',
    'postcondition_verified',v_review_result->'postcondition_verified',
    'status','APPROVED',
    'currency','ILS'
  );
  UPDATE public.sarah_ai_action_idempotency SET result=v_result
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id;
  RETURN v_result;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.sarah_ai_review_payment_submission(p_request_id uuid, p_submission_id uuid, p_action text, p_approved_amount_minor bigint DEFAULT NULL::bigint, p_rejection_reason text DEFAULT NULL::text, p_bin text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_session_id uuid;
  v_request_payload jsonb;
  v_existing_session_id uuid;
  v_existing_action text;
  v_existing_payload jsonb;
  v_saved_result jsonb;
  v_review_result jsonb;
  v_result jsonb;
  v_quota jsonb;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public.assert_my_account_session_active();
  IF p_request_id IS NULL OR p_submission_id IS NULL THEN
    RAISE EXCEPTION 'Request and submission IDs are required' USING ERRCODE='22023';
  END IF;
  IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'session_id','')='' THEN
    RAISE EXCEPTION 'Authenticated session required' USING ERRCODE='28000';
  END IF;
  v_session_id:=(auth.jwt()->>'session_id')::uuid;
  PERFORM public._cp_assert_active_admin_permission('finance:approve-payment');

  IF pg_catalog.upper(pg_catalog.btrim(COALESCE(p_action,''))) NOT IN ('APPROVE','REJECT') THEN
    RAISE EXCEPTION 'Unsupported payment review action' USING ERRCODE='22023';
  END IF;
  IF pg_catalog.upper(pg_catalog.btrim(p_action))='APPROVE' THEN
    PERFORM public._cp_assert_active_admin_permission('finance:create-payment');
    IF p_approved_amount_minor IS NULL OR p_approved_amount_minor<=0 OR p_approved_amount_minor>99999999999 THEN
      RAISE EXCEPTION 'Approved payment amount is invalid' USING ERRCODE='22023';
    END IF;
  ELSE
    IF p_rejection_reason IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_rejection_reason))<2
       OR pg_catalog.char_length(p_rejection_reason)>500 OR p_rejection_reason ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'A rejection reason is required' USING ERRCODE='22023';
    END IF;
    IF p_approved_amount_minor IS NOT NULL THEN
      RAISE EXCEPTION 'Rejected payments cannot have an approved amount' USING ERRCODE='22023';
    END IF;
  END IF;

  v_request_payload:=jsonb_build_object(
    'submission_id',p_submission_id,
    'action',pg_catalog.upper(pg_catalog.btrim(p_action)),
    'approved_amount_minor',p_approved_amount_minor,
    'rejection_reason',p_rejection_reason
  );
  INSERT INTO public.sarah_ai_action_idempotency(auth_user_id,auth_session_id,request_id,action_name,request_payload)
  VALUES(auth.uid(),v_session_id,p_request_id,'review_payment_submission',v_request_payload)
  ON CONFLICT(auth_user_id,request_id) DO NOTHING;
  SELECT auth_session_id,action_name,request_payload,result
  INTO v_existing_session_id,v_existing_action,v_existing_payload,v_saved_result
  FROM public.sarah_ai_action_idempotency
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id
  FOR UPDATE;
  IF v_saved_result IS NULL AND v_existing_session_id IS DISTINCT FROM v_session_id THEN
    RAISE EXCEPTION 'Payment review request belongs to another Auth session' USING ERRCODE='P0409';
  END IF;
  IF v_existing_action IS DISTINCT FROM 'review_payment_submission' THEN
    RAISE EXCEPTION 'Request id was already used for a different action' USING ERRCODE='P0409';
  END IF;
  IF v_saved_result IS NOT NULL THEN
    IF v_existing_payload IS DISTINCT FROM v_request_payload THEN
      RAISE EXCEPTION 'Completed request id cannot be reused with different input' USING ERRCODE='P0409';
    END IF;
    RETURN v_saved_result || jsonb_build_object('idempotent_replay',true);
  END IF;
  IF v_existing_payload IS DISTINCT FROM v_request_payload THEN
    RAISE EXCEPTION 'Pending request id cannot be reused with different payment review input' USING ERRCODE='P0409';
  END IF;

  IF pg_catalog.upper(pg_catalog.btrim(p_action))='APPROVE'
     AND NOT EXISTS (
       SELECT 1 FROM public.qr_payment_submissions q
       WHERE q.id=p_submission_id AND q.status='PENDING'
     ) THEN
    RAISE EXCEPTION 'Pending payment submission not found' USING ERRCODE='P0002';
  END IF;
  IF pg_catalog.upper(pg_catalog.btrim(p_action))='APPROVE'
     AND (p_bin IS NULL OR pg_catalog.btrim(p_bin)='') THEN
    RETURN jsonb_build_object('requires_bin',true,'status','AWAITING_BIN');
  END IF;

  v_quota:=public.sarah_ai_consume_my_quota('tool_hour');
  IF COALESCE((v_quota->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'AI_TOOL_QUOTA_EXCEEDED' USING ERRCODE='P0001';
  END IF;
  v_quota:=public.sarah_ai_consume_my_quota('tool_day');
  IF COALESCE((v_quota->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'AI_TOOL_DAILY_LIMIT_REACHED' USING ERRCODE='P0001';
  END IF;

  v_review_result:=public.review_qr_payment_submission(
    p_submission_id,
    pg_catalog.upper(pg_catalog.btrim(p_action)),
    p_bin,
    p_rejection_reason,
    p_approved_amount_minor
  );
  IF COALESCE((v_review_result->>'success')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Payment submission review did not complete' USING ERRCODE='P0001';
  END IF;
  v_result:=jsonb_build_object(
    'ok',true,
    'submission_id',p_submission_id,
    'status',v_review_result->>'status',
    'payment_id',v_review_result->>'payment_id',
    'approved_amount_minor',p_approved_amount_minor,
    'balance_before_minor',v_review_result->'balance_before_minor',
    'balance_after_minor',v_review_result->'balance_after_minor'
  );
  IF v_review_result->>'status'='APPROVED' THEN
    v_result := v_result || jsonb_build_object(
      'allocated_minor',v_review_result->'allocated_minor',
      'unallocated_minor',v_review_result->'unallocated_minor',
      'allocation_count',v_review_result->'allocation_count',
      'allocation_verified',v_review_result->'allocation_verified',
      'postcondition_verified',v_review_result->'postcondition_verified'
    );
  END IF;
  UPDATE public.sarah_ai_action_idempotency SET result=v_result
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id;
  RETURN v_result;
END;
$function$
;

REVOKE ALL ON FUNCTION public.execute_canonical_sync_command_unlocked_internal(uuid,text,jsonb,text,text,uuid)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;