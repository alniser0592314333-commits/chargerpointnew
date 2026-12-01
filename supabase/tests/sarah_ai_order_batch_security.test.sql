DO $test$
DECLARE
  v_create regprocedure := to_regprocedure('public.sarah_ai_create_orders_batch(jsonb)');
  v_add regprocedure := to_regprocedure('public.sarah_ai_add_order_items_batch(jsonb)');
  v_create_security_definer boolean;
  v_add_security_definer boolean;
BEGIN
  IF v_create IS NULL OR v_add IS NULL THEN
    RAISE EXCEPTION 'Expected both Sarah batch RPCs to exist';
  END IF;

  SELECT prosecdef INTO v_create_security_definer FROM pg_proc WHERE oid = v_create;
  SELECT prosecdef INTO v_add_security_definer FROM pg_proc WHERE oid = v_add;
  IF v_create_security_definer IS TRUE OR v_add_security_definer IS TRUE THEN
    RAISE EXCEPTION 'Batch wrappers must remain SECURITY INVOKER';
  END IF;

  IF NOT has_function_privilege('authenticated', v_create, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', v_add, 'EXECUTE') THEN
    RAISE EXCEPTION 'Authenticated role must be able to execute both batch RPCs';
  END IF;
  IF has_function_privilege('anon', v_create, 'EXECUTE')
     OR has_function_privilege('anon', v_add, 'EXECUTE')
     OR has_function_privilege('public', v_create, 'EXECUTE')
     OR has_function_privilege('public', v_add, 'EXECUTE') THEN
    RAISE EXCEPTION 'Anonymous and PUBLIC execution must be revoked';
  END IF;

  BEGIN
    PERFORM public.sarah_ai_create_orders_batch('[]'::jsonb);
    RAISE EXCEPTION 'Unauthenticated order batch unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '28000' THEN
    NULL;
  END;

  BEGIN
    PERFORM public.sarah_ai_add_order_items_batch('[]'::jsonb);
    RAISE EXCEPTION 'Unauthenticated existing-order batch unexpectedly succeeded';
  EXCEPTION WHEN SQLSTATE '28000' THEN
    NULL;
  END;
END;
$test$;
