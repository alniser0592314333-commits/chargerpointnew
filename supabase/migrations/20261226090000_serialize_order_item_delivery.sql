BEGIN;

-- Serialize delivery of an order item across devices with different command IDs.
-- Lock the parent order first (matching CANCEL_ORDER's lock order), then the
-- item row in both delivery and item-cancellation paths. This serializes
-- competing financial mutations without reversing the parent/item lock order.
-- The unique financial-ledger index remains a second line of defense.
DO $migration$
DECLARE
  v_target regprocedure;
  v_definition text;
  v_old_delivery text := $old_delivery$
            v_item_uuid := (COALESCE(p_payload->>'itemId', p_payload->>'orderItemId', p_payload->>'id'))::UUID;

            SELECT oi.*, o.customer_id, c.status AS cust_status, c.debt_limit_minor, c.charger_fee_exempt
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON oi.order_id = o.id
            JOIN public.customers c ON o.customer_id = c.id
            WHERE oi.id = v_item_uuid;
$old_delivery$;
  v_new_delivery text := $new_delivery$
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
$new_delivery$;
  v_old_cancel text := $old_cancel$
            v_item_uuid := (COALESCE(p_payload->>'itemId', p_payload->>'orderItemId', p_payload->>'id'))::UUID;

            SELECT oi.*, o.customer_id
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON oi.order_id = o.id
            WHERE oi.id = v_item_uuid;
$old_cancel$;
  v_new_cancel text := $new_cancel$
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
$new_cancel$;
  v_delivery_occurrences integer;
  v_cancel_occurrences integer;
BEGIN
  v_target := to_regprocedure(
    'public.execute_canonical_sync_command_unlocked_internal(uuid,text,jsonb,text,text,uuid)'
  );

  IF v_target IS NULL THEN
    RAISE EXCEPTION 'Could not find canonical sync command implementation for delivery serialization';
  END IF;

  v_definition := pg_get_functiondef(v_target);

  IF position(v_new_delivery IN v_definition) = 0 THEN
    v_delivery_occurrences := (
      length(v_definition) - length(replace(v_definition, v_old_delivery, ''))
    ) / length(v_old_delivery);

    IF v_delivery_occurrences <> 1 THEN
      RAISE EXCEPTION
        'Expected exactly one DELIVER_ORDER_ITEM lookup to serialize, found %',
        v_delivery_occurrences;
    END IF;

    v_definition := replace(v_definition, v_old_delivery, v_new_delivery);
  END IF;

  IF position(v_new_cancel IN v_definition) = 0 THEN
    v_cancel_occurrences := (
      length(v_definition) - length(replace(v_definition, v_old_cancel, ''))
    ) / length(v_old_cancel);

    IF v_cancel_occurrences <> 1 THEN
      RAISE EXCEPTION
        'Expected exactly one CANCEL_ORDER_ITEM lookup to serialize, found %',
        v_cancel_occurrences;
    END IF;

    v_definition := replace(v_definition, v_old_cancel, v_new_cancel);
  END IF;

  IF position(v_new_delivery IN v_definition) = 0 OR position(v_new_cancel IN v_definition) = 0 THEN
    RAISE EXCEPTION 'Delivery/cancellation serialization patch did not apply completely';
  END IF;

  EXECUTE v_definition;
END;
$migration$;

COMMIT;
