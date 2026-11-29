-- Runtime test for Sarah's read-only payment allocation audit and BIN-protected repair.
-- Run after sarah_ai_admin_read_capabilities_fixture.sql and its migrations.

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'UNPAID',
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS financially_recognized_at timestamptz;

INSERT INTO public.customers(
  id,name,phone,balance,is_active,deleted_at,status,charger_fee_exempt,debt_limit_minor,updated_at,version,notes
)
VALUES
 ('99000000-0000-4000-8000-000000000001','عميل توزيع سارة','0590000001',0,true,NULL,'ACTIVE',false,0,now(),1,''),
 ('99100000-0000-4000-8000-000000000001','عميل رصيد سارة','0590000002',0,true,NULL,'ACTIVE',false,0,now(),1,'')
ON CONFLICT(id) DO NOTHING;

INSERT INTO public.business_days(id,business_date,display_number,status,is_closed,opened_at,created_at,updated_at,version)
VALUES('99000000-0000-4000-8000-000000000002','2099-01-01',990,'OPEN',false,now(),now(),now(),1)
ON CONFLICT(id) DO NOTHING;

INSERT INTO public.orders(id,day_id,customer_id,display_number,status,notes,created_at,updated_at,version)
VALUES(
 '99000000-0000-4000-8000-000000000003',
 '99000000-0000-4000-8000-000000000002',
 '99000000-0000-4000-8000-000000000001',
 990,'delivered','allocation reconciliation fixture',now()-interval '4 days',now(),1
)
ON CONFLICT(id) DO NOTHING;

INSERT INTO public.order_items(
 id,order_id,device_type_id,item_sequence,operational_status,financial_status,status,
 final_charge_snapshot_minor,charger_fee_snapshot_minor,discount_snapshot_minor,
 device_name_snapshot,delivered_at,financially_recognized_at,created_at,payment_status,version
)
VALUES
 ('99000000-0000-4000-8000-000000000004',
  '99000000-0000-4000-8000-000000000003',
  '30000000-0000-4000-8000-000000000001',
  1,'DELIVERED','RECOGNIZED','delivered',
  400,0,0,'هاتف اختبار أول',now()-interval '1 day',now()-interval '1 day',now()-interval '3 days','UNPAID',1),
 ('99000000-0000-4000-8000-000000000009',
  '99000000-0000-4000-8000-000000000003',
  '30000000-0000-4000-8000-000000000001',
  2,'DELIVERED','RECOGNIZED','delivered',
  600,0,0,'هاتف اختبار ثان',now()-interval '1 day',now()-interval '1 day',now()-interval '2 days','UNPAID',1)
ON CONFLICT(id) DO NOTHING;

INSERT INTO public.payments(id,customer_id,amount_minor,payment_method,reference,command_id,created_at)
VALUES
 ('99000000-0000-4000-8000-000000000005','99000000-0000-4000-8000-000000000001',250,'CASH','first payment','99000000-0000-4000-8000-000000000006',now()-interval '3 days'),
 ('99000000-0000-4000-8000-000000000010','99000000-0000-4000-8000-000000000001',450,'CASH','second payment','99000000-0000-4000-8000-000000000011',now()-interval '2 days'),
 ('99100000-0000-4000-8000-000000000005','99100000-0000-4000-8000-000000000001',250,'CASH','future credit','99100000-0000-4000-8000-000000000006',now()-interval '2 days')
ON CONFLICT(id) DO NOTHING;

INSERT INTO public.financial_ledger(event_type,amount_minor,customer_id,order_id,order_item_id,reference_id,created_at)
VALUES
 ('ORDER_ITEM_CHARGE',-400,'99000000-0000-4000-8000-000000000001','99000000-0000-4000-8000-000000000003','99000000-0000-4000-8000-000000000004',NULL,now()-interval '1 day'),
 ('ORDER_ITEM_CHARGE',-600,'99000000-0000-4000-8000-000000000001','99000000-0000-4000-8000-000000000003','99000000-0000-4000-8000-000000000009',NULL,now()-interval '1 day'),
 ('PAYMENT',250,'99000000-0000-4000-8000-000000000001',NULL,NULL,'99000000-0000-4000-8000-000000000005',now()-interval '3 days'),
 ('PAYMENT',450,'99000000-0000-4000-8000-000000000001',NULL,NULL,'99000000-0000-4000-8000-000000000010',now()-interval '2 days'),
 ('PAYMENT',250,'99100000-0000-4000-8000-000000000001',NULL,NULL,'99100000-0000-4000-8000-000000000005',now()-interval '2 days');

