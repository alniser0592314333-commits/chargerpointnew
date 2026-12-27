-- Bind each canonical sync RPC to the admin account that owns the local Outbox command.
-- Updated clients must send the expected actor field. Older clients fail closed until upgraded.
CREATE OR REPLACE FUNCTION public.execute_sync_command__session_guarded_impl(
    p_command_id uuid,
    p_command_type text,
    p_aggregate_type text DEFAULT NULL::text,
    p_aggregate_id uuid DEFAULT NULL::uuid,
    p_payload jsonb DEFAULT '{}'::jsonb,
    p_expected_version integer DEFAULT NULL::integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
    v_payload jsonb;
    v_expected_actor_admin_id uuid;
    v_current_actor_admin_id uuid;
BEGIN
    PERFORM public.assert_my_account_session_active();

    IF NOT (COALESCE(p_payload, '{}'::jsonb) ? '_expectedActorAdminId') THEN
        RAISE EXCEPTION 'EXPECTED_ACTOR_ADMIN_ID_REQUIRED'
            USING ERRCODE = 'P0001';
    END IF;

    IF COALESCE(p_payload, '{}'::jsonb) ? '_expectedActorAdminId' THEN
        BEGIN
            v_expected_actor_admin_id := NULLIF(p_payload->>'_expectedActorAdminId', '')::uuid;
        EXCEPTION WHEN invalid_text_representation THEN
            RAISE EXCEPTION 'INVALID_EXPECTED_ACTOR_ADMIN_ID'
                USING ERRCODE = 'P0001';
        END;

        SELECT a.id
          INTO v_current_actor_admin_id
          FROM public.admins a
         WHERE a.auth_user_id = auth.uid()
           AND a.is_active IS TRUE
         LIMIT 1;

        IF v_expected_actor_admin_id IS NULL
           OR v_current_actor_admin_id IS NULL
           OR v_expected_actor_admin_id <> v_current_actor_admin_id THEN
            RAISE EXCEPTION 'ACTIVE_ACCOUNT_CHANGED_DURING_SYNC'
                USING ERRCODE = 'P0001';
        END IF;
    END IF;

    -- Strip the guard-only field before hashing or dispatching. Existing
    -- idempotency hashes therefore remain byte-for-byte compatible.
    v_payload := (COALESCE(p_payload, '{}'::jsonb) - '_expectedActorAdminId')
      || CASE
           WHEN p_expected_version IS NULL THEN '{}'::jsonb
           ELSE jsonb_build_object('expectedVersion', p_expected_version)
         END;

    RETURN public.execute_canonical_sync_command(
        p_command_id,
        p_command_type,
        v_payload,
        encode(
            digest(
                convert_to((v_payload - 'payloadHash')::text, 'UTF8'),
                'sha256'
            ),
            'hex'
        ),
        COALESCE(v_payload->>'deviceId', 'default_device'),
        auth.uid()
    );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.execute_sync_command__session_guarded_impl(uuid,text,text,uuid,jsonb,integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.execute_sync_command__session_guarded_impl(uuid,text,text,uuid,jsonb,integer) TO authenticated;
