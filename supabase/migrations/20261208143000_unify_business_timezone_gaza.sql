-- Make Gaza the single authoritative business timezone.
-- This changes future business-date interpretation only; no historical rows or
-- financial timestamps are rewritten.
BEGIN;

DO $gaza_timezone$
DECLARE
  v_function record;
  v_definition text;
  v_old text := 'Asia/Jerusalem';
  v_new text := 'Asia/Gaza';
  v_occurrences integer;
BEGIN
  FOR v_function IN
    SELECT p.oid, p.proname, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'sarah_ai_create_order_with_items'
  LOOP
    v_definition := pg_get_functiondef(v_function.oid);
    v_occurrences := (length(v_definition) - length(replace(v_definition, v_old, ''))) / length(v_old);
    IF v_occurrences <> 1 THEN
      RAISE EXCEPTION 'Expected exactly one Jerusalem timezone reference in %.%(%) but found %',
        'public', v_function.proname, v_function.args, v_occurrences;
    END IF;
    EXECUTE replace(v_definition, v_old, v_new);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'sarah_ai_create_order_with_items'
  ) THEN
    RAISE EXCEPTION 'Sarah order creation functions were not found; refusing incomplete timezone migration';
  END IF;

  UPDATE public.system_settings
  SET value_string = 'Asia/Gaza',
      updated_at = now()
  WHERE key = 'business_timezone';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'business_timezone setting is missing; refusing silent partial migration';
  END IF;
END;
$gaza_timezone$;

COMMIT;
