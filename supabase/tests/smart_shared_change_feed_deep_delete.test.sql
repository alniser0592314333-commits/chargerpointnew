\set ON_ERROR_STOP on
BEGIN;

DO $shared_feed_test$
DECLARE
  v_target uuid := '84000000-0000-4000-8000-000000000001';
  v_survivor uuid := '84000000-0000-4000-8000-000000000002';
  v_target_ledger uuid := '85000000-0000-4000-8000-000000000001';
  v_survivor_ledger uuid := '85000000-0000-4000-8000-000000000002';
  v_base bigint;
  v_assessment jsonb;
  v_payload jsonb;
BEGIN
  INSERT INTO public.customers(id,name,phone,is_active)
  VALUES (v_target,'SHARED_FEED_DELETE_TARGET','0598000001',false),
         (v_survivor,'SHARED_FEED_SURVIVOR','0598000002',true);

  SELECT coalesce(max(sequence_id),0)+1000 INTO v_base FROM public.change_log;
  INSERT INTO public.change_log(sequence_id,entity_type,entity_id,action,payload,version)
  VALUES
    (v_base,'financial_ledger',v_target_ledger,'INSERT',
      jsonb_build_object('id',v_target_ledger,'customer_id',v_target,
        'event_type','REVERSAL','metadata',jsonb_build_object('target_customer_id',v_survivor)),1),
    (v_base+1,'financial_ledger',v_survivor_ledger,'INSERT',
      jsonb_build_object('id',v_survivor_ledger,'customer_id',v_survivor,
        'event_type','ORDER_ITEM_CHARGE','reference_id',v_target_ledger,
        'metadata',jsonb_build_object('source_customer_id',v_target)),1);

  v_assessment := public.admin_deep_delete_change_feed_assessment(v_target,ARRAY[v_target_ledger]);
  IF (v_assessment->>'shared_records')::integer<>2
     OR (v_assessment->>'safely_separable')::integer<>2
     OR (v_assessment->>'blocked_records')::integer<>0 THEN
    RAISE EXCEPTION 'Known transfer pair was not classified as safely separable: %',v_assessment;
  END IF;

  PERFORM public.admin_scrub_shared_customer_change_feed(v_target,ARRAY[v_target_ledger]);
  DELETE FROM public.change_log WHERE entity_id=v_target_ledger;

  SELECT payload INTO v_payload FROM public.change_log WHERE entity_id=v_survivor_ledger;
  IF v_payload IS NULL
     OR v_payload->>'customer_id' IS DISTINCT FROM v_survivor::text
     OR v_payload->'metadata' ? 'source_customer_id'
     OR v_payload ? 'reference_id'
     OR v_payload::text LIKE '%'||v_target::text||'%' THEN
    RAISE EXCEPTION 'Survivor change-feed event was not retained and scrubbed correctly: %',v_payload;
  END IF;

  INSERT INTO public.change_log(sequence_id,entity_type,entity_id,action,payload,version)
  VALUES (v_base+2,'unknown_shared_event',gen_random_uuid(),'INSERT',
    jsonb_build_object('customer_id',v_target,'other_customer_id',v_survivor),1);
  v_assessment := public.admin_deep_delete_change_feed_assessment(v_target,'{}'::uuid[]);
  IF (v_assessment->>'blocked_records')::integer<>1 THEN
    RAISE EXCEPTION 'Unknown shared record was not blocked: %',v_assessment;
  END IF;
END;
$shared_feed_test$;

ROLLBACK;
