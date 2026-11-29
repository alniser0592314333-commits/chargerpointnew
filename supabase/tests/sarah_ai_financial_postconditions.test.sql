-- Test-only privileged lookup for the refund source event. The authenticated
-- actor must not receive direct SELECT access to financial_ledger.
RESET ROLE;
CREATE OR REPLACE FUNCTION public.test_get_original_payment_ledger_event()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT fl.id
  FROM public.financial_ledger fl
  WHERE fl.customer_id='99100000-0000-4000-8000-000000000001'
    AND fl.event_type='PAYMENT'
    AND fl.amount_minor=250
  ORDER BY fl.created_at,fl.id
  LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION public.test_get_original_payment_ledger_event() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.test_get_original_payment_ledger_event() TO authenticated;
SET ROLE authenticated;

-- Credit use is bounded by the authoritative balance and verified against the ledger.
SET ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claim.role','authenticated',false);
SELECT pg_catalog.set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000001',false);
SELECT pg_catalog.set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000001',false);

DO $credit_postcondition$
DECLARE
  v_lookup jsonb;
  v_code text;
  v_add jsonb;
  v_use jsonb;
  v_refund jsonb;
  v_failed boolean := false;
  v_balance bigint;
  v_original_event_id uuid;
BEGIN
  v_lookup:=public.sarah_ai_lookup_customers('عميل رصيد سارة');
  IF v_lookup->>'match_count'<>'1' THEN RAISE EXCEPTION 'Credit customer lookup failed: %',v_lookup; END IF;
  v_code:=v_lookup->'matches'->0->>'customer_code';

  v_add:=public.sarah_ai_adjust_customer_finances(
    '99300000-0000-4000-8000-000000000003','ADD_CREDIT',v_code,'عميل رصيد سارة',50,NULL,'اختبار تحقق إضافة الرصيد','1234'
  );
  IF v_add->>'postcondition_verified'<>'true'
     OR (v_add->>'balance_before_minor')::bigint<>250
     OR (v_add->>'balance_after_minor')::bigint<>300 THEN
    RAISE EXCEPTION 'Credit-addition postcondition failed: %',v_add;
  END IF;

  BEGIN
    PERFORM public.sarah_ai_adjust_customer_finances(
      '99300000-0000-4000-8000-000000000004','USE_CREDIT',v_code,'عميل رصيد سارة',400,NULL,'اختبار منع تجاوز الرصيد',NULL
    );
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF position('INSUFFICIENT_CUSTOMER_CREDIT' in SQLERRM)=0 THEN RAISE; END IF;
    v_failed:=true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'Credit overdraw was unexpectedly accepted'; END IF;

  SELECT public.calculate_customer_authoritative_balance('99100000-0000-4000-8000-000000000001')
  INTO v_balance;
  IF v_balance<>300 THEN RAISE EXCEPTION 'Rejected overdraw changed balance: %',v_balance; END IF;

  v_use:=public.sarah_ai_adjust_customer_finances(
    '99300000-0000-4000-8000-000000000005','USE_CREDIT',v_code,'عميل رصيد سارة',100,NULL,'اختبار تحقق استخدام الرصيد',NULL
  );
  IF v_use->>'postcondition_verified'<>'true'
     OR (v_use->>'balance_before_minor')::bigint<>300
     OR (v_use->>'balance_after_minor')::bigint<>200 THEN
    RAISE EXCEPTION 'Credit-use postcondition failed: %',v_use;
  END IF;

  SELECT public.test_get_original_payment_ledger_event() INTO v_original_event_id;
  IF v_original_event_id IS NULL THEN RAISE EXCEPTION 'Original payment ledger event was not found'; END IF;

  v_refund:=public.sarah_ai_adjust_customer_finances(
    '99300000-0000-4000-8000-000000000006','REFUND',v_code,'عميل رصيد سارة',100,v_original_event_id,'اختبار تحقق الاسترداد','1234'
  );
  IF v_refund->>'postcondition_verified'<>'true'
     OR (v_refund->>'balance_before_minor')::bigint<>200
     OR (v_refund->>'balance_after_minor')::bigint<>100 THEN
    RAISE EXCEPTION 'Refund postcondition failed: %',v_refund;
  END IF;

  SELECT public.calculate_customer_authoritative_balance('99100000-0000-4000-8000-000000000001')
  INTO v_balance;
  IF v_balance<>100 THEN RAISE EXCEPTION 'Final financial balance mismatch: %',v_balance; END IF;
