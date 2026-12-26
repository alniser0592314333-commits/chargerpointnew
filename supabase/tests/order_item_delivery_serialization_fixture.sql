CREATE TABLE public.order_items (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL
);

CREATE TABLE public.orders (
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL
);

CREATE TABLE public.customers (
  id uuid PRIMARY KEY,
  status text,
  debt_limit_minor bigint,
  charger_fee_exempt boolean
);

CREATE OR REPLACE FUNCTION public.execute_canonical_sync_command_unlocked_internal(
  p_command_id uuid,
  p_command_type text,
  p_payload jsonb,
  p_payload_hash text,
  p_device_id text,
  p_actor_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
AS $function$
DECLARE
  v_rec_item record;
  v_item_uuid uuid;
  v_order_uuid uuid;
  v_expected_version integer;
BEGIN
  CASE p_command_type
    WHEN 'DELIVER_ORDER_ITEM' THEN
            v_item_uuid := (COALESCE(p_payload->>'itemId', p_payload->>'orderItemId', p_payload->>'id'))::UUID;

            SELECT oi.*, o.customer_id, c.status AS cust_status, c.debt_limit_minor, c.charger_fee_exempt
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON oi.order_id = o.id
            JOIN public.customers c ON o.customer_id = c.id
            WHERE oi.id = v_item_uuid;

            IF v_expected_version IS NOT NULL AND v_rec_item.version <> v_expected_version THEN
                RAISE EXCEPTION 'VERSION_CONFLICT [409]: Aggregate version mismatch on order item %. Expected version %, current server version is %', v_item_uuid, v_expected_version, v_rec_item.version USING ERRCODE='P0409';
            END IF;

            IF v_rec_item.cust_status = 'DELETED' THEN
                RAISE EXCEPTION 'Customer is soft-deleted/frozen. Cannot deliver item';
            END IF;

    WHEN 'CANCEL_ORDER_ITEM' THEN
            v_item_uuid := (COALESCE(p_payload->>'itemId', p_payload->>'orderItemId', p_payload->>'id'))::UUID;

            SELECT oi.*, o.customer_id
            INTO v_rec_item
            FROM public.order_items oi
            JOIN public.orders o ON oi.order_id = o.id
            WHERE oi.id = v_item_uuid;

    WHEN 'UPDATE_ORDER_ITEM' THEN
      v_item_uuid := (COALESCE(p_payload->>'itemId', p_payload->>'orderItemId', p_payload->>'id'))::UUID;
      SELECT oi.*, o.customer_id
      INTO v_rec_item
      FROM public.order_items oi
      JOIN public.orders o ON oi.order_id = o.id
      WHERE oi.id = v_item_uuid
      FOR UPDATE OF oi;
    ELSE
      NULL;
  END CASE;

  RETURN '{}'::jsonb;
END;
$function$;
