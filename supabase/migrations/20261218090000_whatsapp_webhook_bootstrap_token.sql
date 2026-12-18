-- Allow Meta webhook verification before the rest of the WhatsApp Cloud API credentials exist.
-- The verification token remains inside Vault; this RPC is callable only by service_role.

CREATE OR REPLACE FUNCTION public.whatsapp_recovery_save_webhook_verify_token(
  p_token text,
  p_actor_auth_user_id uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_secret_id uuid;
  v_config jsonb;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  IF p_actor_auth_user_id IS NULL OR p_token IS NULL
     OR pg_catalog.length(p_token) < 8 OR pg_catalog.length(p_token) > 256
     OR p_token ~ '[[:space:]]' THEN
    RAISE EXCEPTION 'Invalid WhatsApp webhook token' USING ERRCODE = '22023';
  END IF;

  SELECT c.secret_id INTO v_secret_id
  FROM public.whatsapp_recovery_configuration c
  WHERE c.singleton IS TRUE
  FOR UPDATE;

  IF v_secret_id IS NULL THEN
    v_config := pg_catalog.jsonb_build_object('webhookVerifyToken', p_token);
    v_secret_id := vault.create_secret(
      v_config::text,
      'chargerpoint-whatsapp-recovery',
      'WhatsApp Cloud API credentials. Server-side use only.'
    );
    INSERT INTO public.whatsapp_recovery_configuration(singleton, secret_id, updated_by_auth_user_id, updated_at)
    VALUES (true, v_secret_id, p_actor_auth_user_id, now())
    ON CONFLICT (singleton) DO UPDATE
      SET secret_id = EXCLUDED.secret_id,
          updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
          updated_at = now();
  ELSE
    SELECT ds.decrypted_secret::jsonb INTO v_config
    FROM vault.decrypted_secrets ds
    WHERE ds.id = v_secret_id;
    v_config := COALESCE(v_config, '{}'::jsonb) || pg_catalog.jsonb_build_object('webhookVerifyToken', p_token);
    PERFORM vault.update_secret(
      v_secret_id,
      v_config::text,
      'chargerpoint-whatsapp-recovery',
      'WhatsApp Cloud API credentials. Server-side use only.'
    );
    UPDATE public.whatsapp_recovery_configuration
    SET updated_by_auth_user_id = p_actor_auth_user_id, updated_at = now()
    WHERE singleton IS TRUE;
  END IF;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.whatsapp_recovery_save_webhook_verify_token(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_recovery_save_webhook_verify_token(text, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.whatsapp_recovery_get_status()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_config jsonb;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;

  SELECT ds.decrypted_secret::jsonb INTO v_config
  FROM public.whatsapp_recovery_configuration c
  JOIN vault.decrypted_secrets ds ON ds.id = c.secret_id
  WHERE c.singleton IS TRUE;

  IF v_config IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'configured', false,
      'has_access_token', false,
      'has_webhook_verify_token', false,
      'has_app_secret', false
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'configured',
      COALESCE(v_config->>'accessToken', '') <> ''
      AND COALESCE(v_config->>'phoneNumberId', '') <> ''
      AND COALESCE(v_config->>'graphApiVersion', '') <> ''
      AND COALESCE(v_config->>'templateName', '') <> ''
      AND COALESCE(v_config->>'templateLanguage', '') <> ''
      AND COALESCE(v_config->>'webhookVerifyToken', '') <> ''
      AND COALESCE(v_config->>'appSecret', '') <> '',
    'updated_at', (SELECT c.updated_at FROM public.whatsapp_recovery_configuration c WHERE c.singleton IS TRUE),
    'phone_number_id', v_config->>'phoneNumberId',
    'graph_api_version', v_config->>'graphApiVersion',
    'template_name', v_config->>'templateName',
    'template_language', v_config->>'templateLanguage',
    'has_access_token', COALESCE(v_config->>'accessToken', '') <> '',
    'has_webhook_verify_token', COALESCE(v_config->>'webhookVerifyToken', '') <> '',
    'has_app_secret', COALESCE(v_config->>'appSecret', '') <> ''
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.whatsapp_recovery_get_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_recovery_get_status() TO service_role;
