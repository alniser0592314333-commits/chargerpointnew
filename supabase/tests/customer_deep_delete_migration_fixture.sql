\set ON_ERROR_STOP on

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

DO $roles$
BEGIN
  CREATE ROLE anon NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$roles$;
DO $roles$
BEGIN
  CREATE ROLE authenticated NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$roles$;
DO $roles$
BEGIN
  CREATE ROLE service_role NOLOGIN BYPASSRLS;
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$roles$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE TABLE auth.sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  not_after timestamptz NOT NULL
);

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid
$$;
CREATE OR REPLACE FUNCTION auth.jwt()
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb
$$;

CREATE TABLE public.admins (
  id uuid PRIMARY KEY,
  auth_user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id),
  role text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  disabled_at timestamptz
);

CREATE TABLE public.customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  phone text,
  status text NOT NULL DEFAULT 'ACTIVE',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  version integer NOT NULL DEFAULT 1
);

CREATE TABLE public.change_log (
  sequence_id bigserial PRIMARY KEY,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  action text NOT NULL,
  payload jsonb NOT NULL,
  version integer,
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.record_canonical_change(
  p_entity_type text,p_entity_id uuid,p_action text,p_payload jsonb,p_version integer
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.change_log(entity_type,entity_id,action,payload,version)
  VALUES(p_entity_type,p_entity_id,p_action,p_payload,p_version);
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_change_capture()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RETURN coalesce(NEW,OLD);
END;
$$;

CREATE TABLE public.admin_bin_session_proofs (
  auth_session_id uuid NOT NULL,
  auth_user_id uuid NOT NULL,
  verified_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);

CREATE OR REPLACE FUNCTION public._cp_assert_active_admin_permission(p_permission text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE v_admin_id uuid;
BEGIN
  SELECT id INTO v_admin_id FROM public.admins
  WHERE auth_user_id=auth.uid() AND is_active IS TRUE AND disabled_at IS NULL
  LIMIT 1;
  IF v_admin_id IS NULL THEN RAISE EXCEPTION 'Active administrator required' USING ERRCODE='42501'; END IF;
  RETURN v_admin_id;
END;
$$;

CREATE TABLE public.customer_account_links (
  customer_id uuid PRIMARY KEY REFERENCES public.customers(id) ON DELETE CASCADE,
  auth_user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  login_email text,
  account_status text NOT NULL DEFAULT 'ACTIVE'
);
CREATE TABLE public.customer_account_sessions (
  customer_id uuid NOT NULL REFERENCES public.customer_account_links(customer_id) ON DELETE CASCADE,
  auth_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  auth_issued_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '1 day',
  revoked_at timestamptz,
  PRIMARY KEY(customer_id,session_id)
);
CREATE TABLE public.customer_account_reset_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'PENDING',
  requested_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  processed_at timestamptz,
  processed_by uuid REFERENCES public.admins(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.customer_account_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  request_id uuid REFERENCES public.customer_account_reset_requests(id) ON DELETE SET NULL,
  payload jsonb,
  is_read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  read_by uuid REFERENCES public.admins(id)
);
CREATE TABLE public.customer_account_rate_limits (
  rate_key text NOT NULL,
  action text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  window_started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(rate_key,action)
);

CREATE TABLE public.customer_activity (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  activity_type text NOT NULL,
  entity_id uuid,
  metadata jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.customer_delivery_push_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  order_item_id uuid,
  status text,
  provider_response jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.customer_history_access_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  status text,
  requested_at timestamptz DEFAULT now(),
  reviewed_at timestamptz,
  reviewed_by uuid REFERENCES public.admins(id),
  access_expires_at timestamptz
);
CREATE TABLE public.account_biometric_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_type text NOT NULL,
  subject_id uuid NOT NULL,
  auth_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  purpose text NOT NULL,
  challenge text NOT NULL,
  credential_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE TABLE public.account_biometric_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_type text NOT NULL,
  subject_id uuid NOT NULL,
  auth_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  public_key_spki text NOT NULL,
  key_alias text NOT NULL,
  device_label text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE TABLE public.customer_jawwal_biometric_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  auth_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  challenge_id uuid NOT NULL REFERENCES public.account_biometric_challenges(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.customer_jawwal_biometric_guard (
  customer_id uuid PRIMARY KEY REFERENCES public.customers(id) ON DELETE CASCADE,
  failed_attempts integer NOT NULL DEFAULT 0,
  window_started_at timestamptz,
  locked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.customer_push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  endpoint text,
  subscription jsonb,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
CREATE TABLE public.customer_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  request_type text,
  status text,
  payload jsonb,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
CREATE TABLE public.native_push_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id uuid,
  token text,
  app_variant text,
  principal_id uuid,
  customer_id uuid REFERENCES public.customers(id) ON DELETE CASCADE,
  auth_session_id text,
  platform text,
  locale text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  last_seen_at timestamptz,
  disabled_at timestamptz
);
CREATE TABLE public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid REFERENCES public.admins(id),
  customer_id uuid REFERENCES public.customers(id) ON DELETE CASCADE,
  type text,
  title text,
  message text,
  payload jsonb,
  is_read boolean DEFAULT false,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE public.sarah_ai_customer_lookup_proofs (
  auth_user_id uuid,
  auth_session_id uuid,
  customer_id uuid REFERENCES public.customers(id) ON DELETE CASCADE,
  customer_code text,
  created_at timestamptz DEFAULT now(),
  expires_at timestamptz
);
CREATE TABLE public.sarah_ai_financial_reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid,
  auth_user_id uuid,
  auth_session_id uuid,
  actor_admin_id uuid REFERENCES public.admins(id),
  customer_id uuid REFERENCES public.customers(id),
  result jsonb,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE public.sarah_ai_task_history (
  auth_user_id uuid,
  auth_session_id uuid,
  request_id uuid,
  status text,
  steps jsonb,
  succeeded_count integer DEFAULT 0,
  failed_count integer DEFAULT 0,
  not_executed_count integer DEFAULT 0,
  pending_count integer DEFAULT 0,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE public.sarah_ai_action_idempotency (
  auth_user_id uuid NOT NULL,
  auth_session_id uuid NOT NULL,
  request_id uuid NOT NULL,
  action_name text NOT NULL,
  request_payload jsonb NOT NULL,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (auth_user_id,auth_session_id,request_id)
);
CREATE TABLE public.sarah_ai_tasks (
  auth_user_id uuid NOT NULL,
  auth_session_id uuid NOT NULL,
  request_id uuid NOT NULL,
  request_hash text NOT NULL,
  status text NOT NULL,
  state jsonb NOT NULL DEFAULT '{}',
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (auth_user_id,auth_session_id,request_id)
);
CREATE TABLE public.sarah_ai_usage_windows (
  actor_auth_user_id uuid NOT NULL,
  quota_type text NOT NULL,
  window_seconds integer NOT NULL,
  window_started_at timestamptz NOT NULL,
  request_count integer NOT NULL DEFAULT 0,
  PRIMARY KEY (actor_auth_user_id,quota_type,window_seconds,window_started_at)
);

CREATE TABLE public.wallet_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  provider text NOT NULL,
  wallet_number text NOT NULL,
  display_name text,
  currency text NOT NULL DEFAULT 'ILS',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
CREATE TABLE public.wallet_activation_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL,
  status text,
  requested_at timestamptz DEFAULT now(),
  decided_at timestamptz,
  decided_by uuid REFERENCES public.admins(id),
  rejection_reason text,
  updated_at timestamptz DEFAULT now()
);
CREATE TABLE public.wallet_service_entitlements (
  customer_id uuid NOT NULL,
  service_key text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  updated_by uuid REFERENCES public.admins(id),
  PRIMARY KEY(customer_id,service_key)
);
CREATE TABLE public.wallet_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid,
  transaction_type text,
  source_wallet_id uuid REFERENCES public.wallet_accounts(id),
  destination_wallet_id uuid REFERENCES public.wallet_accounts(id),
  amount_minor bigint,
  currency text,
  idempotency_key text,
  reference text,
  note text,
  created_by_auth_user_id uuid REFERENCES auth.users(id),
  created_at timestamptz DEFAULT now()
);

CREATE TABLE public.order_cleanup_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_date date NOT NULL DEFAULT current_date,
  actor_admin_id uuid NOT NULL REFERENCES public.admins(id),
  auth_user_id uuid NOT NULL,
  reason text NOT NULL DEFAULT 'test',
  preview_hash text NOT NULL DEFAULT 'test',
  selected_order_ids uuid[] NOT NULL DEFAULT '{}',
  selected_item_ids uuid[] NOT NULL DEFAULT '{}',
  preview_snapshot jsonb NOT NULL DEFAULT '{}',
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.qr_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text,
  public_token text,
  token_type text NOT NULL,
  target_id uuid NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  expires_at timestamptz,
  created_at timestamptz DEFAULT now(),
  version integer NOT NULL DEFAULT 1
);
CREATE TABLE public.financial_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sequence_number bigint,
  event_type text NOT NULL,
  amount_minor bigint,
  order_id uuid,
  order_item_id uuid,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  actor_admin_id uuid REFERENCES public.admins(id),
  reference_id uuid,
  linked_ledger_id uuid REFERENCES public.financial_ledger(id),
  metadata jsonb,
  created_at timestamptz DEFAULT now(),
  version integer NOT NULL DEFAULT 1
);
CREATE TABLE public.goals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  target_quantity integer DEFAULT 1,
  current_progress integer DEFAULT 0,
  bonus_amount_minor bigint DEFAULT 0,
  duration_days integer DEFAULT 30,
  status text DEFAULT 'ACTIVE',
  started_at timestamptz DEFAULT now(),
  expires_at timestamptz,
  completed_at timestamptz,
  bonus_ledger_id uuid REFERENCES public.financial_ledger(id),
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  administrative_adjustment_operation_id uuid REFERENCES public.order_cleanup_operations(id)
);
CREATE TABLE public.order_cleanup_goal_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES public.order_cleanup_operations(id) ON DELETE RESTRICT,
  goal_id uuid NOT NULL REFERENCES public.goals(id) ON DELETE RESTRICT,
  original_bonus_ledger_id uuid NOT NULL REFERENCES public.financial_ledger(id) ON DELETE RESTRICT,
  reversal_ledger_id uuid NOT NULL REFERENCES public.financial_ledger(id) ON DELETE RESTRICT,
  removed_progress integer NOT NULL DEFAULT 0,
  remaining_progress integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.order_cleanup_archive (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES public.order_cleanup_operations(id) ON DELETE RESTRICT,
  entity_type text NOT NULL,
  original_entity_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  original_payload jsonb NOT NULL DEFAULT '{}',
  archived_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.goal_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  requested_target integer,
  status text,
  reviewed_by uuid REFERENCES public.admins(id),
  reviewed_at timestamptz,
  rejection_reason text,
  resulting_goal_id uuid REFERENCES public.goals(id),
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  version integer NOT NULL DEFAULT 1
);
CREATE TABLE public.order_customer_transfer_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  source_customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  target_customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  actor_admin_id uuid NOT NULL REFERENCES public.admins(id),
  reason text NOT NULL DEFAULT 'test',
  preview_hash text NOT NULL DEFAULT 'test',
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  day_id uuid,
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  display_number integer,
  internal_sequence integer,
  status text,
  customer_balance_snapshot_minor bigint,
  notes text,
  qr_token_id uuid REFERENCES public.qr_tokens(id) ON DELETE SET NULL,
  charging_at timestamptz,
  delivered_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  deleted_at timestamptz,
  version integer NOT NULL DEFAULT 1
);
CREATE TABLE public.order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  replacement_of_item_id uuid REFERENCES public.order_items(id),
  device_type_id uuid,
  version integer NOT NULL DEFAULT 1
);
CREATE TABLE public.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  amount_minor bigint,
  payment_method text,
  reference text,
  actor_admin_id uuid REFERENCES public.admins(id),
  command_id uuid,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE public.payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES public.payments(id) ON DELETE RESTRICT,
  order_id uuid REFERENCES public.orders(id) ON DELETE RESTRICT,
  order_item_id uuid REFERENCES public.order_items(id) ON DELETE RESTRICT,
  amount_minor bigint
);
CREATE TABLE public.qr_payment_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  amount_minor bigint,
  receipt_url text,
  note text,
  status text,
  reviewed_by uuid REFERENCES public.admins(id),
  reviewed_at timestamptz,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  order_id uuid,
  payment_method text,
  payment_id uuid REFERENCES public.payments(id) ON DELETE NO ACTION,
  rejection_reason text,
  balance_before_minor bigint,
  balance_after_minor bigint,
  submission_source text
);

