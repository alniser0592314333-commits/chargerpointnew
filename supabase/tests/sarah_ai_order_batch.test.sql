DO $security$
DECLARE
  v_create regprocedure := pg_catalog.to_regprocedure('public.sarah_ai_create_orders_batch(jsonb)');
  v_add regprocedure := pg_catalog.to_regprocedure('public.sarah_ai_add_order_items_batch(jsonb)');
  v_create_definer boolean;
  v_add_definer boolean;
BEGIN
  IF v_create IS NULL OR v_add IS NULL THEN
    RAISE EXCEPTION 'Expected both Sarah batch RPCs to exist';
  END IF;

  SELECT prosecdef INTO v_create_definer FROM pg_catalog.pg_proc WHERE oid = v_create;
  SELECT prosecdef INTO v_add_definer FROM pg_catalog.pg_proc WHERE oid = v_add;
  IF v_create_definer IS TRUE OR v_add_definer IS TRUE THEN
    RAISE EXCEPTION 'Batch wrappers must remain SECURITY INVOKER';
  END IF;

  IF NOT pg_catalog.has_function_privilege('authenticated', v_create, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('authenticated', v_add, 'EXECUTE') THEN
    RAISE EXCEPTION 'Authenticated role must be able to execute both batch RPCs';
  END IF;
  IF pg_catalog.has_function_privilege('anon', v_create, 'EXECUTE')
     OR pg_catalog.has_function_privilege('anon', v_add, 'EXECUTE') THEN
    RAISE EXCEPTION 'Anonymous and PUBLIC execution must be revoked';
  END IF;

  BEGIN
    PERFORM public.sarah_ai_create_orders_batch('[]'::jsonb);
    RAISE EXCEPTION 'Unauthenticated order batch unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '28000' THEN
    NULL;
  END;

  BEGIN
    PERFORM public.sarah_ai_add_order_items_batch('[]'::jsonb);
    RAISE EXCEPTION 'Unauthenticated existing-order batch unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '28000' THEN
    NULL;
  END;
END;
$security$;

BEGIN;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '10000000-0000-4000-8000-000000000001';
SET LOCAL request.jwt.claims = '{"session_id":"20000000-0000-4000-8000-000000000001"}';

DO $behavior$
DECLARE
  v_create_result jsonb;
  v_add_result jsonb;
BEGIN
  v_create_result := public.sarah_ai_create_orders_batch(
    '[
      {
        "request_id":"30000000-0000-4000-8000-000000000001",
        "customer_code":"A001",
        "items":[{"device_name":"هاتف شاومي","has_charger":false}]
      },
      {
        "request_id":"30000000-0000-4000-8000-000000000002",
        "customer_code":"B002",
        "items":[{"device_name":"كشاف","has_charger":false}]
      }
    ]'::jsonb
  );
  IF (v_create_result->>'succeeded_count')::integer <> 1
     OR (v_create_result->>'failed_count')::integer <> 1
     OR v_create_result->'results'->1->'result'->>'error' <> 'TARGET_NOT_FOUND' THEN
    RAISE EXCEPTION 'Order batch did not preserve per-customer partial results: %', v_create_result;
  END IF;

  v_add_result := public.sarah_ai_add_order_items_batch(
    '[
      {
        "request_id":"40000000-0000-4000-8000-000000000001",
        "customer_code":"A001",
        "order_id":"00000000-0000-4000-8000-000000000001",
        "device_type_id":"50000000-0000-4000-8000-000000000001",
        "has_charger":false,
        "manual_price_minor":null
      },
      {
        "request_id":"40000000-0000-4000-8000-000000000002",
        "customer_code":"A001",
        "order_id":"00000000-0000-4000-8000-000000000002",
        "device_type_id":"50000000-0000-4000-8000-000000000001",
        "has_charger":false,
        "manual_price_minor":null
      }
    ]'::jsonb
  );
  IF (v_add_result->>'succeeded_count')::integer <> 1
     OR (v_add_result->>'failed_count')::integer <> 1
     OR v_add_result->'results'->1->'result'->>'error' <> 'TARGET_NOT_FOUND' THEN
    RAISE EXCEPTION 'Existing-order item batch did not preserve per-item partial results: %', v_add_result;
  END IF;

  BEGIN
    PERFORM public.sarah_ai_create_orders_batch(
      '[
        {"request_id":"60000000-0000-4000-8000-000000000001","customer_code":"A001","items":[{"device_name":"هاتف شاومي"}]},
        {"request_id":"60000000-0000-4000-8000-000000000002","customer_code":"A001","items":[{"device_name":"كشاف"}]}
      ]'::jsonb
    );
    RAISE EXCEPTION 'Duplicate-customer batch unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    NULL;
  END;
END;
$behavior$;
ROLLBACK;
