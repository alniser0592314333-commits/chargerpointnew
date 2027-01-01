-- Sarah Live Vault configuration behavioral and permission tests.
-- Runs only in the disposable PostgreSQL fixture used by CI.

BEGIN;

DO $privileges$
BEGIN
  IF has_table_privilege('anon', 'public.sarah_live_provider_config', 'SELECT')
     OR has_table_privilege('authenticated', 'public.sarah_live_provider_config', 'SELECT')
     OR has_table_privilege('service_role', 'public.sarah_live_provider_config', 'SELECT') THEN
    RAISE EXCEPTION 'Browser and service roles must not read Sarah Live config table directly';
  END IF;
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity
          FROM pg_class WHERE oid = 'public.sarah_live_provider_config'::regclass) THEN
    RAISE EXCEPTION 'Sarah Live config table must enforce RLS';
  END IF;
  IF has_function_privilege('anon', 'public.sarah_live_read_provider_config()', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.sarah_live_read_provider_config()', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.sarah_live_read_provider_config()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Sarah Live safe config read grants are incorrect';
  END IF;
  IF has_function_privilege('anon', 'public.sarah_live_save_provider_config(text,text)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.sarah_live_save_provider_config(text,text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.sarah_live_save_provider_config(text,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Sarah Live config save grants are incorrect';
  END IF;
  IF has_function_privilege('authenticated', 'public.sarah_live_get_provider_secret()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.sarah_live_get_provider_secret()', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.sarah_live_get_provider_secret()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Sarah Live secret retrieval must be service-role-only';
  END IF;
  IF has_function_privilege('anon', 'public.sarah_live_set_provider_state(boolean,text)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.sarah_live_set_provider_state(boolean,text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.sarah_live_set_provider_state(boolean,text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Sarah Live state update grants are incorrect';
  END IF;
  IF has_function_privilege('anon', 'public.sarah_live_delete_provider_config()', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.sarah_live_delete_provider_config()', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.sarah_live_delete_provider_config()', 'EXECUTE') THEN
    RAISE EXCEPTION 'Sarah Live delete grants are incorrect';
  END IF;
END;
$privileges$;

-- Super Admin can save and read safe metadata, but cannot enable before testing.
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', false);
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', false);
SELECT set_config('request.jwt.claim.session_id', '20000000-0000-4000-8000-000000000001', false);

DO $save$
DECLARE
  v_result jsonb;
BEGIN
  v_result := public.sarah_live_read_provider_config();
  IF v_result IS NOT NULL THEN
    RAISE EXCEPTION 'New Sarah Live config should be absent before first save';
  END IF;

  v_result := public.sarah_live_save_provider_config(
    'gemini-live-test-key-012345678901234567890123',
    'gemini-live-1'
  );
  IF v_result->>'saved' <> 'true'
     OR v_result->>'has_api_key' <> 'true'
     OR v_result->>'enabled' <> 'false' THEN
    RAISE EXCEPTION 'Sarah Live key save returned an unexpected result';
  END IF;

  v_result := public.sarah_live_read_provider_config();
  IF v_result->>'provider_id' <> 'gemini_live'
     OR v_result->>'model_id' <> 'gemini-live-1'
     OR v_result->>'has_api_key' <> 'true'
     OR v_result ? 'api_key'
     OR v_result ? 'secret_id' THEN
    RAISE EXCEPTION 'Sarah Live safe metadata read leaked a secret or returned invalid config';
  END IF;

  BEGIN
    PERFORM public.sarah_live_set_provider_state(true, NULL);
    RAISE EXCEPTION 'Sarah Live enabled without a successful test';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;

  PERFORM public.sarah_live_set_provider_state(false, 'connected');
  PERFORM public.sarah_live_set_provider_state(true, NULL);
  v_result := public.sarah_live_read_provider_config();
  IF v_result->>'enabled' <> 'true'
     OR v_result->>'last_test_status' <> 'connected' THEN
    RAISE EXCEPTION 'Sarah Live did not enable after a successful test';
  END IF;
END;
$save$;
RESET ROLE;

-- The decrypted key is readable only through the service-role RPC.
SET ROLE service_role;
SELECT set_config('request.jwt.claim.role', 'service_role', false);
DO $secret_read$
DECLARE v_result jsonb;
BEGIN
  v_result := public.sarah_live_get_provider_secret();
  IF v_result->>'api_key' <> 'gemini-live-test-key-012345678901234567890123'
     OR v_result->>'enabled' <> 'true'
     OR v_result->>'model_id' <> 'gemini-live-1' THEN
    RAISE EXCEPTION 'Sarah Live Vault secret retrieval failed';
  END IF;
END;
$secret_read$;
RESET ROLE;

-- A manager with ai:manage (but not ai:use) can administer the dedicated key.
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', false);
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000007', false);
SELECT set_config('request.jwt.claim.session_id', '20000000-0000-4000-8000-000000000007', false);
DO $manage_only$
DECLARE v_result jsonb;
BEGIN
  v_result := public.sarah_live_read_provider_config();
  IF v_result->>'has_api_key' <> 'true' THEN
    RAISE EXCEPTION 'Explicit ai:manage permission could not read Sarah Live settings';
  END IF;
  PERFORM public.sarah_live_save_provider_config(
    'gemini-live-rotated-key-012345678901234567890123',
    'gemini-live-1'
  );
END;
$manage_only$;
RESET ROLE;

-- A manager with ai:use only cannot read or change the provider key.
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', false);
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000008', false);
SELECT set_config('request.jwt.claim.session_id', '20000000-0000-4000-8000-000000000008', false);
DO $use_only$
BEGIN
  BEGIN
    PERFORM public.sarah_live_read_provider_config();
    RAISE EXCEPTION 'ai:use-only manager unexpectedly read Sarah Live settings';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    PERFORM public.sarah_live_save_provider_config(
      'gemini-live-unauthorized-key-012345678901234567890123',
      'gemini-live-1'
    );
    RAISE EXCEPTION 'ai:use-only manager unexpectedly changed Sarah Live settings';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END;
$use_only$;
RESET ROLE;

-- Rotation must keep one Vault entry and deletion must remove it.
SET ROLE service_role;
SELECT set_config('request.jwt.claim.role', 'service_role', false);
DO $rotation_secret$
DECLARE v_result jsonb;
BEGIN
  v_result := public.sarah_live_get_provider_secret();
  IF v_result->>'api_key' <> 'gemini-live-rotated-key-012345678901234567890123' THEN
    RAISE EXCEPTION 'Sarah Live Vault key rotation failed';
  END IF;
END;
$rotation_secret$;
RESET ROLE;

-- Inspect Vault row count only as the disposable fixture's database owner;
-- service_role intentionally has no direct SELECT privilege on vault.secrets.
DO $rotation_count$
DECLARE v_secret_count integer;
BEGIN
  SELECT count(*) INTO v_secret_count FROM vault.secrets WHERE name = 'sarah-live-gemini-api-key';
  IF v_secret_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one Sarah Live Vault secret after rotation, got %', v_secret_count;
  END IF;
END;
$rotation_count$;

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', false);
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', false);
SELECT set_config('request.jwt.claim.session_id', '20000000-0000-4000-8000-000000000001', false);
SELECT public.sarah_live_delete_provider_config();
RESET ROLE;

DO $deleted$
BEGIN
  IF EXISTS (SELECT 1 FROM public.sarah_live_provider_config) THEN
    RAISE EXCEPTION 'Sarah Live provider config was not deleted';
  END IF;
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'sarah-live-gemini-api-key') THEN
    RAISE EXCEPTION 'Sarah Live Vault secret was not deleted';
  END IF;
END;
$deleted$;

ROLLBACK;
