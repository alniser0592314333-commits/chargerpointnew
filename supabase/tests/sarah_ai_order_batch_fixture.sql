DO $roles$
BEGIN
  CREATE ROLE anon NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$roles$;
DO $roles$
BEGIN
  CREATE ROLE authenticated NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$roles$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
AS $function$
  SELECT NULLIF(pg_catalog.current_setting('request.jwt.claim.sub', true), '')::uuid
$function$;

CREATE OR REPLACE FUNCTION auth.jwt()
RETURNS jsonb
LANGUAGE sql
STABLE
AS $function$
  SELECT COALESCE(
    NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb,
    '{}'::jsonb
  )
$function$;

GRANT USAGE ON SCHEMA auth TO anon, authenticated;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION auth.jwt() TO anon, authenticated;

-- Isolated canonical-function stubs let the batch wrappers be exercised without
-- creating business data or touching any production tables.
CREATE OR REPLACE FUNCTION public.sarah_ai_create_order_with_items(
  p_request_id uuid,
  p_customer_code text,
  p_name_hint text,
  p_items jsonb,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF p_customer_code = 'B002' THEN
    RAISE EXCEPTION 'fixture target not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'order_id', p_request_id,
    'customer_code', p_customer_code,
    'item_count', pg_catalog.jsonb_array_length(p_items)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_add_item_to_existing_order(
  p_request_id uuid,
  p_customer_code text,
  p_name_hint text,
  p_order_id uuid,
  p_device_type_id uuid,
  p_has_charger boolean,
  p_manual_price_minor bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF p_order_id = '00000000-0000-4000-8000-000000000002'::uuid THEN
    RAISE EXCEPTION 'fixture target not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'order_id', p_order_id,
    'order_item_id', p_request_id
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_create_order_with_items(uuid,text,text,jsonb,text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.sarah_ai_add_item_to_existing_order(uuid,text,text,uuid,uuid,boolean,bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sarah_ai_create_order_with_items(uuid,text,text,jsonb,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_add_item_to_existing_order(uuid,text,text,uuid,uuid,boolean,bigint) TO authenticated;
