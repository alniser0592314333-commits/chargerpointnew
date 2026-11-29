CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN;

CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE TABLE auth.sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  not_after timestamptz
);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb
LANGUAGE sql STABLE AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb $$;
CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT current_setting('request.jwt.claim.role',true) $$;

CREATE TABLE public.admins (
  id uuid PRIMARY KEY,
  auth_user_id uuid UNIQUE,
  role text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  disabled_at timestamptz,
  bin_hash text
);
CREATE TABLE public.customers (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  deleted_at timestamptz,
  status text
);
CREATE TABLE public.business_days (
  id uuid PRIMARY KEY,
  business_date date NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'OPEN',
  is_closed boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1
);
CREATE TABLE public.device_types (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE public.qr_tokens (
  id uuid PRIMARY KEY,
  token_type text NOT NULL,
  target_id uuid NOT NULL,
  is_active boolean NOT NULL DEFAULT true
);
CREATE TABLE public.orders (
  id uuid PRIMARY KEY,
  day_id uuid NOT NULL REFERENCES public.business_days(id),
  customer_id uuid NOT NULL REFERENCES public.customers(id),
  display_number integer NOT NULL,
  internal_sequence bigint NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  notes text,
  qr_token_id uuid REFERENCES public.qr_tokens(id) ON DELETE SET NULL,
  delivered_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1
);
CREATE TABLE public.order_items (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  device_type_id uuid NOT NULL REFERENCES public.device_types(id),
  item_sequence integer NOT NULL DEFAULT 1,
  operational_status text NOT NULL DEFAULT 'CHARGING',
  financial_status text NOT NULL DEFAULT 'UNRECOGNIZED',
  payment_status text NOT NULL DEFAULT 'UNPAID',
  status text NOT NULL DEFAULT 'charging',
  device_name_snapshot text NOT NULL DEFAULT '',
  device_icon_snapshot text NOT NULL DEFAULT 'smartphone',
  base_price_snapshot_minor bigint NOT NULL DEFAULT 0,
  charger_fee_enabled_snapshot boolean NOT NULL DEFAULT true,
  customer_charger_fee_exempt_snapshot boolean NOT NULL DEFAULT false,
  charger_fee_snapshot_minor bigint NOT NULL DEFAULT 0,
  discount_snapshot_minor bigint NOT NULL DEFAULT 0,
  final_charge_snapshot_minor bigint NOT NULL DEFAULT 0,
  has_charger boolean NOT NULL DEFAULT false,
  unit_price_minor bigint NOT NULL DEFAULT 0,
  total_price_minor bigint NOT NULL DEFAULT 0,
  replacement_of_item_id uuid REFERENCES public.order_items(id),
  delivered_at timestamptz,
  financially_recognized_at timestamptz,
  cancelled_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1
);
CREATE TABLE public.payments (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES public.customers(id),
  amount_minor bigint NOT NULL,
  payment_method text NOT NULL,
  reference text,
  actor_admin_id uuid REFERENCES public.admins(id),
  command_id uuid NOT NULL DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.financial_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sequence_number bigint GENERATED ALWAYS AS IDENTITY,
  event_type text NOT NULL CHECK (event_type IN (
    'CHARGE','PAYMENT','CREDIT','DISCOUNT','REVERSAL','REFUND','ADJUSTMENT',
    'ORDER_ITEM_CHARGE','CREDIT_ADJUSTMENT','CREDIT_USED','BONUS','CORRECTION'
  )),
  amount_minor bigint NOT NULL,
  order_id uuid REFERENCES public.orders(id),
  order_item_id uuid REFERENCES public.order_items(id),
  customer_id uuid NOT NULL REFERENCES public.customers(id),
  actor_admin_id uuid REFERENCES public.admins(id),
  reference_id uuid,
  linked_ledger_id uuid REFERENCES public.financial_ledger(id),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.goals (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL REFERENCES public.customers(id),
  target_quantity integer NOT NULL,
  current_progress integer NOT NULL DEFAULT 0,
  bonus_amount_minor bigint NOT NULL DEFAULT 0,
  duration_days integer NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE',
  started_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  completed_at timestamptz,
  bonus_ledger_id uuid REFERENCES public.financial_ledger(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1
);
CREATE TABLE public.payment_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES public.payments(id) ON DELETE RESTRICT,
  order_item_id uuid REFERENCES public.order_items(id) ON DELETE RESTRICT,
  order_id uuid REFERENCES public.orders(id) ON DELETE RESTRICT,
  allocated_amount_minor bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.qr_payment_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES public.customers(id),
  amount_minor bigint NOT NULL,
  receipt_url text,
  note text,
  status text NOT NULL DEFAULT 'PENDING',
  reviewed_by uuid REFERENCES public.admins(id),
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  order_id uuid REFERENCES public.orders(id),
  payment_method text NOT NULL DEFAULT 'UNKNOWN',
  payment_id uuid REFERENCES public.payments(id),
  rejection_reason text,
  balance_before_minor bigint,
  balance_after_minor bigint,
  submission_source text NOT NULL DEFAULT 'CUSTOMER_QR'
);
CREATE TABLE public.customer_delivery_push_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid REFERENCES public.customers(id),
  order_item_id uuid REFERENCES public.order_items(id),
  status text NOT NULL,
  provider_response jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_admin_id uuid REFERENCES public.admins(id),
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.change_log (
  sequence_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  action text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.admin_bin_session_proofs (
  auth_session_id uuid PRIMARY KEY REFERENCES auth.sessions(id) ON DELETE CASCADE,
  auth_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  verified_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  CHECK (expires_at > verified_at)
);

CREATE OR REPLACE FUNCTION public._cp_assert_active_admin_permission(p_required_permission text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE v_admin_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Authentication required' USING ERRCODE='28000'; END IF;
  SELECT a.id INTO v_admin_id FROM public.admins a
  WHERE a.auth_user_id=auth.uid() AND a.is_active IS TRUE AND a.disabled_at IS NULL;
  IF v_admin_id IS NULL THEN RAISE EXCEPTION 'Active administrator required' USING ERRCODE='42501'; END IF;
  RETURN v_admin_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.evaluate_customer_active_goal_internal(p_customer_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  v_goal public.goals%ROWTYPE;
  v_progress integer;
  v_bonus_id uuid;
BEGIN
  SELECT * INTO v_goal FROM public.goals
  WHERE customer_id=p_customer_id AND status='ACTIVE'
  FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('hasActiveGoal',false); END IF;

  SELECT count(DISTINCT i.id)::integer INTO v_progress
  FROM public.order_items i JOIN public.orders o ON o.id=i.order_id
  WHERE o.customer_id=p_customer_id AND i.status='delivered'
    AND i.operational_status='DELIVERED' AND i.financial_status='RECOGNIZED'
    AND i.delivered_at>=v_goal.started_at AND i.delivered_at<=v_goal.expires_at
    AND i.deleted_at IS NULL;

  IF v_progress>=v_goal.target_quantity THEN
    INSERT INTO public.financial_ledger(event_type,amount_minor,customer_id,reference_id,metadata)
    VALUES ('BONUS',v_goal.bonus_amount_minor,p_customer_id,v_goal.id,
      jsonb_build_object('reason','GOAL_COMPLETED')) RETURNING id INTO v_bonus_id;
    UPDATE public.goals SET current_progress=v_progress,status='COMPLETED',
      completed_at=now(),bonus_ledger_id=v_bonus_id,updated_at=now(),version=version+1
    WHERE id=v_goal.id;
    RETURN jsonb_build_object('hasActiveGoal',true,'status','COMPLETED','progress',v_progress);
  ELSIF now()>v_goal.expires_at THEN
    UPDATE public.goals SET current_progress=v_progress,status='FAILED',
      updated_at=now(),version=version+1 WHERE id=v_goal.id;
    RETURN jsonb_build_object('hasActiveGoal',true,'status','FAILED','progress',v_progress);
  END IF;

  UPDATE public.goals SET current_progress=v_progress,updated_at=now(),version=version+1
  WHERE id=v_goal.id AND current_progress IS DISTINCT FROM v_progress;
  RETURN jsonb_build_object('hasActiveGoal',true,'status','ACTIVE','progress',v_progress);
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_change_capture()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    INSERT INTO public.change_log(entity_type,entity_id,action,payload,version,changed_at)
    VALUES (TG_TABLE_NAME,OLD.id,'DELETE',to_jsonb(OLD),OLD.version,now());
    RETURN OLD;
  ELSIF TG_OP='UPDATE' THEN
    INSERT INTO public.change_log(entity_type,entity_id,action,payload,version,changed_at)
    VALUES (TG_TABLE_NAME,NEW.id,'UPDATE',to_jsonb(NEW),NEW.version,now());
    RETURN NEW;
  ELSE
    INSERT INTO public.change_log(entity_type,entity_id,action,payload,version,changed_at)
    VALUES (TG_TABLE_NAME,NEW.id,'INSERT',to_jsonb(NEW),NEW.version,now());
    RETURN NEW;
  END IF;
END;
$$;
CREATE TRIGGER trg_change_capture AFTER INSERT OR UPDATE OR DELETE ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.trg_change_capture();
CREATE TRIGGER trg_change_capture AFTER INSERT OR UPDATE OR DELETE ON public.order_items
FOR EACH ROW EXECUTE FUNCTION public.trg_change_capture();
