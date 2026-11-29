
SET ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claim.role','authenticated',false);
SELECT pg_catalog.set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000001',false);
SELECT pg_catalog.set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000001',false);

-- The production migration replaces the verifier. Reinstall the isolated
-- test double as the database owner, then return to the authenticated caller
-- before exercising the standalone preflight RPC.
RESET ROLE;
CREATE OR REPLACE FUNCTION public.verify_admin_bin(p_bin text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor uuid := COALESCE(NULLIF(current_setting('request.jwt.claim.sub',true),'')::uuid,auth.uid(),'10000000-0000-4000-8000-000000000001'::uuid);
BEGIN
  PERFORM public.assert_my_account_session_active();
  IF p_bin = '1234' THEN
    INSERT INTO public.sarah_ai_test_bin_attempts(auth_user_id,failed_attempts)
    VALUES(v_actor,0)
    ON CONFLICT(auth_user_id) DO UPDATE SET failed_attempts=0;
    RETURN true;
  END IF;
  INSERT INTO public.sarah_ai_test_bin_attempts AS existing(auth_user_id,failed_attempts)
  VALUES(v_actor,1)
  ON CONFLICT(auth_user_id) DO UPDATE
    SET failed_attempts=existing.failed_attempts+1;
  RETURN false;
END;
$function$;
REVOKE ALL ON FUNCTION public.verify_admin_bin(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.verify_admin_bin(text) TO authenticated;
SET ROLE authenticated;

-- Run as a standalone statement so the failed-attempt counter commits before
-- the subsequent assertion, matching the production preflight RPC boundary.
SELECT public.verify_admin_bin('9999');

DO $bin_preflight_attempt_tracking$
DECLARE
  v_attempts integer;
  v_actor_rows integer;
BEGIN
  SELECT count(*)::integer,max(failed_attempts)
    INTO v_actor_rows,v_attempts
  FROM public.sarah_ai_test_bin_attempts;
  IF v_actor_rows IS DISTINCT FROM 1 OR v_attempts IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Failed BIN attempt was not committed by the standalone verifier';
  END IF;
END;
$bin_preflight_attempt_tracking$;
RESET ROLE;

DO $sarah_customer_status_bin$
DECLARE
  v_function regprocedure := to_regprocedure('public.sarah_ai_set_customer_active_status(uuid,text,text,boolean,text)');
  v_definition text;
  v_replay_position integer;
  v_bin_position integer;
  v_mutation_position integer;
BEGIN
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'BIN-protected Sarah customer status RPC signature is missing';
  END IF;
  IF to_regprocedure('public.sarah_ai_set_customer_active_status(uuid,text,text,boolean)') IS NOT NULL THEN
    RAISE EXCEPTION 'Legacy four-argument customer status RPC remains callable';
  END IF;
  IF NOT has_function_privilege('authenticated',v_function,'EXECUTE')
     OR has_function_privilege('anon',v_function,'EXECUTE')
     OR has_function_privilege('service_role',v_function,'EXECUTE') THEN
    RAISE EXCEPTION 'Customer status RPC grants are not restricted to authenticated callers';
  END IF;

  IF NOT has_function_privilege('authenticated','public.verify_admin_bin(text)','EXECUTE')
     OR has_function_privilege('anon','public.verify_admin_bin(text)','EXECUTE') THEN
    RAISE EXCEPTION 'Session-bound BIN preflight must be callable only by authenticated admins';
  END IF;

  SELECT pg_get_functiondef(v_function) INTO v_definition;
  IF position('IF p_bin IS NULL THEN' in v_definition)=0
     OR position('USING ERRCODE=''P4004''' in v_definition)=0
     OR position('public.verify_admin_bin(p_bin) IS NOT TRUE' in v_definition)=0
     OR position('''bin'',p_bin' in v_definition)>0
     OR position('public.sarah_ai_execute_sync_command(' in v_definition)=0 THEN
    RAISE EXCEPTION 'Customer status RPC does not enforce secure BIN verification before mutation';
  END IF;

  v_replay_position:=position('RETURN v_saved_result' in v_definition);
  v_bin_position:=position('IF p_bin IS NULL THEN' in v_definition);
  v_mutation_position:=position('IF v_current_active IS DISTINCT FROM p_is_active' in v_definition);
  IF v_replay_position=0 OR v_bin_position<=v_replay_position
     OR v_mutation_position=0 OR v_bin_position>=v_mutation_position THEN
    RAISE EXCEPTION 'BIN verification must follow idempotent replay and precede even no-op state evaluation';
  END IF;

  IF position('v_request_payload:=jsonb_build_object(''customer_id'',v_customer_id,''is_active'',p_is_active)' in v_definition)=0 THEN
    RAISE EXCEPTION 'Raw BIN must never be stored in the Sarah idempotency payload';
  END IF;
END;
$sarah_customer_status_bin$;