END;
$credit_postcondition$;
RESET ROLE;
DROP FUNCTION public.test_get_original_payment_ledger_event();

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

-- Verify private allocation rows through a test-only SECURITY DEFINER assertion;
-- do not grant the authenticated application role direct table reads.
CREATE OR REPLACE FUNCTION public.test_sarah_payment_allocations_match(
  p_first_payment uuid,p_second_payment uuid,p_manual_payment uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT
    (SELECT COALESCE(sum(pa.allocated_amount_minor),0) FROM public.payment_allocations pa
      WHERE pa.payment_id=p_first_payment AND pa.order_item_id='99200000-0000-4000-8000-000000000004')=400
    AND (SELECT COALESCE(sum(pa.allocated_amount_minor),0) FROM public.payment_allocations pa
      WHERE pa.payment_id=p_first_payment AND pa.order_item_id='99200000-0000-4000-8000-000000000005')=300
    AND (SELECT COALESCE(sum(pa.allocated_amount_minor),0) FROM public.payment_allocations pa
      WHERE pa.payment_id=p_second_payment AND pa.order_item_id='99200000-0000-4000-8000-000000000005')=300
    AND NOT EXISTS(SELECT 1 FROM public.payment_allocations pa
      WHERE pa.payment_id IN (p_first_payment,p_second_payment)
        AND pa.order_item_id IN ('99200000-0000-4000-8000-000000000006','99200000-0000-4000-8000-000000000007'))
    AND NOT EXISTS(SELECT 1 FROM public.payment_allocations pa WHERE pa.payment_id=p_manual_payment)
    AND (SELECT oi.payment_status FROM public.order_items oi WHERE oi.id='99200000-0000-4000-8000-000000000004') IS NOT DISTINCT FROM 'PAID'
    AND (SELECT oi.payment_status FROM public.order_items oi WHERE oi.id='99200000-0000-4000-8000-000000000005') IS NOT DISTINCT FROM 'PAID'
    AND (SELECT oi.payment_status FROM public.order_items oi WHERE oi.id='99200000-0000-4000-8000-000000000006') IS NOT DISTINCT FROM 'UNPAID'
    AND (SELECT oi.payment_status FROM public.order_items oi WHERE oi.id='99200000-0000-4000-8000-000000000007') IS NOT DISTINCT FROM 'UNPAID';
$function$;
REVOKE ALL ON FUNCTION public.test_sarah_payment_allocations_match(uuid,uuid,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.test_sarah_payment_allocations_match(uuid,uuid,uuid) TO authenticated;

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
  v_manual jsonb;
  v_first_payment uuid;
  v_second_payment uuid;
  v_manual_payment uuid;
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

  v_manual:=public.sarah_ai_record_and_approve_payment(
    '99200000-0000-4000-8000-000000000016',v_code,'عميل اختبار تحقق الدفعات',50,'دفعة نقدية اختبار','1234'
  );
  IF v_manual->>'ok'<>'true'
     OR v_manual->>'allocation_verified'<>'true'
     OR v_manual->>'postcondition_verified'<>'true'
     OR (v_manual->>'allocated_minor')::bigint<>0
     OR (v_manual->>'unallocated_minor')::bigint<>50 THEN
    RAISE EXCEPTION 'Manual cash payment postcondition failed: %',v_manual;
  END IF;
  v_manual_payment:=(v_manual->>'payment_id')::uuid;

  IF public.test_sarah_payment_allocations_match(v_first_payment,v_second_payment,v_manual_payment) IS NOT TRUE THEN
    RAISE EXCEPTION 'FIFO allocation or order-item payment statuses do not match the expected reconciliation';
  END IF;

  SELECT public.calculate_customer_authoritative_balance('99200000-0000-4000-8000-000000000001')
  INTO v_balance;
  IF v_balance<>250 THEN RAISE EXCEPTION 'Unexpected final authoritative balance: %',v_balance; END IF;
END;
$payment_postconditions$;
RESET ROLE;
DROP FUNCTION public.test_sarah_payment_allocations_match(uuid,uuid,uuid);

-- A deliberately corrupted allocation must abort the whole approval transaction.
INSERT INTO public.order_items(
 id,order_id,device_type_id,item_sequence,operational_status,financial_status,status,
 final_charge_snapshot_minor,charger_fee_snapshot_minor,discount_snapshot_minor,
 device_name_snapshot,delivered_at,financially_recognized_at,created_at,payment_status,version
)
VALUES(
 '99200000-0000-4000-8000-000000000020','99200000-0000-4000-8000-000000000003',
 '30000000-0000-4000-8000-000000000001',5,'DELIVERED','RECOGNIZED','delivered',
 100,0,0,'عنصر اختبار التراجع',now(),now(),'2099-01-01T11:00:00Z','UNPAID',1
);
INSERT INTO public.financial_ledger(event_type,amount_minor,customer_id,order_id,order_item_id,created_at)
VALUES('ORDER_ITEM_CHARGE',-100,'99200000-0000-4000-8000-000000000001',
 '99200000-0000-4000-8000-000000000003','99200000-0000-4000-8000-000000000020',now());
INSERT INTO public.qr_payment_submissions(id,customer_id,amount_minor,payment_method,status,created_at,updated_at,version)
VALUES('99200000-0000-4000-8000-000000000021','99200000-0000-4000-8000-000000000001',100,'CASH','PENDING',now(),now(),1);

CREATE OR REPLACE FUNCTION public.test_corrupt_payment_allocation()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.allocated_amount_minor := NEW.allocated_amount_minor + 1;
  RETURN NEW;
END;
$function$;
CREATE TRIGGER test_corrupt_payment_allocation
BEFORE INSERT ON public.payment_allocations
FOR EACH ROW EXECUTE FUNCTION public.test_corrupt_payment_allocation();

-- Inspect rollback invariants with owner rights while preserving app-table ACLs.
CREATE OR REPLACE FUNCTION public.test_sarah_failed_payment_approval_rolled_back()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT
    (SELECT s.status FROM public.qr_payment_submissions s
      WHERE s.id='99200000-0000-4000-8000-000000000021') IS NOT DISTINCT FROM 'PENDING'
    AND (SELECT s.payment_id FROM public.qr_payment_submissions s
      WHERE s.id='99200000-0000-4000-8000-000000000021') IS NULL
    AND NOT EXISTS(SELECT 1 FROM public.payments p
      WHERE p.command_id='99200000-0000-4000-8000-000000000021')
    AND NOT EXISTS(SELECT 1 FROM public.payment_allocations pa
      WHERE pa.order_item_id='99200000-0000-4000-8000-000000000020')
    AND (SELECT oi.payment_status FROM public.order_items oi
      WHERE oi.id='99200000-0000-4000-8000-000000000020') IS NOT DISTINCT FROM 'UNPAID';
$function$;
REVOKE ALL ON FUNCTION public.test_sarah_failed_payment_approval_rolled_back() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.test_sarah_failed_payment_approval_rolled_back() TO authenticated;

SET ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claim.role','authenticated',false);
SELECT pg_catalog.set_config('request.jwt.claim.sub','10000000-0000-4000-8000-000000000001',false);
SELECT pg_catalog.set_config('request.jwt.claim.session_id','20000000-0000-4000-8000-000000000001',false);

DO $financial_rollback$
DECLARE
  v_failed boolean := false;
  v_result jsonb;
  v_before bigint;
  v_after bigint;
BEGIN
  SELECT public.calculate_customer_authoritative_balance('99200000-0000-4000-8000-000000000001')
  INTO v_before;
  IF v_before<>150 THEN RAISE EXCEPTION 'Unexpected balance before rollback test: %',v_before; END IF;

  BEGIN
    v_result:=public.sarah_ai_review_payment_submission(
      '99200000-0000-4000-8000-000000000022',
      '99200000-0000-4000-8000-000000000021',
      'APPROVE',100,NULL,'1234'
    );
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF position('FINANCIAL_POSTCONDITION_FAILED' in SQLERRM)=0 THEN RAISE; END IF;
    v_failed:=true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'Corrupted allocation was unexpectedly approved: %',v_result; END IF;

  SELECT public.calculate_customer_authoritative_balance('99200000-0000-4000-8000-000000000001')
  INTO v_after;
  IF v_after<>v_before THEN RAISE EXCEPTION 'Failed payment approval changed balance: % -> %',v_before,v_after; END IF;

  IF public.test_sarah_failed_payment_approval_rolled_back() IS NOT TRUE THEN
    RAISE EXCEPTION 'Failed approval left payment, allocation, or item-status changes behind';
  END IF;
END;
$financial_rollback$;
RESET ROLE;
DROP FUNCTION public.test_sarah_failed_payment_approval_rolled_back();
DROP TRIGGER test_corrupt_payment_allocation ON public.payment_allocations;
DROP FUNCTION public.test_corrupt_payment_allocation();
