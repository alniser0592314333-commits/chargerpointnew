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
