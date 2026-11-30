-- Allow a transfer to rebook an already charged order item to its new owner.
-- Keep the one-original-charge invariant, while permitting immutable transfer
-- rebook rows identified by the operation metadata. Repeated transfers create
-- a reversal of the previous rebook and one new rebook row.
BEGIN;

DROP INDEX IF EXISTS public.uq_ledger_charge_per_item;

CREATE UNIQUE INDEX uq_ledger_charge_per_item
  ON public.financial_ledger USING btree (order_item_id, event_type)
  WHERE order_item_id IS NOT NULL
    AND event_type = 'ORDER_ITEM_CHARGE'::text
    AND coalesce(metadata->>'reason', '') <> 'ORDER_CUSTOMER_TRANSFER_TARGET_REBOOK';

COMMENT ON INDEX public.uq_ledger_charge_per_item IS
  'Enforces one original ORDER_ITEM_CHARGE per item; transfer rebook entries are immutable additional ledger events keyed by operation metadata.';

COMMIT;