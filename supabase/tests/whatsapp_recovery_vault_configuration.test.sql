BEGIN;

SET LOCAL request.jwt.claim.role = 'service_role';
SELECT public.whatsapp_recovery_save_config(
  '{
    "accessToken":"test_access_token_value_0123456789",
    "phoneNumberId":"123456789012345",
    "graphApiVersion":"v27.0",
    "templateName":"chargerpoint_recovery",
    "templateLanguage":"ar",
    "webhookVerifyToken":"test_verify_token_123456",
    "appSecret":"0123456789abcdef0123456789abcdef"
  }'::jsonb,
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid
);

DO $test$
DECLARE
  v_config jsonb;
  v_status jsonb;
  v_secret_count integer;
BEGIN
  v_config := public.whatsapp_recovery_get_config();
  IF v_config->>'accessToken' <> 'test_access_token_value_0123456789'
     OR v_config->>'phoneNumberId' <> '123456789012345'
     OR v_config->>'webhookVerifyToken' <> 'test_verify_token_123456' THEN
    RAISE EXCEPTION 'WhatsApp Vault configuration did not round-trip';
  END IF;

  v_status := public.whatsapp_recovery_get_status();
  IF v_status->>'configured' <> 'true'
     OR v_status->>'template_name' <> 'chargerpoint_recovery'
     OR v_status ? 'accessToken'
     OR v_status ? 'appSecret'
     OR v_status ? 'webhookVerifyToken' THEN
    RAISE EXCEPTION 'WhatsApp status leaks a secret or omits safe metadata';
  END IF;

  SELECT count(*) INTO v_secret_count FROM vault.secrets
  WHERE name = 'chargerpoint-whatsapp-recovery';
  IF v_secret_count <> 1 THEN
    RAISE EXCEPTION 'Expected one Vault secret, got %', v_secret_count;
  END IF;

  IF has_table_privilege('anon', 'public.whatsapp_recovery_configuration', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_recovery_configuration', 'SELECT')
     OR has_function_privilege('anon', 'public.whatsapp_recovery_get_config()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.whatsapp_recovery_get_config()', 'EXECUTE')
     OR has_function_privilege('anon', 'public.whatsapp_recovery_save_config(jsonb,uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.whatsapp_recovery_save_config(jsonb,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Browser roles unexpectedly have WhatsApp Vault access';
  END IF;
END;
$test$;

SELECT public.whatsapp_recovery_save_config(
  '{
    "accessToken":"rotated_access_token_value_0123456789",
    "phoneNumberId":"123456789012345",
    "graphApiVersion":"v27.0",
    "templateName":"chargerpoint_recovery",
    "templateLanguage":"ar",
    "webhookVerifyToken":"test_verify_token_123456",
    "appSecret":"0123456789abcdef0123456789abcdef"
  }'::jsonb,
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'::uuid
);

DO $rotation$
DECLARE
  v_config jsonb;
  v_secret_count integer;
BEGIN
  v_config := public.whatsapp_recovery_get_config();
  IF v_config->>'accessToken' <> 'rotated_access_token_value_0123456789' THEN
    RAISE EXCEPTION 'WhatsApp Vault secret rotation failed';
  END IF;
  SELECT count(*) INTO v_secret_count FROM vault.secrets
  WHERE name = 'chargerpoint-whatsapp-recovery';
  IF v_secret_count <> 1 THEN
    RAISE EXCEPTION 'Secret rotation created duplicate Vault entries';
  END IF;
END;
$rotation$;

ROLLBACK;
