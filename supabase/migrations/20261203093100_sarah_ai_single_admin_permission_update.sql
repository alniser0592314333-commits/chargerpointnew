BEGIN;

-- Sarah's one-permission operation must preserve an admin's existing effective
-- permissions when the first custom permission row is created. The permission
-- table is a replacement set once it contains any row; inserting one row into
-- an empty set without copying the inherited permissions silently drops them.
CREATE OR REPLACE FUNCTION public.sarah_ai_set_admin_permission(
  p_target_admin_id uuid,
  p_permission text,
  p_is_grant boolean,
  p_bin text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_caller_id uuid;
  v_target_role text;
  v_effective_permissions text[];
BEGIN
  v_caller_id := public.authorize_super_admin_admin_management(p_bin);

  IF p_target_admin_id IS NULL OR p_permission IS NULL OR p_is_grant IS NULL THEN
    RAISE EXCEPTION 'Target admin, permission, and grant state are required'
      USING ERRCODE = '22023';
  END IF;

  -- Keep this allowlist in parity with AdminManagementPage and Sarah's
  -- capability declaration. The database remains the final authority.
  IF p_permission <> ALL (ARRAY[
    'orders:view','orders:create','orders:override-debt-limit','orders:edit',
    'orders:deliver','orders:cancel','orders:correct','orders:renumber-day',
    'customers:view','customers:send-sms','customers:create','customers:edit',
    'customers:deactivate','customers:debt-limit','customers:charger-exemption',
    'customers:financial-view','finance:view','finance:create-payment',
    'finance:approve-payment','finance:refund','finance:correction',
    'finance:credit-adjustment','devices:view','devices:manage','devices:pricing',
    'devices:charger-policy','settings:manage','ai:use','ai:manage','admin:manage',
    'sync:manage','goals:view','goals:requests:view','goals:approve','goals:manage'
  ]::text[]) THEN
    RAISE EXCEPTION 'Unsupported administrator permission'
      USING ERRCODE = '22023';
  END IF;

  -- Serialize concurrent one-permission changes for this target admin.
  SELECT a.role
    INTO v_target_role
  FROM public.admins AS a
  WHERE a.id = p_target_admin_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target admin not found'
      USING ERRCODE = '23503';
  END IF;

  IF upper(replace(trim(coalesce(v_target_role, '')), ' ', '_')) = 'SUPER_ADMIN' THEN
    RAISE EXCEPTION 'Super Admin permissions cannot be overridden'
      USING ERRCODE = '42501';
  END IF;

  -- If this is the first custom permission row, preserve the permissions the
  -- account currently inherits from admins.permissions before switching it
  -- to explicit custom-set semantics.
  IF NOT EXISTS (
    SELECT 1
    FROM public.admin_custom_permissions AS existing
    WHERE existing.admin_id = p_target_admin_id
  ) THEN
    SELECT coalesce(array_agg(ep.permission ORDER BY ep.permission), ARRAY[]::text[])
      INTO v_effective_permissions
    FROM public.get_effective_permissions__session_guarded_impl(p_target_admin_id) AS ep;

    INSERT INTO public.admin_custom_permissions (admin_id, permission, is_grant)
    SELECT p_target_admin_id, permission, TRUE
    FROM unnest(v_effective_permissions) AS inherited(permission)
    ON CONFLICT (admin_id, permission) DO NOTHING;
  END IF;

  INSERT INTO public.admin_custom_permissions (admin_id, permission, is_grant)
  VALUES (p_target_admin_id, p_permission, p_is_grant)
  ON CONFLICT (admin_id, permission) DO UPDATE
    SET is_grant = EXCLUDED.is_grant;

  INSERT INTO public.admin_audit_logs (
    actor_admin_id,
    action,
    target_admin_id,
    metadata
  ) VALUES (
    v_caller_id,
    CASE WHEN p_is_grant THEN 'ADMIN_PERMISSION_GRANTED' ELSE 'ADMIN_PERMISSION_REVOKED' END,
    p_target_admin_id,
    jsonb_build_object('permission', p_permission, 'is_grant', p_is_grant)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_set_admin_permission(uuid, text, boolean, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sarah_ai_set_admin_permission(uuid, text, boolean, text)
  TO authenticated;

NOTIFY pgrst, 'reload schema';


-- Admin Management must display the effective permission set, not just rows
-- from the custom override table. This keeps legacy/base-permission accounts
-- visible and editable through the same authoritative permission projection.
CREATE OR REPLACE FUNCTION public.rpc_fetch_admins__session_guarded_impl()
RETURNS SETOF jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = 'public', 'pg_temp'
AS $function$
  SELECT jsonb_build_object(
    'id', a.id,
    'username', a.username,
    'full_name', a.full_name,
    'email', a.email,
    'role', a.role,
    'is_active', a.is_active,
    'version', a.version,
    'created_at', a.created_at,
    'permissions', COALESCE(
      (
        SELECT jsonb_agg(ep.permission ORDER BY ep.permission)
        FROM public.get_effective_permissions__session_guarded_impl(a.id) AS ep
      ),
      '[]'::jsonb
    )
  )
  FROM public.admins AS a
  WHERE public.current_admin_id() IS NOT NULL
  ORDER BY a.created_at;
$function$;

-- Preserve an explicit empty override set. Without the false rows below, an
-- empty custom table falls back to admins.permissions and silently restores
-- legacy base permissions when Super Admin unchecks every permission.
CREATE OR REPLACE FUNCTION public.rpc_set_admin_custom_permissions__session_guarded_impl(
  p_target_admin_id uuid,
  p_permissions text[],
  p_bin text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public', 'pg_temp'
AS $function$
DECLARE
  v_caller_id uuid;
  v_target_role text;
  v_requested_permissions text[];
  v_base_permissions text[];
BEGIN
  v_caller_id := public.authorize_super_admin_admin_management(p_bin);

  SELECT a.role
    INTO v_target_role
  FROM public.admins AS a
  WHERE a.id = p_target_admin_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target admin not found'
      USING ERRCODE = '23503';
  END IF;

  IF upper(replace(trim(coalesce(v_target_role, '')), ' ', '_')) = 'SUPER_ADMIN' THEN
    RAISE EXCEPTION 'Super Admin permissions cannot be overridden'
      USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(array_agg(DISTINCT trim(input.permission) ORDER BY trim(input.permission)), ARRAY[]::text[])
    INTO v_requested_permissions
  FROM unnest(COALESCE(p_permissions, ARRAY[]::text[])) AS input(permission)
  WHERE input.permission IS NOT NULL
    AND trim(input.permission) <> '';

  DELETE FROM public.admin_custom_permissions
  WHERE admin_id = p_target_admin_id;

  IF cardinality(v_requested_permissions) > 0 THEN
    INSERT INTO public.admin_custom_permissions (admin_id, permission, is_grant)
    SELECT p_target_admin_id, requested.permission, TRUE
    FROM unnest(v_requested_permissions) AS requested(permission)
    ON CONFLICT (admin_id, permission) DO UPDATE
      SET is_grant = TRUE;
  ELSE
    SELECT COALESCE(array_agg(DISTINCT trim(base.permission) ORDER BY trim(base.permission)), ARRAY[]::text[])
      INTO v_base_permissions
    FROM public.admins AS a
    CROSS JOIN LATERAL unnest(COALESCE(a.permissions, ARRAY[]::text[])) AS base(permission)
    WHERE a.id = p_target_admin_id
      AND base.permission IS NOT NULL
      AND trim(base.permission) <> '';

    -- These explicit denials keep custom_state present while making the
    -- effective set empty, even when the target has legacy base permissions.
    INSERT INTO public.admin_custom_permissions (admin_id, permission, is_grant)
    SELECT p_target_admin_id, base.permission, FALSE
    FROM unnest(v_base_permissions) AS base(permission)
    ON CONFLICT (admin_id, permission) DO UPDATE
      SET is_grant = FALSE;
  END IF;

  INSERT INTO public.admin_audit_logs (
    actor_admin_id,
    action,
    target_admin_id,
    metadata
  ) VALUES (
    v_caller_id,
    'ADMIN_CUSTOM_PERMISSIONS_UPDATED',
    p_target_admin_id,
    jsonb_build_object(
      'permissions_count', cardinality(v_requested_permissions),
      'timestamp', now()
    )
  );
END;
$function$;

COMMIT;
