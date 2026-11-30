\set ON_ERROR_STOP on
BEGIN;

DO $deep_customer_delete_runtime$
DECLARE
  v_user_id uuid := '21000000-0000-4000-8000-000000000001';
  v_customer_user_id uuid := '21100000-0000-4000-8000-000000000001';
  v_customer_session_id uuid := '23100000-0000-4000-8000-000000000001';
  v_admin_id uuid := '22000000-0000-4000-8000-000000000001';
  v_session_id uuid := '23000000-0000-4000-8000-000000000001';
  v_customer_id uuid := '24000000-0000-4000-8000-000000000001';
  v_activity_id uuid := '25000000-0000-4000-8000-000000000001';
  v_preview jsonb;
  v_search jsonb;
  v_result jsonb;
  v_payload jsonb;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_user_id),(v_customer_user_id);
  INSERT INTO auth.sessions(id,user_id,created_at,not_after)
  VALUES (v_session_id,v_user_id,now(),now()+interval '1 day');
  INSERT INTO public.admins(id,auth_user_id,role,is_active,disabled_at)
  VALUES (v_admin_id,v_user_id,'SUPER_ADMIN',true,NULL);
  INSERT INTO public.customers(id,name,phone,is_active)
  VALUES (v_customer_id,'DEEP_DELETE_PRIVATE_NAME','0599000000',false);

  INSERT INTO public.customer_account_links(customer_id,auth_user_id,login_email)
  VALUES (v_customer_id,v_customer_user_id,'deep-delete-customer@example.invalid');
  INSERT INTO auth.sessions(id,user_id,created_at,not_after)
  VALUES (v_customer_session_id,v_customer_user_id,now(),now()+interval '1 day');
  INSERT INTO public.customer_account_sessions(customer_id,auth_user_id,session_id,created_at,expires_at)
  VALUES (v_customer_id,v_customer_user_id,v_customer_session_id,now(),now()+interval '1 day');

  PERFORM set_config('request.jwt.claim.sub',v_user_id::text,false);
  PERFORM set_config('request.jwt.claim.role','authenticated',false);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('role','authenticated','session_id',v_session_id)::text,false);

  INSERT INTO public.sarah_ai_task_history(auth_user_id,auth_session_id,request_id,status,steps)
  VALUES (v_customer_user_id,v_customer_session_id,'28000000-0000-4000-8000-000000000001','completed',
    jsonb_build_array(jsonb_build_object('customer_id',v_customer_id)));
  INSERT INTO public.sarah_ai_action_idempotency(auth_user_id,auth_session_id,request_id,action_name,request_payload,result)
  VALUES (v_customer_user_id,v_customer_session_id,'26000000-0000-4000-8000-000000000001','lookup_customer',
    jsonb_build_object('customer_id',v_customer_id),jsonb_build_object('ok',true));
  INSERT INTO public.sarah_ai_tasks(auth_user_id,auth_session_id,request_id,request_hash,status,state,expires_at)
  VALUES (v_customer_user_id,v_customer_session_id,'27000000-0000-4000-8000-000000000001','test-hash','completed',
    jsonb_build_object('customer_id',v_customer_id),now()+interval '1 day');
  INSERT INTO public.sarah_ai_usage_windows(actor_auth_user_id,quota_type,window_seconds,window_started_at,request_count)
  VALUES (v_customer_user_id,'test',3600,date_trunc('hour',now()),1);

  v_search := public.admin_search_customers_for_deep_delete('DEEP_DELETE_PRIVATE_NAME');
  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_search->'customers') c
    WHERE c->>'id'=v_customer_id::text AND (c->>'is_active')::boolean IS FALSE
  ) THEN
    RAISE EXCEPTION 'Deep deletion search did not include the inactive customer';
  END IF;

  INSERT INTO public.customer_activity(id,customer_id,activity_type,entity_id,metadata)
  VALUES (
    v_activity_id,v_customer_id,'TEST_EVENT',NULL,
    jsonb_build_object('private_name','DEEP_DELETE_PRIVATE_NAME','private_phone','0599000000')
  );

  INSERT INTO public.admin_bin_session_proofs(auth_session_id,auth_user_id,verified_at,expires_at,consumed_at)
  VALUES (v_session_id,v_user_id,now(),now()+interval '5 minutes',NULL);

  v_preview := public.admin_preview_customer_deep_delete(v_customer_id);
  IF coalesce((v_preview->>'found')::boolean,false) IS NOT TRUE
     OR v_preview->'customer'->>'name' <> 'DEEP_DELETE_PRIVATE_NAME'
     OR (v_preview->'counts'->>'activity_and_notifications')::integer < 1
     OR jsonb_array_length(coalesce(v_preview->'blockers','[]'::jsonb)) <> 0
     OR nullif(v_preview->>'preview_hash','') IS NULL THEN
    RAISE EXCEPTION 'Unexpected deep customer deletion preview: %',v_preview;
  END IF;

  v_result := public.admin_execute_customer_deep_delete(
    v_customer_id,v_preview->>'preview_hash'
  );
  IF coalesce((v_result->>'ok')::boolean,false) IS NOT TRUE
     OR coalesce((v_result->>'deleted')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Deep customer deletion did not complete: %',v_result;
  END IF;

  IF EXISTS (SELECT 1 FROM public.customers WHERE id=v_customer_id)
     OR EXISTS (SELECT 1 FROM public.customer_activity WHERE customer_id=v_customer_id) THEN
    RAISE EXCEPTION 'Customer or customer activity remained after deep deletion';
  END IF;

  IF EXISTS (SELECT 1 FROM public.customer_account_links WHERE customer_id=v_customer_id)
     OR EXISTS (SELECT 1 FROM auth.users WHERE id=v_customer_user_id) THEN
    RAISE EXCEPTION 'Customer account link or dedicated Auth identity remained after deep deletion';
  END IF;

  IF EXISTS (SELECT 1 FROM public.sarah_ai_task_history WHERE auth_user_id=v_customer_user_id)
     OR EXISTS (SELECT 1 FROM public.sarah_ai_action_idempotency WHERE auth_user_id=v_customer_user_id)
     OR EXISTS (SELECT 1 FROM public.sarah_ai_tasks WHERE auth_user_id=v_customer_user_id)
     OR EXISTS (SELECT 1 FROM public.sarah_ai_usage_windows WHERE actor_auth_user_id=v_customer_user_id) THEN
    RAISE EXCEPTION 'Customer account Sarah AI task, idempotency, or usage records remained after deletion';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.change_log
    WHERE (entity_id=v_customer_id OR payload::text LIKE '%'||v_customer_id::text||'%')
      AND NOT (entity_type='customers' AND action='DELETE')
  ) THEN
    RAISE EXCEPTION 'Historical customer-identifying change-log rows were not purged';
  END IF;

  SELECT payload INTO v_payload
  FROM public.change_log
  WHERE entity_type='customers' AND entity_id=v_customer_id AND action='DELETE'
  ORDER BY sequence_id DESC LIMIT 1;

  IF v_payload IS NULL
     OR v_payload->>'id' IS DISTINCT FROM v_customer_id::text
     OR v_payload ? 'name'
     OR v_payload ? 'phone'
     OR v_payload ? 'private_name' THEN
    RAISE EXCEPTION 'Customer deletion sync event contains personal data: %',v_payload;
  END IF;

  -- A stale offline CREATE_CUSTOMER command using the deleted UUID must not
  -- recreate the same identity after the device reconnects.
  BEGIN
    INSERT INTO public.customers(id,name,phone)
    VALUES (v_customer_id,'STALE_OFFLINE_RECREATE','0599111111');
    RAISE EXCEPTION 'Deleted customer UUID was recreated despite its sync tombstone' USING ERRCODE='P0002';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    NULL;
  END;

  IF NOT has_function_privilege('authenticated','public.admin_preview_customer_deep_delete(uuid)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.admin_execute_customer_deep_delete(uuid,text)','EXECUTE')
     OR has_function_privilege('anon','public.admin_execute_customer_deep_delete(uuid,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Deep deletion RPC grants are not restricted correctly';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='trg_reject_deleted_customer_recreation' AND NOT tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='trg_guard_wallet_account_customer' AND NOT tgisinternal)
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='trg_guard_qr_token_target' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'Offline stale-write protection triggers are missing';
  END IF;
  IF has_table_privilege('authenticated','public.customer_deep_delete_storage_queue','SELECT')
     OR has_table_privilege('anon','public.customer_deep_delete_storage_queue','SELECT')
     OR NOT has_table_privilege('service_role','public.customer_deep_delete_storage_queue','SELECT') THEN
    RAISE EXCEPTION 'Storage cleanup queue access is not service-role-only';
  END IF;
END;
$deep_customer_delete_runtime$;

ROLLBACK;
