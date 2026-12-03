-- Multi-provider credential registry for Sarah AI.
-- Secrets remain in Supabase Vault; only service-role RPCs can retrieve them.
-- This registry is intentionally separate from the legacy Gemini runtime config
-- until each provider adapter is integrated and explicitly enabled for a route.

BEGIN;

CREATE TABLE IF NOT EXISTS public.sarah_ai_provider_credentials (
  provider_id text NOT NULL CHECK (provider_id IN ('gemini','groq','deepgram','elevenlabs','openai','cloudflare')),
  service_type text NOT NULL CHECK (service_type IN ('llm','stt','tts')),
  model_id text NOT NULL CHECK (length(model_id) BETWEEN 1 AND 128),
  priority integer NOT NULL DEFAULT 100 CHECK (priority BETWEEN 1 AND 1000),
  generation_config jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(generation_config) = 'object'),
  extra_config jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(extra_config) = 'object'),
  secret_id uuid,
  enabled boolean NOT NULL DEFAULT false,
  last_tested_at timestamptz,
  last_test_status text CHECK (last_test_status IN ('connected','failed')),
  updated_by_auth_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_id, service_type)
);

ALTER TABLE public.sarah_ai_provider_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sarah_ai_provider_credentials FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sarah_ai_provider_credentials FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sarah_ai_list_provider_credentials()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_result jsonb;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  SELECT COALESCE(pg_catalog.jsonb_agg(
    pg_catalog.jsonb_build_object(
      'provider_id', c.provider_id,
      'service_type', c.service_type,
      'model_id', c.model_id,
      'priority', c.priority,
      'generation_config', c.generation_config,
      'extra_config', c.extra_config,
      'enabled', c.enabled,
      'has_api_key', c.secret_id IS NOT NULL,
      'last_tested_at', c.last_tested_at,
      'last_test_status', c.last_test_status,
      'updated_at', c.updated_at
    ) ORDER BY c.provider_id, c.service_type
  ), '[]'::jsonb)
  INTO v_result
  FROM public.sarah_ai_provider_credentials c;
  RETURN v_result;
END;
$function$;

DROP FUNCTION IF EXISTS public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,text);