INSERT INTO public.admin_custom_permissions(admin_id,permission,is_grant)
SELECT a.id,p.permission,true
FROM public.admins a
CROSS JOIN (VALUES
 ('ai:use'),('customers:view'),('customers:financial-view'),('orders:view'),('finance:correction'),
 ('finance:approve-payment'),('finance:create-payment'),('finance:credit-adjustment'),('finance:refund')
) p(permission)
WHERE a.auth_user_id='10000000-0000-4000-8000-000000000001'
ON CONFLICT(admin_id,permission) DO UPDATE SET is_grant=EXCLUDED.is_grant;

DELETE FROM public.sarah_ai_usage_windows
WHERE actor_auth_user_id='10000000-0000-4000-8000-000000000001';

SET ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claim.role','authenticated',false);
SELECT pg_catalog.set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000001',false);
SELECT pg_catalog.set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000001',false);

DO $payment_allocation_audit_and_repair$
DECLARE
  v_lookup jsonb;
  v_audit jsonb;
  v_pending jsonb;
  v_repaired jsonb;
  v_replay jsonb;
  v_global jsonb;
  v_global_audit jsonb;
  v_global_customer jsonb;
  v_after jsonb;
  v_code text;
BEGIN
  v_lookup:=public.sarah_ai_lookup_customers('عميل توزيع سارة');
  IF v_lookup->>'match_count'<>'1' THEN
    RAISE EXCEPTION 'Customer lookup failed for allocation fixture: %',v_lookup;
  END IF;
  v_code:=v_lookup->'matches'->0->>'customer_code';

  v_global_audit:=public.sarah_ai_audit_payment_allocations(NULL,NULL,100);
  SELECT row INTO v_global_customer
  FROM jsonb_array_elements(v_global_audit->'customers') row
  WHERE row->>'customer_code'=v_code;
  IF v_global_audit->>'ok'<>'true'
     OR v_global_customer->>'details_available'<>'true'
     OR v_global_customer->>'details_scope'<>'UNALLOCATED_PAYMENTS_AND_DUE_ITEMS'
     OR jsonb_array_length(v_global_customer->'unallocated_payments')<>2
     OR jsonb_array_length(v_global_customer->'due_items')<>2
     OR (SELECT sum((x->>'unallocated_minor')::bigint) FROM jsonb_array_elements(v_global_customer->'unallocated_payments') x)<>700
     OR (SELECT sum((x->>'due_minor')::bigint) FROM jsonb_array_elements(v_global_customer->'due_items') x)<>1000 THEN
    RAISE EXCEPTION 'Global audit did not return exact actionable payment and due-item evidence: %',v_global_customer;
  END IF;

  v_audit:=public.sarah_ai_audit_payment_allocations(v_code,'عميل توزيع سارة',100);
  IF v_audit->>'ok'<>'true'
     OR (v_audit->>'safe_repair_customers')::integer<>1
     OR (v_audit->>'safely_repairable_minor')::bigint<>700 THEN
    RAISE EXCEPTION 'Audit did not identify the exactly reconcilable payment remainder: %',v_audit;
  END IF;

  v_pending:=public.sarah_ai_repair_payment_allocations(
    '99000000-0000-4000-8000-000000000007',v_code,'عميل توزيع سارة',NULL
  );
  IF v_pending->>'requires_bin'<>'true' THEN
    RAISE EXCEPTION 'Repair did not defer to the separate secure BIN prompt: %',v_pending;
  END IF;

  v_repaired:=public.sarah_ai_repair_payment_allocations(
    '99000000-0000-4000-8000-000000000007',v_code,'عميل توزيع سارة','1234'
  );
  IF v_repaired->>'ok'<>'true'
     OR (v_repaired->>'customers_repaired')::integer<>1
     OR (v_repaired->>'allocations_created')::integer<>3
     OR (v_repaired->>'allocated_minor')::bigint<>700
     OR jsonb_array_length(v_repaired->'customers'->0->'allocation_details')<>3
     OR v_repaired->>'ledger_unchanged'<>'true' THEN
    RAISE EXCEPTION 'Safe payment allocation repair failed: %',v_repaired;
  END IF;

  v_after:=public.sarah_ai_audit_payment_allocations(v_code,'عميل توزيع سارة',100);
  IF v_after->>'customers_with_findings'<>'0'
     OR v_after->'customers'->0->>'classification'<>'NO_ISSUE'
     OR jsonb_array_length(v_after->'customers'->0->'payments')<>2
     OR jsonb_array_length(v_after->'customers'->0->'items')<>2
     OR jsonb_array_length(v_after->'customers'->0->'allocations')<>3 THEN
    RAISE EXCEPTION 'Clean customer audit omitted payment allocation details';
  END IF;

  v_replay:=public.sarah_ai_repair_payment_allocations(
    '99000000-0000-4000-8000-000000000007',v_code,'عميل توزيع سارة',NULL
  );
  IF v_replay->>'idempotent_replay'<>'true' THEN
    RAISE EXCEPTION 'Repair retry was not idempotent: %',v_replay;
  END IF;

  v_global:=public.sarah_ai_repair_payment_allocations(
    '99000000-0000-4000-8000-000000000008',NULL,NULL,'1234'
  );
  IF v_global->>'ok'<>'true'
     OR (v_global->>'credit_remainder_customers')::integer<>1
     OR v_global->>'ledger_unchanged'<>'true'
     OR (v_global->>'retained_credit_minor')::bigint<>250 THEN
    RAISE EXCEPTION 'Global repair did not preserve a customer credit with no open order: %',v_global;
  END IF;
