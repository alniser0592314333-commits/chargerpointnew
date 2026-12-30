BEGIN;

-- Correct the business-day fallback timezone in the already-installed
-- Sarah order RPC without rewriting an applied historical migration.
DO $timezone_fix$
DECLARE
  v_definition text;
  v_signature regprocedure := 'public.sarah_ai_create_order_with_items(uuid,text,text,jsonb,text)'::regprocedure;
BEGIN
  v_definition := pg_catalog.pg_get_functiondef(v_signature);

  IF position('Asia/Jerusalem' in v_definition) > 0 THEN
    v_definition := replace(v_definition, 'Asia/Jerusalem', 'Asia/Gaza');
    EXECUTE v_definition;
  END IF;

  v_definition := pg_catalog.pg_get_functiondef(v_signature);
  IF position('Asia/Gaza' in v_definition) = 0
     OR position('Asia/Jerusalem' in v_definition) > 0 THEN
    RAISE EXCEPTION 'Sarah order RPC timezone is not aligned with Asia/Gaza';
  END IF;
END;
$timezone_fix$;

COMMIT;
