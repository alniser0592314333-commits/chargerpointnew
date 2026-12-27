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
  v_old_delivery_guard text := $old_guard$
            IF v_expected_version IS NOT NULL AND v_rec_item.version <> v_expected_version THEN
                RAISE EXCEPTION 'VERSION_CONFLICT [409]: Aggregate version mismatch on order item %. Expected version %, current server version is %', v_item_uuid, v_expected_version, v_rec_item.version USING ERRCODE='P0409';
            END IF;

            IF v_rec_item.cust_status = 'DELETED' THEN
                RAISE EXCEPTION 'Customer is soft-deleted/frozen. Cannot deliver item';
            END IF;
$old_guard$;
  v_new_delivery_guard text := $new_guard$
            IF v_expected_version IS NOT NULL AND v_rec_item.version <> v_expected_version THEN
                RAISE EXCEPTION 'VERSION_CONFLICT [409]: Aggregate version mismatch on order item %. Expected version %, current server version is %', v_item_uuid, v_expected_version, v_rec_item.version USING ERRCODE='P0409';
            END IF;

            IF upper(COALESCE(v_rec_item.operational_status, '')) = 'CANCELLED'
                OR lower(COALESCE(v_rec_item.status, '')) = 'cancelled'
                OR v_rec_item.financial_status = 'REVERSED' THEN
                RAISE EXCEPTION 'Cannot deliver a cancelled or reversed order item' USING ERRCODE = 'P2201';
            END IF;

            IF v_rec_item.cust_status = 'DELETED' THEN
                RAISE EXCEPTION 'Customer is soft-deleted/frozen. Cannot deliver item';
            END IF;
$new_guard$;
  v_delivery_occurrences integer;
  v_cancel_occurrences integer;
  v_guard_occurrences integer;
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

  IF position(v_new_delivery_guard IN v_definition) = 0 THEN
    v_guard_occurrences := (
      length(v_definition) - length(replace(v_definition, v_old_delivery_guard, ''))
    ) / length(v_old_delivery_guard);

    IF v_guard_occurrences <> 1 THEN
      RAISE EXCEPTION
        'Expected exactly one DELIVER_ORDER_ITEM validation block to protect cancelled items, found %',
        v_guard_occurrences;
    END IF;

    v_definition := replace(v_definition, v_old_delivery_guard, v_new_delivery_guard);
  END IF;

  IF position(v_new_delivery IN v_definition) = 0
    OR position(v_new_cancel IN v_definition) = 0
    OR position(v_new_delivery_guard IN v_definition) = 0 THEN
    RAISE EXCEPTION 'Delivery/cancellation serialization patch did not apply completely';
  END IF;

  EXECUTE v_definition;
END;
$migration$;

COMMIT;
