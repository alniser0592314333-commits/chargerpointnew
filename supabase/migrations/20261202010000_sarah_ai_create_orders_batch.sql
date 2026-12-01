-- One authenticated RPC for creating orders for multiple distinct customers.
-- Each child action uses its own stable request_id and the canonical single-order
-- function, preserving its permission checks, pricing rules, and idempotency.
CREATE OR REPLACE FUNCTION public.sarah_ai_create_orders_batch(p_orders jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $function$
DECLARE
  v_order jsonb;
  v_item jsonb;
  v_device_name text;
  v_manual_price_text text;
  v_result jsonb;
  v_results jsonb := '[]'::jsonb;
  v_customer_codes text[] := ARRAY[]::text[];
  v_request_ids uuid[] := ARRAY[]::uuid[];
  v_customer_code text;
  v_request_id uuid;
  v_state text;
  v_error_code text;
  v_success_count integer := 0;
  v_failed_count integer := 0;
BEGIN
  IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'session_id', '') = '' THEN
    RAISE EXCEPTION 'Authenticated session required' USING ERRCODE = '28000';
  END IF;

  IF p_orders IS NULL OR pg_catalog.jsonb_typeof(p_orders) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Batch must be a JSON array' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.jsonb_array_length(p_orders) < 2
     OR pg_catalog.jsonb_array_length(p_orders) > 10 THEN
    RAISE EXCEPTION 'Batch must contain between two and ten customer orders' USING ERRCODE = '22023';
  END IF;

  -- Validate the entire batch before performing the first write.
  FOR v_order IN SELECT value FROM pg_catalog.jsonb_array_elements(p_orders)
  LOOP
    IF pg_catalog.jsonb_typeof(v_order) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'Every batch entry must be an object' USING ERRCODE = '22023';
    END IF;

    IF pg_catalog.jsonb_typeof(v_order->'request_id') IS DISTINCT FROM 'string'
       OR COALESCE(v_order->>'request_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'Every batch entry requires a valid stable request id' USING ERRCODE = '22023';
    END IF;
    v_request_id := (v_order->>'request_id')::uuid;

    IF pg_catalog.jsonb_typeof(v_order->'customer_code') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'Every batch entry requires a string customer code' USING ERRCODE = '22023';
    END IF;
    IF v_order ? 'name_hint' AND pg_catalog.jsonb_typeof(v_order->'name_hint') NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'Customer name hint must be text or null' USING ERRCODE = '22023';
    END IF;
    IF v_order ? 'notes' AND pg_catalog.jsonb_typeof(v_order->'notes') NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'Order notes must be text or null' USING ERRCODE = '22023';
    END IF;

    v_customer_code := pg_catalog.upper(pg_catalog.btrim(COALESCE(v_order->>'customer_code', '')));
    IF v_customer_code !~ '^[A-F0-9]{4}$' THEN
      RAISE EXCEPTION 'Every batch entry requires an exact customer code' USING ERRCODE = '22023';
    END IF;

    IF v_customer_code = ANY(v_customer_codes) THEN
      RAISE EXCEPTION 'A customer may appear only once in a batch' USING ERRCODE = '22023';
    END IF;
    IF v_request_id = ANY(v_request_ids) THEN
      RAISE EXCEPTION 'Every batch entry requires a unique request id' USING ERRCODE = '22023';
    END IF;

    IF pg_catalog.jsonb_typeof(v_order->'items') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Each order items field must be a JSON array' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.jsonb_array_length(v_order->'items') < 1
       OR pg_catalog.jsonb_array_length(v_order->'items') > 10 THEN
      RAISE EXCEPTION 'Each order must contain between one and ten items' USING ERRCODE = '22023';
    END IF;

    -- Validate nested items here too; the authenticated RPC must reject
    -- malformed JSON rather than allowing a missing device to default to Xiaomi.
    FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_order->'items')
    LOOP
      IF pg_catalog.jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'Every order item must be an object' USING ERRCODE = '22023';
      END IF;

      IF pg_catalog.jsonb_typeof(v_item->'device_name') IS DISTINCT FROM 'string'
         AND pg_catalog.jsonb_typeof(v_item->'deviceName') IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'Every order item requires a device name' USING ERRCODE = '22023';
      END IF;
      v_device_name := COALESCE(v_item->>'device_name', v_item->>'deviceName');
      IF pg_catalog.btrim(COALESCE(v_device_name, '')) = ''
         OR pg_catalog.char_length(v_device_name) > 64
         OR v_device_name ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'Order item device name is invalid' USING ERRCODE = '22023';
      END IF;

      IF (v_item ? 'has_charger' AND pg_catalog.jsonb_typeof(v_item->'has_charger') NOT IN ('boolean', 'null'))
         OR (v_item ? 'hasCharger' AND pg_catalog.jsonb_typeof(v_item->'hasCharger') NOT IN ('boolean', 'null')) THEN
        RAISE EXCEPTION 'Order item charger selection must be boolean' USING ERRCODE = '22023';
      END IF;

      IF v_item ? 'manual_price_minor' OR v_item ? 'manualPriceMinor' THEN
        v_manual_price_text := COALESCE(v_item->>'manual_price_minor', v_item->>'manualPriceMinor');
        IF v_manual_price_text IS NULL
           OR v_manual_price_text !~ '^[0-9]{1,12}$'
           OR v_manual_price_text::numeric <= 0 THEN
          RAISE EXCEPTION 'Manual price must be a positive integer amount' USING ERRCODE = '22023';
        END IF;
      END IF;

    v_request_ids := pg_catalog.array_append(v_request_ids, v_request_id);
  END LOOP;

  -- The canonical function rechecks the live session, effective permissions,
  -- customer lookup proof, device catalog, pricing, day state, debt limit and
  -- per-action idempotency. All calls share this one database transaction.
  FOR v_order IN SELECT value FROM pg_catalog.jsonb_array_elements(p_orders)
  LOOP
    BEGIN
      v_result := public.sarah_ai_create_order_with_items(
        (v_order->>'request_id')::uuid,
        pg_catalog.upper(pg_catalog.btrim(v_order->>'customer_code')),
        NULLIF(pg_catalog.btrim(v_order->>'name_hint'), ''),
        v_order->'items',
        NULLIF(v_order->>'notes', '')
      );

      IF COALESCE((v_result->>'ok')::boolean, false) IS TRUE THEN
        v_success_count := v_success_count + 1;
      ELSE
        v_failed_count := v_failed_count + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
      v_error_code := CASE
        WHEN v_state = '42501' THEN 'PERMISSION_DENIED'
        WHEN v_state = '28000' THEN 'SESSION_EXPIRED'
        WHEN v_state = '22023' THEN 'INVALID_OPERATION_INPUT'
        WHEN v_state = 'P0002' THEN 'TARGET_NOT_FOUND'
        WHEN v_state = 'P0409' THEN 'IDEMPOTENCY_CONFLICT'
        ELSE 'DATABASE_OPERATION_FAILED'
      END;
      v_result := pg_catalog.jsonb_build_object('ok', false, 'error', v_error_code);
      v_failed_count := v_failed_count + 1;
    END;

    v_results := v_results || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'customer_code', pg_catalog.upper(pg_catalog.btrim(v_order->>'customer_code')),
        'result', COALESCE(v_result, pg_catalog.jsonb_build_object('ok', false, 'error', 'EMPTY_RESULT'))
      )
    );
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'batch_count', pg_catalog.jsonb_array_length(p_orders),
    'succeeded_count', v_success_count,
    'failed_count', v_failed_count,
    'results', v_results
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_create_orders_batch(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sarah_ai_create_orders_batch(jsonb) FROM anon;
GRANT EXECUTE ON FUNCTION public.sarah_ai_create_orders_batch(jsonb) TO authenticated;

           OR v_manual_price_text::numeric <= 0 THEN
          RAISE EXCEPTION 'Manual price must be a positive integer amount' USING ERRCODE = '22023';
        END IF;
      END IF;
    END LOOP;

    v_customer_codes := pg_catalog.array_append(v_customer_codes, v_customer_code);
    v_request_ids := pg_catalog.array_append(v_request_ids, v_request_id);
  END LOOP;

  -- The canonical function rechecks the live session, effective permissions,
  -- customer lookup proof, device catalog, pricing, day state, debt limit and
  -- per-action idempotency. All calls share this one database transaction.
  FOR v_order IN SELECT value FROM pg_catalog.jsonb_array_elements(p_orders)
  LOOP
    BEGIN
      v_result := public.sarah_ai_create_order_with_items(
        (v_order->>'request_id')::uuid,
        pg_catalog.upper(pg_catalog.btrim(v_order->>'customer_code')),
        NULLIF(pg_catalog.btrim(v_order->>'name_hint'), ''),
        v_order->'items',
        NULLIF(v_order->>'notes', '')
      );

      IF COALESCE((v_result->>'ok')::boolean, false) IS TRUE THEN
        v_success_count := v_success_count + 1;
      ELSE
        v_failed_count := v_failed_count + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
      v_error_code := CASE
        WHEN v_state = '42501' THEN 'PERMISSION_DENIED'
        WHEN v_state = '28000' THEN 'SESSION_EXPIRED'
        WHEN v_state = '22023' THEN 'INVALID_OPERATION_INPUT'
        WHEN v_state = 'P0002' THEN 'TARGET_NOT_FOUND'
        WHEN v_state = 'P0409' THEN 'IDEMPOTENCY_CONFLICT'
        ELSE 'DATABASE_OPERATION_FAILED'
      END;
      v_result := pg_catalog.jsonb_build_object('ok', false, 'error', v_error_code);
      v_failed_count := v_failed_count + 1;
    END;

    v_results := v_results || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'customer_code', pg_catalog.upper(pg_catalog.btrim(v_order->>'customer_code')),
        'result', COALESCE(v_result, pg_catalog.jsonb_build_object('ok', false, 'error', 'EMPTY_RESULT'))
      )
    );
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'batch_count', pg_catalog.jsonb_array_length(p_orders),
    'succeeded_count', v_success_count,
    'failed_count', v_failed_count,
    'results', v_results
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_create_orders_batch(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sarah_ai_create_orders_batch(jsonb) FROM anon;
GRANT EXECUTE ON FUNCTION public.sarah_ai_create_orders_batch(jsonb) TO authenticated;


-- Batch additions to already-existing orders. Each child uses the canonical
-- single-item function and its stable request ID; all operations share one
-- transaction and return per-item outcomes.
CREATE OR REPLACE FUNCTION public.sarah_ai_add_order_items_batch(p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO ''
AS $function$
DECLARE
  v_item jsonb;
  v_result jsonb;
  v_results jsonb := '[]'::jsonb;
  v_request_ids uuid[] := ARRAY[]::uuid[];
  v_request_id uuid;
  v_customer_code text;
  v_order_id uuid;
  v_device_type_id uuid;
  v_state text;
  v_error_code text;
  v_success_count integer := 0;
  v_failed_count integer := 0;
  v_index integer := 0;
  v_has_charger boolean;
  v_manual_price_text text;
BEGIN
  IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'session_id', '') = '' THEN
    RAISE EXCEPTION 'Authenticated session required' USING ERRCODE = '28000';
  END IF;

  IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Batch must be a JSON array' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.jsonb_array_length(p_items) < 2
     OR pg_catalog.jsonb_array_length(p_items) > 20 THEN
    RAISE EXCEPTION 'Batch must contain between two and twenty item additions' USING ERRCODE = '22023';
  END IF;

  -- Validate all targets and payloads before the first mutation.
  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_items)
  LOOP
    IF pg_catalog.jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'Every item addition must be an object' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.jsonb_typeof(v_item->'request_id') IS DISTINCT FROM 'string'
       OR COALESCE(v_item->>'request_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'Every item addition requires a stable request id' USING ERRCODE = '22023';
    END IF;
    v_request_id := (v_item->>'request_id')::uuid;
    IF v_request_id = ANY(v_request_ids) THEN
      RAISE EXCEPTION 'Every item addition requires a unique request id' USING ERRCODE = '22023';
    END IF;

    IF pg_catalog.jsonb_typeof(v_item->'customer_code') IS DISTINCT FROM 'string'
       OR COALESCE(v_item->>'customer_code', '') !~* '^[A-F0-9]{4}$' THEN
      RAISE EXCEPTION 'Every item addition requires an exact customer code' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.jsonb_typeof(v_item->'order_id') IS DISTINCT FROM 'string'
       OR COALESCE(v_item->>'order_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'Every item addition requires an exact order id' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.jsonb_typeof(v_item->'device_type_id') IS DISTINCT FROM 'string'
       OR COALESCE(v_item->>'device_type_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'Every item addition requires an exact catalog device id' USING ERRCODE = '22023';
    END IF;
    IF v_item ? 'name_hint' AND pg_catalog.jsonb_typeof(v_item->'name_hint') NOT IN ('string', 'null') THEN
      RAISE EXCEPTION 'Customer name hint must be text or null' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.jsonb_typeof(v_item->'has_charger') IS DISTINCT FROM 'boolean' THEN
      RAISE EXCEPTION 'Charger selection must be boolean' USING ERRCODE = '22023';
    END IF;
    IF v_item ? 'manual_price_minor'
       AND pg_catalog.jsonb_typeof(v_item->'manual_price_minor') IS DISTINCT FROM 'null' THEN
      v_manual_price_text := v_item->>'manual_price_minor';
      IF v_manual_price_text IS NULL OR v_manual_price_text !~ '^[0-9]{1,12}$'
         OR v_manual_price_text::numeric <= 0 THEN
        RAISE EXCEPTION 'Manual price must be a positive integer amount' USING ERRCODE = '22023';
      END IF;
    END IF;

    v_request_ids := pg_catalog.array_append(v_request_ids, v_request_id);
  END LOOP;

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_items)
  LOOP
    v_index := v_index + 1;
    v_customer_code := pg_catalog.upper(pg_catalog.btrim(v_item->>'customer_code'));
    v_order_id := (v_item->>'order_id')::uuid;
    v_device_type_id := (v_item->>'device_type_id')::uuid;
    v_request_id := (v_item->>'request_id')::uuid;
    v_has_charger := (v_item->>'has_charger')::boolean;
    v_manual_price_text := v_item->>'manual_price_minor';

    BEGIN
      v_result := public.sarah_ai_add_item_to_existing_order(
        v_request_id,
        v_customer_code,
        NULLIF(pg_catalog.btrim(v_item->>'name_hint'), ''),
        v_order_id,
        v_device_type_id,
        v_has_charger,
        CASE WHEN v_manual_price_text IS NULL THEN NULL ELSE v_manual_price_text::bigint END
      );

      IF COALESCE((v_result->>'ok')::boolean, false) IS TRUE THEN
        v_success_count := v_success_count + 1;
      ELSE
        v_failed_count := v_failed_count + 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
      v_error_code := CASE
        WHEN v_state = '42501' THEN 'PERMISSION_DENIED'
        WHEN v_state = '28000' THEN 'SESSION_EXPIRED'
        WHEN v_state = '22023' OR v_state = 'P2201' THEN 'INVALID_OPERATION_INPUT'
        WHEN v_state = 'P0002' THEN 'TARGET_NOT_FOUND'
        WHEN v_state = 'P0409' THEN 'IDEMPOTENCY_CONFLICT'
        ELSE 'DATABASE_OPERATION_FAILED'
      END;
      v_result := pg_catalog.jsonb_build_object('ok', false, 'error', v_error_code);
      v_failed_count := v_failed_count + 1;
    END;

    v_results := v_results || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'item_index', v_index,
        'customer_code', v_customer_code,
        'order_id', v_order_id,
        'result', COALESCE(v_result, pg_catalog.jsonb_build_object('ok', false, 'error', 'EMPTY_RESULT'))
      )
    );
  END LOOP;

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'batch_count', pg_catalog.jsonb_array_length(p_items),
    'succeeded_count', v_success_count,
    'failed_count', v_failed_count,
    'results', v_results
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_add_order_items_batch(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sarah_ai_add_order_items_batch(jsonb) FROM anon;
GRANT EXECUTE ON FUNCTION public.sarah_ai_add_order_items_batch(jsonb) TO authenticated;
