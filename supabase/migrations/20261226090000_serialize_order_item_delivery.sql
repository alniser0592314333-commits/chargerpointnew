BEGIN;

-- Serialize delivery for the same order item across devices. The command-level
-- advisory lock is keyed by command_id, so two devices with different command
-- IDs can otherwise both observe an unrecognized item before either inserts
-- its ledger charge. Lock only the order_items row; the existing unique ledger
-- index remains a second line of defense.
DO $migration$
DECLARE
  v_target regprocedure;
  v_definition text;
  v_old text := $old$
            SELECT oi.*, o.customer_id, c.status AS cust_status, c.debt_limit_minor, c.charger_fee_exempt
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON oi.order_id = o.id
            JOIN public.customers c ON o.customer_id = c.id
            WHERE oi.id = v_item_uuid;
$old$;
  v_new text := $new$
            SELECT oi.*, o.customer_id, c.status AS cust_status, c.debt_limit_minor, c.charger_fee_exempt
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON oi.order_id = o.id
            JOIN public.customers c ON o.customer_id = c.id
            WHERE oi.id = v_item_uuid
            FOR UPDATE OF oi;
$new$;
  v_occurrences integer;
BEGIN
  v_target := to_regprocedure(
    'public.execute_canonical_sync_command_unlocked_internal(uuid,text,jsonb,text,text,uuid)'
  );

  IF v_target IS NULL THEN
    RAISE EXCEPTION 'Could not find canonical sync command implementation for delivery serialization';
  END IF;

  v_definition := pg_get_functiondef(v_target);

  IF position('FOR UPDATE OF oi' IN v_definition) = 0 THEN
    v_occurrences := (
      length(v_definition) - length(replace(v_definition, v_old, ''))
    ) / length(v_old);

    IF v_occurrences <> 1 THEN
      RAISE EXCEPTION
        'Expected exactly one DELIVER_ORDER_ITEM row lookup to serialize, found %',
        v_occurrences;
    END IF;

    v_definition := replace(v_definition, v_old, v_new);
    EXECUTE v_definition;
  END IF;
END;
$migration$;

COMMIT;
