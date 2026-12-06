BEGIN;

-- Extend the existing recursive canonical change-log redactor. The original
-- helper already strips credentials recursively; add the legacy/local-only
-- BIN aliases so they cannot be stored in nested payloads either.
CREATE OR REPLACE FUNCTION public._cp_redact_sensitive_change_payload(p_value jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF p_value IS NULL THEN
    RETURN NULL;
  ELSIF pg_catalog.jsonb_typeof(p_value)='object' THEN
    SELECT COALESCE(
      pg_catalog.jsonb_object_agg(
        entry.key,
        public._cp_redact_sensitive_change_payload(entry.value)
      ),
      '{}'::jsonb
    )
    INTO v_result
    FROM pg_catalog.jsonb_each(p_value) AS entry(key,value)
    WHERE pg_catalog.lower(entry.key) NOT IN (
      'bin','adminbin','admin_bin','deferbinverification','offlinependingapproval',
      'password','currentpassword','newpassword','passwordhash','password_hash',
      'secret','secretkey','secret_key','apikey','api_key','accesstoken','access_token',
      'refreshtoken','refresh_token','authorization'
    );
    RETURN v_result;
  ELSIF pg_catalog.jsonb_typeof(p_value)='array' THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(public._cp_redact_sensitive_change_payload(item.value)),
      '[]'::jsonb
    )
    INTO v_result
    FROM pg_catalog.jsonb_array_elements(p_value) AS item(value);
    RETURN v_result;
  END IF;
  RETURN p_value;
END;
$function$;

COMMENT ON FUNCTION public._cp_redact_sensitive_change_payload(jsonb) IS
  'Recursively removes credentials and authorization-only markers before canonical change-log persistence.';

-- Remove the temporary top-level trigger migration; canonical writes already
-- pass through record_canonical_change and this recursive helper.
DROP TRIGGER IF EXISTS trg_redact_sensitive_change_log_payload ON public.change_log;
DROP FUNCTION IF EXISTS public.redact_sensitive_change_log_payload();

-- Scrub historical payloads recursively. No customer, payment, order, or ledger
-- tables are modified by this statement.
UPDATE public.change_log
SET payload = public._cp_redact_sensitive_change_payload(payload)
WHERE payload IS DISTINCT FROM public._cp_redact_sensitive_change_payload(payload);

COMMIT;
