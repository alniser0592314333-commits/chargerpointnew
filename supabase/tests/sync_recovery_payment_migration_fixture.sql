CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid()
RETURNS UUID
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', TRUE), '')::UUID;
$$;
GRANT USAGE ON SCHEMA auth TO authenticated;
GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;

CREATE OR REPLACE FUNCTION public.assert_my_account_session_active()
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('test.account_session_active', TRUE) = 'false' THEN
    RAISE EXCEPTION 'Authentication session is revoked, expired, or unavailable' USING ERRCODE = '28000';
  END IF;
END;
$$;

CREATE TABLE public.admins (
  id UUID PRIMARY KEY,
  auth_user_id UUID UNIQUE NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE public.customers (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  notes TEXT NOT NULL DEFAULT '',
  debt_limit_minor BIGINT NOT NULL DEFAULT 0,
  charger_fee_exempt BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE public.change_log (
  sequence_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type TEXT NOT NULL,
  entity_id UUID NOT NULL,
  action TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::JSONB,
  version INTEGER,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE OR REPLACE FUNCTION public.execute_canonical_sync_command(
  p_command_id UUID,
  p_command_type TEXT,
  p_payload JSONB,
  p_payload_hash TEXT,
  p_device_id TEXT,
  p_actor_id UUID
)
RETURNS JSONB
LANGUAGE sql
AS $$
  SELECT jsonb_build_object(
    'commandId', p_command_id,
    'commandType', p_command_type,
    'payload', p_payload,
    'payloadHash', p_payload_hash,
    'deviceId', p_device_id,
    'authUserId', p_actor_id
  );
$$;

CREATE OR REPLACE FUNCTION public.execute_canonical_sync_command_unlocked(
  p_command_id UUID,
  p_command_type TEXT,
  p_payload JSONB,
  p_payload_hash TEXT,
  p_device_id TEXT,
  p_actor_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_command_type = 'CREATE_CUSTOMER' AND p_payload ? 'id' THEN
    INSERT INTO public.customers (
      id, name, phone, status, notes, debt_limit_minor, charger_fee_exempt, is_active
    ) VALUES (
      (p_payload->>'id')::UUID,
      COALESCE(p_payload->>'name', ''),
      NULLIF(p_payload->>'phone', ''),
      'ACTIVE',
      COALESCE(p_payload->>'notes', ''),
      COALESCE((p_payload->>'debtLimitMinor')::BIGINT, 0),
      COALESCE((p_payload->>'chargerFeeExempt')::BOOLEAN, FALSE),
      TRUE
    )
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name,
      phone = EXCLUDED.phone,
      notes = EXCLUDED.notes,
      debt_limit_minor = EXCLUDED.debt_limit_minor,
      charger_fee_exempt = EXCLUDED.charger_fee_exempt;
  END IF;

  RETURN jsonb_build_object(
    'commandId', p_command_id,
    'commandType', p_command_type,
    'payload', p_payload,
    'payloadHash', p_payload_hash,
    'deviceId', p_device_id,
    'actorId', p_actor_id
  );
END;
$$;

-- Match the public RPC wrapper in production: the wrapper delegates to the
-- session-guarded implementation after validating the current session.
CREATE OR REPLACE FUNCTION public.execute_sync_command(
  p_command_id UUID,
  p_command_type TEXT,
  p_aggregate_type TEXT DEFAULT NULL,
  p_aggregate_id UUID DEFAULT NULL,
  p_payload JSONB DEFAULT '{}'::JSONB,
  p_expected_version INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  PERFORM public.assert_my_account_session_active();
  RETURN public.execute_sync_command__session_guarded_impl($1, $2, $3, $4, $5, $6);
END;
$$;

CREATE TABLE public.processed_commands (
  command_id UUID PRIMARY KEY,
  command_type TEXT NOT NULL,
  actor_admin_id UUID NOT NULL,
  result_payload JSONB NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE public.payments (
  id UUID PRIMARY KEY,
  command_id UUID NOT NULL,
  customer_id UUID NOT NULL,
  amount_minor BIGINT NOT NULL,
  payment_method TEXT NOT NULL,
  reference TEXT,
  actor_admin_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE public.financial_ledger (
  id UUID PRIMARY KEY,
  event_type TEXT NOT NULL,
  amount_minor BIGINT NOT NULL,
  customer_id UUID NOT NULL,
  actor_admin_id UUID NOT NULL,
  reference_id UUID NOT NULL
);
CREATE TABLE public.payment_allocations (
  id UUID PRIMARY KEY,
  payment_id UUID NOT NULL,
  order_item_id UUID,
  order_id UUID,
  allocated_amount_minor BIGINT NOT NULL,
  created_at TIMESTAMPTZ
);

ALTER TABLE public.processed_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.financial_ledger ENABLE ROW LEVEL SECURITY;

INSERT INTO public.admins (id, auth_user_id, is_active) VALUES
  ('11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', TRUE),
  ('22222222-2222-4222-8222-222222222222', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', TRUE);

INSERT INTO public.processed_commands (command_id, command_type, actor_admin_id, result_payload, processed_at)
VALUES (
  '33333333-3333-4333-8333-333333333333',
  'CREATE_PAYMENT',
  '11111111-1111-4111-8111-111111111111',
  '{"paymentId":"77777777-7777-4777-8777-777777777777","totalAmountMinor":1300}'::jsonb,
  '2026-12-01T13:47:48Z'
);

INSERT INTO public.payments (id, command_id, customer_id, amount_minor, payment_method, reference, actor_admin_id, created_at)
VALUES (
  '77777777-7777-4777-8777-777777777777',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
  1300,
  'CASH',
  'cash received',
  '11111111-1111-4111-8111-111111111111',
  '2026-12-01T13:47:47Z'
);

INSERT INTO public.financial_ledger (id, event_type, amount_minor, customer_id, actor_admin_id, reference_id)
VALUES (
  '55555555-5555-4555-8555-555555555555',
  'PAYMENT',
  1300,
  '44444444-4444-4444-8444-444444444444',
  '11111111-1111-4111-8111-111111111111',
  '77777777-7777-4777-8777-777777777777'
);
