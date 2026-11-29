DO $deep_cleanup_runtime$
DECLARE
  v_user_id uuid := '10000000-0000-4000-8000-000000000001';
  v_admin_id uuid := '11000000-0000-4000-8000-000000000001';
  v_session_id uuid := '12000000-0000-4000-8000-000000000001';
  v_customer_id uuid := '13000000-0000-4000-8000-000000000001';
  v_day_id uuid := '14000000-0000-4000-8000-000000000001';
  v_order_id uuid := '15000000-0000-4000-8000-000000000001';
  v_remaining_order_id uuid := '15000000-0000-4000-8000-000000000002';
  v_soft_deleted_order_id uuid := '15000000-0000-4000-8000-000000000003';
  v_item_id uuid := '16000000-0000-4000-8000-000000000001';
  v_remaining_item_id uuid := '16000000-0000-4000-8000-000000000002';
  v_replacement_item_id uuid := '16000000-0000-4000-8000-000000000003';
  v_device_id uuid := '17000000-0000-4000-8000-000000000001';
  v_token_id uuid := '18000000-0000-4000-8000-000000000001';
  v_payment_id uuid := '19000000-0000-4000-8000-000000000001';
  v_goal_id uuid := '1a000000-0000-4000-8000-000000000001';
  v_active_goal_id uuid := '1a000000-0000-4000-8000-000000000002';
  v_charge_id uuid := '1b000000-0000-4000-8000-000000000001';
  v_remaining_charge_id uuid := '1b000000-0000-4000-8000-000000000002';
  v_payment_ledger_id uuid := '1b000000-0000-4000-8000-000000000003';
  v_bonus_ledger_id uuid := '1b000000-0000-4000-8000-000000000004';
  v_operation_id uuid := '1c000000-0000-4000-8000-000000000001';
  v_operation2_id uuid := '1c000000-0000-4000-8000-000000000002';
  v_operation3_id uuid := '1c000000-0000-4000-8000-000000000003';
  v_preview jsonb;
  v_result jsonb;
  v_reversal_minor bigint;
  v_balance_minor bigint;
  v_count integer;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_user_id);
  INSERT INTO auth.sessions(id,user_id,created_at,not_after)
  VALUES (v_session_id,v_user_id,now(),now()+interval '1 day');
  INSERT INTO public.admins(id,auth_user_id,role,is_active,disabled_at)
  VALUES (v_admin_id,v_user_id,'SUPER_ADMIN',true,NULL);
  INSERT INTO public.customers(id,name) VALUES (v_customer_id,'Cleanup Contract Customer');
  INSERT INTO public.business_days(id,business_date) VALUES (v_day_id,DATE '2026-11-29');
  INSERT INTO public.device_types(id,name) VALUES (v_device_id,'Test Phone');
  INSERT INTO public.qr_tokens(id,token_type,target_id,is_active)
  VALUES (v_token_id,'ORDER',v_order_id,true);

  INSERT INTO public.orders(id,day_id,customer_id,display_number,internal_sequence,status,notes,qr_token_id,delivered_at)
  VALUES
    (v_order_id,v_day_id,v_customer_id,1,1,'delivered','before-preview',v_token_id,now()-interval '1 day'),
    (v_remaining_order_id,v_day_id,v_customer_id,2,2,'delivered','remaining order',NULL,now()-interval '1 day');

  INSERT INTO public.orders(
    id,day_id,customer_id,display_number,internal_sequence,status,notes,deleted_at
  ) VALUES (
    v_soft_deleted_order_id,v_day_id,v_customer_id,3,3,'cancelled',
    'soft-deleted record to purge',now()-interval '1 day'
  );

  INSERT INTO public.order_items(
    id,order_id,device_type_id,item_sequence,status,operational_status,financial_status,
    device_name_snapshot,final_charge_snapshot_minor,delivered_at,financially_recognized_at
  ) VALUES
    (v_item_id,v_order_id,v_device_id,1,'delivered','DELIVERED','RECOGNIZED',
     'Test Phone',500,now()-interval '1 day',now()-interval '1 day'),
    (v_remaining_item_id,v_remaining_order_id,v_device_id,1,'delivered','DELIVERED','RECOGNIZED',
     'Remaining Phone',300,now()-interval '1 day',now()-interval '1 day');

  INSERT INTO public.order_items(
    id,order_id,device_type_id,item_sequence,status,operational_status,financial_status,
    device_name_snapshot,final_charge_snapshot_minor,replacement_of_item_id
  ) VALUES (
    v_replacement_item_id,v_remaining_order_id,v_device_id,2,'charging','CHARGING','UNRECOGNIZED',
    'Replacement Phone',0,v_item_id
  );

  INSERT INTO public.payments(id,customer_id,amount_minor,payment_method,reference,actor_admin_id)
  VALUES (v_payment_id,v_customer_id,500,'CASH','cleanup-test',v_admin_id);

  INSERT INTO public.financial_ledger(id,event_type,amount_minor,order_id,order_item_id,customer_id,actor_admin_id,metadata)
  VALUES
    (v_charge_id,'ORDER_ITEM_CHARGE',-500,v_order_id,v_item_id,v_customer_id,v_admin_id,'{}'::jsonb),
    (v_remaining_charge_id,'ORDER_ITEM_CHARGE',-300,v_remaining_order_id,v_remaining_item_id,v_customer_id,v_admin_id,'{}'::jsonb),
    (v_payment_ledger_id,'PAYMENT',500,NULL,NULL,v_customer_id,v_admin_id,'{}'::jsonb),
    (v_bonus_ledger_id,'BONUS',100,NULL,NULL,v_customer_id,v_admin_id,
      jsonb_build_object('goal_id',v_goal_id));

  INSERT INTO public.goals(
    id,customer_id,target_quantity,current_progress,bonus_amount_minor,duration_days,
    status,started_at,expires_at,completed_at,bonus_ledger_id
  ) VALUES (
    v_goal_id,v_customer_id,2,2,100,7,'COMPLETED',
    now()-interval '2 days',now()+interval '5 days',now(),v_bonus_ledger_id
  );

  INSERT INTO public.goals(
    id,customer_id,target_quantity,current_progress,bonus_amount_minor,duration_days,
    status,started_at,expires_at
  ) VALUES (
    v_active_goal_id,v_customer_id,3,2,50,7,'ACTIVE',
    now()-interval '2 days',now()+interval '5 days'
  );

  INSERT INTO public.payment_allocations(payment_id,order_id,order_item_id,allocated_amount_minor)
  VALUES (v_payment_id,v_order_id,v_item_id,500);
  INSERT INTO public.qr_payment_submissions(customer_id,amount_minor,status,order_id,payment_id)
  VALUES (v_customer_id,500,'APPROVED',v_order_id,v_payment_id);
  INSERT INTO public.customer_delivery_push_logs(customer_id,order_item_id,status)
  VALUES (v_customer_id,v_item_id,'SENT');

  PERFORM set_config('request.jwt.claim.sub',v_user_id::text,false);
  PERFORM set_config('request.jwt.claim.role','authenticated',false);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('role','authenticated','session_id',v_session_id)::text,false);

  INSERT INTO public.admin_bin_session_proofs(auth_session_id,auth_user_id,verified_at,expires_at,consumed_at)
  VALUES (v_session_id,v_user_id,now(),now()+interval '5 minutes',NULL);

  v_preview := public.admin_preview_order_cleanup(
    DATE '2026-11-29',ARRAY[v_order_id]::uuid[],'{}'::uuid[]
  );
  IF (v_preview->>'charge_reversal_minor')::bigint <> 500
     OR (v_preview->>'goal_bonus_reversal_minor')::bigint <> 100
     OR (v_preview->>'goal_bonus_award_minor')::bigint <> 0
     OR (v_preview->>'net_balance_adjustment_minor')::bigint <> 400
     OR jsonb_array_length(v_preview->'item_ids') <> 1
     OR jsonb_array_length(v_preview->'order_ids') <> 1
     OR jsonb_array_length(v_preview->'blockers') <> 0
     OR coalesce((v_preview->'goal_effects'->0->>'requires_bonus_reversal')::boolean,false) IS NOT TRUE
     OR coalesce((v_preview->'goal_effects'->1->>'will_complete_active_goal')::boolean,true) IS NOT FALSE
     OR jsonb_array_length(v_preview->'dependent_replacement_items') <> 1 THEN
    RAISE EXCEPTION 'Unexpected cleanup preview: %',v_preview;
  END IF;

  -- A stale preview must fail atomically and must not consume the BIN proof.
  UPDATE public.orders SET notes='changed-after-preview' WHERE id=v_order_id;
  BEGIN
    PERFORM public.admin_execute_order_cleanup(
      DATE '2026-11-29',ARRAY[v_order_id]::uuid[],'{}'::uuid[],
      'Accidental order entry',v_preview->>'preview_hash',v_operation_id
    );
    RAISE EXCEPTION 'Expected stale preview rejection';
  EXCEPTION WHEN SQLSTATE 'P0409' THEN
    NULL;
  END;
  IF (SELECT consumed_at IS NOT NULL FROM public.admin_bin_session_proofs WHERE auth_session_id=v_session_id) THEN
    RAISE EXCEPTION 'Failed stale-preview attempt consumed the BIN proof';
  END IF;

  v_preview := public.admin_preview_order_cleanup(
    DATE '2026-11-29',ARRAY[v_order_id]::uuid[],'{}'::uuid[]
  );
  v_result := public.admin_execute_order_cleanup(
    DATE '2026-11-29',ARRAY[v_order_id]::uuid[],'{}'::uuid[],
    'Accidental order entry',v_preview->>'preview_hash',v_operation_id
  );
  IF coalesce((v_result->>'ok')::boolean,false) IS NOT TRUE
     OR (v_result->>'deleted_orders')::integer <> 1
     OR (v_result->>'deleted_items')::integer <> 1
     OR (v_result->>'reversed_charge_minor')::bigint <> 500
     OR (v_result->>'net_balance_adjustment_minor')::bigint <> 400 THEN
    RAISE EXCEPTION 'Unexpected cleanup execution result: %',v_result;
  END IF;

  IF EXISTS (SELECT 1 FROM public.orders WHERE id=v_order_id)
     OR EXISTS (SELECT 1 FROM public.order_items WHERE id=v_item_id) THEN
    RAISE EXCEPTION 'Selected operational order or item was not physically deleted';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.orders WHERE id=v_remaining_order_id)
     OR NOT EXISTS (SELECT 1 FROM public.order_items WHERE id=v_remaining_item_id) THEN
    RAISE EXCEPTION 'Unselected order or item was changed';
  END IF;
  IF (SELECT replacement_of_item_id FROM public.order_items WHERE id=v_replacement_item_id) IS NOT NULL THEN
    RAISE EXCEPTION 'Surviving replacement reference was not safely detached';
  END IF;

  SELECT amount_minor INTO v_reversal_minor
  FROM public.financial_ledger
  WHERE event_type='REVERSAL' AND linked_ledger_id=v_charge_id;
  IF v_reversal_minor IS DISTINCT FROM 500 THEN
    RAISE EXCEPTION 'Original charge was not reversed exactly once: %',v_reversal_minor;
  END IF;
  SELECT amount_minor INTO v_reversal_minor
  FROM public.financial_ledger
  WHERE event_type='REVERSAL' AND linked_ledger_id=v_bonus_ledger_id;
  IF v_reversal_minor IS DISTINCT FROM -100 THEN
    RAISE EXCEPTION 'Completed-goal bonus was not reversed exactly once: %',v_reversal_minor;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.financial_ledger WHERE id=v_charge_id AND amount_minor=-500)
     OR NOT EXISTS (SELECT 1 FROM public.financial_ledger WHERE id=v_payment_ledger_id AND amount_minor=500)
     OR NOT EXISTS (SELECT 1 FROM public.payments WHERE id=v_payment_id AND amount_minor=500)
     OR EXISTS (SELECT 1 FROM public.payment_allocations WHERE payment_id=v_payment_id) THEN
    RAISE EXCEPTION 'Original financial evidence/payment preservation or allocation release failed';
  END IF;

  SELECT sum(amount_minor)::bigint INTO v_balance_minor
  FROM public.financial_ledger WHERE customer_id=v_customer_id;
  IF v_balance_minor IS DISTINCT FROM 200 THEN
    RAISE EXCEPTION 'Authoritative ledger balance did not reconcile: %',v_balance_minor;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.qr_payment_submissions WHERE order_id=v_order_id)
     OR NOT EXISTS (SELECT 1 FROM public.customer_delivery_push_logs WHERE order_item_id=v_item_id) THEN
    RAISE EXCEPTION 'Historical QR or delivery references were not preserved';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.goals
    WHERE id=v_active_goal_id AND status='ACTIVE' AND current_progress=1
  ) THEN
    RAISE EXCEPTION 'Active goal progress was not recalculated after deleting a delivered item';
  END IF;
  IF (SELECT count(*) FROM public.order_cleanup_archive WHERE operation_id=v_operation_id) <> 2
     OR NOT EXISTS (SELECT 1 FROM public.order_cleanup_goal_adjustments WHERE operation_id=v_operation_id)
     OR NOT EXISTS (SELECT 1 FROM public.goals WHERE id=v_goal_id AND administratively_adjusted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Cleanup evidence or goal adjustment record is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.change_log WHERE entity_type='orders' AND entity_id=v_order_id AND action='DELETE')
     OR NOT EXISTS (SELECT 1 FROM public.change_log WHERE entity_type='order_items' AND entity_id=v_item_id AND action='DELETE') THEN
    RAISE EXCEPTION 'Canonical offline sync DELETE tombstones were not emitted';
  END IF;

  IF (public.admin_get_day_orders_for_cleanup(DATE '2026-11-29')->>'order_count')::integer <> 2 THEN
    RAISE EXCEPTION 'Deleted order still appears or soft-deleted records are missing from authoritative day listing';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(public.admin_get_day_orders_for_cleanup(DATE '2026-11-29')->'orders') AS listed(value)
    WHERE value->>'id'=v_soft_deleted_order_id::text
      AND value->>'deleted_at' IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Soft-deleted order was not exposed for physical cleanup';
  END IF;

  -- Simulate a client retry after losing the original HTTP response.
  UPDATE public.admin_bin_session_proofs
  SET verified_at=now(),expires_at=now()+interval '5 minutes',consumed_at=NULL
  WHERE auth_session_id=v_session_id;
  v_result := public.admin_execute_order_cleanup(
    DATE '2026-11-29',ARRAY[v_order_id]::uuid[],'{}'::uuid[],
    'Accidental order entry',v_preview->>'preview_hash',v_operation_id
  );
  IF coalesce((v_result->>'idempotent_replay')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Stable operation id did not return the prior result on retry';
  END IF;
  IF (SELECT count(*) FROM public.financial_ledger WHERE event_type='REVERSAL' AND linked_ledger_id IN (v_charge_id,v_bonus_ledger_id)) <> 2 THEN
    RAISE EXCEPTION 'Idempotent retry duplicated financial reversals';
  END IF;

  -- A second pass selects one item from a multi-item order. The parent order
  -- and its unselected replacement item must remain operational.
  UPDATE public.admin_bin_session_proofs
  SET verified_at=now(),expires_at=now()+interval '5 minutes',consumed_at=NULL
  WHERE auth_session_id=v_session_id;
  v_preview := public.admin_preview_order_cleanup(
    DATE '2026-11-29','{}'::uuid[],ARRAY[v_remaining_item_id]::uuid[]
  );
  IF jsonb_array_length(v_preview->'order_ids') <> 0
     OR jsonb_array_length(v_preview->'item_ids') <> 1
     OR (v_preview->>'charge_reversal_minor')::bigint <> 300
     OR jsonb_array_length(v_preview->'blockers') <> 0 THEN
    RAISE EXCEPTION 'Unexpected partial-item cleanup preview: %',v_preview;
  END IF;

  v_result := public.admin_execute_order_cleanup(
    DATE '2026-11-29','{}'::uuid[],ARRAY[v_remaining_item_id]::uuid[],
    'Remove one mistaken item',v_preview->>'preview_hash',v_operation2_id
  );
  IF coalesce((v_result->>'ok')::boolean,false) IS NOT TRUE
     OR (v_result->>'deleted_orders')::integer <> 0
     OR (v_result->>'deleted_items')::integer <> 1 THEN
    RAISE EXCEPTION 'Partial item cleanup result was incorrect: %',v_result;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.orders WHERE id=v_remaining_order_id)
     OR NOT EXISTS (SELECT 1 FROM public.order_items WHERE id=v_replacement_item_id)
     OR EXISTS (SELECT 1 FROM public.order_items WHERE id=v_remaining_item_id) THEN
    RAISE EXCEPTION 'Partial item cleanup removed the parent order or an unselected item';
  END IF;
  IF (SELECT current_progress FROM public.goals WHERE id=v_active_goal_id) <> 0 THEN
    RAISE EXCEPTION 'Active goal progress did not reconcile after partial item deletion';
  END IF;
  SELECT sum(amount_minor)::bigint INTO v_balance_minor
  FROM public.financial_ledger WHERE customer_id=v_customer_id;
  IF v_balance_minor IS DISTINCT FROM 500 THEN
    RAISE EXCEPTION 'Partial item cleanup did not restore the second charge: %',v_balance_minor;
  END IF;
  IF (SELECT count(*) FROM public.order_cleanup_archive WHERE operation_id=v_operation2_id) <> 1 THEN
    RAISE EXCEPTION 'Partial item cleanup archive must contain only the selected item';
  END IF;

  -- Soft-deleted orders are still visible in the cleanup list and can be
  -- physically purged even when they contain no items.
  UPDATE public.admin_bin_session_proofs
  SET verified_at=now(),expires_at=now()+interval '5 minutes',consumed_at=NULL
  WHERE auth_session_id=v_session_id;
  v_preview := public.admin_preview_order_cleanup(
    DATE '2026-11-29',ARRAY[v_soft_deleted_order_id]::uuid[],'{}'::uuid[]
  );
  IF jsonb_array_length(v_preview->'order_ids') <> 1
     OR jsonb_array_length(v_preview->'item_ids') <> 0 THEN
    RAISE EXCEPTION 'Soft-deleted empty order was not selectable for physical cleanup: %',v_preview;
  END IF;
  v_result := public.admin_execute_order_cleanup(
    DATE '2026-11-29',ARRAY[v_soft_deleted_order_id]::uuid[],'{}'::uuid[],
    'Purge old soft-deleted order',v_preview->>'preview_hash',v_operation3_id
  );
  IF coalesce((v_result->>'ok')::boolean,false) IS NOT TRUE
     OR (v_result->>'deleted_orders')::integer <> 1
     OR (v_result->>'deleted_items')::integer <> 0
     OR EXISTS (SELECT 1 FROM public.orders WHERE id=v_soft_deleted_order_id) THEN
    RAISE EXCEPTION 'Soft-deleted empty order was not physically purged: %',v_result;
  END IF;
END;
$deep_cleanup_runtime$;
