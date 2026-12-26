DO $verify$
DECLARE
  v_target regprocedure;
  v_definition text;
  v_where_position integer;
  v_lock_position integer;
  v_expected_query text := $expected$
            SELECT oi.*, o.customer_id, c.status AS cust_status, c.debt_limit_minor, c.charger_fee_exempt
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON oi.order_id = o.id
            JOIN public.customers c ON o.customer_id = c.id
            WHERE oi.id = v_item_uuid
            FOR UPDATE OF oi;
$expected$;

BEGIN
  v_target := to_regprocedure(
    'public.execute_canonical_sync_command_unlocked_internal(uuid,text,jsonb,text,text,uuid)'
  );

  IF v_target IS NULL THEN
    RAISE EXCEPTION 'Delivery serialization test could not find the canonical sync command implementation';
  END IF;

  v_definition := pg_get_functiondef(v_target);
  v_where_position := position('WHERE oi.id = v_item_uuid' IN v_definition);
  v_lock_position := position('FOR UPDATE OF oi' IN v_definition);

  IF v_where_position = 0 OR v_lock_position = 0 OR position(v_expected_query IN v_definition) = 0 THEN
    RAISE EXCEPTION 'DELIVER_ORDER_ITEM does not lock the target order_items row before financial recognition';
  END IF;
END;
$verify$;