CREATE TABLE public.processed_commands (
  command_id uuid PRIMARY KEY,
  command_type text,
  payload_hash text,
  aggregate_type text,
  aggregate_id uuid,
  actor_admin_id uuid REFERENCES public.admins(id),
  device_id uuid,
  result_payload jsonb,
  processed_at timestamptz,
  created_at timestamptz DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.prevent_goal_bonus_ledger_mutation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_change_capture()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE v_payload jsonb; v_id uuid; v_version integer; v_action text;
BEGIN
  IF TG_OP='DELETE' THEN v_payload:=to_jsonb(OLD); v_id:=OLD.id; v_version:=NULLIF(v_payload->>'version','')::integer; v_action:='DELETE';
  ELSE v_payload:=to_jsonb(NEW); v_id:=NEW.id; v_version:=NULLIF(v_payload->>'version','')::integer; v_action:=CASE WHEN TG_OP='INSERT' THEN 'INSERT' ELSE 'UPDATE' END;
  END IF;
  PERFORM public.record_canonical_change(TG_TABLE_NAME,v_id,v_action,v_payload,v_version);
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_customers_change_capture
AFTER INSERT OR UPDATE OR DELETE ON public.customers
FOR EACH ROW EXECUTE FUNCTION public.trg_change_capture();
CREATE TRIGGER trg_customer_activity_change_capture
AFTER INSERT OR UPDATE OR DELETE ON public.customer_activity
FOR EACH ROW EXECUTE FUNCTION public.trg_change_capture();
CREATE TRIGGER trg_financial_ledger_immutability
BEFORE UPDATE OR DELETE ON public.financial_ledger
FOR EACH ROW EXECUTE FUNCTION public.prevent_goal_bonus_ledger_mutation();
