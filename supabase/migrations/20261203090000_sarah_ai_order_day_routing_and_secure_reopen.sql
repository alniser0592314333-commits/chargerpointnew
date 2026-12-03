BEGIN;

-- Add a date-aware overload while preserving the original five-argument RPC.
-- The transient BIN is never written to idempotency/audit payloads.
DO $create_order_overload$
DECLARE
  v_definition text;
  v_signature_marker text := 'p_notes text DEFAULT NULL';
  v_date_marker text := 'v_day_date:=(now() AT TIME ZONE ''Asia/Jerusalem'')::date;';
  v_payload_marker text := 'v_request_payload:=jsonb_build_object(''customer_code'',v_code,''name_hint'',v_name_hint,''items'',p_items,''notes'',p_notes);';
  v_closed_marker text := $old$
  ELSIF v_day_closed IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN' THEN
    v_result:=jsonb_build_object('ok',false,'error','BUSINESS_DAY_CLOSED','business_date',v_day_date);
    RETURN v_result;
  END IF;
$old$;
  v_duplicate_marker text := $duplicate$
IF EXISTS(
    SELECT 1 FROM public.orders o
    WHERE o.day_id=v_day_id AND o.customer_id=v_customer_id
      AND o.deleted_at IS NULL AND COALESCE(o.status,'')<>'cancelled'
  ) THEN
    SELECT o.display_number INTO v_order_number
    FROM public.orders o
    WHERE o.day_id=v_day_id AND o.customer_id=v_customer_id
      AND o.deleted_at IS NULL AND COALESCE(o.status,'')<>'cancelled'
    ORDER BY o.created_at DESC,o.id
    LIMIT 1;
    v_result:=jsonb_build_object('ok',false,'error','ORDER_ALREADY_EXISTS','customer_name',v_customer_name,'order_number',v_order_number,'business_date',v_day_date);
    RETURN v_result;
  END IF;
$duplicate$;
  v_duplicate_replacement text := $append$
SELECT o.id,o.display_number,o.status
  INTO v_order_id,v_order_number,v_existing_order_status
  FROM public.orders o
  WHERE o.day_id=v_day_id AND o.customer_id=v_customer_id
    AND o.deleted_at IS NULL AND COALESCE(o.status,'')<>'cancelled'
  ORDER BY o.created_at DESC,o.id
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    PERFORM public._cp_assert_active_admin_permission('orders:view');
    PERFORM public._cp_assert_active_admin_permission('devices:view');
    IF lower(COALESCE(v_existing_order_status,'')) IN ('delivered','completed','complete','تم التسليم')
       OR v_day_closed IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN' THEN
      IF p_bin IS NULL OR p_bin !~ '^[0-9]{4,32}

    v_item_index:=0;
    FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_resolved_items)
    LOOP
      v_item_index:=v_item_index+1;
      v_item_id:=gen_random_uuid();
      v_item_result:=public.execute_sync_command(
        v_item_id,'ADD_ORDER_ITEM','orders',v_order_id,
        pg_catalog.jsonb_strip_nulls(jsonb_build_object(
          'id',v_item_id,
          'orderId',v_order_id,
          'deviceTypeId',(v_item->>'device_type_id')::uuid,
          'hasCharger',(v_item->>'has_charger')::boolean,
          'manualPriceMinor',(v_item->>'manual_price_minor')::bigint
        )),
        NULL
      );
      IF COALESCE((v_item_result->>'success')::boolean,false) IS NOT TRUE THEN
        RAISE EXCEPTION 'Canonical ADD_ORDER_ITEM command did not confirm existing-order addition at item %',v_item_index USING ERRCODE='P0001';
      END IF;
      v_item_charge:=COALESCE(
        NULLIF(v_item_result->'result'->>'provisionalFinalChargeMinor','')::bigint,
        NULLIF(v_item_result->'result'->>'finalChargeMinor','')::bigint,
        0
      );
      v_total_charge:=v_total_charge+v_item_charge;
      v_created_items:=v_created_items||pg_catalog.jsonb_build_array(jsonb_build_object(
        'device',v_item->>'device_name',
        'has_charger',(v_item->>'has_charger')::boolean,
        'final_charge_minor',v_item_charge,
        'order_item_id',v_item_result->'result'->>'orderItemId'
      ));
    END LOOP;

    v_result:=jsonb_build_object(
      'ok',true,
      'action','ADDED_TO_EXISTING_ORDER',
      'existing_order',true,
      'order_id',v_order_id,
      'order_number',v_order_number,
      'business_date',v_day_date,
      'customer_name',v_customer_name,
      'items_added',v_created_items,
      'total_charge_minor',v_total_charge
    );
    UPDATE public.sarah_ai_action_idempotency
    SET result=v_result
    WHERE auth_user_id=auth.uid() AND request_id=p_request_id;
    RETURN v_result;
  END IF;
