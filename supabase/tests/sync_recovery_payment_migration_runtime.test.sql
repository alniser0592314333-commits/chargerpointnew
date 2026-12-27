DO $$
BEGIN
  IF has_function_privilege('authenticated', 'public.verify_processed_payment_for_sync_recovery(uuid,text,uuid,bigint,text,text)', 'EXECUTE') IS NOT TRUE THEN
    RAISE EXCEPTION 'authenticated must be able to execute the proof RPC';
  END IF;
  IF has_function_privilege('anon', 'public.verify_processed_payment_for_sync_recovery(uuid,text,uuid,bigint,text,text)', 'EXECUTE') IS TRUE THEN
    RAISE EXCEPTION 'anon must not be able to execute the proof RPC';
  END IF;
  IF has_table_privilege('authenticated', 'public.processed_commands', 'SELECT') IS TRUE THEN
    RAISE EXCEPTION 'authenticated must not receive direct processed_commands access';
  END IF;
END $$;

RESET ROLE;

-- Legacy POST_PAYMENT is a valid canonical payment command alias.
INSERT INTO public.processed_commands (command_id, command_type, actor_admin_id, result_payload, processed_at)
VALUES (
  'eeeeeeee-9999-4999-8999-999999999999',
  'POST_PAYMENT',
  '11111111-1111-4111-8111-111111111111',
  '{"paymentId":"eeeeeeee-8888-4888-8888-888888888888","totalAmountMinor":2100}'::jsonb,
  '2026-12-01T13:48:48Z'
);
INSERT INTO public.payments (id, command_id, customer_id, amount_minor, payment_method, reference, actor_admin_id, created_at)
VALUES (
  'eeeeeeee-8888-4888-8888-888888888888',
  'eeeeeeee-9999-4999-8999-999999999999',
  '44444444-4444-4444-8444-444444444444',
  2100,
  'CASH',
  'legacy post payment',
  '11111111-1111-4111-8111-111111111111',
  '2026-12-01T13:48:47Z'
);
INSERT INTO public.financial_ledger (id, event_type, amount_minor, customer_id, actor_admin_id, reference_id)
VALUES (
  'eeeeeeee-7777-4777-8777-777777777777',
  'PAYMENT',
  2100,
  '44444444-4444-4444-8444-444444444444',
  '11111111-1111-4111-8111-111111111111',
  'eeeeeeee-8888-4888-8888-888888888888'
);

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', FALSE);
DO $$
DECLARE
  result JSONB;
BEGIN
  result := public.verify_processed_payment_for_sync_recovery(
    '33333333-3333-4333-8333-333333333333',
    '77777777-7777-4777-8777-777777777777',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'cash received'
  );
  IF result->>'verified' <> 'true' OR (result->>'ledgerEntryCount')::BIGINT <> 1 THEN
    RAISE EXCEPTION 'Expected exact own payment and ledger evidence, got %', result;
  END IF;

  result := public.verify_processed_payment_for_sync_recovery(
    'eeeeeeee-9999-4999-8999-999999999999',
    'eeeeeeee-8888-4888-8888-888888888888',
    '44444444-4444-4444-8444-444444444444',
    2100,
    'CASH',
    'legacy post payment'
  );
  IF result->>'verified' <> 'true' OR result->>'paymentId' <> 'eeeeeeee-8888-4888-8888-888888888888' OR (result->>'ledgerEntryCount')::BIGINT <> 1 THEN
    RAISE EXCEPTION 'Legacy POST_PAYMENT must verify exactly once, got %', result;
  END IF;

  result := public.verify_processed_payment_for_sync_recovery(
    '33333333-3333-4333-8333-333333333333',
    '77777777-7777-4777-8777-777777777777',
    '44444444-4444-4444-8444-444444444444',
    1299,
    'CASH',
    'cash received'
  );
  IF result->>'verified' <> 'false' OR result->>'reason' <> 'PAYMENT_DETAILS_MISMATCH' THEN
    RAISE EXCEPTION 'Mismatched amount must not verify, got %', result;
  END IF;
END $$;
SELECT set_config('test.account_session_active', 'false', FALSE);
DO $$
BEGIN
  PERFORM public.verify_processed_payment_for_sync_recovery(
    '33333333-3333-4333-8333-333333333333',
    '77777777-7777-4777-8777-777777777777',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'cash received'
  );
  RAISE EXCEPTION 'Inactive account session must be rejected';
EXCEPTION WHEN SQLSTATE '28000' THEN
  IF SQLERRM <> 'Authentication session is revoked, expired, or unavailable' THEN RAISE; END IF;
