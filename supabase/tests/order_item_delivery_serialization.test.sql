DO $verify$
DECLARE
  v_target regprocedure;
  v_definition text;
  v_where_position integer;
  v_lock_position integer;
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

  IF v_where_position = 0 OR v_lock_position = 0 OR v_lock_position <= v_where_position THEN
    RAISE EXCEPTION 'DELIVER_ORDER_ITEM does not lock the target order_items row before financial recognition';
  END IF;
END;
$verify$;