$append$;
  v_closed_replacement text := $new$
  ELSIF v_day_closed IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN' THEN
    IF p_bin IS NULL OR p_bin !~ '^[0-9]{4,32}$' THEN
      RAISE EXCEPTION 'BIN_REQUIRED' USING ERRCODE='P4004';
    END IF;
    -- Existing audited RPC is intentionally Super-Admin-only.
    PERFORM public.admin_set_business_day_status(v_day_id,false,p_bin);
    SELECT d.id,d.is_closed,d.status INTO v_day_id,v_day_closed,v_day_status
    FROM public.business_days d WHERE d.business_date=v_day_date FOR UPDATE;
    IF NOT FOUND OR v_day_closed IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN' THEN
      RAISE EXCEPTION 'Business day did not reopen successfully' USING ERRCODE='P0409';
    END IF;
  END IF;
$new$;
BEGIN
  v_definition := pg_catalog.pg_get_functiondef(
    'public.sarah_ai_create_order_with_items(uuid,text,text,jsonb,text)'::regprocedure
  );
  IF position(v_signature_marker in v_definition)=0
     OR (length(v_definition)-length(replace(v_definition,v_date_marker,'')))/length(v_date_marker) <> 1
     OR (length(v_definition)-length(replace(v_definition,v_payload_marker,'')))/length(v_payload_marker) <> 1
     OR (length(v_definition)-length(replace(v_definition,v_closed_marker,'')))/length(v_closed_marker) <> 1 THEN
    RAISE EXCEPTION 'Sarah order creator changed; refusing unsafe overload patch';
  END IF;
  v_definition := regexp_replace(v_definition, 'p_notes text DEFAULT NULL(::text)?', 'p_notes text, p_business_date date, p_bin text');
  v_definition := replace(v_definition, v_date_marker,
    'v_day_date:=COALESCE(p_business_date,(now() AT TIME ZONE ''Asia/Jerusalem'')::date);');
  v_definition := replace(v_definition, v_payload_marker,
    'v_request_payload:=jsonb_build_object(''customer_code'',v_code,''name_hint'',v_name_hint,''items'',p_items,''notes'',p_notes,''business_date'',p_business_date);');
  v_definition := replace(v_definition, v_closed_marker, v_closed_replacement);
  IF position('v_order_number integer;' in v_definition)=0 OR position(v_duplicate_marker in v_definition)=0 THEN
    RAISE EXCEPTION 'Sarah order duplicate branch changed; refusing safe append patch';
  END IF;
  v_definition := replace(v_definition, 'v_order_number integer;', 'v_order_number integer; v_existing_order_status text; v_bin_ok boolean;');
  v_definition := replace(v_definition, v_duplicate_marker, v_duplicate_replacement);
  EXECUTE v_definition;
END;
$create_order_overload$;

