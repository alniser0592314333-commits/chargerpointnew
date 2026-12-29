CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
CREATE SCHEMA IF NOT EXISTS auth;

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

CREATE TABLE public.admins (
  id uuid PRIMARY KEY,
  auth_user_id uuid NOT NULL UNIQUE,
  is_active boolean NOT NULL DEFAULT true
);

CREATE OR REPLACE FUNCTION public.assert_my_account_session_active()
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;
END;
$$;

CREATE TABLE public.admin_permissions (
  admin_id uuid NOT NULL,
  permission text NOT NULL,
  PRIMARY KEY (admin_id, permission)
);

CREATE OR REPLACE FUNCTION public._cp_assert_active_admin_permission(p_required_permission text)
RETURNS uuid
LANGUAGE plpgsql
AS $function$
DECLARE
  v_admin_id uuid;
BEGIN
  SELECT id INTO v_admin_id
  FROM public.admins
  WHERE auth_user_id = auth.uid() AND is_active IS TRUE;
  IF v_admin_id IS NULL THEN
    RAISE EXCEPTION 'Active administrator account required';
  END IF;
  IF p_required_permission IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.admin_permissions
    WHERE admin_id = v_admin_id AND permission = p_required_permission
  ) THEN
    RAISE EXCEPTION 'Missing required permission: %', p_required_permission;
  END IF;
  RETURN v_admin_id;
END;
$function$;

CREATE TABLE public.business_days (
  id uuid PRIMARY KEY,
  business_date date NOT NULL UNIQUE,
  display_number integer NOT NULL DEFAULT 1 CHECK (display_number > 0),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  is_closed boolean NOT NULL DEFAULT false,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  closed_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  manual_status_override boolean NOT NULL DEFAULT false
);

CREATE TABLE public.processed_commands (
  command_id uuid PRIMARY KEY,
  command_type text NOT NULL,
  aggregate_type text,
  aggregate_id uuid,
  actor_admin_id uuid,
  device_id uuid,
  payload_hash text NOT NULL,
  result_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  processed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.change_log (
  id bigserial PRIMARY KEY,
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  action text NOT NULL,
  payload jsonb NOT NULL,
  version integer NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.record_canonical_change(
  p_entity_type text,
  p_entity_id uuid,
  p_action text,
  p_payload jsonb,
  p_version integer
)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
  v_id bigint;
BEGIN
  INSERT INTO public.change_log(entity_type,entity_id,action,payload,version)
  VALUES (p_entity_type,p_entity_id,p_action,p_payload,p_version)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