CREATE OR REPLACE FUNCTION public.sarah_ai_save_provider_credential(
  p_provider_id text,
  p_service_type text,
  p_model_id text,
  p_generation_config jsonb DEFAULT '{}'::jsonb,
  p_extra_config jsonb DEFAULT '{}'::jsonb,
  p_priority integer DEFAULT 100,
  p_api_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_existing public.sarah_ai_provider_credentials%ROWTYPE;
  v_secret_id uuid;
  v_key text := NULLIF(pg_catalog.btrim(p_api_key), '');
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('sarah_ai_provider_credentials')::bigint);

  IF p_provider_id NOT IN ('gemini','groq','deepgram','elevenlabs','openai','cloudflare')
     OR p_service_type NOT IN ('llm','stt','tts') THEN
    RAISE EXCEPTION 'Unsupported provider or service' USING ERRCODE = '22023';
  END IF;
  IF (p_provider_id = 'gemini' AND p_service_type NOT IN ('llm','stt'))
     OR (p_provider_id = 'groq' AND p_service_type NOT IN ('llm','stt'))
     OR (p_provider_id = 'cloudflare' AND p_service_type <> 'stt')
     OR (p_provider_id = 'deepgram' AND p_service_type NOT IN ('stt','tts'))
     OR (p_provider_id = 'elevenlabs' AND p_service_type NOT IN ('tts','stt'))
     OR (p_provider_id = 'openai' AND p_service_type NOT IN ('llm','stt','tts')) THEN
    RAISE EXCEPTION 'Provider does not support this service type' USING ERRCODE = '22023';
  END IF;
  IF p_priority IS NULL OR p_priority NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Provider priority must be between 1 and 1000' USING ERRCODE = '22023';
  END IF;
  IF p_model_id IS NULL OR p_model_id !~ '^[A-Za-z0-9@._:/-]{1,128}$' OR p_model_id LIKE '%..%' THEN
    RAISE EXCEPTION 'Invalid model identifier' USING ERRCODE = '22023';
  END IF;
  IF p_generation_config IS NULL OR pg_catalog.jsonb_typeof(p_generation_config) <> 'object'
     OR p_extra_config IS NULL OR pg_catalog.jsonb_typeof(p_extra_config) <> 'object' THEN
    RAISE EXCEPTION 'Provider settings must be JSON objects' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.jsonb_object_keys(p_extra_config) AS fields(field_name)
    WHERE NOT (
      (p_provider_id = 'cloudflare' AND field_name = 'accountId')
      OR (p_provider_id = 'deepgram' AND field_name = 'endpointRegion')
      OR (p_provider_id = 'elevenlabs' AND p_service_type = 'tts' AND field_name = 'voiceId')
      OR (p_provider_id = 'openai' AND p_service_type = 'tts' AND field_name = 'voice')
    )
  ) THEN
    RAISE EXCEPTION 'Unsupported extra provider setting' USING ERRCODE = '22023';
  END IF;
  IF p_provider_id = 'cloudflare' AND COALESCE(p_extra_config->>'accountId','') !~ '^[a-f0-9]{32}$' THEN
    RAISE EXCEPTION 'Cloudflare account ID is required' USING ERRCODE = '22023';
  END IF;
  IF p_provider_id = 'elevenlabs' AND p_service_type = 'tts'
     AND COALESCE(p_extra_config->>'voiceId','') !~ '^[A-Za-z0-9_-]{1,128}$' THEN
    RAISE EXCEPTION 'ElevenLabs voice ID is required for TTS' USING ERRCODE = '22023';
  END IF;
  IF p_provider_id = 'openai' AND p_service_type = 'tts'
     AND COALESCE(p_extra_config->>'voice','alloy') !~ '^[A-Za-z0-9_-]{1,40}$' THEN
    RAISE EXCEPTION 'Invalid OpenAI TTS voice' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_existing
  FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type
  FOR UPDATE;

  v_secret_id := v_existing.secret_id;
  IF v_key IS NOT NULL THEN
    IF pg_catalog.length(v_key) < 12 OR pg_catalog.length(v_key) > 512 THEN
      RAISE EXCEPTION 'Invalid provider API key length' USING ERRCODE = '22023';
    END IF;
    IF v_secret_id IS NULL THEN
      v_secret_id := vault.create_secret(
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    ELSE
      PERFORM vault.update_secret(
        v_secret_id,
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    END IF;
  END IF;
  IF v_secret_id IS NULL THEN
    RAISE EXCEPTION 'Provider API key is required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.sarah_ai_provider_credentials (
    provider_id, service_type, model_id, priority, generation_config, extra_config,
    secret_id, enabled, last_tested_at, last_test_status,
    updated_by_auth_user_id, created_at, updated_at
  ) VALUES (
    p_provider_id, p_service_type, p_model_id, p_priority, p_generation_config, p_extra_config,
    v_secret_id, false, NULL, NULL, v_actor, now(), now()
  )
  ON CONFLICT (provider_id, service_type) DO UPDATE SET
    model_id = EXCLUDED.model_id,
    priority = EXCLUDED.priority,
    generation_config = EXCLUDED.generation_config,
    extra_config = EXCLUDED.extra_config,
    secret_id = EXCLUDED.secret_id,
    enabled = false,
    last_tested_at = NULL,
    last_test_status = NULL,
    updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
    updated_at = now();

  RETURN pg_catalog.jsonb_build_object('saved', true, 'providerId', p_provider_id,
    'serviceType', p_service_type, 'enabled', false, 'hasApiKey', true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_get_provider_credential(p_provider_id text, p_service_type text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
  v_secret text;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  SELECT vault.decrypted_secrets.decrypted_secret INTO v_secret
  FROM public.sarah_ai_provider_credentials c
  JOIN vault.decrypted_secrets ON vault.decrypted_secrets.id = c.secret_id
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  SELECT pg_catalog.jsonb_build_object(
    'provider_id', c.provider_id,
    'service_type', c.service_type,
    'model_id', c.model_id,
    'priority', c.priority,
    'generation_config', c.generation_config,
    'extra_config', c.extra_config,
    'enabled', c.enabled,
    'api_key', v_secret
  ) INTO v_result
  FROM public.sarah_ai_provider_credentials c
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_set_provider_credential_state(
  p_provider_id text,
  p_service_type text,
  p_enabled boolean,
  p_test_status text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_updated integer;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  IF p_test_status IS NOT NULL AND p_test_status NOT IN ('connected','failed') THEN
    RAISE EXCEPTION 'Invalid test status' USING ERRCODE = '22023';
  END IF;
  UPDATE public.sarah_ai_provider_credentials
  SET enabled = CASE WHEN p_test_status = 'connected' THEN p_enabled
                     WHEN p_test_status = 'failed' THEN false
                     ELSE p_enabled END,
      last_tested_at = CASE WHEN p_test_status IS NULL THEN last_tested_at ELSE now() END,
      last_test_status = COALESCE(p_test_status, last_test_status),
      updated_by_auth_user_id = v_actor,
      updated_at = now()
  WHERE provider_id = p_provider_id AND service_type = p_service_type
    AND (p_enabled IS NOT TRUE OR last_test_status = 'connected');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RAISE EXCEPTION 'Provider must pass a connection test before it can be enabled' USING ERRCODE = '22023';
  END IF;
  RETURN pg_catalog.jsonb_build_object('updated', true, 'enabled', p_enabled);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_delete_provider_credential(p_provider_id text, p_service_type text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_secret_id uuid;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  SELECT secret_id INTO v_secret_id FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type FOR UPDATE;
  IF v_secret_id IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = v_secret_id;
  END IF;
  DELETE FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_list_provider_credentials() FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_get_provider_credential(text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_list_provider_credentials() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_get_provider_credential(text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) TO authenticated;

COMMIT;
 THEN
    RAISE EXCEPTION 'Cloudflare account ID is required' USING ERRCODE = '22023';
  END IF;
  IF p_provider_id = 'elevenlabs' AND p_service_type = 'tts'
     AND COALESCE(p_extra_config->>'voiceId','') !~ '^[A-Za-z0-9_-]{1,128}

  SELECT * INTO v_existing
  FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type
  FOR UPDATE;

  v_secret_id := v_existing.secret_id;
  IF v_key IS NOT NULL THEN
    IF pg_catalog.length(v_key) < 12 OR pg_catalog.length(v_key) > 512 THEN
      RAISE EXCEPTION 'Invalid provider API key length' USING ERRCODE = '22023';
    END IF;
    IF v_secret_id IS NULL THEN
      v_secret_id := vault.create_secret(
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    ELSE
      PERFORM vault.update_secret(
        v_secret_id,
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    END IF;
  END IF;
  IF v_secret_id IS NULL THEN
    RAISE EXCEPTION 'Provider API key is required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.sarah_ai_provider_credentials (
    provider_id, service_type, model_id, priority, generation_config, extra_config,
    secret_id, enabled, last_tested_at, last_test_status,
    updated_by_auth_user_id, created_at, updated_at
  ) VALUES (
    p_provider_id, p_service_type, p_model_id, p_priority, p_generation_config, p_extra_config,
    v_secret_id, false, NULL, NULL, v_actor, now(), now()
  )
  ON CONFLICT (provider_id, service_type) DO UPDATE SET
    model_id = EXCLUDED.model_id,
    priority = EXCLUDED.priority,
    generation_config = EXCLUDED.generation_config,
    extra_config = EXCLUDED.extra_config,
    secret_id = EXCLUDED.secret_id,
    enabled = false,
    last_tested_at = NULL,
    last_test_status = NULL,
    updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
    updated_at = now();

  RETURN pg_catalog.jsonb_build_object('saved', true, 'providerId', p_provider_id,
    'serviceType', p_service_type, 'enabled', false, 'hasApiKey', true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_get_provider_credential(p_provider_id text, p_service_type text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
  v_secret text;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  SELECT vault.decrypted_secrets.decrypted_secret INTO v_secret
  FROM public.sarah_ai_provider_credentials c
  JOIN vault.decrypted_secrets ON vault.decrypted_secrets.id = c.secret_id
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  SELECT pg_catalog.jsonb_build_object(
    'provider_id', c.provider_id,
    'service_type', c.service_type,
    'model_id', c.model_id,
    'priority', c.priority,
    'generation_config', c.generation_config,
    'extra_config', c.extra_config,
    'enabled', c.enabled,
    'api_key', v_secret
  ) INTO v_result
  FROM public.sarah_ai_provider_credentials c
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_set_provider_credential_state(
  p_provider_id text,
  p_service_type text,
  p_enabled boolean,
  p_test_status text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_updated integer;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  IF p_test_status IS NOT NULL AND p_test_status NOT IN ('connected','failed') THEN
    RAISE EXCEPTION 'Invalid test status' USING ERRCODE = '22023';
  END IF;
  UPDATE public.sarah_ai_provider_credentials
  SET enabled = CASE WHEN p_test_status = 'connected' THEN p_enabled
                     WHEN p_test_status = 'failed' THEN false
                     ELSE p_enabled END,
      last_tested_at = CASE WHEN p_test_status IS NULL THEN last_tested_at ELSE now() END,
      last_test_status = COALESCE(p_test_status, last_test_status),
      updated_by_auth_user_id = v_actor,
      updated_at = now()
  WHERE provider_id = p_provider_id AND service_type = p_service_type
    AND (p_enabled IS NOT TRUE OR last_test_status = 'connected');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RAISE EXCEPTION 'Provider must pass a connection test before it can be enabled' USING ERRCODE = '22023';
  END IF;
  RETURN pg_catalog.jsonb_build_object('updated', true, 'enabled', p_enabled);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_delete_provider_credential(p_provider_id text, p_service_type text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_secret_id uuid;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  SELECT secret_id INTO v_secret_id FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type FOR UPDATE;
  IF v_secret_id IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = v_secret_id;
  END IF;
  DELETE FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_list_provider_credentials() FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_get_provider_credential(text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_list_provider_credentials() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_get_provider_credential(text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) TO authenticated;

COMMIT;
 THEN
    RAISE EXCEPTION 'ElevenLabs voice ID is required for TTS' USING ERRCODE = '22023';
  END IF;
  IF p_provider_id = 'openai' AND p_service_type = 'tts'
     AND COALESCE(p_extra_config->>'voice','alloy') !~ '^[A-Za-z0-9_-]{1,40}

  SELECT * INTO v_existing
  FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type
  FOR UPDATE;

  v_secret_id := v_existing.secret_id;
  IF v_key IS NOT NULL THEN
    IF pg_catalog.length(v_key) < 12 OR pg_catalog.length(v_key) > 512 THEN
      RAISE EXCEPTION 'Invalid provider API key length' USING ERRCODE = '22023';
    END IF;
    IF v_secret_id IS NULL THEN
      v_secret_id := vault.create_secret(
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    ELSE
      PERFORM vault.update_secret(
        v_secret_id,
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    END IF;
  END IF;
  IF v_secret_id IS NULL THEN
    RAISE EXCEPTION 'Provider API key is required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.sarah_ai_provider_credentials (
    provider_id, service_type, model_id, priority, generation_config, extra_config,
    secret_id, enabled, last_tested_at, last_test_status,
    updated_by_auth_user_id, created_at, updated_at
  ) VALUES (
    p_provider_id, p_service_type, p_model_id, p_priority, p_generation_config, p_extra_config,
    v_secret_id, false, NULL, NULL, v_actor, now(), now()
  )
  ON CONFLICT (provider_id, service_type) DO UPDATE SET
    model_id = EXCLUDED.model_id,
    priority = EXCLUDED.priority,
    generation_config = EXCLUDED.generation_config,
    extra_config = EXCLUDED.extra_config,
    secret_id = EXCLUDED.secret_id,
    enabled = false,
    last_tested_at = NULL,
    last_test_status = NULL,
    updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
    updated_at = now();

  RETURN pg_catalog.jsonb_build_object('saved', true, 'providerId', p_provider_id,
    'serviceType', p_service_type, 'enabled', false, 'hasApiKey', true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_get_provider_credential(p_provider_id text, p_service_type text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
  v_secret text;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  SELECT vault.decrypted_secrets.decrypted_secret INTO v_secret
  FROM public.sarah_ai_provider_credentials c
  JOIN vault.decrypted_secrets ON vault.decrypted_secrets.id = c.secret_id
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  SELECT pg_catalog.jsonb_build_object(
    'provider_id', c.provider_id,
    'service_type', c.service_type,
    'model_id', c.model_id,
    'priority', c.priority,
    'generation_config', c.generation_config,
    'extra_config', c.extra_config,
    'enabled', c.enabled,
    'api_key', v_secret
  ) INTO v_result
  FROM public.sarah_ai_provider_credentials c
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_set_provider_credential_state(
  p_provider_id text,
  p_service_type text,
  p_enabled boolean,
  p_test_status text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_updated integer;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  IF p_test_status IS NOT NULL AND p_test_status NOT IN ('connected','failed') THEN
    RAISE EXCEPTION 'Invalid test status' USING ERRCODE = '22023';
  END IF;
  UPDATE public.sarah_ai_provider_credentials
  SET enabled = CASE WHEN p_test_status = 'connected' THEN p_enabled
                     WHEN p_test_status = 'failed' THEN false
                     ELSE p_enabled END,
      last_tested_at = CASE WHEN p_test_status IS NULL THEN last_tested_at ELSE now() END,
      last_test_status = COALESCE(p_test_status, last_test_status),
      updated_by_auth_user_id = v_actor,
      updated_at = now()
  WHERE provider_id = p_provider_id AND service_type = p_service_type
    AND (p_enabled IS NOT TRUE OR last_test_status = 'connected');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RAISE EXCEPTION 'Provider must pass a connection test before it can be enabled' USING ERRCODE = '22023';
  END IF;
  RETURN pg_catalog.jsonb_build_object('updated', true, 'enabled', p_enabled);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_delete_provider_credential(p_provider_id text, p_service_type text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_secret_id uuid;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  SELECT secret_id INTO v_secret_id FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type FOR UPDATE;
  IF v_secret_id IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = v_secret_id;
  END IF;
  DELETE FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_list_provider_credentials() FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_get_provider_credential(text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_list_provider_credentials() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_get_provider_credential(text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) TO authenticated;

COMMIT;
 THEN
    RAISE EXCEPTION 'Invalid OpenAI TTS voice' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_existing
  FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type
  FOR UPDATE;

  v_secret_id := v_existing.secret_id;
  IF v_key IS NOT NULL THEN
    IF pg_catalog.length(v_key) < 12 OR pg_catalog.length(v_key) > 512 THEN
      RAISE EXCEPTION 'Invalid provider API key length' USING ERRCODE = '22023';
    END IF;
    IF v_secret_id IS NULL THEN
      v_secret_id := vault.create_secret(
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    ELSE
      PERFORM vault.update_secret(
        v_secret_id,
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    END IF;
  END IF;
  IF v_secret_id IS NULL THEN
    RAISE EXCEPTION 'Provider API key is required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.sarah_ai_provider_credentials (
    provider_id, service_type, model_id, priority, generation_config, extra_config,
    secret_id, enabled, last_tested_at, last_test_status,
    updated_by_auth_user_id, created_at, updated_at
  ) VALUES (
    p_provider_id, p_service_type, p_model_id, p_priority, p_generation_config, p_extra_config,
    v_secret_id, false, NULL, NULL, v_actor, now(), now()
  )
  ON CONFLICT (provider_id, service_type) DO UPDATE SET
    model_id = EXCLUDED.model_id,
    priority = EXCLUDED.priority,
    generation_config = EXCLUDED.generation_config,
    extra_config = EXCLUDED.extra_config,
    secret_id = EXCLUDED.secret_id,
    enabled = false,
    last_tested_at = NULL,
    last_test_status = NULL,
    updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
    updated_at = now();

  RETURN pg_catalog.jsonb_build_object('saved', true, 'providerId', p_provider_id,
    'serviceType', p_service_type, 'enabled', false, 'hasApiKey', true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_get_provider_credential(p_provider_id text, p_service_type text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
  v_secret text;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  SELECT vault.decrypted_secrets.decrypted_secret INTO v_secret
  FROM public.sarah_ai_provider_credentials c
  JOIN vault.decrypted_secrets ON vault.decrypted_secrets.id = c.secret_id
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  SELECT pg_catalog.jsonb_build_object(
    'provider_id', c.provider_id,
    'service_type', c.service_type,
    'model_id', c.model_id,
    'priority', c.priority,
    'generation_config', c.generation_config,
    'extra_config', c.extra_config,
    'enabled', c.enabled,
    'api_key', v_secret
  ) INTO v_result
  FROM public.sarah_ai_provider_credentials c
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_set_provider_credential_state(
  p_provider_id text,
  p_service_type text,
  p_enabled boolean,
  p_test_status text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_updated integer;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  IF p_test_status IS NOT NULL AND p_test_status NOT IN ('connected','failed') THEN
    RAISE EXCEPTION 'Invalid test status' USING ERRCODE = '22023';
  END IF;
  UPDATE public.sarah_ai_provider_credentials
  SET enabled = CASE WHEN p_test_status = 'connected' THEN p_enabled
                     WHEN p_test_status = 'failed' THEN false
                     ELSE p_enabled END,
      last_tested_at = CASE WHEN p_test_status IS NULL THEN last_tested_at ELSE now() END,
      last_test_status = COALESCE(p_test_status, last_test_status),
      updated_by_auth_user_id = v_actor,
      updated_at = now()
  WHERE provider_id = p_provider_id AND service_type = p_service_type
    AND (p_enabled IS NOT TRUE OR last_test_status = 'connected');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RAISE EXCEPTION 'Provider must pass a connection test before it can be enabled' USING ERRCODE = '22023';
  END IF;
  RETURN pg_catalog.jsonb_build_object('updated', true, 'enabled', p_enabled);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_delete_provider_credential(p_provider_id text, p_service_type text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_secret_id uuid;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  SELECT secret_id INTO v_secret_id FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type FOR UPDATE;
  IF v_secret_id IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = v_secret_id;
  END IF;
  DELETE FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_list_provider_credentials() FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_get_provider_credential(text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_list_provider_credentials() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_get_provider_credential(text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) TO authenticated;

COMMIT;
 OR p_model_id LIKE '%..%' THEN
    RAISE EXCEPTION 'Invalid model identifier' USING ERRCODE = '22023';
  END IF;
  IF p_generation_config IS NULL OR pg_catalog.jsonb_typeof(p_generation_config) <> 'object'
     OR p_extra_config IS NULL OR pg_catalog.jsonb_typeof(p_extra_config) <> 'object' THEN
    RAISE EXCEPTION 'Provider settings must be JSON objects' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.jsonb_object_keys(p_extra_config) AS fields(field_name)
    WHERE NOT (
      (p_provider_id = 'cloudflare' AND field_name = 'accountId')
      OR (p_provider_id = 'deepgram' AND field_name = 'endpointRegion')
      OR (p_provider_id = 'elevenlabs' AND p_service_type = 'tts' AND field_name = 'voiceId')
      OR (p_provider_id = 'openai' AND p_service_type = 'tts' AND field_name = 'voice')
    )
  ) THEN
    RAISE EXCEPTION 'Unsupported extra provider setting' USING ERRCODE = '22023';
  END IF;
  IF p_provider_id = 'cloudflare' AND COALESCE(p_extra_config->>'accountId','') !~ '^[a-f0-9]{32}

  SELECT * INTO v_existing
  FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type
  FOR UPDATE;

  v_secret_id := v_existing.secret_id;
  IF v_key IS NOT NULL THEN
    IF pg_catalog.length(v_key) < 12 OR pg_catalog.length(v_key) > 512 THEN
      RAISE EXCEPTION 'Invalid provider API key length' USING ERRCODE = '22023';
    END IF;
    IF v_secret_id IS NULL THEN
      v_secret_id := vault.create_secret(
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    ELSE
      PERFORM vault.update_secret(
        v_secret_id,
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    END IF;
  END IF;
  IF v_secret_id IS NULL THEN
    RAISE EXCEPTION 'Provider API key is required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.sarah_ai_provider_credentials (
    provider_id, service_type, model_id, priority, generation_config, extra_config,
    secret_id, enabled, last_tested_at, last_test_status,
    updated_by_auth_user_id, created_at, updated_at
  ) VALUES (
    p_provider_id, p_service_type, p_model_id, p_priority, p_generation_config, p_extra_config,
    v_secret_id, false, NULL, NULL, v_actor, now(), now()
  )
  ON CONFLICT (provider_id, service_type) DO UPDATE SET
    model_id = EXCLUDED.model_id,
    priority = EXCLUDED.priority,
    generation_config = EXCLUDED.generation_config,
    extra_config = EXCLUDED.extra_config,
    secret_id = EXCLUDED.secret_id,
    enabled = false,
    last_tested_at = NULL,
    last_test_status = NULL,
    updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
    updated_at = now();

  RETURN pg_catalog.jsonb_build_object('saved', true, 'providerId', p_provider_id,
    'serviceType', p_service_type, 'enabled', false, 'hasApiKey', true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_get_provider_credential(p_provider_id text, p_service_type text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
  v_secret text;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  SELECT vault.decrypted_secrets.decrypted_secret INTO v_secret
  FROM public.sarah_ai_provider_credentials c
  JOIN vault.decrypted_secrets ON vault.decrypted_secrets.id = c.secret_id
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  SELECT pg_catalog.jsonb_build_object(
    'provider_id', c.provider_id,
    'service_type', c.service_type,
    'model_id', c.model_id,
    'priority', c.priority,
    'generation_config', c.generation_config,
    'extra_config', c.extra_config,
    'enabled', c.enabled,
    'api_key', v_secret
  ) INTO v_result
  FROM public.sarah_ai_provider_credentials c
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_set_provider_credential_state(
  p_provider_id text,
  p_service_type text,
  p_enabled boolean,
  p_test_status text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_updated integer;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  IF p_test_status IS NOT NULL AND p_test_status NOT IN ('connected','failed') THEN
    RAISE EXCEPTION 'Invalid test status' USING ERRCODE = '22023';
  END IF;
  UPDATE public.sarah_ai_provider_credentials
  SET enabled = CASE WHEN p_test_status = 'connected' THEN p_enabled
                     WHEN p_test_status = 'failed' THEN false
                     ELSE p_enabled END,
      last_tested_at = CASE WHEN p_test_status IS NULL THEN last_tested_at ELSE now() END,
      last_test_status = COALESCE(p_test_status, last_test_status),
      updated_by_auth_user_id = v_actor,
      updated_at = now()
  WHERE provider_id = p_provider_id AND service_type = p_service_type
    AND (p_enabled IS NOT TRUE OR last_test_status = 'connected');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RAISE EXCEPTION 'Provider must pass a connection test before it can be enabled' USING ERRCODE = '22023';
  END IF;
  RETURN pg_catalog.jsonb_build_object('updated', true, 'enabled', p_enabled);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_delete_provider_credential(p_provider_id text, p_service_type text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_secret_id uuid;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  SELECT secret_id INTO v_secret_id FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type FOR UPDATE;
  IF v_secret_id IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = v_secret_id;
  END IF;
  DELETE FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_list_provider_credentials() FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_get_provider_credential(text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_list_provider_credentials() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_get_provider_credential(text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) TO authenticated;

COMMIT;
 THEN
    RAISE EXCEPTION 'Cloudflare account ID is required' USING ERRCODE = '22023';
  END IF;
  IF p_provider_id = 'elevenlabs' AND p_service_type = 'tts'
     AND COALESCE(p_extra_config->>'voiceId','') !~ '^[A-Za-z0-9_-]{1,128}

  SELECT * INTO v_existing
  FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type
  FOR UPDATE;

  v_secret_id := v_existing.secret_id;
  IF v_key IS NOT NULL THEN
    IF pg_catalog.length(v_key) < 12 OR pg_catalog.length(v_key) > 512 THEN
      RAISE EXCEPTION 'Invalid provider API key length' USING ERRCODE = '22023';
    END IF;
    IF v_secret_id IS NULL THEN
      v_secret_id := vault.create_secret(
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    ELSE
      PERFORM vault.update_secret(
        v_secret_id,
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    END IF;
  END IF;
  IF v_secret_id IS NULL THEN
    RAISE EXCEPTION 'Provider API key is required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.sarah_ai_provider_credentials (
    provider_id, service_type, model_id, priority, generation_config, extra_config,
    secret_id, enabled, last_tested_at, last_test_status,
    updated_by_auth_user_id, created_at, updated_at
  ) VALUES (
    p_provider_id, p_service_type, p_model_id, p_priority, p_generation_config, p_extra_config,
    v_secret_id, false, NULL, NULL, v_actor, now(), now()
  )
  ON CONFLICT (provider_id, service_type) DO UPDATE SET
    model_id = EXCLUDED.model_id,
    priority = EXCLUDED.priority,
    generation_config = EXCLUDED.generation_config,
    extra_config = EXCLUDED.extra_config,
    secret_id = EXCLUDED.secret_id,
    enabled = false,
    last_tested_at = NULL,
    last_test_status = NULL,
    updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
    updated_at = now();

  RETURN pg_catalog.jsonb_build_object('saved', true, 'providerId', p_provider_id,
    'serviceType', p_service_type, 'enabled', false, 'hasApiKey', true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_get_provider_credential(p_provider_id text, p_service_type text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
  v_secret text;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  SELECT vault.decrypted_secrets.decrypted_secret INTO v_secret
  FROM public.sarah_ai_provider_credentials c
  JOIN vault.decrypted_secrets ON vault.decrypted_secrets.id = c.secret_id
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  SELECT pg_catalog.jsonb_build_object(
    'provider_id', c.provider_id,
    'service_type', c.service_type,
    'model_id', c.model_id,
    'priority', c.priority,
    'generation_config', c.generation_config,
    'extra_config', c.extra_config,
    'enabled', c.enabled,
    'api_key', v_secret
  ) INTO v_result
  FROM public.sarah_ai_provider_credentials c
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_set_provider_credential_state(
  p_provider_id text,
  p_service_type text,
  p_enabled boolean,
  p_test_status text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_updated integer;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  IF p_test_status IS NOT NULL AND p_test_status NOT IN ('connected','failed') THEN
    RAISE EXCEPTION 'Invalid test status' USING ERRCODE = '22023';
  END IF;
  UPDATE public.sarah_ai_provider_credentials
  SET enabled = CASE WHEN p_test_status = 'connected' THEN p_enabled
                     WHEN p_test_status = 'failed' THEN false
                     ELSE p_enabled END,
      last_tested_at = CASE WHEN p_test_status IS NULL THEN last_tested_at ELSE now() END,
      last_test_status = COALESCE(p_test_status, last_test_status),
      updated_by_auth_user_id = v_actor,
      updated_at = now()
  WHERE provider_id = p_provider_id AND service_type = p_service_type
    AND (p_enabled IS NOT TRUE OR last_test_status = 'connected');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RAISE EXCEPTION 'Provider must pass a connection test before it can be enabled' USING ERRCODE = '22023';
  END IF;
  RETURN pg_catalog.jsonb_build_object('updated', true, 'enabled', p_enabled);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_delete_provider_credential(p_provider_id text, p_service_type text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_secret_id uuid;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  SELECT secret_id INTO v_secret_id FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type FOR UPDATE;
  IF v_secret_id IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = v_secret_id;
  END IF;
  DELETE FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_list_provider_credentials() FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_get_provider_credential(text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_list_provider_credentials() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_get_provider_credential(text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) TO authenticated;

COMMIT;
 THEN
    RAISE EXCEPTION 'ElevenLabs voice ID is required for TTS' USING ERRCODE = '22023';
  END IF;
  IF p_provider_id = 'openai' AND p_service_type = 'tts'
     AND COALESCE(p_extra_config->>'voice','alloy') !~ '^[A-Za-z0-9_-]{1,40}

  SELECT * INTO v_existing
  FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type
  FOR UPDATE;

  v_secret_id := v_existing.secret_id;
  IF v_key IS NOT NULL THEN
    IF pg_catalog.length(v_key) < 12 OR pg_catalog.length(v_key) > 512 THEN
      RAISE EXCEPTION 'Invalid provider API key length' USING ERRCODE = '22023';
    END IF;
    IF v_secret_id IS NULL THEN
      v_secret_id := vault.create_secret(
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    ELSE
      PERFORM vault.update_secret(
        v_secret_id,
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    END IF;
  END IF;
  IF v_secret_id IS NULL THEN
    RAISE EXCEPTION 'Provider API key is required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.sarah_ai_provider_credentials (
    provider_id, service_type, model_id, priority, generation_config, extra_config,
    secret_id, enabled, last_tested_at, last_test_status,
    updated_by_auth_user_id, created_at, updated_at
  ) VALUES (
    p_provider_id, p_service_type, p_model_id, p_priority, p_generation_config, p_extra_config,
    v_secret_id, false, NULL, NULL, v_actor, now(), now()
  )
  ON CONFLICT (provider_id, service_type) DO UPDATE SET
    model_id = EXCLUDED.model_id,
    priority = EXCLUDED.priority,
    generation_config = EXCLUDED.generation_config,
    extra_config = EXCLUDED.extra_config,
    secret_id = EXCLUDED.secret_id,
    enabled = false,
    last_tested_at = NULL,
    last_test_status = NULL,
    updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
    updated_at = now();

  RETURN pg_catalog.jsonb_build_object('saved', true, 'providerId', p_provider_id,
    'serviceType', p_service_type, 'enabled', false, 'hasApiKey', true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_get_provider_credential(p_provider_id text, p_service_type text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
  v_secret text;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  SELECT vault.decrypted_secrets.decrypted_secret INTO v_secret
  FROM public.sarah_ai_provider_credentials c
  JOIN vault.decrypted_secrets ON vault.decrypted_secrets.id = c.secret_id
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  SELECT pg_catalog.jsonb_build_object(
    'provider_id', c.provider_id,
    'service_type', c.service_type,
    'model_id', c.model_id,
    'priority', c.priority,
    'generation_config', c.generation_config,
    'extra_config', c.extra_config,
    'enabled', c.enabled,
    'api_key', v_secret
  ) INTO v_result
  FROM public.sarah_ai_provider_credentials c
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_set_provider_credential_state(
  p_provider_id text,
  p_service_type text,
  p_enabled boolean,
  p_test_status text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_updated integer;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  IF p_test_status IS NOT NULL AND p_test_status NOT IN ('connected','failed') THEN
    RAISE EXCEPTION 'Invalid test status' USING ERRCODE = '22023';
  END IF;
  UPDATE public.sarah_ai_provider_credentials
  SET enabled = CASE WHEN p_test_status = 'connected' THEN p_enabled
                     WHEN p_test_status = 'failed' THEN false
                     ELSE p_enabled END,
      last_tested_at = CASE WHEN p_test_status IS NULL THEN last_tested_at ELSE now() END,
      last_test_status = COALESCE(p_test_status, last_test_status),
      updated_by_auth_user_id = v_actor,
      updated_at = now()
  WHERE provider_id = p_provider_id AND service_type = p_service_type
    AND (p_enabled IS NOT TRUE OR last_test_status = 'connected');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RAISE EXCEPTION 'Provider must pass a connection test before it can be enabled' USING ERRCODE = '22023';
  END IF;
  RETURN pg_catalog.jsonb_build_object('updated', true, 'enabled', p_enabled);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_delete_provider_credential(p_provider_id text, p_service_type text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_secret_id uuid;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  SELECT secret_id INTO v_secret_id FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type FOR UPDATE;
  IF v_secret_id IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = v_secret_id;
  END IF;
  DELETE FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_list_provider_credentials() FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_get_provider_credential(text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_list_provider_credentials() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_get_provider_credential(text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) TO authenticated;

COMMIT;
 THEN
    RAISE EXCEPTION 'Invalid OpenAI TTS voice' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_existing
  FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type
  FOR UPDATE;

  v_secret_id := v_existing.secret_id;
  IF v_key IS NOT NULL THEN
    IF pg_catalog.length(v_key) < 12 OR pg_catalog.length(v_key) > 512 THEN
      RAISE EXCEPTION 'Invalid provider API key length' USING ERRCODE = '22023';
    END IF;
    IF v_secret_id IS NULL THEN
      v_secret_id := vault.create_secret(
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    ELSE
      PERFORM vault.update_secret(
        v_secret_id,
        v_key,
        'sarah-ai-' || p_provider_id || '-' || p_service_type,
        'Sarah AI provider credential. Server-side use only.'
      );
    END IF;
  END IF;
  IF v_secret_id IS NULL THEN
    RAISE EXCEPTION 'Provider API key is required' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.sarah_ai_provider_credentials (
    provider_id, service_type, model_id, priority, generation_config, extra_config,
    secret_id, enabled, last_tested_at, last_test_status,
    updated_by_auth_user_id, created_at, updated_at
  ) VALUES (
    p_provider_id, p_service_type, p_model_id, p_priority, p_generation_config, p_extra_config,
    v_secret_id, false, NULL, NULL, v_actor, now(), now()
  )
  ON CONFLICT (provider_id, service_type) DO UPDATE SET
    model_id = EXCLUDED.model_id,
    priority = EXCLUDED.priority,
    generation_config = EXCLUDED.generation_config,
    extra_config = EXCLUDED.extra_config,
    secret_id = EXCLUDED.secret_id,
    enabled = false,
    last_tested_at = NULL,
    last_test_status = NULL,
    updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
    updated_at = now();

  RETURN pg_catalog.jsonb_build_object('saved', true, 'providerId', p_provider_id,
    'serviceType', p_service_type, 'enabled', false, 'hasApiKey', true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_get_provider_credential(p_provider_id text, p_service_type text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
  v_secret text;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  SELECT vault.decrypted_secrets.decrypted_secret INTO v_secret
  FROM public.sarah_ai_provider_credentials c
  JOIN vault.decrypted_secrets ON vault.decrypted_secrets.id = c.secret_id
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  SELECT pg_catalog.jsonb_build_object(
    'provider_id', c.provider_id,
    'service_type', c.service_type,
    'model_id', c.model_id,
    'priority', c.priority,
    'generation_config', c.generation_config,
    'extra_config', c.extra_config,
    'enabled', c.enabled,
    'api_key', v_secret
  ) INTO v_result
  FROM public.sarah_ai_provider_credentials c
  WHERE c.provider_id = p_provider_id AND c.service_type = p_service_type;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_set_provider_credential_state(
  p_provider_id text,
  p_service_type text,
  p_enabled boolean,
  p_test_status text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_updated integer;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  IF p_test_status IS NOT NULL AND p_test_status NOT IN ('connected','failed') THEN
    RAISE EXCEPTION 'Invalid test status' USING ERRCODE = '22023';
  END IF;
  UPDATE public.sarah_ai_provider_credentials
  SET enabled = CASE WHEN p_test_status = 'connected' THEN p_enabled
                     WHEN p_test_status = 'failed' THEN false
                     ELSE p_enabled END,
      last_tested_at = CASE WHEN p_test_status IS NULL THEN last_tested_at ELSE now() END,
      last_test_status = COALESCE(p_test_status, last_test_status),
      updated_by_auth_user_id = v_actor,
      updated_at = now()
  WHERE provider_id = p_provider_id AND service_type = p_service_type
    AND (p_enabled IS NOT TRUE OR last_test_status = 'connected');
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RAISE EXCEPTION 'Provider must pass a connection test before it can be enabled' USING ERRCODE = '22023';
  END IF;
  RETURN pg_catalog.jsonb_build_object('updated', true, 'enabled', p_enabled);
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_delete_provider_credential(p_provider_id text, p_service_type text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid;
  v_secret_id uuid;
BEGIN
  v_actor := public.sarah_ai_assert_manage_permission();
  SELECT secret_id INTO v_secret_id FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type FOR UPDATE;
  IF v_secret_id IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id = v_secret_id;
  END IF;
  DELETE FROM public.sarah_ai_provider_credentials
  WHERE provider_id = p_provider_id AND service_type = p_service_type;
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_list_provider_credentials() FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_get_provider_credential(text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_list_provider_credentials() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_get_provider_credential(text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_set_provider_credential_state(text,text,boolean,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_delete_provider_credential(text,text) TO authenticated;

COMMIT;
