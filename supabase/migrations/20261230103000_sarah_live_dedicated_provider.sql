-- Dedicated Sarah Live real-time API credential. Kept separate from Sarah's existing LLM/STT/TTS credentials.
BEGIN;

CREATE TABLE IF NOT EXISTS public.sarah_live_provider_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton IS TRUE),
  provider_id text NOT NULL DEFAULT 'gemini_live' CHECK (provider_id = 'gemini_live'),
  model_id text NOT NULL DEFAULT 'gemini-live-1' CHECK (model_id = 'gemini-live-1'),
  secret_id uuid,
  enabled boolean NOT NULL DEFAULT false,
  last_tested_at timestamptz,
  last_test_status text CHECK (last_test_status IN ('connected','failed')),
  updated_by_auth_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.sarah_live_provider_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sarah_live_provider_config FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sarah_live_provider_config FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sarah_live_read_provider_config()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_actor uuid; v_result jsonb;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  SELECT pg_catalog.jsonb_build_object(
    'provider_id', c.provider_id, 'model_id', c.model_id,
    'enabled', c.enabled, 'has_api_key', c.secret_id IS NOT NULL,
    'last_tested_at', c.last_tested_at, 'last_test_status', c.last_test_status,
    'updated_at', c.updated_at
  ) INTO v_result
  FROM public.sarah_live_provider_config c WHERE c.singleton IS TRUE;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_live_save_provider_config(p_api_key text, p_model_id text DEFAULT 'gemini-live-1')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_secret_id uuid;
  v_key text := NULLIF(pg_catalog.btrim(p_api_key), '');
  v_existing public.sarah_live_provider_config%ROWTYPE;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  IF p_model_id IS DISTINCT FROM 'gemini-live-1' THEN
    RAISE EXCEPTION 'Unsupported Sarah Live model' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_existing FROM public.sarah_live_provider_config
  WHERE singleton IS TRUE FOR UPDATE;
  v_secret_id := v_existing.secret_id;
  IF v_key IS NOT NULL THEN
    IF pg_catalog.length(v_key) < 20 OR pg_catalog.length(v_key) > 512 THEN
      RAISE EXCEPTION 'Invalid Sarah Live API key length' USING ERRCODE = '22023';
    END IF;
    IF v_secret_id IS NULL THEN
      v_secret_id := vault.create_secret(v_key, 'sarah-live-gemini-api-key', 'Dedicated Sarah Live API key. Server-side only.');
    ELSE
      PERFORM vault.update_secret(v_secret_id, v_key, 'sarah-live-gemini-api-key', 'Dedicated Sarah Live API key. Server-side only.');
    END IF;
  END IF;
  IF v_secret_id IS NULL THEN
    RAISE EXCEPTION 'Sarah Live API key is required' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.sarah_live_provider_config(
    singleton, provider_id, model_id, secret_id, enabled, last_tested_at,
    last_test_status, updated_by_auth_user_id, created_at, updated_at
  ) VALUES (true, 'gemini_live', p_model_id, v_secret_id, false, NULL, NULL, v_actor, now(), now())
  ON CONFLICT (singleton) DO UPDATE SET
    provider_id = EXCLUDED.provider_id, model_id = EXCLUDED.model_id,
    secret_id = EXCLUDED.secret_id, enabled = false, last_tested_at = NULL,
    last_test_status = NULL, updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
    updated_at = now();
  RETURN pg_catalog.jsonb_build_object('saved', true, 'provider_id', 'gemini_live', 'model_id', p_model_id, 'has_api_key', true, 'enabled', false);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_live_get_provider_secret()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_result jsonb; v_secret text;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  SELECT ds.decrypted_secret INTO v_secret
  FROM public.sarah_live_provider_config c
  JOIN vault.decrypted_secrets ds ON ds.id = c.secret_id
  WHERE c.singleton IS TRUE;
  SELECT pg_catalog.jsonb_build_object(
    'provider_id', c.provider_id, 'model_id', c.model_id,
    'enabled', c.enabled, 'api_key', v_secret
  ) INTO v_result
  FROM public.sarah_live_provider_config c WHERE c.singleton IS TRUE;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_live_set_provider_state(p_enabled boolean, p_test_status text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_actor uuid; v_updated integer;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  IF p_test_status IS NOT NULL AND p_test_status NOT IN ('connected','failed') THEN
    RAISE EXCEPTION 'Invalid test status' USING ERRCODE = '22023';
  END IF;
  UPDATE public.sarah_live_provider_config
  SET enabled = CASE WHEN p_test_status = 'failed' THEN false ELSE p_enabled END,
      last_tested_at = CASE WHEN p_test_status IS NULL THEN last_tested_at ELSE now() END,
      last_test_status = COALESCE(p_test_status, last_test_status),
      updated_by_auth_user_id = v_actor, updated_at = now()
  WHERE singleton IS TRUE AND (p_enabled IS NOT TRUE OR last_test_status = 'connected' OR p_test_status = 'connected');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN RAISE EXCEPTION 'Sarah Live must pass its connection test before enabling' USING ERRCODE = '22023'; END IF;
  RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_live_delete_provider_config()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $function$
DECLARE v_actor uuid; v_secret_id uuid;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  SELECT secret_id INTO v_secret_id FROM public.sarah_live_provider_config WHERE singleton IS TRUE FOR UPDATE;
  IF v_secret_id IS NOT NULL THEN DELETE FROM vault.secrets WHERE id = v_secret_id; END IF;
  DELETE FROM public.sarah_live_provider_config WHERE singleton IS TRUE;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_live_read_provider_config() FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_live_save_provider_config(text,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_live_get_provider_secret() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sarah_live_set_provider_state(boolean,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_live_delete_provider_config() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_live_read_provider_config() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_live_save_provider_config(text,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_live_get_provider_secret() TO service_role;
GRANT EXECUTE ON FUNCTION public.sarah_live_set_provider_state(boolean,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_live_delete_provider_config() TO authenticated;

COMMIT;
