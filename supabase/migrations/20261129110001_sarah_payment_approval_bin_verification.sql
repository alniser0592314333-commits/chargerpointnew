BEGIN;

CREATE OR REPLACE FUNCTION public.review_qr_payment_submission(p_submission_id uuid, p_action text, p_bin text DEFAULT NULL::text, p_rejection_reason text DEFAULT NULL::text, p_approved_amount_minor bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_submission public.qr_payment_submissions%ROWTYPE;
  v_payment_id uuid;
  v_payload jsonb;
  v_command_result jsonb;
  v_balance_before_minor bigint;
  v_balance_after_minor bigint;
  v_due_before_minor bigint;
  v_payment_amount_minor bigint;
  v_allocated_minor bigint;
  v_unallocated_minor bigint;
  v_expected_allocated_minor bigint;
  v_command_remainder_minor bigint;
  v_invalid_allocations integer := 0;
  v_overallocated_items integer := 0;
  v_status_mismatches integer := 0;
  v_fifo_mismatches integer := 0;
  v_allocation_count integer := 0;
  v_action text := upper(trim(coalesce(p_action, '')));
BEGIN
  IF auth.uid() IS NULL OR public.is_my_account_session_active() IS NOT TRUE THEN
    RAISE EXCEPTION 'Active admin session required' USING ERRCODE = 'P0001';
  END IF;

  SELECT a.id INTO v_admin_id
  FROM public.admins a
  WHERE a.auth_user_id = auth.uid() AND a.is_active = true
  LIMIT 1;

  IF v_admin_id IS NULL OR (
    NOT EXISTS (
      SELECT 1 FROM public.get_effective_permissions(v_admin_id)
      WHERE permission = 'finance:approve-payment'
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.admins a
      WHERE a.id = v_admin_id
        AND a.role IN ('SUPER_ADMIN', 'Super Admin')
    )
  ) THEN
    RAISE EXCEPTION 'Missing payment review permission' USING ERRCODE = 'P0001';
  END IF;

  IF v_action NOT IN ('APPROVE', 'REJECT') THEN
    RAISE EXCEPTION 'Action must be APPROVE or REJECT' USING ERRCODE = '22023';
  END IF;

  IF v_action = 'APPROVE'
     AND (p_approved_amount_minor IS NULL OR p_approved_amount_minor <= 0 OR p_approved_amount_minor > 99999999999) THEN
    RAISE EXCEPTION 'A verified payment amount greater than zero is required for approval' USING ERRCODE = '22023';
  END IF;

  IF v_action = 'APPROVE' AND nullif(trim(coalesce(p_bin, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Admin PIN/BIN is required to approve a payment notification' USING ERRCODE = '22023';
  END IF;

  -- Authenticated callers can invoke this RPC directly. Verify here because
  -- this path deliberately uses the unlocked canonical dispatcher.
  -- Return (do not raise) so failed-attempt lockout updates commit.
  IF v_action = 'APPROVE' AND public.verify_admin_bin(p_bin) IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'status', 'BIN_INVALID', 'error', 'BIN_INVALID');
  END IF;

  IF v_action = 'APPROVE'
     AND NOT EXISTS (
       SELECT 1 FROM public.get_effective_permissions(v_admin_id)
       WHERE permission = 'finance:create-payment'
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.admins a
       WHERE a.id = v_admin_id AND a.role IN ('SUPER_ADMIN', 'Super Admin')
     ) THEN
    RAISE EXCEPTION 'Missing payment creation permission required by the canonical POST_PAYMENT command' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_submission
  FROM public.qr_payment_submissions
  WHERE id = p_submission_id
  FOR UPDATE;

  IF v_submission.id IS NULL THEN
    RAISE EXCEPTION 'Payment notification not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_submission.status <> 'PENDING' THEN
    RAISE EXCEPTION 'Payment notification already reviewed' USING ERRCODE = 'P0001';
  END IF;

  IF v_action = 'REJECT' THEN
    UPDATE public.qr_payment_submissions
    SET status = 'REJECTED',
        rejection_reason = nullif(left(trim(coalesce(p_rejection_reason, '')), 500), ''),
        reviewed_by = v_admin_id,
        reviewed_at = now(),
        updated_at = now(),
        version = version + 1
    WHERE id = v_submission.id AND status = 'PENDING';

    RETURN jsonb_build_object('success', true, 'status', 'REJECTED', 'submission_id', v_submission.id);
  END IF;

  -- Hold the same transaction-scoped commit-order lock as the canonical command wrapper
  -- so before/after balance snapshots bracket this payment without racing another financial command.
  PERFORM pg_advisory_xact_lock(hashtextextended('chargerpointnew:change_log:commit_order', 0));

  SELECT coalesce(sum(fl.amount_minor), 0)::bigint
  INTO v_balance_before_minor
  FROM public.financial_ledger fl
  WHERE fl.customer_id = v_submission.customer_id;

  SELECT COALESCE(sum(greatest(
    oi.final_charge_snapshot_minor - COALESCE(a.allocated_minor, 0), 0
  )), 0)::bigint
  INTO v_due_before_minor
  FROM public.orders o
  JOIN public.order_items oi ON oi.order_id = o.id
  LEFT JOIN LATERAL (
    SELECT sum(pa.allocated_amount_minor)::bigint AS allocated_minor
    FROM public.payment_allocations pa
    WHERE pa.order_item_id = oi.id
  ) a ON true
  WHERE o.customer_id = v_submission.customer_id
    AND o.deleted_at IS NULL
    AND oi.deleted_at IS NULL
    AND oi.financial_status = 'RECOGNIZED'
    AND oi.operational_status <> 'CANCELLED';

  v_payment_id := gen_random_uuid();
  v_payload := jsonb_build_object(
    'id', v_payment_id,
    'customerId', v_submission.customer_id,
    'amountMinor', p_approved_amount_minor,
    'paymentMethod', v_submission.payment_method,
    'reference', 'QR_PAYMENT_SUBMISSION:' || v_submission.id::text,
    'resetGeneration', coalesce((SELECT value_number FROM public.system_settings WHERE key = 'server_reset_generation'), 1),
    'bin', coalesce(p_bin, '')
  );

  v_command_result := public.execute_canonical_sync_command_unlocked_internal(
    v_submission.id,
    'POST_PAYMENT',
    v_payload,
    md5(v_payload::text),
    'qr-payment-review',
    v_admin_id
  );

  IF coalesce((v_command_result->>'success')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Canonical payment command failed; notification remains pending' USING ERRCODE = 'P0001';
  END IF;

  SELECT p.amount_minor, COALESCE(sum(pa.allocated_amount_minor), 0)::bigint
  INTO v_payment_amount_minor, v_allocated_minor
  FROM public.payments p
  LEFT JOIN public.payment_allocations pa ON pa.payment_id = p.id
  WHERE p.id = v_payment_id
    AND p.customer_id = v_submission.customer_id
  GROUP BY p.amount_minor;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: approved payment row was not persisted' USING ERRCODE = 'P0001';
  END IF;

  v_unallocated_minor := v_payment_amount_minor - v_allocated_minor;
  v_expected_allocated_minor := LEAST(p_approved_amount_minor, v_due_before_minor);
  v_command_remainder_minor := NULLIF(v_command_result #>> '{result,customerCreditRemainder}', '')::bigint;

  IF v_payment_amount_minor IS DISTINCT FROM p_approved_amount_minor
     OR v_allocated_minor IS DISTINCT FROM v_expected_allocated_minor
     OR v_unallocated_minor IS DISTINCT FROM (p_approved_amount_minor - v_expected_allocated_minor)
     OR v_command_remainder_minor IS DISTINCT FROM v_unallocated_minor
     OR v_allocated_minor < 0
     OR v_unallocated_minor < 0 THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: payment amount and FIFO allocation totals do not reconcile' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*)::integer
  INTO v_allocation_count
  FROM public.payment_allocations pa
  WHERE pa.payment_id = v_payment_id;

  SELECT count(*)::integer
  INTO v_invalid_allocations
  FROM public.payment_allocations pa
  LEFT JOIN public.order_items oi ON oi.id = pa.order_item_id
  LEFT JOIN public.orders item_order ON item_order.id = oi.order_id
  LEFT JOIN public.orders direct_order ON direct_order.id = pa.order_id
  WHERE pa.payment_id = v_payment_id
    AND (
      pa.allocated_amount_minor <= 0
      OR pa.order_item_id IS NULL
      OR COALESCE(direct_order.customer_id, item_order.customer_id) IS DISTINCT FROM v_submission.customer_id
      OR (pa.order_id IS NOT NULL AND oi.id IS NOT NULL AND pa.order_id IS DISTINCT FROM oi.order_id)
      OR (oi.id IS NOT NULL AND (
        oi.financial_status IS DISTINCT FROM 'RECOGNIZED'
        OR oi.operational_status = 'CANCELLED'
        OR oi.deleted_at IS NOT NULL
      ))
      OR item_order.deleted_at IS NOT NULL
    );

  SELECT count(*)::integer
  INTO v_overallocated_items
  FROM public.order_items oi
  WHERE EXISTS (
    SELECT 1 FROM public.payment_allocations new_pa
    WHERE new_pa.payment_id = v_payment_id AND new_pa.order_item_id = oi.id
  )
  AND (
    SELECT COALESCE(sum(all_pa.allocated_amount_minor), 0)::bigint
    FROM public.payment_allocations all_pa
    WHERE all_pa.order_item_id = oi.id
  ) > oi.final_charge_snapshot_minor;

  SELECT count(*)::integer
  INTO v_status_mismatches
  FROM public.order_items oi
  WHERE EXISTS (
    SELECT 1 FROM public.payment_allocations new_pa
    WHERE new_pa.payment_id = v_payment_id AND new_pa.order_item_id = oi.id
  )
    AND oi.payment_status IS DISTINCT FROM (
      SELECT CASE
        WHEN COALESCE(sum(all_pa.allocated_amount_minor), 0) >= oi.final_charge_snapshot_minor THEN 'PAID'
        WHEN COALESCE(sum(all_pa.allocated_amount_minor), 0) > 0 THEN 'PARTIALLY_PAID'
        ELSE 'UNPAID'
      END
      FROM public.payment_allocations all_pa
      WHERE all_pa.order_item_id = oi.id
    );

  WITH eligible_items AS (
    SELECT
      oi.id,
      oi.created_at,
      GREATEST(
        oi.final_charge_snapshot_minor - COALESCE(sum(pa.allocated_amount_minor), 0),
        0
      )::bigint AS due_minor
    FROM public.orders o
    JOIN public.order_items oi ON oi.order_id = o.id
    LEFT JOIN public.payment_allocations pa
      ON pa.order_item_id = oi.id
     AND pa.payment_id <> v_payment_id
    WHERE o.customer_id = v_submission.customer_id
      AND o.deleted_at IS NULL
      AND oi.deleted_at IS NULL
      AND oi.financial_status = 'RECOGNIZED'
      AND oi.operational_status <> 'CANCELLED'
    GROUP BY oi.id, oi.created_at, oi.final_charge_snapshot_minor
    HAVING GREATEST(
      oi.final_charge_snapshot_minor - COALESCE(sum(pa.allocated_amount_minor), 0),
      0
    ) > 0
  ),
  expected_fifo AS (
    SELECT
      id,
      LEAST(
        due_minor,
        GREATEST(
          p_approved_amount_minor - COALESCE(
            sum(due_minor) OVER (
              ORDER BY created_at ASC, id ASC
              ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ),
            0
          ),
          0
        )
      )::bigint AS expected_allocated_minor
    FROM eligible_items
  ),
  actual_fifo AS (
    SELECT pa.order_item_id, sum(pa.allocated_amount_minor)::bigint AS actual_allocated_minor
    FROM public.payment_allocations pa
    WHERE pa.payment_id = v_payment_id
    GROUP BY pa.order_item_id
  )
  SELECT count(*)::integer
  INTO v_fifo_mismatches
  FROM expected_fifo expected
  LEFT JOIN actual_fifo actual ON actual.order_item_id = expected.id
  WHERE COALESCE(actual.actual_allocated_minor, 0) IS DISTINCT FROM expected.expected_allocated_minor;

  IF v_invalid_allocations > 0 OR v_overallocated_items > 0
     OR v_status_mismatches > 0 OR v_fifo_mismatches > 0 THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: allocation integrity, FIFO distribution, or item payment status mismatch' USING ERRCODE = 'P0001';
  END IF;

  SELECT coalesce(sum(fl.amount_minor), 0)::bigint
  INTO v_balance_after_minor
  FROM public.financial_ledger fl
  WHERE fl.customer_id = v_submission.customer_id;

  IF v_balance_after_minor IS DISTINCT FROM (v_balance_before_minor + p_approved_amount_minor) THEN
    RAISE EXCEPTION 'FINANCIAL_POSTCONDITION_FAILED: authoritative balance delta does not equal approved payment amount' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.qr_payment_submissions
  SET status = 'APPROVED',
      amount_minor = p_approved_amount_minor,
      payment_id = v_payment_id,
      balance_before_minor = v_balance_before_minor,
      balance_after_minor = v_balance_after_minor,
      reviewed_by = v_admin_id,
      reviewed_at = now(),
      updated_at = now(),
      version = version + 1
  WHERE id = v_submission.id AND status = 'PENDING';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Payment notification review conflict' USING ERRCODE = 'P0001';
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'status', 'APPROVED',
    'submission_id', v_submission.id,
    'payment_id', v_payment_id,
    'amount_minor', p_approved_amount_minor,
    'balance_before_minor', v_balance_before_minor,
    'balance_after_minor', v_balance_after_minor,
    'allocation_count', v_allocation_count,
    'allocated_minor', v_allocated_minor,
    'unallocated_minor', v_unallocated_minor,
    'allocation_verified', true,
    'postcondition_verified', true
  );
END;
$function$


CREATE OR REPLACE FUNCTION public.sarah_ai_review_payment_submission(p_request_id uuid, p_submission_id uuid, p_action text, p_approved_amount_minor bigint DEFAULT NULL::bigint, p_rejection_reason text DEFAULT NULL::text, p_bin text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_session_id uuid;
  v_request_payload jsonb;
  v_existing_session_id uuid;
  v_existing_action text;
  v_existing_payload jsonb;
  v_saved_result jsonb;
  v_review_result jsonb;
  v_result jsonb;
  v_quota jsonb;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public.assert_my_account_session_active();
  IF p_request_id IS NULL OR p_submission_id IS NULL THEN
    RAISE EXCEPTION 'Request and submission IDs are required' USING ERRCODE='22023';
  END IF;
  IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'session_id','')='' THEN
    RAISE EXCEPTION 'Authenticated session required' USING ERRCODE='28000';
  END IF;
  v_session_id:=(auth.jwt()->>'session_id')::uuid;
  PERFORM public._cp_assert_active_admin_permission('finance:approve-payment');

  IF pg_catalog.upper(pg_catalog.btrim(COALESCE(p_action,''))) NOT IN ('APPROVE','REJECT') THEN
    RAISE EXCEPTION 'Unsupported payment review action' USING ERRCODE='22023';
  END IF;
  IF pg_catalog.upper(pg_catalog.btrim(p_action))='APPROVE' THEN
    PERFORM public._cp_assert_active_admin_permission('finance:create-payment');
    IF p_approved_amount_minor IS NULL OR p_approved_amount_minor<=0 OR p_approved_amount_minor>99999999999 THEN
      RAISE EXCEPTION 'Approved payment amount is invalid' USING ERRCODE='22023';
    END IF;
  ELSE
    IF p_rejection_reason IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_rejection_reason))<2
       OR pg_catalog.char_length(p_rejection_reason)>500 OR p_rejection_reason ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'A rejection reason is required' USING ERRCODE='22023';
    END IF;
    IF p_approved_amount_minor IS NOT NULL THEN
      RAISE EXCEPTION 'Rejected payments cannot have an approved amount' USING ERRCODE='22023';
    END IF;
  END IF;

  v_request_payload:=jsonb_build_object(
    'submission_id',p_submission_id,
    'action',pg_catalog.upper(pg_catalog.btrim(p_action)),
    'approved_amount_minor',p_approved_amount_minor,
    'rejection_reason',p_rejection_reason
  );
  INSERT INTO public.sarah_ai_action_idempotency(auth_user_id,auth_session_id,request_id,action_name,request_payload)
  VALUES(auth.uid(),v_session_id,p_request_id,'review_payment_submission',v_request_payload)
  ON CONFLICT(auth_user_id,request_id) DO NOTHING;
  SELECT auth_session_id,action_name,request_payload,result
  INTO v_existing_session_id,v_existing_action,v_existing_payload,v_saved_result
  FROM public.sarah_ai_action_idempotency
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id
  FOR UPDATE;
  IF v_saved_result IS NULL AND v_existing_session_id IS DISTINCT FROM v_session_id THEN
    RAISE EXCEPTION 'Payment review request belongs to another Auth session' USING ERRCODE='P0409';
  END IF;
  IF v_existing_action IS DISTINCT FROM 'review_payment_submission' THEN
    RAISE EXCEPTION 'Request id was already used for a different action' USING ERRCODE='P0409';
  END IF;
  IF v_saved_result IS NOT NULL THEN
    IF v_existing_payload IS DISTINCT FROM v_request_payload THEN
      RAISE EXCEPTION 'Completed request id cannot be reused with different input' USING ERRCODE='P0409';
    END IF;
    RETURN v_saved_result || jsonb_build_object('idempotent_replay',true);
  END IF;
  IF v_existing_payload IS DISTINCT FROM v_request_payload THEN
    RAISE EXCEPTION 'Pending request id cannot be reused with different payment review input' USING ERRCODE='P0409';
  END IF;

  IF pg_catalog.upper(pg_catalog.btrim(p_action))='APPROVE'
     AND NOT EXISTS (
       SELECT 1 FROM public.qr_payment_submissions q
       WHERE q.id=p_submission_id AND q.status='PENDING'
     ) THEN
    RAISE EXCEPTION 'Pending payment submission not found' USING ERRCODE='P0002';
  END IF;
  IF pg_catalog.upper(pg_catalog.btrim(p_action))='APPROVE'
     AND (p_bin IS NULL OR pg_catalog.btrim(p_bin)='') THEN
    RETURN jsonb_build_object('requires_bin',true,'status','AWAITING_BIN');
  END IF;
  IF pg_catalog.upper(pg_catalog.btrim(p_action))='APPROVE'
     AND public.verify_admin_bin(p_bin) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok',false,'error','BIN_INVALID');
  END IF;

  v_quota:=public.sarah_ai_consume_my_quota('tool_hour');
  IF COALESCE((v_quota->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'AI_TOOL_QUOTA_EXCEEDED' USING ERRCODE='P0001';
  END IF;
  v_quota:=public.sarah_ai_consume_my_quota('tool_day');
  IF COALESCE((v_quota->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'AI_TOOL_DAILY_LIMIT_REACHED' USING ERRCODE='P0001';
  END IF;

  v_review_result:=public.review_qr_payment_submission(
    p_submission_id,
    pg_catalog.upper(pg_catalog.btrim(p_action)),
    p_bin,
    p_rejection_reason,
    p_approved_amount_minor
  );
  IF v_review_result->>'error'='BIN_INVALID' THEN
    RETURN jsonb_build_object('ok',false,'error','BIN_INVALID');
  END IF;
  IF COALESCE((v_review_result->>'success')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Payment submission review did not complete' USING ERRCODE='P0001';
  END IF;
  v_result:=jsonb_build_object(
    'ok',true,
    'submission_id',p_submission_id,
    'status',v_review_result->>'status',
    'payment_id',v_review_result->>'payment_id',
    'approved_amount_minor',p_approved_amount_minor,
    'balance_before_minor',v_review_result->'balance_before_minor',
    'balance_after_minor',v_review_result->'balance_after_minor'
  );
  IF v_review_result->>'status'='APPROVED' THEN
    v_result := v_result || jsonb_build_object(
      'allocated_minor',v_review_result->'allocated_minor',
      'unallocated_minor',v_review_result->'unallocated_minor',
      'allocation_count',v_review_result->'allocation_count',
      'allocation_verified',v_review_result->'allocation_verified',
      'postcondition_verified',v_review_result->'postcondition_verified'
    );
  END IF;
  UPDATE public.sarah_ai_action_idempotency SET result=v_result
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id;
  RETURN v_result;
END;
$function$


CREATE OR REPLACE FUNCTION public.sarah_ai_record_and_approve_payment(p_request_id uuid, p_customer_code text, p_name_hint text, p_amount_minor bigint, p_note text, p_bin text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_session_id uuid;
  v_admin_id uuid;
  v_code text;
  v_name_hint text;
  v_customer_id uuid;
  v_customer_name text;
  v_customer_count integer;
  v_customer_matches jsonb;
  v_request_payload jsonb;
  v_existing_session_id uuid;
  v_existing_action text;
  v_existing_payload jsonb;
  v_saved_result jsonb;
  v_pending_result jsonb;
  v_review_result jsonb;
  v_submission_id uuid;
  v_result jsonb;
  v_quota jsonb;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public.assert_my_account_session_active();

  IF p_request_id IS NULL THEN
    RAISE EXCEPTION 'A stable request id is required' USING ERRCODE = '22023';
  END IF;
  IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'session_id','') = '' THEN
    RAISE EXCEPTION 'Authenticated session required' USING ERRCODE = '28000';
  END IF;
  v_session_id := (auth.jwt()->>'session_id')::uuid;

  PERFORM public._cp_assert_active_admin_permission('customers:view');
  PERFORM public._cp_assert_active_admin_permission('finance:create-payment');
  PERFORM public._cp_assert_active_admin_permission('finance:approve-payment');

  IF p_customer_code IS NULL OR pg_catalog.btrim(p_customer_code) !~* '^[A-F0-9]{4}$' THEN
    RAISE EXCEPTION 'Customer code must be exactly four hexadecimal characters' USING ERRCODE = '22023';
  END IF;
  v_code := pg_catalog.upper(pg_catalog.btrim(p_customer_code));
  IF p_name_hint IS NOT NULL AND pg_catalog.btrim(p_name_hint) <> '' THEN
    IF pg_catalog.char_length(p_name_hint)>64 OR p_name_hint ~ '[[:cntrl:]]'
       OR pg_catalog.char_length(pg_catalog.btrim(p_name_hint))<2 THEN
      RAISE EXCEPTION 'Customer name hint must be 2 to 64 printable characters' USING ERRCODE = '22023';
    END IF;
    v_name_hint:=pg_catalog.regexp_replace(pg_catalog.btrim(p_name_hint),'\s+',' ','g');
  END IF;
  IF p_amount_minor IS NULL OR p_amount_minor<=0 OR p_amount_minor>99999999999 THEN
    RAISE EXCEPTION 'Payment amount must be positive ILS minor units within supported range' USING ERRCODE = '22023';
  END IF;
  IF p_note IS NOT NULL AND (pg_catalog.char_length(p_note)>500 OR p_note ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'Payment note is too long or contains control characters' USING ERRCODE = '22023';
  END IF;
  v_request_payload:=jsonb_build_object(
    'customer_code',v_code,
    'name_hint',v_name_hint,
    'amount_minor',p_amount_minor,
    'note',p_note
  );
  INSERT INTO public.sarah_ai_action_idempotency(auth_user_id,auth_session_id,request_id,action_name,request_payload)
  VALUES(auth.uid(),v_session_id,p_request_id,'record_and_approve_payment',v_request_payload)
  ON CONFLICT(auth_user_id,request_id) DO NOTHING;
  SELECT auth_session_id,action_name,request_payload,result
  INTO v_existing_session_id,v_existing_action,v_existing_payload,v_saved_result
  FROM public.sarah_ai_action_idempotency
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id
  FOR UPDATE;
  IF v_saved_result IS NULL AND v_existing_session_id IS DISTINCT FROM v_session_id THEN
    RAISE EXCEPTION 'Payment request belongs to another Auth session' USING ERRCODE='P0409';
  END IF;
  IF v_existing_action IS DISTINCT FROM 'record_and_approve_payment' THEN
    RAISE EXCEPTION 'Request id was already used for a different action' USING ERRCODE = 'P0409';
  END IF;
  IF v_saved_result IS NOT NULL THEN
    IF v_existing_payload IS DISTINCT FROM v_request_payload THEN
      RAISE EXCEPTION 'Completed request id cannot be reused with different input' USING ERRCODE = 'P0409';
    END IF;
    RETURN v_saved_result || jsonb_build_object('idempotent_replay',true);
  END IF;
  IF v_existing_payload IS DISTINCT FROM v_request_payload THEN
    RAISE EXCEPTION 'Pending request id cannot be reused with different payment input' USING ERRCODE='P0409';
  END IF;

  v_quota:=public.sarah_ai_consume_my_quota('tool_hour');
  IF COALESCE((v_quota->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'AI_TOOL_QUOTA_EXCEEDED' USING ERRCODE='P0001';
  END IF;
  v_quota:=public.sarah_ai_consume_my_quota('tool_day');
  IF COALESCE((v_quota->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'AI_TOOL_DAILY_LIMIT_REACHED' USING ERRCODE='P0001';
  END IF;

  WITH matches AS (
    SELECT c.id,c.name
    FROM public.customers c
    JOIN public.sarah_ai_customer_lookup_proofs proof
      ON proof.customer_id=c.id
     AND proof.auth_user_id=auth.uid()
     AND proof.auth_session_id=v_session_id
     AND proof.customer_code=v_code
     AND proof.expires_at>now()
    WHERE c.is_active IS TRUE AND c.deleted_at IS NULL
      AND COALESCE(c.status,'')<>'DELETED'
      AND pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text,'-',''),4))=v_code
      AND (v_name_hint IS NULL OR pg_catalog.strpos(pg_catalog.lower(c.name),pg_catalog.lower(v_name_hint))>0)
    ORDER BY c.name,c.id
    LIMIT 6
  )
  SELECT count(*)::integer,
         (array_agg(id ORDER BY name,id))[1],
         (array_agg(name ORDER BY name,id))[1],
         COALESCE(jsonb_agg(jsonb_build_object('customer_name',pg_catalog.left(name,80),'customer_code',v_code) ORDER BY name,id),'[]'::jsonb)
  INTO v_customer_count,v_customer_id,v_customer_name,v_customer_matches
  FROM matches;

  IF v_customer_count=0 THEN
    RETURN jsonb_build_object('ok',false,'error','CUSTOMER_LOOKUP_REQUIRED');
  ELSIF v_customer_count>1 THEN
    RETURN jsonb_build_object('ok',false,'error','CUSTOMER_NEEDS_DISAMBIGUATION','matches',v_customer_matches);
  END IF;

  IF p_bin IS NULL OR pg_catalog.btrim(p_bin)='' THEN
    RETURN jsonb_build_object('requires_bin',true,'status','AWAITING_BIN');
  END IF;
  -- Verify before creating a pending submission, and return to commit the
  -- failed-attempt counter instead of rolling it back with an exception.
  IF public.verify_admin_bin(p_bin) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok',false,'error','BIN_INVALID');
  END IF;

  v_pending_result:=public.create_admin_pending_customer_payment(v_customer_id,p_amount_minor,p_note);
  IF COALESCE((v_pending_result->>'success')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Could not create the pending payment submission' USING ERRCODE='P0001';
  END IF;
  v_submission_id:=(v_pending_result->>'id')::uuid;

  v_review_result:=public.review_qr_payment_submission(
    v_submission_id,'APPROVE',p_bin,p_note,p_amount_minor
  );
  IF COALESCE((v_review_result->>'success')::boolean,false) IS NOT TRUE
     OR v_review_result->>'status'<>'APPROVED' THEN
    RAISE EXCEPTION 'Canonical payment approval did not complete' USING ERRCODE='P0001';
  END IF;

  v_result:=jsonb_build_object(
    'ok',true,
    'customer_name',pg_catalog.left(v_customer_name,80),
    'customer_code',v_code,
    'submission_id',v_submission_id,
    'payment_id',v_review_result->>'payment_id',
    'amount_minor',p_amount_minor,
    'balance_before_minor',v_review_result->'balance_before_minor',
    'balance_after_minor',v_review_result->'balance_after_minor',
    'allocated_minor',v_review_result->'allocated_minor',
    'unallocated_minor',v_review_result->'unallocated_minor',
    'allocation_count',v_review_result->'allocation_count',
    'allocation_verified',v_review_result->'allocation_verified',
    'postcondition_verified',v_review_result->'postcondition_verified',
    'status','APPROVED',
    'currency','ILS'
  );
  UPDATE public.sarah_ai_action_idempotency SET result=v_result
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id;
  RETURN v_result;
END;
$function$


COMMIT;
