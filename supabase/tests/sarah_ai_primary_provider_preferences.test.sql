-- Primary provider preference access and schema contract tests.
DO $primary_privileges$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE oid = 'public.sarah_ai_provider_preferences'::regclass
      AND relrowsecurity AND relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'Primary provider preferences must enforce RLS';
  END IF;
  IF has_table_privilege('anon','public.sarah_ai_provider_preferences','SELECT')
     OR has_table_privilege('authenticated','public.sarah_ai_provider_preferences','SELECT')
     OR has_table_privilege('service_role','public.sarah_ai_provider_preferences','SELECT') THEN
    RAISE EXCEPTION 'Primary provider preferences must not be directly readable';
  END IF;
  IF NOT has_function_privilege('authenticated','public.sarah_ai_list_provider_preferences()','EXECUTE')
     OR has_function_privilege('anon','public.sarah_ai_list_provider_preferences()','EXECUTE')
     OR has_function_privilege('service_role','public.sarah_ai_list_provider_preferences()','EXECUTE') THEN
    RAISE EXCEPTION 'Primary provider list RPC grants are incorrect';
  END IF;
  IF has_function_privilege('authenticated','public.sarah_ai_get_primary_provider(text)','EXECUTE')
     OR NOT has_function_privilege('service_role','public.sarah_ai_get_primary_provider(text)','EXECUTE') THEN
    RAISE EXCEPTION 'Runtime primary provider lookup must be service-role only';
  END IF;
  IF has_function_privilege('authenticated','public.sarah_ai_set_primary_provider(text,text,uuid)','EXECUTE')
     OR NOT has_function_privilege('service_role','public.sarah_ai_set_primary_provider(text,text,uuid)','EXECUTE') THEN
    RAISE EXCEPTION 'Primary provider writes must be service-role only';
  END IF;
END;
$primary_privileges$;

DO $primary_constraints$
BEGIN
  BEGIN
    INSERT INTO public.sarah_ai_provider_preferences(service_type, provider_id)
    VALUES ('llm','deepgram');
    RAISE EXCEPTION 'LLM preference accepted a non-LLM provider';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.sarah_ai_provider_preferences(service_type, provider_id)
    VALUES ('tts','cloudflare');
    RAISE EXCEPTION 'TTS preference accepted an unsupported Cloudflare route';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END;
$primary_constraints$;

DO $primary_gemini_routes$
BEGIN
  PERFORM pg_catalog.set_config('request.jwt.claim.role', 'service_role', true);
  IF public.sarah_ai_set_primary_provider('stt', 'gemini', NULL) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Gemini must be selectable as the primary STT route';
  END IF;
  IF public.sarah_ai_set_primary_provider('tts', 'gemini', NULL) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Gemini must be selectable as the primary TTS route';
  END IF;
END;
$primary_gemini_routes$;

