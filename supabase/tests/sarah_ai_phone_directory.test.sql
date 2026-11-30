-- Bounded customer phone directory: current permission is enforced inside PostgreSQL.
SET ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claim.role','authenticated',false);
SELECT pg_catalog.set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000001',false);
SELECT pg_catalog.set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000001',false);
DO $phone_directory$
DECLARE
  v_result jsonb;
  v_rows jsonb;
BEGIN
  v_result := public.sarah_ai_list_customers_with_phone(200, 0);
  v_rows := v_result->'customers';
  IF jsonb_typeof(v_rows) <> 'array'
     OR jsonb_array_length(v_rows) > 200
     OR (v_result->>'total_count')::integer < jsonb_array_length(v_rows)
     OR (v_result->>'returned_count')::integer <> jsonb_array_length(v_rows) THEN
    RAISE EXCEPTION 'Phone directory response is not bounded or has inconsistent counts';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.jsonb_array_elements(v_rows) AS item(value)
    WHERE NULLIF(pg_catalog.btrim(item.value->>'customer_name'), '') IS NULL
       OR NULLIF(pg_catalog.btrim(item.value->>'phone'), '') IS NULL
       OR item.value ? 'customer_id'
       OR item.value ? 'balance'
       OR item.value ? 'notes'
       OR item.value ? 'orders'
  ) THEN
    RAISE EXCEPTION 'Phone directory exposed invalid or out-of-scope fields';
  END IF;
  IF v_result ? 'next_offset' AND v_result->>'next_offset' IS NOT NULL
     AND (v_result->>'next_offset')::integer <= 0 THEN
    RAISE EXCEPTION 'Phone directory returned an invalid continuation offset';
  END IF;
END;
$phone_directory$;
RESET ROLE;

-- AI permission without customer visibility must not reveal the directory.
SET ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claim.role','authenticated',false);
SELECT pg_catalog.set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000008',false);
SELECT pg_catalog.set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000008',false);
DO $phone_directory_denied$
BEGIN
  BEGIN
    PERFORM public.sarah_ai_list_customers_with_phone(200, 0);
    RAISE EXCEPTION 'Customer phone directory was exposed without customers:view';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$phone_directory_denied$;
RESET ROLE;

DO $phone_directory_grants$
BEGIN
  IF NOT has_function_privilege('authenticated','public.sarah_ai_list_customers_with_phone(integer,integer)','EXECUTE')
     OR has_function_privilege('anon','public.sarah_ai_list_customers_with_phone(integer,integer)','EXECUTE')
     OR has_function_privilege('service_role','public.sarah_ai_list_customers_with_phone(integer,integer)','EXECUTE') THEN
    RAISE EXCEPTION 'Phone directory RPC grants are incorrect';
  END IF;
END;
$phone_directory_grants$;
