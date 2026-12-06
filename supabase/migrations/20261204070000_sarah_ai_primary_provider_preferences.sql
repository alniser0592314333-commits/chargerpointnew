-- Explicit primary-provider selection for Sarah's LLM, recorded STT, and TTS routes.
BEGIN;

CREATE TABLE IF NOT EXISTS public.sarah_ai_provider_preferences (
  service_type text PRIMARY KEY CHECK (service_type IN ('llm','stt','tts')),
  provider_id text NOT NULL CHECK (provider_id IN ('gemini','groq','deepgram','elevenlabs','openai','cloudflare')),
  updated_by_auth_user_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (service_type = 'llm' AND provider_id IN ('gemini','groq','openai'))
    OR (service_type = 'stt' AND provider_id IN ('gemini','groq','deepgram','elevenlabs','openai','cloudflare'))
    OR (service_type = 'tts' AND provider_id IN ('gemini','deepgram','elevenlabs','openai'))
  )
);

ALTER TABLE public.sarah_ai_provider_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sarah_ai_provider_preferences FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sarah_ai_provider_preferences FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sarah_ai_list_provider_preferences()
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
  SELECT COALESCE(pg_catalog.jsonb_object_agg(service_type, provider_id), '{}'::jsonb)
    INTO v_result
  FROM public.sarah_ai_provider_preferences;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_get_primary_provider(p_service_type text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result text;
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  IF p_service_type NOT IN ('llm','stt','tts') THEN
    RAISE EXCEPTION 'Unsupported service type' USING ERRCODE = '22023';
  END IF;
  SELECT provider_id INTO v_result
  FROM public.sarah_ai_provider_preferences
  WHERE service_type = p_service_type;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_set_primary_provider(
  p_service_type text,
  p_provider_id text,
  p_actor_auth_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF COALESCE(auth.jwt()->>'role', current_setting('request.jwt.claim.role', true)) <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  IF p_service_type NOT IN ('llm','stt','tts') OR p_provider_id NOT IN ('gemini','groq','deepgram','elevenlabs','openai','cloudflare') THEN
    RAISE EXCEPTION 'Unsupported provider or service type' USING ERRCODE = '22023';
  END IF;
  IF NOT (
    (p_service_type = 'llm' AND p_provider_id IN ('gemini','groq','openai'))
    OR (p_service_type = 'stt' AND p_provider_id IN ('gemini','groq','deepgram','elevenlabs','openai','cloudflare'))
    OR (p_service_type = 'tts' AND p_provider_id IN ('gemini','deepgram','elevenlabs','openai'))
  ) THEN
    RAISE EXCEPTION 'Provider does not support this service type' USING ERRCODE = '22023';
  END IF;
  IF p_provider_id <> 'gemini' AND NOT EXISTS (
    SELECT 1 FROM public.sarah_ai_provider_credentials c
    WHERE c.provider_id = p_provider_id
      AND c.service_type = p_service_type
      AND c.enabled IS TRUE
      AND c.last_test_status = 'connected'
      AND c.secret_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Primary provider must be enabled and pass a connection test' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.sarah_ai_provider_preferences(service_type, provider_id, updated_by_auth_user_id, updated_at)
  VALUES (p_service_type, p_provider_id, p_actor_auth_user_id, now())
  ON CONFLICT (service_type) DO UPDATE
    SET provider_id = EXCLUDED.provider_id,
        updated_by_auth_user_id = EXCLUDED.updated_by_auth_user_id,
        updated_at = now();
  RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_list_provider_preferences() FROM PUBLIC, anon, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_get_primary_provider(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sarah_ai_set_primary_provider(text,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_list_provider_preferences() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_get_primary_provider(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_set_primary_provider(text,text,uuid) TO service_role;

COMMIT;
