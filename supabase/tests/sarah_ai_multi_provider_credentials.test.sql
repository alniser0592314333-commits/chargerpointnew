-- Multi-provider Vault credential registry security and lifecycle tests.
DO $privileges$
BEGIN
  IF has_table_privilege('anon','public.sarah_ai_provider_credentials','SELECT')
     OR has_table_privilege('authenticated','public.sarah_ai_provider_credentials','SELECT')
     OR has_table_privilege('service_role','public.sarah_ai_provider_credentials','SELECT') THEN
    RAISE EXCEPTION 'Provider credential table must not be directly readable';
  END IF;
  IF NOT has_function_privilege('authenticated','public.sarah_ai_list_provider_credentials()','EXECUTE')
     OR has_function_privilege('anon','public.sarah_ai_list_provider_credentials()','EXECUTE')
     OR has_function_privilege('service_role','public.sarah_ai_list_provider_credentials()','EXECUTE') THEN
    RAISE EXCEPTION 'Provider list RPC grants are incorrect';
  END IF;
  IF NOT has_function_privilege('authenticated','public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text)','EXECUTE')
     OR has_function_privilege('anon','public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text)','EXECUTE')
     OR has_function_privilege('service_role','public.sarah_ai_save_provider_credential(text,text,text,jsonb,jsonb,integer,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Provider save RPC grants are incorrect';
  END IF;
  IF NOT has_function_privilege('authenticated','public.sarah_ai_set_provider_credential_state(text,text,boolean,text,boolean)','EXECUTE')
     OR has_function_privilege('anon','public.sarah_ai_set_provider_credential_state(text,text,boolean,text,boolean)','EXECUTE')
     OR has_function_privilege('service_role','public.sarah_ai_set_provider_credential_state(text,text,boolean,text,boolean)','EXECUTE') THEN
    RAISE EXCEPTION 'Provider enable RPC grants are incorrect';
  END IF;
  IF has_function_privilege('authenticated','public.sarah_ai_get_provider_credential(text,text)','EXECUTE')
     OR NOT has_function_privilege('service_role','public.sarah_ai_get_provider_credential(text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Provider secret retrieval must be service-role only';
  END IF;
END;
$privileges$;

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.role','authenticated',false);
SELECT set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000001',false);
SELECT set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000001',false);

DO $save$
DECLARE v_result jsonb;
BEGIN
  v_result := public.sarah_ai_save_provider_credential(
    'groq','llm','llama-3.3-70b-versatile',
    '{"temperature":0.2,"maxOutputTokens":2048,"timeoutMs":15000}'::jsonb,
    '{}'::jsonb,10,'groq-test-key-01234567890123456789'
  );
  IF v_result->>'saved' <> 'true' OR v_result->>'enabled' <> 'false' THEN
    RAISE EXCEPTION 'Provider credential must save disabled pending a connection test';
  END IF;

  v_result := public.sarah_ai_list_provider_credentials();
  IF jsonb_array_length(v_result) <> 1
     OR v_result->0->>'provider_id' <> 'groq'
     OR v_result->0->>'has_api_key' <> 'true'
     OR v_result->0->>'priority' <> '10'
     OR v_result->0 ? 'secret_id'
     OR v_result->0 ? 'api_key' THEN
    RAISE EXCEPTION 'Safe provider list leaked a secret or returned incorrect metadata';
  END IF;

  BEGIN
    PERFORM public.sarah_ai_set_provider_credential_state('groq','llm',true,NULL);
    RAISE EXCEPTION 'Provider was enabled before a successful connection test';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  PERFORM public.sarah_ai_set_provider_credential_state('groq','llm',false,'connected');
  PERFORM public.sarah_ai_set_provider_credential_state('groq','llm',true,NULL);
  v_result := public.sarah_ai_list_provider_credentials();
  IF v_result->0->>'enabled' <> 'true' THEN
    RAISE EXCEPTION 'Tested provider could not be enabled';
  END IF;

  PERFORM public.sarah_ai_save_provider_credential(
    'openai','llm','gpt-4.1-mini','{}'::jsonb,'{}'::jsonb,
    50,'openai-test-key-01234567890123456789'
  );
  PERFORM public.sarah_ai_set_provider_credential_state('openai','llm',false,'connected');
  BEGIN
    PERFORM public.sarah_ai_set_provider_credential_state('openai','llm',true,NULL,false);
    RAISE EXCEPTION 'OpenAI was enabled without explicit cost approval';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM public.sarah_ai_set_provider_credential_state('openai','llm',true,NULL,true);
  PERFORM public.sarah_ai_save_provider_credential(
    'groq','llm','llama-3.3-70b-versatile','{}'::jsonb,'{}'::jsonb,
    10,'groq-rotated-key-01234567890123456789'
  );
  BEGIN
    PERFORM public.sarah_ai_save_provider_credential(
      'cloudflare','stt','@cf/openai/whisper-large-v3-turbo','{}'::jsonb,'{}'::jsonb,
      30,'cloudflare-test-token-123456789'
    );
    RAISE EXCEPTION 'Cloudflare credential accepted without required Account ID';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
END;
$save$;
RESET ROLE;

DO $approval_audit$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.sarah_ai_provider_credentials
    WHERE provider_id = 'openai' AND service_type = 'llm'
      AND enabled IS TRUE AND cost_approved_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'OpenAI cost approval was not persisted before enabling';
  END IF;
END;
$approval_audit$;

SET ROLE service_role;
SELECT set_config('request.jwt.claim.role','service_role',false);
DO $secret$
DECLARE v_result jsonb;
BEGIN
  v_result := public.sarah_ai_get_provider_credential('groq','llm');
  IF v_result->>'api_key' <> 'groq-rotated-key-01234567890123456789'
     OR v_result->>'provider_id' <> 'groq' THEN
    RAISE EXCEPTION 'Service role did not retrieve the rotated Vault credential';
  END IF;
  IF (SELECT count(*) FROM vault.decrypted_secrets) <> 2 THEN
    RAISE EXCEPTION 'Credential rotation must update the existing Vault secret';
  END IF;
END;
$secret$;
RESET ROLE;

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.role','authenticated',false);
SELECT set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000008',false);
SELECT set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000008',false);
DO $denied$
BEGIN
  BEGIN
    PERFORM public.sarah_ai_list_provider_credentials();
    RAISE EXCEPTION 'Admin without ai:manage read provider credentials';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$denied$;
RESET ROLE;

INSERT INTO public.admin_custom_permissions(admin_id,permission,is_grant)
VALUES ('00000000-0000-4000-8000-000000000008','ai:manage',true);
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.role','authenticated',false);
SELECT set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000008',false);
SELECT set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000008',false);
DO $manager$
BEGIN
  IF jsonb_array_length(public.sarah_ai_list_provider_credentials()) <> 2 THEN
    RAISE EXCEPTION 'Admin with explicit ai:manage could not list providers';
  END IF;
END;
$manager$;

SELECT public.sarah_ai_delete_provider_credential('groq','llm');
SELECT public.sarah_ai_delete_provider_credential('openai','llm');
RESET ROLE;
DO $deleted$
BEGIN
  IF EXISTS (SELECT 1 FROM public.sarah_ai_provider_credentials) THEN
    RAISE EXCEPTION 'Provider metadata was not deleted';
  END IF;
  IF EXISTS (SELECT 1 FROM vault.secrets) THEN
    RAISE EXCEPTION 'Provider Vault secret was not deleted';
  END IF;
END;
$deleted$;
