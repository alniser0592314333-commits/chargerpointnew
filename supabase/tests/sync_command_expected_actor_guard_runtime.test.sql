\\set ON_ERROR_STOP on
BEGIN;

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', TRUE);

DO $expected_actor_guard$
DECLARE
  result JSONB;
BEGIN
  BEGIN
    PERFORM public.execute_sync_command__session_guarded_impl(
      'aaaaaaaa-1111-4111-8111-111111111111',
      'CREATE_CUSTOMER',
      NULL,
      NULL,
      '{"_expectedActorAdminId":"22222222-2222-4222-8222-222222222222","deviceId":"admin-a-device","payloadHash":"legacy-compatible-hash"}'::jsonb,
      NULL
    );
    RAISE EXCEPTION 'Expected account mismatch to be rejected before canonical dispatch';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'ACTIVE_ACCOUNT_CHANGED_DURING_SYNC' THEN
      RAISE;
    END IF;
  END;

  BEGIN
    PERFORM public.execute_sync_command__session_guarded_impl(
      'aaaaaaaa-3333-4333-8333-333333333333',
      'CREATE_CUSTOMER',
      NULL,
      NULL,
      '{"deviceId":"legacy-client-without-owner","payloadHash":"legacy-compatible-hash"}'::jsonb,
      NULL
    );
    RAISE EXCEPTION 'Expected a missing owner identity to be rejected before canonical dispatch';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM <> 'EXPECTED_ACTOR_ADMIN_ID_REQUIRED' THEN
      RAISE;
    END IF;
  END;

  result := public.execute_sync_command__session_guarded_impl(
    'aaaaaaaa-2222-4222-8222-222222222222',
    'CREATE_CUSTOMER',
    NULL,
    NULL,
    '{"_expectedActorAdminId":"11111111-1111-4111-8111-111111111111","deviceId":"admin-a-device","payloadHash":"legacy-compatible-hash"}'::jsonb,
    NULL
  );

  IF result->>'authUserId' <> 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' THEN
    RAISE EXCEPTION 'Canonical dispatch did not retain the authenticated Supabase identity: %', result;
  END IF;
  IF result->'payload' ? '_expectedActorAdminId' THEN
    RAISE EXCEPTION 'Guard-only actor metadata leaked into the business payload: %', result;
  END IF;
  IF result->'payload'->>'deviceId' <> 'admin-a-device' THEN
    RAISE EXCEPTION 'Business payload changed while stripping guard metadata: %', result;
  END IF;
  IF NULLIF(result->>'payloadHash', '') IS NULL THEN
    RAISE EXCEPTION 'Canonical payload hash was not generated: %', result;
  END IF;
END
$expected_actor_guard$;

RESET ROLE;
ROLLBACK;
