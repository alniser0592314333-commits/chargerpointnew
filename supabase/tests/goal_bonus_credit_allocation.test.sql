-- Runtime regression tests: FIFO, partial allocation, idempotency, and release.
INSERT INTO public.customers(id,name)
VALUES ('10000000-0000-4000-8000-000000000001','Bonus Customer');
INSERT INTO public.orders(id,customer_id) VALUES
 ('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001'),
 ('20000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001');

INSERT INTO public.order_items(id,order_id,final_charge_snapshot_minor,financial_status,operational_status)
VALUES
 ('30000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',60,'RECOGNIZED','DELIVERED');

-- Completing a goal creates a BONUS row; its AFTER INSERT trigger must allocate
-- against the oldest recognized due item in the same transaction.
INSERT INTO public.financial_ledger(id,event_type,amount_minor,customer_id,reference_id,metadata)
VALUES (
 '40000000-0000-4000-8000-000000000001','BONUS',100,
 '10000000-0000-4000-8000-000000000001',
 '50000000-0000-4000-8000-000000000001',
 '{"reason":"GOAL_COMPLETED"}'
);

DO $$
BEGIN
  IF (SELECT sum(allocated_amount_minor-released_amount_minor) FROM public.goal_bonus_allocations) <> 60 THEN
    RAISE EXCEPTION 'Expected first item to receive 60 minor units';
  END IF;
  IF (SELECT payment_status FROM public.order_items WHERE id='30000000-0000-4000-8000-000000000001') <> 'PAID' THEN
    RAISE EXCEPTION 'First item payment status was not updated to PAID';
  END IF;
  IF (SELECT count(*) FROM public.financial_ledger WHERE event_type IN ('CREDIT_USED','CREDIT_RELEASED')) <> 0 THEN
    RAISE EXCEPTION 'Bonus allocation must not double-count an already-recorded ledger credit';
  END IF;
END $$;

-- A later recognized item consumes the remaining 40; it is partially paid.
INSERT INTO public.order_items(id,order_id,final_charge_snapshot_minor,financial_status,operational_status)
VALUES ('30000000-0000-4000-8000-000000000002','20000000-0000-4000-8000-000000000002',70,'UNRECOGNIZED','CHARGING');
UPDATE public.order_items
SET financial_status='RECOGNIZED',operational_status='DELIVERED'
WHERE id='30000000-0000-4000-8000-000000000002';

DO $$
BEGIN
  IF (SELECT sum(allocated_amount_minor-released_amount_minor) FROM public.goal_bonus_allocations) <> 100 THEN
    RAISE EXCEPTION 'Expected the complete 100 minor units to be allocated';
  END IF;
  IF (SELECT payment_status FROM public.order_items WHERE id='30000000-0000-4000-8000-000000000002') <> 'PARTIALLY_PAID' THEN
    RAISE EXCEPTION 'Second item should be partially paid';
  END IF;
END $$;

-- Re-running the allocator cannot double-spend the bonus.
SELECT public.apply_customer_goal_bonus_credit('10000000-0000-4000-8000-000000000001');
DO $$
BEGIN
  IF (SELECT sum(allocated_amount_minor-released_amount_minor) FROM public.goal_bonus_allocations) <> 100 THEN
    RAISE EXCEPTION 'Idempotent replay changed total bonus allocation';
  END IF;
END $$;

-- Cancelling a previously covered item releases the bonus to the customer's
-- available credit; a subsequent recognized item can consume it again.
UPDATE public.order_items
SET operational_status='CANCELLED'
WHERE id='30000000-0000-4000-8000-000000000001';

INSERT INTO public.order_items(id,order_id,final_charge_snapshot_minor,financial_status,operational_status)
VALUES ('30000000-0000-4000-8000-000000000003','20000000-0000-4000-8000-000000000002',50,'UNRECOGNIZED','CHARGING');
UPDATE public.order_items
SET financial_status='RECOGNIZED',operational_status='DELIVERED'
WHERE id='30000000-0000-4000-8000-000000000003';

DO $$
BEGIN
  IF (SELECT count(*) FROM public.financial_ledger WHERE event_type IN ('CREDIT_USED','CREDIT_RELEASED')) <> 0 THEN
    RAISE EXCEPTION 'Releasing bonus allocation must not create a second financial movement';
  END IF;
  -- FIFO reuses released credit on the oldest remaining due item first:
  -- 30 completes item 2, and the remaining 30 partially covers item 3.
  IF (SELECT sum(allocated_amount_minor-released_amount_minor) FROM public.goal_bonus_allocations) <> 100 THEN
    RAISE EXCEPTION 'Released credit was not fully reused across remaining due items';
  END IF;
  IF (SELECT payment_status FROM public.order_items WHERE id='30000000-0000-4000-8000-000000000002') <> 'PAID' THEN
    RAISE EXCEPTION 'FIFO did not finish the older partially-paid item';
  END IF;
  IF (SELECT payment_status FROM public.order_items WHERE id='30000000-0000-4000-8000-000000000003') <> 'PARTIALLY_PAID' THEN
    RAISE EXCEPTION 'Remaining released credit was not applied to the subsequent item';
  END IF;
END $$;

-- Cash payments remain a separate allocation source and are not fabricated.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.payments) OR EXISTS (SELECT 1 FROM public.payment_allocations) THEN
    RAISE EXCEPTION 'Goal bonus allocation must not create fake cash payment rows';
  END IF;
END $$;
