-- Disposable financial tables/columns for Sarah payment-allocation reconciliation tests.
-- This fixture is used only by the isolated PostgreSQL migration workflow.
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'UNPAID',
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS financially_recognized_at timestamptz;

CREATE TABLE IF NOT EXISTS public.payments (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES public.customers(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  payment_method text NOT NULL DEFAULT 'CASH',
  reference text,
  actor_admin_id uuid,
  command_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES public.payments(id),
  order_item_id uuid REFERENCES public.order_items(id),
  order_id uuid REFERENCES public.orders(id),
  allocated_amount_minor bigint NOT NULL CHECK (allocated_amount_minor > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (order_item_id IS NOT NULL OR order_id IS NOT NULL)
);

-- The provider-migration harness has no real administrator BIN secret store.
-- Keep this deterministic test double isolated to the disposable CI database.
CREATE OR REPLACE FUNCTION public.verify_admin_bin(p_bin text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT p_bin='1234';
$function$;

-- The isolated Sarah provider database intentionally starts from a minimal schema.
-- The canonical dispatcher reads the reset generation, so provide the same
-- system-settings shape used by the application before financial runtime tests.
CREATE TABLE IF NOT EXISTS public.system_settings (
  key text PRIMARY KEY,
  value_type text,
  value_string text,
  value_number bigint,
  value_boolean boolean,
  value_json jsonb,
  updated_at timestamptz,
  updated_by uuid
);
INSERT INTO public.system_settings(key, value_number)
VALUES ('server_reset_generation', 1)
ON CONFLICT (key) DO UPDATE
SET value_number = EXCLUDED.value_number;

-- Match Supabase's auth.role() helper in this disposable PostgreSQL harness.
-- The dispatcher uses it to distinguish trusted service-role auto-delivery.
CREATE OR REPLACE FUNCTION auth.role()
RETURNS text
LANGUAGE sql
STABLE
AS $function$
  SELECT NULLIF(current_setting('request.jwt.claim.role', true), '');
$function$;

-- The canonical dispatcher requires a durable idempotency record for each command.
-- Keep this table local to the disposable PostgreSQL harness.
CREATE TABLE IF NOT EXISTS public.processed_commands (
  command_id uuid PRIMARY KEY,
  command_type text NOT NULL,
  actor_admin_id uuid,
  payload_hash text NOT NULL,
  result_payload jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The canonical financial dispatcher records the administrator responsible
-- for credit adjustments; mirror that production ledger column in this harness.
ALTER TABLE public.financial_ledger
  ADD COLUMN IF NOT EXISTS actor_admin_id uuid;

-- The financial postcondition test seeds versioned pending QR submissions.
ALTER TABLE public.qr_payment_submissions
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

-- Session-registry test double for the isolated financial approval path.
-- Full account-session lifecycle and revocation behavior are tested separately.
CREATE OR REPLACE FUNCTION public.is_my_account_session_active()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT auth.uid() IS NOT NULL
     AND NULLIF(current_setting('request.jwt.claim.session_id', true), '') IS NOT NULL;
$function$;
REVOKE ALL ON FUNCTION public.is_my_account_session_active() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_my_account_session_active() TO authenticated;
