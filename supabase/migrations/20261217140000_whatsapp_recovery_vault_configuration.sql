-- Store WhatsApp Cloud API credentials in Supabase Vault, never in browser-readable rows.
BEGIN;

CREATE TABLE IF NOT EXISTS public.whatsapp_recovery_configuration (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton IS TRUE),
  secret_id uuid NOT NULL,
  updated_by_auth_user_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.whatsapp_recovery_configuration ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_recovery_configuration FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.whatsapp_recovery_configuration FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.whatsapp_recovery_save_config(
  p_config jsonb,
  p_actor_auth_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_secret_id uuid;
  v_secret text;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  IF p_actor_auth_user_id IS NULL OR p_config IS NULL OR pg_catalog.jsonb_typeof(p_config) <> 'object'
     OR COALESCE(p_config->>'accessToken','') = ''
     OR COALESCE(p_config->>'phoneNumberId','') = ''
     OR COALESCE(p_config->>'graphApiVersion','') !~ '^v[0-9]+\.[0-9]+$'
     OR COALESCE(p_config->>'templateName','') !~ '^[a-z0-9_]{1,128}$'
     OR COALESCE(p_config->>'templateLanguage','') !~ '^[a-z]{2}(_[A-Z]{2})?$'
     OR COALESCE(p_config->>'webhookVerifyToken','') = ''
     OR COALESCE(p_config->>'appSecret','') = '' THEN
    RAISE EXCEPTION 'Invalid WhatsApp configuration' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.length(p_config->>'accessToken') > 4096
     OR pg_catalog.length(p_config->>'phoneNumberId') > 64
     OR pg_catalog.length(p_config->>'webhookVerifyToken') > 256
     OR pg_catalog.length(p_config->>'appSecret') > 512 THEN
    RAISE EXCEPTION 'WhatsApp configuration value too long' USING ERRCODE = '22023';
  END IF;

  v_secret := p_config::text;
  SELECT secret_id INTO v_secret_id
  FROM public.whatsapp_recovery_configuration
  WHERE singleton IS TRUE
  FOR UPDATE;

  IF v_secret_id IS NULL THEN
    v_secret_id := vault.create_secret(v_secret, 'chargerpoint-whatsapp-recovery', 'WhatsApp Cloud API credentials. Server-side use only.');
  ELSE
    PERFORM vault.update_secret(v_secret_id, v_secret, 'chargerpoint-whatsapp-recovery', 'WhatsApp Cloud API credentials. Server-side use only.');
  END IF;

  INSERT INTO public.whatsapp_recovery_configuration(singleton, secret_id, updated_by_auth_user_id, updated_at)
  VALUES (true, v_secret_id, p_actor_auth_user_id, now())
  ON CONFLICT (singleton) DO UPDATE
    SET secret_id = EXCLUDED.secret_id,
        updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
        updated_at = now();
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.whatsapp_recovery_get_config()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  SELECT ds.decrypted_secret::jsonb INTO v_result
  FROM public.whatsapp_recovery_configuration c
  JOIN vault.decrypted_secrets ds ON ds.id = c.secret_id
  WHERE c.singleton IS TRUE;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.whatsapp_recovery_get_status()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  SELECT pg_catalog.jsonb_build_object(
    'configured', true,
    'updated_at', c.updated_at,
    'phone_number_id', ds.decrypted_secret::jsonb->>'phoneNumberId',
    'graph_api_version', ds.decrypted_secret::jsonb->>'graphApiVersion',
    'template_name', ds.decrypted_secret::jsonb->>'templateName',
    'template_language', ds.decrypted_secret::jsonb->>'templateLanguage'
  ) INTO v_result
  FROM public.whatsapp_recovery_configuration c
  JOIN vault.decrypted_secrets ds ON ds.id = c.secret_id
  WHERE c.singleton IS TRUE;
  RETURN COALESCE(v_result, pg_catalog.jsonb_build_object('configured', false));
END;
$function$;

REVOKE ALL ON FUNCTION public.whatsapp_recovery_save_config(jsonb,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.whatsapp_recovery_get_config() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.whatsapp_recovery_get_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_recovery_save_config(jsonb,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.whatsapp_recovery_get_config() TO service_role;
GRANT EXECUTE ON FUNCTION public.whatsapp_recovery_get_status() TO service_role;

COMMIT;
