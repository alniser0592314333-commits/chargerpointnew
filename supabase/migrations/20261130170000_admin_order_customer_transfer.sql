-- Secure, auditable transfer of one order from an incorrectly linked customer
-- to the correct customer. Original financial ledger rows are never edited.
BEGIN;

CREATE TABLE IF NOT EXISTS public.order_customer_transfer_operations (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL,
  source_customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  target_customer_id uuid NOT NULL REFERENCES public.customers(id) ON DELETE RESTRICT,
  actor_admin_id uuid NOT NULL REFERENCES public.admins(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  preview_hash text NOT NULL,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source_customer_id <> target_customer_id)
);
ALTER TABLE public.order_customer_transfer_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_customer_transfer_operations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.order_customer_transfer_operations FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_lookup_orders_for_customer_transfer(p_order_number integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_rows jsonb;
BEGIN
  v_admin_id := public._cp_assert_active_admin_permission(NULL);
  IF NOT EXISTS (
    SELECT 1 FROM public.admins a
    WHERE a.id=v_admin_id AND a.is_active IS TRUE AND a.disabled_at IS NULL
      AND upper(replace(trim(coalesce(a.role,'')),' ','_'))='SUPER_ADMIN'
  ) THEN
    RAISE EXCEPTION 'Super Admin only' USING ERRCODE='42501';
  END IF;
  IF p_order_number IS NULL OR p_order_number < 1 THEN
    RAISE EXCEPTION 'A positive order number is required' USING ERRCODE='22023';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'order_id',o.id,'order_number',o.display_number,'order_status',o.status,
    'order_created_at',o.created_at,'business_date',d.business_date,
    'day_number',d.display_number,'source_customer_id',c.id,
    'source_customer_name',c.name,'source_customer_phone',c.phone,
    'item_count',coalesce((SELECT count(*) FROM public.order_items i
      WHERE i.order_id=o.id AND i.deleted_at IS NULL),0),
    'items',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id',i.id,'device_name',i.device_name_snapshot,'status',i.status,
      'operational_status',i.operational_status,'financial_status',i.financial_status,
      'payment_status',i.payment_status,'charge_minor',i.final_charge_snapshot_minor,
      'discount_minor',i.discount_snapshot_minor,'delivered_at',i.delivered_at
    ) ORDER BY i.item_sequence,i.id)
      FROM public.order_items i WHERE i.order_id=o.id AND i.deleted_at IS NULL),'[]'::jsonb)
  ) ORDER BY d.business_date DESC,o.created_at DESC,o.id),'[]'::jsonb)
  INTO v_rows
  FROM public.orders o
  JOIN public.customers c ON c.id=o.customer_id
  JOIN public.business_days d ON d.id=o.day_id
  WHERE o.display_number=p_order_number AND o.deleted_at IS NULL;

  RETURN jsonb_build_object('orders',v_rows,'match_count',jsonb_array_length(v_rows));
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_search_customers_for_order_transfer(p_query text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_rows jsonb;
  v_query text := btrim(coalesce(p_query,''));
BEGIN
  v_admin_id := public._cp_assert_active_admin_permission(NULL);
  IF NOT EXISTS (
    SELECT 1 FROM public.admins a
    WHERE a.id=v_admin_id AND a.is_active IS TRUE AND a.disabled_at IS NULL
      AND upper(replace(trim(coalesce(a.role,'')),' ','_'))='SUPER_ADMIN'
  ) THEN
    RAISE EXCEPTION 'Super Admin only' USING ERRCODE='42501';
  END IF;
  IF length(v_query)<2 OR length(v_query)>80 OR v_query ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Customer search must contain 2 to 80 printable characters' USING ERRCODE='22023';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id',c.id,'name',c.name,'phone',c.phone,'is_active',c.is_active,
    'status',c.status,'balance_minor',coalesce(b.balance_minor,0),
    'orders_count',coalesce(o.orders_count,0)
  ) ORDER BY c.name,c.created_at,c.id),'[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT c.*
    FROM public.customers c
    WHERE c.is_active IS TRUE AND c.deleted_at IS NULL
      AND coalesce(c.status,'')<>'DELETED'
      AND (c.name ILIKE '%'||v_query||'%' OR coalesce(c.phone,'') ILIKE '%'||v_query||'%')
    ORDER BY c.name,c.created_at,c.id
    LIMIT 30
  ) c
  LEFT JOIN LATERAL (
    SELECT sum(fl.amount_minor)::bigint AS balance_minor
    FROM public.financial_ledger fl WHERE fl.customer_id=c.id
  ) b ON true
  LEFT JOIN LATERAL (
    SELECT count(*)::integer AS orders_count
    FROM public.orders o WHERE o.customer_id=c.id AND o.deleted_at IS NULL
  ) o ON true;
  RETURN jsonb_build_object('customers',v_rows);
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_preview_order_customer_transfer(
  p_order_id uuid,
  p_target_customer_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_order public.orders%ROWTYPE;
  v_source public.customers%ROWTYPE;
  v_target public.customers%ROWTYPE;
  v_items jsonb := '[]'::jsonb;
  v_charges jsonb := '[]'::jsonb;
  v_blockers jsonb := '[]'::jsonb;
  v_charge_minor bigint := 0;
  v_source_balance bigint := 0;
  v_target_balance bigint := 0;
  v_allocations integer := 0;
  v_qr_submissions integer := 0;
  v_goal_effects jsonb := '[]'::jsonb;
  v_payload jsonb;
BEGIN
  v_admin_id := public._cp_assert_active_admin_permission(NULL);
  IF NOT EXISTS (
    SELECT 1 FROM public.admins a
    WHERE a.id=v_admin_id AND a.is_active IS TRUE AND a.disabled_at IS NULL
      AND upper(replace(trim(coalesce(a.role,'')),' ','_'))='SUPER_ADMIN'
  ) THEN
    RAISE EXCEPTION 'Super Admin only' USING ERRCODE='42501';
  END IF;
  IF p_order_id IS NULL OR p_target_customer_id IS NULL THEN
    RAISE EXCEPTION 'Order and target customer are required' USING ERRCODE='22023';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id=p_order_id AND deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active order not found' USING ERRCODE='P0002'; END IF;
  SELECT * INTO v_source FROM public.customers WHERE id=v_order.customer_id;
  SELECT * INTO v_target FROM public.customers
   WHERE id=p_target_customer_id AND is_active IS TRUE AND deleted_at IS NULL
     AND coalesce(status,'')<>'DELETED';
  IF v_source.id IS NULL THEN RAISE EXCEPTION 'Source customer not found' USING ERRCODE='P0002'; END IF;
  IF v_target.id IS NULL THEN RAISE EXCEPTION 'Active target customer not found' USING ERRCODE='P0002'; END IF;
  IF v_source.id=v_target.id THEN RAISE EXCEPTION 'Order already belongs to this customer' USING ERRCODE='22023'; END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id',i.id,'device_name',i.device_name_snapshot,'status',i.status,
    'operational_status',i.operational_status,'financial_status',i.financial_status,
    'payment_status',i.payment_status,'charge_minor',i.final_charge_snapshot_minor,
    'discount_minor',i.discount_snapshot_minor,'delivered_at',i.delivered_at
  ) ORDER BY i.item_sequence,i.id),'[]'::jsonb)
  INTO v_items FROM public.order_items i
  WHERE i.order_id=v_order.id AND i.deleted_at IS NULL;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'ledger_id',fl.id,'order_item_id',fl.order_item_id,
    'original_amount_minor',fl.amount_minor,
    'already_reversed_minor',coalesce(rv.reversed_minor,0),
    'remaining_minor',(-fl.amount_minor-coalesce(rv.reversed_minor,0))
  ) ORDER BY fl.sequence_number),'[]'::jsonb),
  coalesce(sum(-fl.amount_minor-coalesce(rv.reversed_minor,0)),0)::bigint
  INTO v_charges,v_charge_minor
  FROM public.financial_ledger fl
  LEFT JOIN LATERAL (
    SELECT sum(r.amount_minor)::bigint AS reversed_minor
    FROM public.financial_ledger r
    WHERE r.event_type='REVERSAL' AND r.linked_ledger_id=fl.id
  ) rv ON true
  WHERE fl.order_id=v_order.id AND fl.event_type='ORDER_ITEM_CHARGE' AND fl.amount_minor<0
    AND (-fl.amount_minor-coalesce(rv.reversed_minor,0))>0;

  SELECT count(*)::integer INTO v_allocations
  FROM public.payment_allocations pa
  WHERE pa.order_id=v_order.id OR pa.order_item_id IN (
    SELECT id FROM public.order_items WHERE order_id=v_order.id
  );
  IF v_allocations>0 THEN
    v_blockers:=v_blockers||jsonb_build_array('يوجد توزيع دفعات مرتبط بالطلب؛ يلزم تسوية الدفعات أولًا حتى لا تنتقل دفعة تخص العميل القديم.');
  END IF;

  SELECT count(*)::integer INTO v_qr_submissions
  FROM public.qr_payment_submissions q WHERE q.order_id=v_order.id;
  IF v_qr_submissions>0 THEN
    v_blockers:=v_blockers||jsonb_build_array('يوجد سجل دفع عبر QR مرتبط بالطلب؛ يلزم مراجعة سجل الدفع قبل النقل.');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.financial_ledger fl
    WHERE fl.order_id=v_order.id
      AND fl.event_type NOT IN ('ORDER_ITEM_CHARGE','REVERSAL')
  ) THEN
    v_blockers:=v_blockers||jsonb_build_array('توجد قيود مالية غير اعتيادية مرتبطة بالطلب؛ يلزم تدقيقها قبل النقل.');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.financial_ledger fl
    LEFT JOIN LATERAL (
      SELECT coalesce(sum(r.amount_minor),0)::bigint AS reversed_minor
      FROM public.financial_ledger r
      WHERE r.event_type='REVERSAL' AND r.linked_ledger_id=fl.id
    ) rv ON true
    WHERE fl.order_id=v_order.id AND fl.event_type='ORDER_ITEM_CHARGE' AND fl.amount_minor<0
      AND -fl.amount_minor-coalesce(rv.reversed_minor,0)<0
  ) THEN
    v_blockers:=v_blockers||jsonb_build_array('يوجد عكس مالي يتجاوز قيمة رسم أصلي؛ يلزم تدقيق محاسبي.');
  END IF;

  -- Moving delivered items can change goal progress. Do not rewrite a completed
  -- goal's historical achievement; active goals are re-evaluated after transfer.
  IF EXISTS (
    SELECT 1
    FROM public.goals g
    JOIN public.order_items i ON i.order_id=v_order.id
    WHERE g.customer_id IN (v_source.id,v_target.id)
      AND g.status IN ('ACTIVE','COMPLETED')
      AND i.deleted_at IS NULL AND i.status='delivered'
      AND i.operational_status='DELIVERED' AND i.financial_status='RECOGNIZED'
      AND i.delivered_at BETWEEN g.started_at AND g.expires_at
  ) THEN
    v_blockers:=v_blockers||jsonb_build_array('الطلب يؤثر على هدف نشط أو مكتمل لدى أحد العميلين؛ أوقفنا النقل حتى لا تتغير مكافأة أو نسبة إنجاز دون مراجعة.');
  END IF;

  SELECT coalesce(sum(amount_minor),0)::bigint INTO v_source_balance
  FROM public.financial_ledger WHERE customer_id=v_source.id;
  SELECT coalesce(sum(amount_minor),0)::bigint INTO v_target_balance
  FROM public.financial_ledger WHERE customer_id=v_target.id;

  v_payload:=jsonb_build_object(
    'order_id',v_order.id,'order_number',v_order.display_number,
    'business_date',(SELECT business_date FROM public.business_days WHERE id=v_order.day_id),
    'order_status',v_order.status,
    'source_customer_id',v_source.id,'source_customer_name',v_source.name,
    'target_customer_id',v_target.id,'target_customer_name',v_target.name,
    'items',v_items,'charge_rows',v_charges,'remaining_order_charge_minor',v_charge_minor,
    'source_balance_before_minor',v_source_balance,'target_balance_before_minor',v_target_balance,
    'payment_allocation_count',v_allocations,'qr_submission_count',v_qr_submissions,
    'blockers',v_blockers
  );
  RETURN v_payload||jsonb_build_object('preview_hash',md5(v_payload::text));
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_execute_order_customer_transfer(
  p_order_id uuid,
  p_target_customer_id uuid,
  p_reason text,
  p_preview_hash text,
  p_operation_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_session_id uuid;
  v_preview jsonb;
  v_existing jsonb;
  v_order public.orders%ROWTYPE;
  v_charge record;
  v_reversal_id uuid;
  v_rebooked bigint := 0;
  v_source_balance bigint;
  v_target_balance bigint;
  v_result jsonb;
BEGIN
  v_admin_id:=public._cp_assert_active_admin_permission(NULL);
  IF NOT EXISTS (
    SELECT 1 FROM public.admins a
    WHERE a.id=v_admin_id AND a.is_active IS TRUE AND a.disabled_at IS NULL
      AND upper(replace(trim(coalesce(a.role,'')),' ','_'))='SUPER_ADMIN'
  ) THEN
    RAISE EXCEPTION 'Super Admin only' USING ERRCODE='42501';
  END IF;
  IF p_operation_id IS NULL OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 3 AND 500
     OR p_preview_hash IS NULL THEN
    RAISE EXCEPTION 'Operation id, preview hash, and a 3 to 500 character reason are required' USING ERRCODE='22023';
  END IF;

  v_session_id:=nullif(auth.jwt()->>'session_id','')::uuid;
  IF v_session_id IS NULL THEN RAISE EXCEPTION 'Authenticated session id required' USING ERRCODE='28000'; END IF;

  -- Consume the fresh, five-minute BIN proof created by the existing
  -- attempt-tracked verifier. BIN itself is never accepted by this mutation.
  PERFORM 1 FROM public.admin_bin_session_proofs proof
  WHERE proof.auth_session_id=v_session_id AND proof.auth_user_id=auth.uid()
    AND proof.expires_at>now() AND proof.verified_at>=now()-interval '5 minutes'
    AND proof.consumed_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Fresh BIN verification is required' USING ERRCODE='P0003'; END IF;
  UPDATE public.admin_bin_session_proofs SET consumed_at=now()
  WHERE auth_session_id=v_session_id AND auth_user_id=auth.uid()
    AND consumed_at IS NULL AND expires_at>now();

  SELECT result INTO v_existing
  FROM public.order_customer_transfer_operations WHERE id=p_operation_id;
  IF FOUND THEN RETURN coalesce(v_existing,jsonb_build_object('ok',false,'status','IN_PROGRESS')); END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('order_customer_transfer:'||p_order_id::text,0));
  SELECT * INTO v_order FROM public.orders WHERE id=p_order_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Active order not found' USING ERRCODE='P0002'; END IF;
  PERFORM 1 FROM public.customers
    WHERE id IN (v_order.customer_id,p_target_customer_id)
    ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.order_items
    WHERE order_id=p_order_id ORDER BY id FOR UPDATE;

  v_preview:=public.admin_preview_order_customer_transfer(p_order_id,p_target_customer_id);
  IF v_preview->>'preview_hash' IS DISTINCT FROM p_preview_hash THEN
    RAISE EXCEPTION 'Transfer preview is stale; reload and review it again' USING ERRCODE='40001';
  END IF;
  IF jsonb_array_length(coalesce(v_preview->'blockers','[]'::jsonb))>0 THEN
    RAISE EXCEPTION 'Order transfer is blocked: %',v_preview->'blockers' USING ERRCODE='P0001';
  END IF;

  INSERT INTO public.order_customer_transfer_operations(
    id,order_id,source_customer_id,target_customer_id,actor_admin_id,reason,preview_hash
  ) VALUES (
    p_operation_id,p_order_id,(v_preview->>'source_customer_id')::uuid,
    p_target_customer_id,v_admin_id,btrim(p_reason),p_preview_hash
  );

  -- Reclassify each remaining order charge without changing any historical
  -- ledger row: reverse it for the source and book an equal charge to target.
  FOR v_charge IN
    SELECT fl.id,fl.order_id,fl.order_item_id,fl.amount_minor,
      (-fl.amount_minor-coalesce((
        SELECT sum(r.amount_minor) FROM public.financial_ledger r
        WHERE r.event_type='REVERSAL' AND r.linked_ledger_id=fl.id
      ),0))::bigint AS remaining_minor
    FROM public.financial_ledger fl
    WHERE fl.order_id=p_order_id AND fl.event_type='ORDER_ITEM_CHARGE' AND fl.amount_minor<0
    ORDER BY fl.sequence_number
    FOR UPDATE
  LOOP
    IF v_charge.remaining_minor<0 THEN
      RAISE EXCEPTION 'Existing reversals exceed original charge %',v_charge.id USING ERRCODE='P0001';
    END IF;
    IF v_charge.remaining_minor>0 THEN
      INSERT INTO public.financial_ledger(
        event_type,amount_minor,customer_id,actor_admin_id,order_id,order_item_id,
        linked_ledger_id,metadata
      ) VALUES (
        'REVERSAL',v_charge.remaining_minor,(v_preview->>'source_customer_id')::uuid,
        v_admin_id,p_order_id,v_charge.order_item_id,v_charge.id,
        jsonb_build_object('reason','ORDER_CUSTOMER_TRANSFER_SOURCE_REVERSAL',
          'operation_id',p_operation_id,'target_customer_id',p_target_customer_id)
      );
      INSERT INTO public.financial_ledger(
        event_type,amount_minor,customer_id,actor_admin_id,order_id,order_item_id,
        reference_id,metadata
      ) VALUES (
        'ORDER_ITEM_CHARGE',-v_charge.remaining_minor,p_target_customer_id,
        v_admin_id,p_order_id,v_charge.order_item_id,v_charge.id,
        jsonb_build_object('reason','ORDER_CUSTOMER_TRANSFER_TARGET_REBOOK',
          'operation_id',p_operation_id,'source_customer_id',(v_preview->>'source_customer_id')::uuid)
      );
      v_rebooked:=v_rebooked+v_charge.remaining_minor;
    END IF;
  END LOOP;

  UPDATE public.orders SET customer_id=p_target_customer_id,
    updated_at=now(),version=version+1
  WHERE id=p_order_id AND customer_id=(v_preview->>'source_customer_id')::uuid;
  IF NOT FOUND THEN RAISE EXCEPTION 'Order customer changed during transfer' USING ERRCODE='40001'; END IF;
  UPDATE public.customers SET updated_at=now(),version=version+1
  WHERE id IN ((v_preview->>'source_customer_id')::uuid,p_target_customer_id);

  -- No goal recalculation is needed: the preview blocks any transfer that would
  -- affect an active or completed goal for either customer.

  SELECT coalesce(sum(amount_minor),0)::bigint INTO v_source_balance
  FROM public.financial_ledger WHERE customer_id=(v_preview->>'source_customer_id')::uuid;
  SELECT coalesce(sum(amount_minor),0)::bigint INTO v_target_balance
  FROM public.financial_ledger WHERE customer_id=p_target_customer_id;

  v_result:=jsonb_build_object(
    'ok',true,'status','COMPLETED','operation_id',p_operation_id,
    'order_id',p_order_id,'order_number',v_order.display_number,
    'source_customer_id',v_preview->>'source_customer_id',
    'source_customer_name',v_preview->>'source_customer_name',
    'target_customer_id',p_target_customer_id,
    'target_customer_name',v_preview->>'target_customer_name',
    'reclassified_charge_minor',v_rebooked,
    'source_balance_after_minor',v_source_balance,
    'target_balance_after_minor',v_target_balance,
    'financial_history_preserved',true
  );
  UPDATE public.order_customer_transfer_operations SET result=v_result WHERE id=p_operation_id;

  INSERT INTO public.audit_logs(actor_admin_id,action,entity_type,entity_id,details)
  VALUES (
    v_admin_id,'ORDER_CUSTOMER_TRANSFER','order_customer_transfer',p_operation_id,
    jsonb_build_object('order_id',p_order_id,'order_number',v_order.display_number,
      'source_customer_id',v_preview->>'source_customer_id',
      'target_customer_id',p_target_customer_id,'reason',btrim(p_reason),
      'reclassified_charge_minor',v_rebooked,'preview_hash',p_preview_hash)
  );
  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_lookup_orders_for_customer_transfer(integer) FROM PUBLIC,anon;
REVOKE ALL ON FUNCTION public.admin_search_customers_for_order_transfer(text) FROM PUBLIC,anon;
REVOKE ALL ON FUNCTION public.admin_preview_order_customer_transfer(uuid,uuid) FROM PUBLIC,anon;
REVOKE ALL ON FUNCTION public.admin_execute_order_customer_transfer(uuid,uuid,text,text,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.admin_lookup_orders_for_customer_transfer(integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_search_customers_for_order_transfer(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_preview_order_customer_transfer(uuid,uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_execute_order_customer_transfer(uuid,uuid,text,text,uuid) TO authenticated;

COMMIT;
