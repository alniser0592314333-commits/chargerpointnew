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