END;
$payment_allocation_audit_and_repair$;
RESET ROLE;

DO $payment_allocation_persisted$
DECLARE
  v_balance bigint;
BEGIN
  IF (SELECT count(*) FROM public.payment_allocations
      WHERE payment_id IN ('99000000-0000-4000-8000-000000000005','99000000-0000-4000-8000-000000000010'))<>3
     OR (SELECT sum(allocated_amount_minor) FROM public.payment_allocations
         WHERE payment_id IN ('99000000-0000-4000-8000-000000000005','99000000-0000-4000-8000-000000000010'))<>700
     OR (SELECT sum(allocated_amount_minor) FROM public.payment_allocations
         WHERE payment_id='99000000-0000-4000-8000-000000000005'
           AND order_item_id='99000000-0000-4000-8000-000000000004')<>250
     OR (SELECT sum(allocated_amount_minor) FROM public.payment_allocations
         WHERE payment_id='99000000-0000-4000-8000-000000000010'
           AND order_item_id='99000000-0000-4000-8000-000000000004')<>150
     OR (SELECT sum(allocated_amount_minor) FROM public.payment_allocations
         WHERE payment_id='99000000-0000-4000-8000-000000000010'
           AND order_item_id='99000000-0000-4000-8000-000000000009')<>300 THEN
    RAISE EXCEPTION 'FIFO payment-to-item allocation did not preserve payment and item ordering';
  END IF;
  IF (SELECT payment_status FROM public.order_items
      WHERE id='99000000-0000-4000-8000-000000000004')<>'PAID'
     OR (SELECT payment_status FROM public.order_items
         WHERE id='99000000-0000-4000-8000-000000000009')<>'PARTIALLY_PAID' THEN
    RAISE EXCEPTION 'Order item payment statuses did not match FIFO allocation totals';
  END IF;
  SELECT sum(amount_minor)::bigint INTO v_balance
  FROM public.financial_ledger
  WHERE customer_id='99000000-0000-4000-8000-000000000001';
  IF v_balance<>-300 THEN
    RAISE EXCEPTION 'Repair changed the authoritative ledger balance: %',v_balance;
  END IF;
  IF EXISTS(
    SELECT 1 FROM public.payment_allocations
    WHERE payment_id='99100000-0000-4000-8000-000000000005'
  ) THEN
    RAISE EXCEPTION 'A genuine customer credit was incorrectly forced onto an order';
  END IF;
  IF NOT EXISTS(
    SELECT 1 FROM public.sarah_ai_financial_reconciliation_runs
    WHERE request_id='99000000-0000-4000-8000-000000000007'
      AND result->>'ledger_unchanged'='true'
  ) THEN
    RAISE EXCEPTION 'The repair audit record was not persisted';
  END IF;