END $$;
SELECT set_config('test.account_session_active', 'true', FALSE);
SELECT set_config('request.jwt.claim.sub', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', FALSE);
DO $$
DECLARE
  result JSONB;
BEGIN
  result := public.verify_processed_payment_for_sync_recovery(
    '33333333-3333-4333-8333-333333333333',
    'bbbbbbbb-9999-4999-8999-999999999999',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'cash received'
  );
  IF result->>'verified' <> 'false' OR result->>'reason' <> 'PAYMENT_COMMAND_ID_NOT_VERIFIABLE' OR result ? 'safeToRetry' THEN
    RAISE EXCEPTION 'A different admin must not see or replay another admin command, got %', result;
  END IF;
END $$;
RESET ROLE;

-- A command ID owned by a different account is not a safe absence proof.
INSERT INTO public.processed_commands (command_id, command_type, actor_admin_id, result_payload, processed_at)
VALUES (
  'aaaaaaaa-9999-4999-8999-999999999999',
  'CREATE_PAYMENT',
  '22222222-2222-4222-8222-222222222222',
  '{"paymentId":"aaaaaaaa-8888-4888-8888-888888888888"}'::jsonb,
  '2026-12-01T13:47:48Z'
);
INSERT INTO public.payments (id, command_id, customer_id, amount_minor, payment_method, reference, actor_admin_id, created_at)
VALUES (
  'aaaaaaaa-8888-4888-8888-888888888888',
  'aaaaaaaa-9999-4999-8999-999999999999',
  '44444444-4444-4444-8444-444444444444',
  1300,
  'CASH',
  'cash received',
  '22222222-2222-4222-8222-222222222222',
  '2026-12-01T13:47:47Z'
);

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', FALSE);
DO $$
DECLARE
  result JSONB;
BEGIN
  result := public.verify_processed_payment_for_sync_recovery(
    'aaaaaaaa-9999-4999-8999-999999999999',
    'aaaaaaaa-8888-4888-8888-888888888888',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'cash received'
  );
  IF result->>'verified' <> 'false' OR result->>'reason' <> 'PAYMENT_COMMAND_ID_NOT_VERIFIABLE' OR result ? 'safeToRetry' THEN
    RAISE EXCEPTION 'A command ID owned by another account must not be marked safe to retry, got %', result;
  END IF;
END $$;
RESET ROLE;

-- A ledger entry without a payment row is also inconclusive; never authorize replay.
INSERT INTO public.financial_ledger (id, event_type, amount_minor, customer_id, actor_admin_id, reference_id)
VALUES (
  'eeeeeeee-1111-4111-8111-111111111111',
  'PAYMENT',
  1300,
  '44444444-4444-4444-8444-444444444444',
  '11111111-1111-4111-8111-111111111111',
  'eeeeeeee-2222-4222-8222-222222222222'
);

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', FALSE);
DO $$
DECLARE
  result JSONB;
BEGIN
  result := public.verify_processed_payment_for_sync_recovery(
    'eeeeeeee-3333-4333-8333-333333333333',
    'eeeeeeee-2222-4222-8222-222222222222',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'ledger only'
  );
  IF result->>'verified' <> 'false'
     OR result->>'reason' <> 'PAYMENT_LEDGER_EXISTS_WITHOUT_PAYMENT'
     OR result ? 'safeToRetry' THEN
    RAISE EXCEPTION 'A payment ledger row without its payment row must never be marked safe to retry, got %', result;
  END IF;
END $$;
RESET ROLE;

-- A processed idempotency row without its payment row is a server integrity
-- mismatch, not proof of absence. The RPC must explain it and never allow replay.
INSERT INTO public.processed_commands (command_id, command_type, actor_admin_id, result_payload, processed_at)
VALUES (
  'fefefefe-9999-4999-8999-999999999999',
  'POST_PAYMENT',
  '11111111-1111-4111-8111-111111111111',
  '{"paymentId":"fefefefe-8888-4888-8888-888888888888"}'::jsonb,
  '2026-12-01T13:47:48Z'
);
INSERT INTO public.change_log (entity_type, entity_id, action, payload, changed_at)
VALUES
  ('payments', 'fefefefe-8888-4888-8888-888888888888', 'DELETE',
   '{"customer_id":"44444444-4444-4444-8444-444444444444"}'::jsonb, '2026-12-02T10:00:00Z'),
  ('customers', '44444444-4444-4444-8444-444444444444', 'DELETE',
   '{}'::jsonb, '2026-12-02T10:00:00Z');

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', FALSE);
DO $$
DECLARE
  result JSONB;
BEGIN
  result := public.verify_processed_payment_for_sync_recovery(
    'fefefefe-9999-4999-8999-999999999999',
    'fefefefe-8888-4888-8888-888888888888',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'legacy missing row'
  );
  IF result->>'verified' <> 'false'
     OR result->>'reason' <> 'PAYMENT_REMOVED_WITH_DELETED_CUSTOMER'
     OR result->>'paymentRowCount' <> '0'
     OR result->>'ledgerEntryCount' <> '0'
     OR result ? 'safeToRetry' THEN
    RAISE EXCEPTION 'A payment removed with its deleted customer must remain protected, got %', result;
  END IF;
END $$;
RESET ROLE;

-- Without deletion evidence, a processed command with no payment remains a
-- generic integrity mismatch and is still never safe to replay.
INSERT INTO public.processed_commands (command_id, command_type, actor_admin_id, result_payload, processed_at)
VALUES (
  'abababab-9999-4999-8999-999999999999',
  'POST_PAYMENT',
  '11111111-1111-4111-8111-111111111111',
  '{"paymentId":"abababab-8888-4888-8888-888888888888"}'::jsonb,
  '2026-12-03T10:00:00Z'
);

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', FALSE);
DO $$
DECLARE
  result JSONB;
BEGIN
  result := public.verify_processed_payment_for_sync_recovery(
    'abababab-9999-4999-8999-999999999999',
    'abababab-8888-4888-8888-888888888888',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'unexplained missing row'
  );
  IF result->>'verified' <> 'false'
     OR result->>'reason' <> 'PROCESSED_COMMAND_WITHOUT_PAYMENT'
     OR result ? 'safeToRetry' THEN
    RAISE EXCEPTION 'An unexplained processed payment without its row must remain protected, got %', result;
  END IF;
END $$;
RESET ROLE;

-- A command ID already consumed by another command type for the same actor
-- is also a collision, not proof that a payment command may safely reuse it.
INSERT INTO public.processed_commands (command_id, command_type, actor_admin_id, result_payload, processed_at)
VALUES (
  'cccccccc-9999-4999-8999-999999999999',
  'CREATE_CUSTOMER_CREDIT',
  '11111111-1111-4111-8111-111111111111',
  '{}'::jsonb,
  '2026-12-01T13:47:48Z'
);

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', FALSE);
DO $$
DECLARE
  result JSONB;
BEGIN
  result := public.verify_processed_payment_for_sync_recovery(
    'cccccccc-9999-4999-8999-999999999999',
    'cccccccc-8888-4888-8888-888888888888',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'cash received'
  );
  IF result->>'verified' <> 'false'
     OR result->>'reason' <> 'PAYMENT_COMMAND_ID_NOT_VERIFIABLE'
     OR result ? 'safeToRetry' THEN
    RAISE EXCEPTION 'A same-actor command ID used by another command type must not be retryable, got %', result;
  END IF;
END $$;
RESET ROLE;

-- An existing payment row without its idempotency record must never be treated
-- as absent and replayed. A command with neither record is the only safe absence proof.
INSERT INTO public.payments (id, command_id, customer_id, amount_minor, payment_method, reference, actor_admin_id, created_at)
VALUES (
  '88888888-8888-4888-8888-888888888888',
  '99999999-9999-4999-8999-999999999999',
  '44444444-4444-4444-8444-444444444444',
  1300,
  'CASH',
  'cash received',
  '11111111-1111-4111-8111-111111111111',
  '2026-12-01T13:47:49Z'
);

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', FALSE);
DO $$
DECLARE
  result JSONB;
BEGIN
  result := public.verify_processed_payment_for_sync_recovery(
    '99999999-9999-4999-8999-999999999999',
    '88888888-8888-4888-8888-888888888888',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'cash received'
  );
  IF result->>'verified' <> 'false' OR result->>'reason' <> 'PAYMENT_EXISTS_WITHOUT_PROCESSED_COMMAND' THEN
    RAISE EXCEPTION 'An orphan payment row must not be treated as safe absence, got %', result;
  END IF;

  result := public.verify_processed_payment_for_sync_recovery(
    'dddddddd-9999-4999-8999-999999999999',
    'dddddddd-8888-4888-8888-888888888888',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'cash received'
  );
  IF result->>'verified' <> 'false' OR result->>'reason' <> 'PAYMENT_AND_PROCESSED_COMMAND_NOT_FOUND' OR result->>'safeToRetry' <> 'true' THEN
    RAISE EXCEPTION 'Only proven absence of both records may be marked safe to retry, got %', result;
  END IF;

  result := public.verify_processed_payment_for_sync_recovery(
    'bbbbbbbb-9999-4999-8999-999999999999',
    '77777777-7777-4777-8777-777777777777',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'cash received'
  );
  IF result->>'verified' <> 'false' OR result->>'reason' <> 'PAYMENT_ID_COLLISION' THEN
    RAISE EXCEPTION 'An existing payment ID collision must not be considered safe absence, got %', result;
  END IF;
END $$;
RESET ROLE;

INSERT INTO public.financial_ledger (id, event_type, amount_minor, customer_id, actor_admin_id, reference_id)
VALUES (
  '66666666-6666-4666-8666-666666666666',
  'PAYMENT',
  1300,
  '44444444-4444-4444-8444-444444444444',
  '11111111-1111-4111-8111-111111111111',
  '77777777-7777-4777-8777-777777777777'
);

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', FALSE);
DO $$
DECLARE
  result JSONB;
BEGIN
  result := public.verify_processed_payment_for_sync_recovery(
    '33333333-3333-4333-8333-333333333333',
    '77777777-7777-4777-8777-777777777777',
    '44444444-4444-4444-8444-444444444444',
    1300,
    'CASH',
    'cash received'
  );
  IF result->>'verified' <> 'false' OR result->>'reason' <> 'PAYMENT_LEDGER_NOT_EXACTLY_ONCE' THEN
    RAISE EXCEPTION 'Duplicate ledger evidence must not verify, got %', result;
  END IF;
END $$;
RESET ROLE;
