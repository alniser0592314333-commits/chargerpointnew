DO $verify$
DECLARE
  v_target regprocedure;
  v_definition text;
  v_expected_delivery text := $expected_delivery$
            v_item_uuid := (COALESCE(p_payload->>'itemId', p_payload->>'orderItemId', p_payload->>'id'))::UUID;

            SELECT oi.order_id
            INTO v_order_uuid
            FROM public.order_items oi
            WHERE oi.id = v_item_uuid;

            IF v_order_uuid IS NOT NULL THEN
                PERFORM 1
                FROM public.orders o
                WHERE o.id = v_order_uuid
                FOR UPDATE;
            END IF;

            SELECT oi.*, o.customer_id, c.status AS cust_status, c.debt_limit_minor, c.charger_fee_exempt
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON oi.order_id = o.id
            JOIN public.customers c ON o.customer_id = c.id
            WHERE oi.id = v_item_uuid
            FOR UPDATE OF oi;
$expected_delivery$;
  v_expected_cancel text := $expected_cancel$
            v_item_uuid := (COALESCE(p_payload->>'itemId', p_payload->>'orderItemId', p_payload->>'id'))::UUID;

            SELECT oi.order_id
            INTO v_order_uuid
            FROM public.order_items oi
            WHERE oi.id = v_item_uuid;

            IF v_order_uuid IS NOT NULL THEN
                PERFORM 1
                FROM public.orders o
                WHERE o.id = v_order_uuid
                FOR UPDATE;
            END IF;

            SELECT oi.*, o.customer_id
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON oi.order_id = o.id
            WHERE oi.id = v_item_uuid
            FOR UPDATE OF oi;
$expected_cancel$;
BEGIN
  v_target := to_regprocedure(
    'public.execute_canonical_sync_command_unlocked_internal(uuid,text,jsonb,text,text,uuid)'
  );

  IF v_target IS NULL THEN
    RAISE EXCEPTION 'Delivery serialization test could not find the canonical sync command implementation';
  END IF;

  v_definition := pg_get_functiondef(v_target);

  IF position(v_expected_delivery IN v_definition) = 0 THEN
    RAISE EXCEPTION 'DELIVER_ORDER_ITEM does not lock the parent order before locking its item row';
  END IF;

  IF position(v_expected_cancel IN v_definition) = 0 THEN
    RAISE EXCEPTION 'CANCEL_ORDER_ITEM does not lock the target item row';
  END IF;
END;
$verify$;