END;
$payment_allocation_persisted$;

DO $payment_allocation_acl$
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid='public.sarah_ai_financial_reconciliation_runs'::regclass)
     OR has_table_privilege('authenticated','public.sarah_ai_financial_reconciliation_runs','SELECT')
     OR has_table_privilege('service_role','public.sarah_ai_financial_reconciliation_runs','SELECT')
     OR NOT has_function_privilege('authenticated','public.sarah_ai_audit_payment_allocations(text,text,integer)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.sarah_ai_repair_payment_allocations(uuid,text,text,text)','EXECUTE')
     OR has_function_privilege('anon','public.sarah_ai_repair_payment_allocations(uuid,text,text,text)','EXECUTE')
     OR has_function_privilege('service_role','public.sarah_ai_repair_payment_allocations(uuid,text,text,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Sarah payment allocation reconciliation ACLs are incorrect';
  END IF;
  IF position('verify_admin_bin' in pg_get_functiondef('public.sarah_ai_repair_payment_allocations(uuid,text,text,text)'::regprocedure))=0
     OR position('finance:correction' in pg_get_functiondef('public.sarah_ai_repair_payment_allocations(uuid,text,text,text)'::regprocedure))=0
     OR position('UPDATE public.financial_ledger' in pg_get_functiondef('public.sarah_ai_repair_payment_allocations(uuid,text,text,text)'::regprocedure))>0 THEN
    RAISE EXCEPTION 'Repair must require BIN/finance:correction and must never mutate the financial ledger';
  END IF;
END;
$payment_allocation_acl$;

-- A regular admin may audit with financial visibility but cannot repair without
-- the existing finance:correction permission, even when a valid BIN is supplied.
SET ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claim.role','authenticated',false);
SELECT pg_catalog.set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000002',false);
SELECT pg_catalog.set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000002',false);
DO $payment_allocation_permission_gate$
BEGIN
  BEGIN
    PERFORM public.sarah_ai_repair_payment_allocations(
      '99200000-0000-4000-8000-000000000001',NULL,NULL,'1234'
    );
    RAISE EXCEPTION 'Ordinary admin without finance:correction unexpectedly repaired allocations';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$payment_allocation_permission_gate$;
RESET ROLE;

-- Credit use is bounded by the authoritative balance and verified against the ledger.
SET ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claim.role','authenticated',false);
SELECT pg_catalog.set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000001',false);
SELECT pg_catalog.set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000001',false);

DO $credit_postcondition$
DECLARE
  v_lookup jsonb;
  v_code text;
  v_result jsonb;
  v_failed boolean := false;
  v_balance bigint;
BEGIN
  v_lookup:=public.sarah_ai_lookup_customers('عميل رصيد سارة');
  IF v_lookup->>'match_count'<>'1' THEN RAISE EXCEPTION 'Credit customer lookup failed: %',v_lookup; END IF;
  v_code:=v_lookup->'matches'->0->>'customer_code';

  v_result:=public.sarah_ai_adjust_customer_finances(
    '99300000-0000-4000-8000-000000000001','USE_CREDIT',v_code,'عميل رصيد سارة',100,NULL,'اختبار تحقق استخدام الرصيد',NULL
  );
  IF v_result->>'postcondition_verified'<>'true'
     OR (v_result->>'balance_before_minor')::bigint<>250
     OR (v_result->>'balance_after_minor')::bigint<>150 THEN
    RAISE EXCEPTION 'Credit-use postcondition failed: %',v_result;
  END IF;

  BEGIN
    PERFORM public.sarah_ai_adjust_customer_finances(
      '99300000-0000-4000-8000-000000000002','USE_CREDIT',v_code,'عميل رصيد سارة',400,NULL,'اختبار منع تجاوز الرصيد',NULL
    );
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF position('INSUFFICIENT_CUSTOMER_CREDIT' in SQLERRM)=0 THEN RAISE; END IF;
    v_failed:=true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'Credit overdraw was unexpectedly accepted'; END IF;

  SELECT public.calculate_customer_authoritative_balance('99100000-0000-4000-8000-000000000001')
  INTO v_balance;
  IF v_balance<>150 THEN RAISE EXCEPTION 'Rejected overdraw changed balance: %',v_balance; END IF;
END;
$credit_postcondition$;
RESET ROLE;

-- FIFO payment verification fixture: active items A/B, cancelled C, deleted D.
INSERT INTO public.customers(id,name,phone,balance,is_active,deleted_at,status,charger_fee_exempt,debt_limit_minor,updated_at,version,notes)
VALUES('99200000-0000-4000-8000-000000000001','عميل اختبار تحقق الدفعات','0590000003',0,true,NULL,'ACTIVE',false,0,now(),1,'')
ON CONFLICT(id) DO NOTHING;
INSERT INTO public.business_days(id,business_date,display_number,status,is_closed,opened_at,created_at,updated_at,version)
VALUES('99200000-0000-4000-8000-000000000002','2099-01-02',992,'OPEN',false,now(),now(),now(),1)
ON CONFLICT(id) DO NOTHING;
INSERT INTO public.orders(id,day_id,customer_id,display_number,status,notes,created_at,updated_at,version)
VALUES('99200000-0000-4000-8000-000000000003','99200000-0000-4000-8000-000000000002','99200000-0000-4000-8000-000000000001',992,'delivered','postcondition test',now(),now(),1)
ON CONFLICT(id) DO NOTHING;
INSERT INTO public.order_items(
 id,order_id,device_type_id,item_sequence,operational_status,financial_status,status,
 final_charge_snapshot_minor,charger_fee_snapshot_minor,discount_snapshot_minor,
 device_name_snapshot,delivered_at,financially_recognized_at,created_at,payment_status,version
)
VALUES
 ('99200000-0000-4000-8000-000000000004','99200000-0000-4000-8000-000000000003','30000000-0000-4000-8000-000000000001',1,'DELIVERED','RECOGNIZED','delivered',400,0,0,'عنصر أ',now(),now(),'2099-01-01T10:00:00Z','PAID',1),
 ('99200000-0000-4000-8000-000000000005','99200000-0000-4000-8000-000000000003','30000000-0000-4000-8000-000000000001',2,'DELIVERED','RECOGNIZED','delivered',600,0,0,'عنصر ب',now(),now(),'2099-01-01T10:00:00Z','UNPAID',1),
 ('99200000-0000-4000-8000-000000000006','99200000-0000-4000-8000-000000000003','30000000-0000-4000-8000-000000000001',3,'CANCELLED','RECOGNIZED','cancelled',500,0,0,'عنصر ملغى',NULL,NULL,'2099-01-01T09:00:00Z','UNPAID',1),
 ('99200000-0000-4000-8000-000000000007','99200000-0000-4000-8000-000000000003','30000000-0000-4000-8000-000000000001',4,'DELIVERED','RECOGNIZED','delivered',700,0,0,'عنصر محذوف',now(),now(),'2099-01-01T08:00:00Z','UNPAID',1)
ON CONFLICT(id) DO NOTHING;
UPDATE public.order_items SET deleted_at=now() WHERE id='99200000-0000-4000-8000-000000000007';
INSERT INTO public.financial_ledger(event_type,amount_minor,customer_id,order_id,order_item_id,created_at)
VALUES
 ('ORDER_ITEM_CHARGE',-400,'99200000-0000-4000-8000-000000000001','99200000-0000-4000-8000-000000000003','99200000-0000-4000-8000-000000000004',now()),
 ('ORDER_ITEM_CHARGE',-600,'99200000-0000-4000-8000-000000000001','99200000-0000-4000-8000-000000000003','99200000-0000-4000-8000-000000000005',now());
INSERT INTO public.qr_payment_submissions(id,customer_id,amount_minor,payment_method,status,created_at,updated_at,version)
VALUES
 ('99200000-0000-4000-8000-000000000008','99200000-0000-4000-8000-000000000001',700,'CASH','PENDING',now(),now(),1),
 ('99200000-0000-4000-8000-000000000009','99200000-0000-4000-8000-000000000001',500,'CASH','PENDING',now(),now(),1)
ON CONFLICT(id) DO NOTHING;

SET ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claim.role','authenticated',false);
SELECT pg_catalog.set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000001',false);
SELECT pg_catalog.set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000001',false);

DO $payment_postconditions$
DECLARE
  v_lookup jsonb;
  v_code text;
  v_first jsonb;
  v_second jsonb;
  v_first_payment uuid;
  v_second_payment uuid;
  v_balance bigint;
BEGIN
  v_lookup:=public.sarah_ai_lookup_customers('عميل اختبار تحقق الدفعات');
  IF v_lookup->>'match_count'<>'1' THEN RAISE EXCEPTION 'Payment customer lookup failed: %',v_lookup; END IF;
  v_code:=v_lookup->'matches'->0->>'customer_code';

  v_first:=public.sarah_ai_review_payment_submission(
    '99200000-0000-4000-8000-000000000010',
    '99200000-0000-4000-8000-000000000008',
    'APPROVE',700,NULL,'1234'
  );
  IF v_first->>'ok'<>'true'
     OR v_first->>'allocation_verified'<>'true'
     OR v_first->>'postcondition_verified'<>'true'
     OR (v_first->>'allocated_minor')::bigint<>700
     OR (v_first->>'unallocated_minor')::bigint<>0
     OR (v_first->>'balance_before_minor')::bigint<>-1000
     OR (v_first->>'balance_after_minor')::bigint<>-300 THEN
    RAISE EXCEPTION 'First payment allocation verification failed: %',v_first;
  END IF;
  v_first_payment:=(v_first->>'payment_id')::uuid;

  v_second:=public.sarah_ai_review_payment_submission(
    '99200000-0000-4000-8000-000000000011',
    '99200000-0000-4000-8000-000000000009',
    'APPROVE',500,NULL,'1234'
  );
  IF v_second->>'ok'<>'true'
     OR v_second->>'allocation_verified'<>'true'
     OR v_second->>'postcondition_verified'<>'true'
     OR (v_second->>'allocated_minor')::bigint<>300
     OR (v_second->>'unallocated_minor')::bigint<>200
     OR (v_second->>'balance_before_minor')::bigint<>-300
     OR (v_second->>'balance_after_minor')::bigint<>200 THEN
    RAISE EXCEPTION 'Second payment allocation verification failed: %',v_second;
  END IF;
  v_second_payment:=(v_second->>'payment_id')::uuid;

  IF (SELECT COALESCE(sum(pa.allocated_amount_minor),0) FROM public.payment_allocations pa
      WHERE pa.payment_id=v_first_payment AND pa.order_item_id='99200000-0000-4000-8000-000000000004')<>400
     OR (SELECT COALESCE(sum(pa.allocated_amount_minor),0) FROM public.payment_allocations pa
         WHERE pa.payment_id=v_first_payment AND pa.order_item_id='99200000-0000-4000-8000-000000000005')<>300
     OR (SELECT COALESCE(sum(pa.allocated_amount_minor),0) FROM public.payment_allocations pa
         WHERE pa.payment_id=v_second_payment AND pa.order_item_id='99200000-0000-4000-8000-000000000005')<>300
     OR EXISTS(SELECT 1 FROM public.payment_allocations pa WHERE pa.payment_id IN (v_first_payment,v_second_payment)
       AND pa.order_item_id IN ('99200000-0000-4000-8000-000000000006','99200000-0000-4000-8000-000000000007')) THEN
    RAISE EXCEPTION 'FIFO allocation did not follow the expected order-item sequence';
  END IF;

  IF (SELECT payment_status FROM public.order_items WHERE id='99200000-0000-4000-8000-000000000004')<>'PAID'
     OR (SELECT payment_status FROM public.order_items WHERE id='99200000-0000-4000-8000-000000000005')<>'PAID'
     OR (SELECT payment_status FROM public.order_items WHERE id='99200000-0000-4000-8000-000000000006')<>'UNPAID'
     OR (SELECT payment_status FROM public.order_items WHERE id='99200000-0000-4000-8000-000000000007')<>'UNPAID' THEN
    RAISE EXCEPTION 'Order-item payment statuses do not match allocation totals';
  END IF;

  SELECT public.calculate_customer_authoritative_balance('99200000-0000-4000-8000-000000000001')
  INTO v_balance;
  IF v_balance<>200 THEN RAISE EXCEPTION 'Unexpected final authoritative balance: %',v_balance; END IF;
END;
$payment_postconditions$;
RESET ROLE;