REVOKE ALL ON FUNCTION public.sarah_ai_create_order_with_items(uuid,text,text,jsonb,text,date,text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_create_order_with_items(uuid,text,text,jsonb,text,date,text)
  TO authenticated;

-- Include open/closed metadata in the customer-scoped order read.
DO $customer_order_day_projection$
DECLARE
  v_definition text;
  v_anchor text := '''business_date'', d.business_date,';
  v_replacement text := '''business_date'', d.business_date,
      ''business_day_id'', d.id,
      ''business_day_status'', d.status,
      ''business_day_is_closed'', d.is_closed,';
BEGIN
  v_definition := pg_catalog.pg_get_functiondef(
    'public.sarah_ai_get_customer_orders(text,text,integer)'::regprocedure
  );
  IF (length(v_definition)-length(replace(v_definition,v_anchor,'')))/length(v_anchor) <> 1 THEN
    RAISE EXCEPTION 'Sarah customer-order projection changed; refusing unsafe day-state patch';
  END IF;
  EXECUTE replace(v_definition,v_anchor,v_replacement);
END;
$customer_order_day_projection$;


DO $customer_order_date_overload$
DECLARE
  v_definition text;
  v_name_hint_marker text := 'p_name_hint text DEFAULT NULL::text,';
  v_limit_marker text := 'p_limit integer DEFAULT 10';
  v_orders_marker text := $marker$    FROM public.orders
    WHERE customer_id = v_customer_id AND deleted_at IS NULL$marker$;
  v_orders_replacement text := $replacement$    FROM public.orders
    WHERE customer_id = v_customer_id AND deleted_at IS NULL
      AND (p_business_date IS NULL OR EXISTS (
        SELECT 1 FROM public.business_days target_day
        WHERE target_day.id = public.orders.day_id AND target_day.business_date = p_business_date
      ))$replacement$;
BEGIN
  v_definition := pg_catalog.pg_get_functiondef(
    'public.sarah_ai_get_customer_orders(text,text,integer)'::regprocedure
  );
  IF position('p_name_hint text DEFAULT NULL' in v_definition)=0
     OR position(v_limit_marker in v_definition)=0
     OR position(v_orders_marker in v_definition)=0 THEN
    RAISE EXCEPTION 'Sarah customer-order query changed; refusing unsafe date-filter overload';
  END IF;
  v_definition := regexp_replace(v_definition,'p_name_hint text DEFAULT NULL(::text)?,','p_name_hint text,');
  v_definition := regexp_replace(v_definition,'p_limit integer DEFAULT 10','p_limit integer, p_business_date date');
  v_definition := replace(v_definition,v_orders_marker,v_orders_replacement);
  IF position('p_business_date date' in v_definition)=0 THEN
    RAISE EXCEPTION 'Sarah customer-order date parameter was not added';
  END IF;
  EXECUTE v_definition;
END;
$customer_order_date_overload$;

REVOKE ALL ON FUNCTION public.sarah_ai_get_customer_orders(text,text,integer,date) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_get_customer_orders(text,text,integer,date) TO authenticated;

-- Include the closed flag in the existing bounded business-day read.
DO $business_day_read_projection$
DECLARE
  v_definition text;
  v_decl text := 'v_day_status text;';
  v_select text := 'SELECT d.id,d.status INTO v_day_id,v_day_status';
  v_return text := '''status'',v_day_status,''order_count'',v_order_count';
  v_customer_anchor text := '''customer_name'',pg_catalog.left(c.name,80),';
  v_customer_replacement text := '''customer_name'',pg_catalog.left(c.name,80),
      ''customer_code'',pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text,''-'',''''),4)),';
BEGIN
  v_definition := pg_catalog.pg_get_functiondef(
    'public.sarah_ai_get_business_day_orders(date)'::regprocedure
  );
  IF (length(v_definition)-length(replace(v_definition,v_decl,'')))/length(v_decl) <> 1
     OR (length(v_definition)-length(replace(v_definition,v_select,'')))/length(v_select) <> 1
     OR (length(v_definition)-length(replace(v_definition,v_return,'')))/length(v_return) <> 1
     OR (length(v_definition)-length(replace(v_definition,v_customer_anchor,'')))/length(v_customer_anchor) <> 1 THEN
    RAISE EXCEPTION 'Sarah business-day read changed; refusing unsafe status projection patch';
  END IF;
  v_definition := replace(v_definition,v_decl,'v_day_status text; v_day_closed boolean;');
  v_definition := replace(v_definition,v_select,'SELECT d.id,d.status,d.is_closed INTO v_day_id,v_day_status,v_day_closed');
  v_definition := replace(v_definition,v_return,'''status'',v_day_status,''is_closed'',v_day_closed,''order_count'',v_order_count');
  v_definition := replace(v_definition,v_customer_anchor,v_customer_replacement);
  EXECUTE v_definition;
END;
$business_day_read_projection$;

-- Secure overload for existing-order item additions. Delivered orders require
-- the acting admin's BIN. Closed days require the existing Super Admin-only,
-- BIN-verified reopen RPC. Normal open orders remain BIN-free.
CREATE OR REPLACE FUNCTION public.sarah_ai_add_item_to_existing_order(
  p_request_id uuid,
  p_customer_code text,
  p_name_hint text,
  p_order_id uuid,
  p_device_type_id uuid,
  p_has_charger boolean,
  p_manual_price_minor bigint,
  p_bin text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_session_id uuid;
  v_customer_id uuid;
  v_customer_count integer;
  v_order_customer_id uuid;
  v_order_status text;
  v_day_id uuid;
  v_day_closed boolean;
  v_day_status text;
  v_bin_ok boolean;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public.assert_my_account_session_active();
  IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'session_id','') = '' THEN
    RAISE EXCEPTION 'Authenticated session required' USING ERRCODE='28000';
  END IF;
  v_session_id := (auth.jwt()->>'session_id')::uuid;

  IF p_customer_code IS NULL OR pg_catalog.btrim(p_customer_code) !~* '^[A-F0-9]{4}$'
     OR p_order_id IS NULL OR p_request_id IS NULL OR p_device_type_id IS NULL THEN
    RAISE EXCEPTION 'Invalid existing-order item target' USING ERRCODE='22023';
  END IF;
  PERFORM public._cp_assert_active_admin_permission('customers:view');
  PERFORM public._cp_assert_active_admin_permission('orders:view');
  PERFORM public._cp_assert_active_admin_permission('orders:edit');
  PERFORM public._cp_assert_active_admin_permission('devices:view');

  SELECT count(*)::integer,(array_agg(c.id ORDER BY c.name,c.id))[1]
    INTO v_customer_count,v_customer_id
  FROM public.customers c
  JOIN public.sarah_ai_customer_lookup_proofs proof
    ON proof.customer_id=c.id
   AND proof.auth_user_id=auth.uid()
   AND proof.auth_session_id=v_session_id
   AND proof.customer_code=pg_catalog.upper(pg_catalog.btrim(p_customer_code))
   AND proof.expires_at>now()
  WHERE c.is_active IS TRUE AND c.deleted_at IS NULL
    AND COALESCE(c.status,'')<>'DELETED'
    AND pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text,'-',''),4))=pg_catalog.upper(pg_catalog.btrim(p_customer_code))
    AND (p_name_hint IS NULL OR pg_catalog.strpos(pg_catalog.lower(c.name),pg_catalog.lower(pg_catalog.btrim(p_name_hint)))>0);
  IF v_customer_count<>1 THEN
    RAISE EXCEPTION 'Customer lookup proof is missing, expired, or ambiguous' USING ERRCODE='42501';
  END IF;

  SELECT o.customer_id,o.status,o.day_id,bd.is_closed,bd.status
    INTO v_order_customer_id,v_order_status,v_day_id,v_day_closed,v_day_status
  FROM public.orders o
  JOIN public.business_days bd ON bd.id=o.day_id
  WHERE o.id=p_order_id AND o.deleted_at IS NULL AND o.cancelled_at IS NULL
  FOR UPDATE OF o,bd;
  IF v_order_customer_id IS NULL THEN
    RAISE EXCEPTION 'Order not found or cancelled' USING ERRCODE='P0002';
  END IF;
  IF v_order_customer_id IS DISTINCT FROM v_customer_id THEN
    RAISE EXCEPTION 'Order does not belong to the verified customer' USING ERRCODE='42501';
  END IF;

  IF COALESCE(v_day_closed,false) IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN' THEN
    IF p_bin IS NULL OR p_bin !~ '^[0-9]{4,32}$' THEN
      RAISE EXCEPTION 'BIN_REQUIRED' USING ERRCODE='P4004';
    END IF;
    PERFORM public.admin_set_business_day_status(v_day_id,false,p_bin);
    SELECT bd.is_closed,bd.status INTO v_day_closed,v_day_status
    FROM public.business_days bd WHERE bd.id=v_day_id FOR UPDATE;
    IF NOT FOUND OR v_day_closed IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN' THEN
      RAISE EXCEPTION 'Business day did not reopen successfully' USING ERRCODE='P0409';
    END IF;
  ELSIF lower(COALESCE(v_order_status,'')) IN ('delivered','completed','complete','تم التسليم') THEN
    IF p_bin IS NULL OR p_bin !~ '^[0-9]{4,32}$' THEN
      RAISE EXCEPTION 'BIN_REQUIRED' USING ERRCODE='P4004';
    END IF;
    v_bin_ok := public.verify_admin_bin(p_bin);
    IF v_bin_ok IS NOT TRUE THEN
      RAISE EXCEPTION 'BIN_INVALID' USING ERRCODE='P0003';
    END IF;
  END IF;

  RETURN public.sarah_ai_add_item_to_existing_order(
    p_request_id,p_customer_code,p_name_hint,p_order_id,p_device_type_id,p_has_charger,p_manual_price_minor
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_add_item_to_existing_order(uuid,text,text,uuid,uuid,boolean,bigint,text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_add_item_to_existing_order(uuid,text,text,uuid,uuid,boolean,bigint,text)
  TO authenticated;

COMMIT;
 THEN
        RAISE EXCEPTION 'BIN_REQUIRED' USING ERRCODE='P4004';
      END IF;
      IF v_day_closed IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN' THEN
        -- Closed-day reopening remains governed by the existing Super Admin-only audited RPC.
        -- That RPC independently validates BIN and current role; an ordinary admin cannot bypass it.
        PERFORM public.admin_set_business_day_status(v_day_id,false,p_bin);
        SELECT d.id,d.is_closed,d.status INTO v_day_id,v_day_closed,v_day_status
        FROM public.business_days d WHERE d.business_date=v_day_date FOR UPDATE;
        IF NOT FOUND OR v_day_closed IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN' THEN
          RAISE EXCEPTION 'Business day did not reopen successfully' USING ERRCODE='P0409';
        END IF;
      ELSE
        v_bin_ok := public.verify_admin_bin(p_bin);
        IF v_bin_ok IS NOT TRUE THEN
          RAISE EXCEPTION 'BIN_INVALID' USING ERRCODE='P0003';
        END IF;
      END IF;
    END IF;

    v_item_index:=0;
    FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_resolved_items)
    LOOP
      v_item_index:=v_item_index+1;
      v_item_id:=gen_random_uuid();
      v_item_result:=public.execute_sync_command(
        v_item_id,'ADD_ORDER_ITEM','orders',v_order_id,
        pg_catalog.jsonb_strip_nulls(jsonb_build_object(
          'id',v_item_id,
          'orderId',v_order_id,
          'deviceTypeId',(v_item->>'device_type_id')::uuid,
          'hasCharger',(v_item->>'has_charger')::boolean,
          'manualPriceMinor',(v_item->>'manual_price_minor')::bigint
        )),
        NULL
      );
      IF COALESCE((v_item_result->>'success')::boolean,false) IS NOT TRUE THEN
        RAISE EXCEPTION 'Canonical ADD_ORDER_ITEM command did not confirm existing-order addition at item %',v_item_index USING ERRCODE='P0001';
      END IF;
      v_item_charge:=COALESCE(
        NULLIF(v_item_result->'result'->>'provisionalFinalChargeMinor','')::bigint,
        NULLIF(v_item_result->'result'->>'finalChargeMinor','')::bigint,
        0
      );
      v_total_charge:=v_total_charge+v_item_charge;
      v_created_items:=v_created_items||pg_catalog.jsonb_build_array(jsonb_build_object(
        'device',v_item->>'device_name',
        'has_charger',(v_item->>'has_charger')::boolean,
        'final_charge_minor',v_item_charge,
        'order_item_id',v_item_result->'result'->>'orderItemId'
      ));
    END LOOP;

    v_result:=jsonb_build_object(
      'ok',true,
      'action','ADDED_TO_EXISTING_ORDER',
      'existing_order',true,
      'order_id',v_order_id,
      'order_number',v_order_number,
      'business_date',v_day_date,
      'customer_name',v_customer_name,
      'items_added',v_created_items,
      'total_charge_minor',v_total_charge
    );
    UPDATE public.sarah_ai_action_idempotency
    SET result=v_result
    WHERE auth_user_id=auth.uid() AND request_id=p_request_id;
    RETURN v_result;
  END IF;
$append$;
  v_closed_replacement text := $new$
  ELSIF v_day_closed IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN' THEN
    IF p_bin IS NULL OR p_bin !~ '^[0-9]{4,32}$' THEN
      RAISE EXCEPTION 'BIN_REQUIRED' USING ERRCODE='P4004';
    END IF;
    -- Existing audited RPC is intentionally Super-Admin-only.
    PERFORM public.admin_set_business_day_status(v_day_id,false,p_bin);
    SELECT d.id,d.is_closed,d.status INTO v_day_id,v_day_closed,v_day_status
    FROM public.business_days d WHERE d.business_date=v_day_date FOR UPDATE;
    IF NOT FOUND OR v_day_closed IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN' THEN
      RAISE EXCEPTION 'Business day did not reopen successfully' USING ERRCODE='P0409';
    END IF;
  END IF;
$new$;
BEGIN
  v_definition := pg_catalog.pg_get_functiondef(
    'public.sarah_ai_create_order_with_items(uuid,text,text,jsonb,text)'::regprocedure
  );
  IF position(v_signature_marker in v_definition)=0
     OR (length(v_definition)-length(replace(v_definition,v_date_marker,'')))/length(v_date_marker) <> 1
     OR (length(v_definition)-length(replace(v_definition,v_payload_marker,'')))/length(v_payload_marker) <> 1
     OR (length(v_definition)-length(replace(v_definition,v_closed_marker,'')))/length(v_closed_marker) <> 1 THEN
    RAISE EXCEPTION 'Sarah order creator changed; refusing unsafe overload patch';
  END IF;
  v_definition := regexp_replace(v_definition, 'p_notes text DEFAULT NULL(::text)?', 'p_notes text, p_business_date date, p_bin text');
  v_definition := replace(v_definition, v_date_marker,
    'v_day_date:=COALESCE(p_business_date,(now() AT TIME ZONE ''Asia/Jerusalem'')::date);');
  v_definition := replace(v_definition, v_payload_marker,
    'v_request_payload:=jsonb_build_object(''customer_code'',v_code,''name_hint'',v_name_hint,''items'',p_items,''notes'',p_notes,''business_date'',p_business_date);');
  v_definition := replace(v_definition, v_closed_marker, v_closed_replacement);
  IF position('v_order_number integer;' in v_definition)=0 OR position(v_duplicate_marker in v_definition)=0 THEN
    RAISE EXCEPTION 'Sarah order duplicate branch changed; refusing safe append patch';
  END IF;
  v_definition := replace(v_definition, 'v_order_number integer;', 'v_order_number integer; v_existing_order_status text; v_bin_ok boolean;');
  v_definition := replace(v_definition, v_duplicate_marker, v_duplicate_replacement);
  EXECUTE v_definition;
END;
$create_order_overload$;

REVOKE ALL ON FUNCTION public.sarah_ai_create_order_with_items(uuid,text,text,jsonb,text,date,text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_create_order_with_items(uuid,text,text,jsonb,text,date,text)
  TO authenticated;

-- Include open/closed metadata in the customer-scoped order read.
DO $customer_order_day_projection$
DECLARE
  v_definition text;
  v_anchor text := '''business_date'', d.business_date,';
  v_replacement text := '''business_date'', d.business_date,
      ''business_day_id'', d.id,
      ''business_day_status'', d.status,
      ''business_day_is_closed'', d.is_closed,';
BEGIN
  v_definition := pg_catalog.pg_get_functiondef(
    'public.sarah_ai_get_customer_orders(text,text,integer)'::regprocedure
  );
  IF (length(v_definition)-length(replace(v_definition,v_anchor,'')))/length(v_anchor) <> 1 THEN
    RAISE EXCEPTION 'Sarah customer-order projection changed; refusing unsafe day-state patch';
  END IF;
  EXECUTE replace(v_definition,v_anchor,v_replacement);
END;
$customer_order_day_projection$;


DO $customer_order_date_overload$
DECLARE
  v_definition text;
  v_name_hint_marker text := 'p_name_hint text DEFAULT NULL::text,';
  v_limit_marker text := 'p_limit integer DEFAULT 10';
  v_orders_marker text := $marker$    FROM public.orders
    WHERE customer_id = v_customer_id AND deleted_at IS NULL$marker$;
  v_orders_replacement text := $replacement$    FROM public.orders
    WHERE customer_id = v_customer_id AND deleted_at IS NULL
      AND (p_business_date IS NULL OR EXISTS (
        SELECT 1 FROM public.business_days target_day
        WHERE target_day.id = public.orders.day_id AND target_day.business_date = p_business_date
      ))$replacement$;
BEGIN
  v_definition := pg_catalog.pg_get_functiondef(
    'public.sarah_ai_get_customer_orders(text,text,integer)'::regprocedure
  );
  IF position('p_name_hint text DEFAULT NULL' in v_definition)=0
     OR position(v_limit_marker in v_definition)=0
     OR position(v_orders_marker in v_definition)=0 THEN
    RAISE EXCEPTION 'Sarah customer-order query changed; refusing unsafe date-filter overload';
  END IF;
  v_definition := regexp_replace(v_definition,'p_name_hint text DEFAULT NULL(::text)?,','p_name_hint text,');
  v_definition := regexp_replace(v_definition,'p_limit integer DEFAULT 10','p_limit integer, p_business_date date');
  v_definition := replace(v_definition,v_orders_marker,v_orders_replacement);
  IF position('p_business_date date' in v_definition)=0 THEN
    RAISE EXCEPTION 'Sarah customer-order date parameter was not added';
  END IF;
  EXECUTE v_definition;
END;
$customer_order_date_overload$;

REVOKE ALL ON FUNCTION public.sarah_ai_get_customer_orders(text,text,integer,date) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_get_customer_orders(text,text,integer,date) TO authenticated;

-- Include the closed flag in the existing bounded business-day read.
DO $business_day_read_projection$
DECLARE
  v_definition text;
  v_decl text := 'v_day_status text;';
  v_select text := 'SELECT d.id,d.status INTO v_day_id,v_day_status';
  v_return text := '''status'',v_day_status,''order_count'',v_order_count';
  v_customer_anchor text := '''customer_name'',pg_catalog.left(c.name,80),';
  v_customer_replacement text := '''customer_name'',pg_catalog.left(c.name,80),
      ''customer_code'',pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text,''-'',''''),4)),';
BEGIN
  v_definition := pg_catalog.pg_get_functiondef(
    'public.sarah_ai_get_business_day_orders(date)'::regprocedure
  );
  IF (length(v_definition)-length(replace(v_definition,v_decl,'')))/length(v_decl) <> 1
     OR (length(v_definition)-length(replace(v_definition,v_select,'')))/length(v_select) <> 1
     OR (length(v_definition)-length(replace(v_definition,v_return,'')))/length(v_return) <> 1
     OR (length(v_definition)-length(replace(v_definition,v_customer_anchor,'')))/length(v_customer_anchor) <> 1 THEN
    RAISE EXCEPTION 'Sarah business-day read changed; refusing unsafe status projection patch';
  END IF;
  v_definition := replace(v_definition,v_decl,'v_day_status text; v_day_closed boolean;');
  v_definition := replace(v_definition,v_select,'SELECT d.id,d.status,d.is_closed INTO v_day_id,v_day_status,v_day_closed');
  v_definition := replace(v_definition,v_return,'''status'',v_day_status,''is_closed'',v_day_closed,''order_count'',v_order_count');
  v_definition := replace(v_definition,v_customer_anchor,v_customer_replacement);
  EXECUTE v_definition;
END;
$business_day_read_projection$;

-- Secure overload for existing-order item additions. Delivered orders require
-- the acting admin's BIN. Closed days require the existing Super Admin-only,
-- BIN-verified reopen RPC. Normal open orders remain BIN-free.
CREATE OR REPLACE FUNCTION public.sarah_ai_add_item_to_existing_order(
  p_request_id uuid,
  p_customer_code text,
  p_name_hint text,
  p_order_id uuid,
  p_device_type_id uuid,
  p_has_charger boolean,
  p_manual_price_minor bigint,
  p_bin text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_session_id uuid;
  v_customer_id uuid;
  v_customer_count integer;
  v_order_customer_id uuid;
  v_order_status text;
  v_day_id uuid;
  v_day_closed boolean;
  v_day_status text;
  v_bin_ok boolean;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public.assert_my_account_session_active();
  IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'session_id','') = '' THEN
    RAISE EXCEPTION 'Authenticated session required' USING ERRCODE='28000';
  END IF;
  v_session_id := (auth.jwt()->>'session_id')::uuid;

  IF p_customer_code IS NULL OR pg_catalog.btrim(p_customer_code) !~* '^[A-F0-9]{4}$'
     OR p_order_id IS NULL OR p_request_id IS NULL OR p_device_type_id IS NULL THEN
    RAISE EXCEPTION 'Invalid existing-order item target' USING ERRCODE='22023';
  END IF;
  PERFORM public._cp_assert_active_admin_permission('customers:view');
  PERFORM public._cp_assert_active_admin_permission('orders:view');
  PERFORM public._cp_assert_active_admin_permission('orders:edit');
  PERFORM public._cp_assert_active_admin_permission('devices:view');

  SELECT count(*)::integer,(array_agg(c.id ORDER BY c.name,c.id))[1]
    INTO v_customer_count,v_customer_id
  FROM public.customers c
  JOIN public.sarah_ai_customer_lookup_proofs proof
    ON proof.customer_id=c.id
   AND proof.auth_user_id=auth.uid()
   AND proof.auth_session_id=v_session_id
   AND proof.customer_code=pg_catalog.upper(pg_catalog.btrim(p_customer_code))
   AND proof.expires_at>now()
  WHERE c.is_active IS TRUE AND c.deleted_at IS NULL
    AND COALESCE(c.status,'')<>'DELETED'
    AND pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text,'-',''),4))=pg_catalog.upper(pg_catalog.btrim(p_customer_code))
    AND (p_name_hint IS NULL OR pg_catalog.strpos(pg_catalog.lower(c.name),pg_catalog.lower(pg_catalog.btrim(p_name_hint)))>0);
  IF v_customer_count<>1 THEN
    RAISE EXCEPTION 'Customer lookup proof is missing, expired, or ambiguous' USING ERRCODE='42501';
  END IF;

  SELECT o.customer_id,o.status,o.day_id,bd.is_closed,bd.status
    INTO v_order_customer_id,v_order_status,v_day_id,v_day_closed,v_day_status
  FROM public.orders o
  JOIN public.business_days bd ON bd.id=o.day_id
  WHERE o.id=p_order_id AND o.deleted_at IS NULL AND o.cancelled_at IS NULL
  FOR UPDATE OF o,bd;
  IF v_order_customer_id IS NULL THEN
    RAISE EXCEPTION 'Order not found or cancelled' USING ERRCODE='P0002';
  END IF;
  IF v_order_customer_id IS DISTINCT FROM v_customer_id THEN
    RAISE EXCEPTION 'Order does not belong to the verified customer' USING ERRCODE='42501';
  END IF;

  IF COALESCE(v_day_closed,false) IS TRUE OR v_day_status IS DISTINCT FROM 'OPEN' THEN
    IF p_bin IS NULL OR p_bin !~ '^[0-9]{4,32}$' THEN
      RAISE EXCEPTION 'BIN_REQUIRED' USING ERRCODE='P4004';
    END IF;
    PERFORM public.admin_set_business_day_status(v_day_id,false,p_bin);
  ELSIF lower(COALESCE(v_order_status,'')) IN ('delivered','completed','complete','تم التسليم') THEN
    IF p_bin IS NULL OR p_bin !~ '^[0-9]{4,32}$' THEN
      RAISE EXCEPTION 'BIN_REQUIRED' USING ERRCODE='P4004';
    END IF;
    v_bin_ok := public.verify_admin_bin(p_bin);
    IF v_bin_ok IS NOT TRUE THEN
      RAISE EXCEPTION 'BIN_INVALID' USING ERRCODE='P0003';
    END IF;
  END IF;

  RETURN public.sarah_ai_add_item_to_existing_order(
    p_request_id,p_customer_code,p_name_hint,p_order_id,p_device_type_id,p_has_charger,p_manual_price_minor
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_add_item_to_existing_order(uuid,text,text,uuid,uuid,boolean,bigint,text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_add_item_to_existing_order(uuid,text,text,uuid,uuid,boolean,bigint,text)
  TO authenticated;

COMMIT;
