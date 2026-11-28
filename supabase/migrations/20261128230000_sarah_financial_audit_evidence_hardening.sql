BEGIN;

CREATE OR REPLACE FUNCTION public.sarah_ai_audit_payment_allocations(
  p_customer_code text DEFAULT NULL,
  p_name_hint text DEFAULT NULL,
  p_limit integer DEFAULT 100
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_session_id uuid;
  v_customer_id uuid;
  v_customer_name text;
  v_match_count integer;
  v_customer record;
  v_payment_total bigint;
  v_allocated_total bigint;
  v_unallocated bigint;
  v_due bigint;
  v_balance bigint;
  v_bad_allocations integer;
  v_status_mismatches integer;
  v_safe boolean;
  v_rows jsonb := '[]'::jsonb;
  v_payments jsonb;
  v_items jsonb;
  v_allocations jsonb;
  v_unallocated_payments jsonb;
  v_due_items jsonb;
  v_unallocated_payment_count integer := 0;
  v_due_item_count integer := 0;
  v_details_truncated boolean := false;
  v_retained_credit bigint := 0;
  v_total_retained_credit bigint := 0;
  v_retained_credit_customers integer := 0;
  v_scanned integer := 0;
  v_issues integer := 0;
  v_safe_count integer := 0;
  v_manual_count integer := 0;
  v_credit_only_count integer := 0;
  v_status_count integer := 0;
  v_total_unallocated bigint := 0;
  v_total_repairable bigint := 0;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public.assert_my_account_session_active();
  PERFORM public._cp_assert_active_admin_permission('customers:view');
  PERFORM public._cp_assert_active_admin_permission('customers:financial-view');
  PERFORM public._cp_assert_active_admin_permission('orders:view');

  IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'session_id','') = '' THEN
    RAISE EXCEPTION 'Authenticated session required' USING ERRCODE='28000';
  END IF;
  v_session_id := (auth.jwt()->>'session_id')::uuid;

  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 200
     OR (p_customer_code IS NULL AND p_name_hint IS NOT NULL)
     OR (p_customer_code IS NOT NULL AND pg_catalog.btrim(p_customer_code) !~* '^[A-F0-9]{4}$')
     OR (p_name_hint IS NOT NULL AND (pg_catalog.char_length(pg_catalog.btrim(p_name_hint)) < 2
          OR pg_catalog.char_length(p_name_hint) > 64 OR p_name_hint ~ '[[:cntrl:]]')) THEN
    RAISE EXCEPTION 'Invalid payment allocation audit input' USING ERRCODE='22023';
  END IF;

  IF p_customer_code IS NOT NULL THEN
    SELECT count(*)::integer,
           (array_agg(c.id ORDER BY c.name,c.id))[1],
           (array_agg(c.name ORDER BY c.name,c.id))[1]
      INTO v_match_count,v_customer_id,v_customer_name
    FROM public.customers c
    JOIN public.sarah_ai_customer_lookup_proofs proof
      ON proof.customer_id=c.id
     AND proof.auth_user_id=auth.uid()
     AND proof.auth_session_id=v_session_id
     AND proof.customer_code=pg_catalog.upper(pg_catalog.btrim(p_customer_code))
     AND proof.expires_at>now()
    WHERE c.is_active IS TRUE AND c.deleted_at IS NULL
      AND COALESCE(c.status,'')<>'DELETED'
      AND pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text,'-',''),4))
          =pg_catalog.upper(pg_catalog.btrim(p_customer_code))
      AND (p_name_hint IS NULL OR pg_catalog.strpos(pg_catalog.lower(c.name),pg_catalog.lower(pg_catalog.btrim(p_name_hint)))>0);
    IF v_match_count=0 THEN
      RETURN jsonb_build_object('ok',true,'match_count',0,'customers','[]'::jsonb);
    ELSIF v_match_count>1 THEN
      RAISE EXCEPTION 'Customer code is ambiguous; provide a more specific name hint' USING ERRCODE='P0409';
    END IF;
  END IF;

  FOR v_customer IN
    SELECT c.id,c.name
    FROM public.customers c
    WHERE c.is_active IS TRUE AND c.deleted_at IS NULL
      AND COALESCE(c.status,'')<>'DELETED'
      AND (v_customer_id IS NULL OR c.id=v_customer_id)
    ORDER BY c.name,c.id
  LOOP
    v_scanned := v_scanned + 1;

    SELECT COALESCE(sum(p.amount_minor),0)::bigint
      INTO v_payment_total
    FROM public.payments p WHERE p.customer_id=v_customer.id;

    SELECT COALESCE(sum(pa.allocated_amount_minor),0)::bigint
      INTO v_allocated_total
    FROM public.payment_allocations pa
    JOIN public.payments p ON p.id=pa.payment_id
    WHERE p.customer_id=v_customer.id;

    v_unallocated := v_payment_total-v_allocated_total;

    SELECT COALESCE(sum(greatest(oi.final_charge_snapshot_minor-COALESCE(a.allocated_minor,0),0)),0)::bigint
      INTO v_due
    FROM public.orders o
    JOIN public.order_items oi ON oi.order_id=o.id
    LEFT JOIN LATERAL (
      SELECT sum(pa.allocated_amount_minor)::bigint AS allocated_minor
      FROM public.payment_allocations pa WHERE pa.order_item_id=oi.id
    ) a ON true
    WHERE o.customer_id=v_customer.id
      AND oi.deleted_at IS NULL
      AND oi.financial_status='RECOGNIZED'
      AND oi.operational_status<>'CANCELLED';

    v_balance := public.calculate_customer_authoritative_balance(v_customer.id);

    SELECT
      (SELECT count(*)::integer
       FROM (
         SELECT p.id
         FROM public.payments p
         LEFT JOIN public.payment_allocations pa ON pa.payment_id=p.id
         WHERE p.customer_id=v_customer.id
         GROUP BY p.id,p.amount_minor
         HAVING COALESCE(sum(pa.allocated_amount_minor),0)>p.amount_minor
       ) overpaid)
      +
      (SELECT count(*)::integer
       FROM public.payment_allocations pa
       JOIN public.payments p ON p.id=pa.payment_id
       LEFT JOIN public.order_items oi ON oi.id=pa.order_item_id
       LEFT JOIN public.orders io ON io.id=oi.order_id
       LEFT JOIN public.orders direct_order ON direct_order.id=pa.order_id
       WHERE p.customer_id=v_customer.id
         AND (
           COALESCE(direct_order.customer_id,io.customer_id) IS DISTINCT FROM p.customer_id
           OR (pa.order_id IS NOT NULL AND oi.id IS NOT NULL AND pa.order_id IS DISTINCT FROM oi.order_id)
           OR (oi.id IS NOT NULL AND (oi.financial_status IS DISTINCT FROM 'RECOGNIZED' OR oi.operational_status='CANCELLED'))
         ))
      +
      (SELECT count(*)::integer
       FROM (
         SELECT oi.id
         FROM public.order_items oi
         JOIN public.orders o ON o.id=oi.order_id
         LEFT JOIN public.payment_allocations pa ON pa.order_item_id=oi.id
         WHERE o.customer_id=v_customer.id AND oi.deleted_at IS NULL
         GROUP BY oi.id,oi.final_charge_snapshot_minor
         HAVING COALESCE(sum(pa.allocated_amount_minor),0)>oi.final_charge_snapshot_minor
       ) over_items)
      +
      (SELECT count(*)::integer
       FROM public.payment_allocations pa
       JOIN public.payments p ON p.id=pa.payment_id
       WHERE p.customer_id=v_customer.id
         AND pa.order_id IS NOT NULL
         AND pa.order_item_id IS NULL)
    INTO v_bad_allocations;

    SELECT count(*)::integer
      INTO v_status_mismatches
    FROM (
      SELECT oi.id,oi.payment_status,
        CASE
          WHEN COALESCE(sum(pa.allocated_amount_minor),0)>=oi.final_charge_snapshot_minor THEN 'PAID'
          WHEN COALESCE(sum(pa.allocated_amount_minor),0)>0 THEN 'PARTIALLY_PAID'
          ELSE 'UNPAID'
        END AS expected_status
      FROM public.orders o
      JOIN public.order_items oi ON oi.order_id=o.id
      LEFT JOIN public.payment_allocations pa ON pa.order_item_id=oi.id
      WHERE o.customer_id=v_customer.id
        AND oi.deleted_at IS NULL
        AND oi.financial_status='RECOGNIZED'
        AND oi.operational_status<>'CANCELLED'
        AND oi.final_charge_snapshot_minor>0
      GROUP BY oi.id,oi.payment_status,oi.final_charge_snapshot_minor
    ) status_check
    WHERE payment_status IS DISTINCT FROM expected_status;

    v_safe := v_unallocated>0 AND v_due>0
      AND v_balance=(v_unallocated-v_due)
      AND COALESCE(v_bad_allocations,0)=0;

    IF v_unallocated>0 OR v_status_mismatches>0 OR v_bad_allocations>0 THEN
      v_issues := v_issues+1;
      v_total_unallocated := v_total_unallocated+greatest(v_unallocated,0);
      v_status_count := v_status_count+v_status_mismatches;
      IF v_safe THEN
        v_safe_count := v_safe_count+1;
        v_total_repairable := v_total_repairable+least(v_unallocated,v_due);
      ELSIF COALESCE(v_bad_allocations,0)>0 OR (v_unallocated>0 AND v_due>0) THEN
        v_manual_count := v_manual_count+1;
      ELSIF v_unallocated>0 AND v_due=0 THEN
        v_credit_only_count := v_credit_only_count+1;
      END IF;

      -- Aggregate retained credit across every scanned customer, even when
      -- the detailed customer list has reached its output limit.
      v_retained_credit := CASE
        WHEN v_safe THEN greatest(v_unallocated-least(v_unallocated,v_due),0)
        WHEN v_bad_allocations=0 AND v_unallocated>0 AND v_due=0 THEN v_unallocated
        ELSE 0
      END;
      IF v_retained_credit>0 THEN
        v_total_retained_credit := v_total_retained_credit+v_retained_credit;
        v_retained_credit_customers := v_retained_credit_customers+1;
      END IF;

      IF jsonb_array_length(v_rows)<p_limit THEN
        v_payments := NULL;
        v_items := NULL;
        v_allocations := NULL;
        v_unallocated_payments := NULL;
        v_due_items := NULL;
        v_unallocated_payment_count := 0;
        v_due_item_count := 0;
        v_details_truncated := false;
        IF v_customer_id IS NOT NULL THEN
          SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'payment_id',p.id,
            'amount_minor',p.amount_minor,
            'allocated_minor',COALESCE(a.allocated_minor,0),
            'unallocated_minor',p.amount_minor-COALESCE(a.allocated_minor,0),
            'payment_method',p.payment_method,
            'reference',p.reference,
            'created_at',p.created_at
          ) ORDER BY p.created_at,p.id),'[]'::jsonb)
          INTO v_payments
          FROM public.payments p
          LEFT JOIN LATERAL (
            SELECT sum(pa.allocated_amount_minor)::bigint allocated_minor
            FROM public.payment_allocations pa WHERE pa.payment_id=p.id
          ) a ON true
          WHERE p.customer_id=v_customer.id;

          SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'item_id',oi.id,
            'order_id',o.id,
            'order_number',o.display_number,
            'item_name',oi.device_name_snapshot,
            'charge_minor',oi.final_charge_snapshot_minor,
            'allocated_minor',COALESCE(a.allocated_minor,0),
            'due_minor',greatest(oi.final_charge_snapshot_minor-COALESCE(a.allocated_minor,0),0),
            'payment_status',oi.payment_status,
            'financial_status',oi.financial_status,
            'operational_status',oi.operational_status,
            'created_at',oi.created_at,
            'recognized_at',oi.financially_recognized_at
          ) ORDER BY o.created_at,oi.item_sequence,oi.created_at),'[]'::jsonb)
          INTO v_items
          FROM public.orders o
          JOIN public.order_items oi ON oi.order_id=o.id
          LEFT JOIN LATERAL (
            SELECT sum(pa.allocated_amount_minor)::bigint allocated_minor
            FROM public.payment_allocations pa WHERE pa.order_item_id=oi.id
          ) a ON true
          WHERE o.customer_id=v_customer.id AND oi.deleted_at IS NULL;

          SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'payment_id',pa.payment_id,
            'order_id',COALESCE(pa.order_id,oi.order_id),
            'order_number',o.display_number,
            'order_item_id',pa.order_item_id,
            'item_name',oi.device_name_snapshot,
            'allocated_amount_minor',pa.allocated_amount_minor,
            'allocated_at',pa.created_at
          ) ORDER BY pa.created_at,pa.id),'[]'::jsonb)
          INTO v_allocations
          FROM public.payment_allocations pa
          JOIN public.payments p ON p.id=pa.payment_id
          LEFT JOIN public.order_items oi ON oi.id=pa.order_item_id
          LEFT JOIN public.orders o ON o.id=COALESCE(pa.order_id,oi.order_id)
          WHERE p.customer_id=v_customer.id;

        ELSE
          -- A global scan deliberately returns only actionable detail rows:
          -- unallocated payments and recognized due items. It never pretends
          -- that a summary-only scan contains every historical transaction.
          SELECT count(*)::integer INTO v_unallocated_payment_count
          FROM public.payments p
          LEFT JOIN LATERAL (
            SELECT sum(pa.allocated_amount_minor)::bigint allocated_minor
            FROM public.payment_allocations pa WHERE pa.payment_id=p.id
          ) a ON true
          WHERE p.customer_id=v_customer.id
            AND p.amount_minor>COALESCE(a.allocated_minor,0);

          SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'payment_id',x.payment_id,
            'amount_minor',x.amount_minor,
            'allocated_minor',x.allocated_minor,
            'unallocated_minor',x.unallocated_minor,
            'payment_method',x.payment_method,
            'reference',x.reference,
            'created_at',x.created_at
          ) ORDER BY x.created_at,x.payment_id),'[]'::jsonb)
          INTO v_unallocated_payments
          FROM (
            SELECT p.id AS payment_id,p.amount_minor,COALESCE(a.allocated_minor,0) AS allocated_minor,
              (p.amount_minor-COALESCE(a.allocated_minor,0))::bigint AS unallocated_minor,
              p.payment_method,p.reference,p.created_at
            FROM public.payments p
            LEFT JOIN LATERAL (
              SELECT sum(pa.allocated_amount_minor)::bigint allocated_minor
              FROM public.payment_allocations pa WHERE pa.payment_id=p.id
            ) a ON true
            WHERE p.customer_id=v_customer.id
              AND p.amount_minor>COALESCE(a.allocated_minor,0)
            ORDER BY p.created_at,p.id
            LIMIT 100
          ) x;

          SELECT count(*)::integer INTO v_due_item_count
          FROM public.orders o
          JOIN public.order_items oi ON oi.order_id=o.id
          LEFT JOIN LATERAL (
            SELECT sum(pa.allocated_amount_minor)::bigint allocated_minor
            FROM public.payment_allocations pa WHERE pa.order_item_id=oi.id
          ) a ON true
          WHERE o.customer_id=v_customer.id
            AND oi.deleted_at IS NULL
            AND oi.financial_status='RECOGNIZED'
            AND oi.operational_status<>'CANCELLED'
            AND oi.final_charge_snapshot_minor>COALESCE(a.allocated_minor,0);

          SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'item_id',x.item_id,
            'order_id',x.order_id,
            'order_number',x.order_number,
            'item_name',x.item_name,
            'charge_minor',x.charge_minor,
            'allocated_minor',x.allocated_minor,
            'due_minor',x.due_minor,
            'payment_status',x.payment_status,
            'financial_status',x.financial_status,
            'operational_status',x.operational_status,
            'created_at',x.created_at,
            'recognized_at',x.recognized_at
          ) ORDER BY x.created_at,x.item_sequence,x.item_id),'[]'::jsonb)
          INTO v_due_items
          FROM (
            SELECT oi.id AS item_id,o.id AS order_id,o.display_number AS order_number,
              oi.device_name_snapshot AS item_name,oi.final_charge_snapshot_minor AS charge_minor,
              COALESCE(a.allocated_minor,0) AS allocated_minor,
              greatest(oi.final_charge_snapshot_minor-COALESCE(a.allocated_minor,0),0)::bigint AS due_minor,
              oi.payment_status,oi.financial_status,oi.operational_status,
              oi.created_at,oi.financially_recognized_at AS recognized_at,oi.item_sequence
            FROM public.orders o
            JOIN public.order_items oi ON oi.order_id=o.id
            LEFT JOIN LATERAL (
              SELECT sum(pa.allocated_amount_minor)::bigint allocated_minor
              FROM public.payment_allocations pa WHERE pa.order_item_id=oi.id
            ) a ON true
            WHERE o.customer_id=v_customer.id
              AND oi.deleted_at IS NULL
              AND oi.financial_status='RECOGNIZED'
              AND oi.operational_status<>'CANCELLED'
              AND oi.final_charge_snapshot_minor>COALESCE(a.allocated_minor,0)
            ORDER BY o.created_at,oi.item_sequence,oi.created_at,oi.id
            LIMIT 100
          ) x;

          v_details_truncated := v_unallocated_payment_count>100 OR v_due_item_count>100;
        END IF;
        v_rows := v_rows || jsonb_build_array(jsonb_build_object(
          'customer_name',pg_catalog.left(v_customer.name,80),
          'customer_code',pg_catalog.upper(pg_catalog.left(pg_catalog.replace(v_customer.id::text,'-',''),4)),
          'balance_minor',v_balance,
          'payments_total_minor',v_payment_total,
          'allocated_total_minor',v_allocated_total,
          'unallocated_minor',v_unallocated,
          'outstanding_items_minor',v_due,
          'safe_repair_minor',CASE WHEN v_safe THEN least(v_unallocated,v_due) ELSE 0 END,
          'retained_credit_minor',v_retained_credit,
          'details_available',true,
          'details_scope',CASE WHEN v_customer_id IS NULL THEN 'UNALLOCATED_PAYMENTS_AND_DUE_ITEMS' ELSE 'FULL_CUSTOMER_HISTORY' END,
          'details_truncated',v_details_truncated,
          'unallocated_payments',v_unallocated_payments,
          'due_items',v_due_items,
          'allocation_integrity_errors',COALESCE(v_bad_allocations,0),
          'payment_status_mismatches',v_status_mismatches,
          'classification',CASE
            WHEN v_safe THEN 'AUTO_REPAIRABLE'
            WHEN COALESCE(v_bad_allocations,0)>0 OR (v_unallocated>0 AND v_due>0) THEN 'NEEDS_MANUAL_REVIEW'
            WHEN v_unallocated>0 AND v_due=0 THEN 'CREDIT_REMAINDER'
            ELSE 'STATUS_REVIEW'
          END,
          'payments',v_payments,
          'items',v_items,
          'allocations',v_allocations
        ));
      END IF;
    END IF;

    -- A customer-scoped audit must show the complete payment/order picture
    -- even when the account has no current allocation findings.
    IF v_customer_id IS NOT NULL
       AND v_unallocated=0
       AND v_status_mismatches=0
       AND COALESCE(v_bad_allocations,0)=0
       AND jsonb_array_length(v_rows)<p_limit THEN
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'payment_id',p.id,
        'amount_minor',p.amount_minor,
        'allocated_minor',COALESCE(a.allocated_minor,0),
        'unallocated_minor',p.amount_minor-COALESCE(a.allocated_minor,0),
        'payment_method',p.payment_method,
        'reference',p.reference,
        'created_at',p.created_at
      ) ORDER BY p.created_at,p.id),'[]'::jsonb)
      INTO v_payments
      FROM public.payments p
      LEFT JOIN LATERAL (
        SELECT sum(pa.allocated_amount_minor)::bigint allocated_minor
        FROM public.payment_allocations pa WHERE pa.payment_id=p.id
      ) a ON true
      WHERE p.customer_id=v_customer.id;

      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'item_id',oi.id,
        'order_id',o.id,
        'order_number',o.display_number,
        'item_name',oi.device_name_snapshot,
            'charge_minor',oi.final_charge_snapshot_minor,
        'allocated_minor',COALESCE(a.allocated_minor,0),
        'due_minor',greatest(oi.final_charge_snapshot_minor-COALESCE(a.allocated_minor,0),0),
        'payment_status',oi.payment_status,
        'financial_status',oi.financial_status,
        'operational_status',oi.operational_status,
        'created_at',oi.created_at,
        'recognized_at',oi.financially_recognized_at
      ) ORDER BY o.created_at,oi.item_sequence,oi.created_at),'[]'::jsonb)
      INTO v_items
      FROM public.orders o
      JOIN public.order_items oi ON oi.order_id=o.id
      LEFT JOIN LATERAL (
        SELECT sum(pa.allocated_amount_minor)::bigint allocated_minor
        FROM public.payment_allocations pa WHERE pa.order_item_id=oi.id
      ) a ON true
      WHERE o.customer_id=v_customer.id AND oi.deleted_at IS NULL;

      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'payment_id',pa.payment_id,
        'order_id',COALESCE(pa.order_id,oi.order_id),
        'order_number',o.display_number,
        'order_item_id',pa.order_item_id,
        'item_name',oi.device_name_snapshot,
        'allocated_amount_minor',pa.allocated_amount_minor,
        'allocated_at',pa.created_at
      ) ORDER BY pa.created_at,pa.id),'[]'::jsonb)
      INTO v_allocations
      FROM public.payment_allocations pa
      JOIN public.payments p ON p.id=pa.payment_id
      LEFT JOIN public.order_items oi ON oi.id=pa.order_item_id
      LEFT JOIN public.orders o ON o.id=COALESCE(pa.order_id,oi.order_id)
      WHERE p.customer_id=v_customer.id;

      v_rows := v_rows || jsonb_build_array(jsonb_build_object(
        'customer_name',pg_catalog.left(v_customer.name,80),
        'customer_code',pg_catalog.upper(pg_catalog.left(pg_catalog.replace(v_customer.id::text,'-',''),4)),
        'balance_minor',v_balance,
        'payments_total_minor',v_payment_total,
        'allocated_total_minor',v_allocated_total,
        'unallocated_minor',v_unallocated,
        'outstanding_items_minor',v_due,
        'safe_repair_minor',0,
        'retained_credit_minor',0,
        'details_available',true,
        'details_scope','FULL_CUSTOMER_HISTORY',
        'details_truncated',false,
        'unallocated_payments',NULL,
        'due_items',NULL,
        'allocation_integrity_errors',0,
        'payment_status_mismatches',0,
        'classification','NO_ISSUE',
        'payments',v_payments,
        'items',v_items,
        'allocations',v_allocations
      ));
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok',true,
    'customer_filter',CASE WHEN v_customer_id IS NULL THEN 'ALL_ACTIVE' ELSE 'ONE_CUSTOMER' END,
    'customers_scanned',v_scanned,
    'customers_with_findings',v_issues,
    'safe_repair_customers',v_safe_count,
    'manual_review_customers',v_manual_count,
    'credit_remainder_customers',v_credit_only_count,
    'payment_status_mismatches',v_status_count,
    'unallocated_payments_minor',v_total_unallocated,
    'safely_repairable_minor',v_total_repairable,
    'retained_credit_minor',v_total_retained_credit,
    'retained_credit_customers',v_retained_credit_customers,
    'findings_truncated',v_issues>jsonb_array_length(v_rows),
    'customers',v_rows,
    'currency','ILS'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_repair_payment_allocations(
  p_request_id uuid,
  p_customer_code text DEFAULT NULL,
  p_name_hint text DEFAULT NULL,
  p_bin text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_session_id uuid;
  v_admin_id uuid;
  v_customer_id uuid;
  v_match_count integer;
  v_customer record;
  v_existing_session_id uuid;
  v_existing_action text;
  v_existing_payload jsonb;
  v_saved_result jsonb;
  v_request_payload jsonb;
  v_payment_total bigint;
  v_allocated_total bigint;
  v_unallocated bigint;
  v_due bigint;
  v_balance_before bigint;
  v_balance_after bigint;
  v_bad_allocations integer;
  v_allocation_count integer;
  v_allocation_amount bigint;
  v_status_fixed integer;
  v_new_version integer;
  v_alloc record;
  v_item record;
  v_results jsonb := '[]'::jsonb;
  v_scanned integer := 0;
  v_repaired_customers integer := 0;
  v_manual_customers integer := 0;
  v_credit_customers integer := 0;
  v_total_allocations integer := 0;
  v_total_allocated bigint := 0;
  v_total_status_fixed integer := 0;
  v_reported_customers integer := 0;
  v_result jsonb;
  v_allocation_details jsonb;
  v_total_retained_credit bigint := 0;
  v_retained_credit bigint := 0;
  v_outstanding_after bigint := 0;
  v_order_number integer;
  v_item_name text;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public.assert_my_account_session_active();
  PERFORM public._cp_assert_active_admin_permission('customers:view');
  PERFORM public._cp_assert_active_admin_permission('customers:financial-view');
  PERFORM public._cp_assert_active_admin_permission('orders:view');
  PERFORM public._cp_assert_active_admin_permission('finance:correction');
  SELECT a.id INTO v_admin_id
  FROM public.admins a
  WHERE a.auth_user_id=auth.uid() AND a.is_active IS TRUE
  LIMIT 1;
  IF v_admin_id IS NULL THEN
    RAISE EXCEPTION 'Active administrator profile not found' USING ERRCODE='42501';
  END IF;

  IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'session_id','')='' OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'Authenticated session and stable request id required' USING ERRCODE='28000';
  END IF;
  v_session_id := (auth.jwt()->>'session_id')::uuid;

  IF (p_customer_code IS NULL AND p_name_hint IS NOT NULL)
     OR (p_customer_code IS NOT NULL AND pg_catalog.btrim(p_customer_code) !~* '^[A-F0-9]{4}$')
     OR (p_name_hint IS NOT NULL AND (pg_catalog.char_length(pg_catalog.btrim(p_name_hint))<2
          OR pg_catalog.char_length(p_name_hint)>64 OR p_name_hint ~ '[[:cntrl:]]')) THEN
    RAISE EXCEPTION 'Invalid payment allocation repair input' USING ERRCODE='22023';
  END IF;

  v_request_payload := jsonb_build_object(
    'customer_code',CASE WHEN p_customer_code IS NULL THEN NULL ELSE pg_catalog.upper(pg_catalog.btrim(p_customer_code)) END,
    'name_hint',NULLIF(pg_catalog.btrim(COALESCE(p_name_hint,'')),'')
  );
  INSERT INTO public.sarah_ai_action_idempotency(
    auth_user_id,auth_session_id,request_id,action_name,request_payload
  )
  VALUES(auth.uid(),v_session_id,p_request_id,'repair_payment_allocations',v_request_payload)
  ON CONFLICT(auth_user_id,request_id) DO NOTHING;

  SELECT auth_session_id,action_name,request_payload,result
    INTO v_existing_session_id,v_existing_action,v_existing_payload,v_saved_result
  FROM public.sarah_ai_action_idempotency
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id
  FOR UPDATE;

  IF v_existing_session_id IS DISTINCT FROM v_session_id
     OR v_existing_action IS DISTINCT FROM 'repair_payment_allocations'
     OR v_existing_payload IS DISTINCT FROM v_request_payload THEN
    RAISE EXCEPTION 'Request id belongs to another session, action, or input' USING ERRCODE='P0409';
  END IF;
  IF v_saved_result IS NOT NULL THEN
    RETURN v_saved_result || jsonb_build_object('idempotent_replay',true);
  END IF;

  IF p_customer_code IS NOT NULL THEN
    SELECT count(*)::integer,(array_agg(c.id ORDER BY c.name,c.id))[1]
      INTO v_match_count,v_customer_id
    FROM public.customers c
    JOIN public.sarah_ai_customer_lookup_proofs proof
      ON proof.customer_id=c.id AND proof.auth_user_id=auth.uid()
     AND proof.auth_session_id=v_session_id
     AND proof.customer_code=pg_catalog.upper(pg_catalog.btrim(p_customer_code))
     AND proof.expires_at>now()
    WHERE c.is_active IS TRUE AND c.deleted_at IS NULL
      AND COALESCE(c.status,'')<>'DELETED'
      AND pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text,'-',''),4))
          =pg_catalog.upper(pg_catalog.btrim(p_customer_code))
      AND (p_name_hint IS NULL OR pg_catalog.strpos(pg_catalog.lower(c.name),pg_catalog.lower(pg_catalog.btrim(p_name_hint)))>0);
    IF v_match_count=0 THEN
      RAISE EXCEPTION 'Customer lookup proof expired or customer not found' USING ERRCODE='P0002';
    ELSIF v_match_count>1 THEN
      RAISE EXCEPTION 'Customer code is ambiguous; provide a more specific name hint' USING ERRCODE='P0409';
    END IF;
  END IF;

  IF p_bin IS NULL OR pg_catalog.btrim(p_bin)='' THEN
    RETURN jsonb_build_object('requires_bin',true,'status','AWAITING_BIN');
  END IF;
  IF public.verify_admin_bin(p_bin) IS NOT TRUE THEN
    RAISE EXCEPTION 'Invalid BIN: Security verification failed' USING ERRCODE='P0003';
  END IF;

  FOR v_customer IN
    SELECT c.id,c.name
    FROM public.customers c
    WHERE c.is_active IS TRUE AND c.deleted_at IS NULL
      AND COALESCE(c.status,'')<>'DELETED'
      AND (v_customer_id IS NULL OR c.id=v_customer_id)
    ORDER BY c.name,c.id
  LOOP
    v_scanned := v_scanned+1;
    PERFORM 1 FROM public.customers c WHERE c.id=v_customer.id FOR UPDATE;
    PERFORM 1 FROM public.payments p WHERE p.customer_id=v_customer.id ORDER BY p.created_at,p.id FOR UPDATE;
    -- Lock parent orders as well as items so a concurrent add-item operation
    -- cannot insert a new item into an order while this FIFO snapshot is repaired.
    PERFORM 1 FROM public.orders o
    WHERE o.customer_id=v_customer.id
    ORDER BY o.created_at,o.id
    FOR UPDATE;
    PERFORM 1
    FROM public.order_items oi JOIN public.orders o ON o.id=oi.order_id
    WHERE o.customer_id=v_customer.id AND oi.deleted_at IS NULL
    ORDER BY o.created_at,oi.item_sequence,oi.created_at
    FOR UPDATE OF oi;

    SELECT COALESCE(sum(p.amount_minor),0)::bigint INTO v_payment_total
    FROM public.payments p WHERE p.customer_id=v_customer.id;
    SELECT COALESCE(sum(pa.allocated_amount_minor),0)::bigint INTO v_allocated_total
    FROM public.payment_allocations pa JOIN public.payments p ON p.id=pa.payment_id
    WHERE p.customer_id=v_customer.id;
    v_unallocated := v_payment_total-v_allocated_total;

    SELECT COALESCE(sum(greatest(oi.final_charge_snapshot_minor-COALESCE(a.allocated_minor,0),0)),0)::bigint
      INTO v_due
    FROM public.orders o
    JOIN public.order_items oi ON oi.order_id=o.id
    LEFT JOIN LATERAL (
      SELECT sum(pa.allocated_amount_minor)::bigint allocated_minor
      FROM public.payment_allocations pa WHERE pa.order_item_id=oi.id
    ) a ON true
    WHERE o.customer_id=v_customer.id AND oi.deleted_at IS NULL
      AND oi.financial_status='RECOGNIZED' AND oi.operational_status<>'CANCELLED';

    v_balance_before := public.calculate_customer_authoritative_balance(v_customer.id);

    SELECT
      (SELECT count(*)::integer
       FROM (
         SELECT p.id FROM public.payments p
         LEFT JOIN public.payment_allocations pa ON pa.payment_id=p.id
         WHERE p.customer_id=v_customer.id
         GROUP BY p.id,p.amount_minor
         HAVING COALESCE(sum(pa.allocated_amount_minor),0)>p.amount_minor
       ) overpaid)
      +
      (SELECT count(*)::integer
       FROM public.payment_allocations pa
       JOIN public.payments p ON p.id=pa.payment_id
       LEFT JOIN public.order_items oi ON oi.id=pa.order_item_id
       LEFT JOIN public.orders io ON io.id=oi.order_id
       LEFT JOIN public.orders direct_order ON direct_order.id=pa.order_id
       WHERE p.customer_id=v_customer.id
         AND (
           COALESCE(direct_order.customer_id,io.customer_id) IS DISTINCT FROM p.customer_id
           OR (pa.order_id IS NOT NULL AND oi.id IS NOT NULL AND pa.order_id IS DISTINCT FROM oi.order_id)
           OR (oi.id IS NOT NULL AND (oi.financial_status IS DISTINCT FROM 'RECOGNIZED' OR oi.operational_status='CANCELLED'))
         ))
      +
      (SELECT count(*)::integer
       FROM (
         SELECT oi.id FROM public.order_items oi
         JOIN public.orders o ON o.id=oi.order_id
         LEFT JOIN public.payment_allocations pa ON pa.order_item_id=oi.id
         WHERE o.customer_id=v_customer.id AND oi.deleted_at IS NULL
         GROUP BY oi.id,oi.final_charge_snapshot_minor
         HAVING COALESCE(sum(pa.allocated_amount_minor),0)>oi.final_charge_snapshot_minor
       ) over_items)
    INTO v_bad_allocations;

    v_allocation_count := 0;
    v_allocation_amount := 0;
    v_status_fixed := 0;
    v_allocation_details := '[]'::jsonb;
    v_retained_credit := 0;
    v_outstanding_after := v_due;

    IF v_bad_allocations=0 AND v_unallocated>0 AND v_due>0
       AND v_balance_before=(v_unallocated-v_due) THEN
      FOR v_alloc IN
        WITH payment_balances AS (
          SELECT p.id AS payment_id,p.created_at,
            (p.amount_minor-COALESCE(sum(pa.allocated_amount_minor),0))::bigint AS remaining
          FROM public.payments p
          LEFT JOIN public.payment_allocations pa ON pa.payment_id=p.id
          WHERE p.customer_id=v_customer.id
          GROUP BY p.id,p.amount_minor,p.created_at
          HAVING p.amount_minor>COALESCE(sum(pa.allocated_amount_minor),0)
        ),
        payment_ranges AS (
          SELECT payment_id,remaining,
            COALESCE(sum(remaining) OVER (ORDER BY created_at,payment_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)::bigint AS range_start,
            sum(remaining) OVER (ORDER BY created_at,payment_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)::bigint AS range_end
          FROM payment_balances
        ),
        item_balances AS (
          SELECT oi.id AS item_id,oi.order_id,oi.created_at,oi.item_sequence,
            (oi.final_charge_snapshot_minor-COALESCE(sum(pa.allocated_amount_minor),0))::bigint AS remaining
          FROM public.order_items oi
          JOIN public.orders o ON o.id=oi.order_id
          LEFT JOIN public.payment_allocations pa ON pa.order_item_id=oi.id
          WHERE o.customer_id=v_customer.id AND oi.deleted_at IS NULL
            AND oi.financial_status='RECOGNIZED' AND oi.operational_status<>'CANCELLED'
          GROUP BY oi.id,oi.order_id,oi.created_at,oi.item_sequence,oi.final_charge_snapshot_minor
          HAVING oi.final_charge_snapshot_minor>COALESCE(sum(pa.allocated_amount_minor),0)
        ),
        item_ranges AS (
          SELECT item_id,order_id,remaining,
            COALESCE(sum(remaining) OVER (ORDER BY created_at,item_sequence,item_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)::bigint AS range_start,
            sum(remaining) OVER (ORDER BY created_at,item_sequence,item_id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)::bigint AS range_end
          FROM item_balances
        ),
        planned AS (
          SELECT p.payment_id,i.item_id,i.order_id,
            (LEAST(p.range_end,i.range_end)-GREATEST(p.range_start,i.range_start))::bigint AS amount_minor
          FROM payment_ranges p
          JOIN item_ranges i ON p.range_start<i.range_end AND i.range_start<p.range_end
        )
        INSERT INTO public.payment_allocations(
          id,payment_id,order_item_id,order_id,allocated_amount_minor,created_at
        )
        SELECT gen_random_uuid(),payment_id,item_id,order_id,amount_minor,now()
        FROM planned WHERE amount_minor>0
        RETURNING id,payment_id,order_item_id,order_id,allocated_amount_minor
      LOOP
        v_allocation_count := v_allocation_count+1;
        v_allocation_amount := v_allocation_amount+v_alloc.allocated_amount_minor;
        SELECT o.display_number,oi.device_name_snapshot
          INTO v_order_number,v_item_name
        FROM public.orders o
        JOIN public.order_items oi ON oi.id=v_alloc.order_item_id
        WHERE o.id=v_alloc.order_id;
        v_allocation_details := v_allocation_details || jsonb_build_array(jsonb_build_object(
          'payment_id',v_alloc.payment_id,
          'order_id',v_alloc.order_id,
          'order_number',v_order_number,
          'order_item_id',v_alloc.order_item_id,
          'item_name',v_item_name,
          'allocated_amount_minor',v_alloc.allocated_amount_minor
        ));
        PERFORM public.record_canonical_change(
          'payment_allocations',v_alloc.id,'INSERT',
          jsonb_build_object(
            'id',v_alloc.id,'payment_id',v_alloc.payment_id,
            'order_item_id',v_alloc.order_item_id,'order_id',v_alloc.order_id,
            'allocated_amount_minor',v_alloc.allocated_amount_minor
          ),1
        );
      END LOOP;
      IF v_allocation_amount<>least(v_unallocated,v_due) THEN
        RAISE EXCEPTION 'Planned payment allocation amount did not match the verified remainder' USING ERRCODE='P0001';
      END IF;
    ELSIF v_bad_allocations>0 OR (v_unallocated>0 AND v_due>0) THEN
      v_manual_customers := v_manual_customers+1;
    END IF;

    v_retained_credit := CASE
      WHEN v_allocation_amount>0 THEN greatest(v_unallocated-v_allocation_amount,0)
      WHEN v_bad_allocations=0 AND v_unallocated>0 AND v_due=0 THEN v_unallocated
      ELSE 0
    END;
    v_outstanding_after := greatest(v_due-v_allocation_amount,0);
    IF v_retained_credit>0 THEN
      v_credit_customers := v_credit_customers+1;
      v_total_retained_credit := v_total_retained_credit+v_retained_credit;
    END IF;

    IF v_bad_allocations=0 THEN
      FOR v_item IN
        SELECT oi.id,oi.payment_status,
          CASE
            WHEN COALESCE(a.allocated_minor,0)>=oi.final_charge_snapshot_minor THEN 'PAID'
            WHEN COALESCE(a.allocated_minor,0)>0 THEN 'PARTIALLY_PAID'
            ELSE 'UNPAID'
          END AS expected_status
        FROM public.orders o
        JOIN public.order_items oi ON oi.order_id=o.id
        LEFT JOIN LATERAL (
          SELECT sum(pa.allocated_amount_minor)::bigint allocated_minor
          FROM public.payment_allocations pa WHERE pa.order_item_id=oi.id
        ) a ON true
        WHERE o.customer_id=v_customer.id AND oi.deleted_at IS NULL
          AND oi.financial_status='RECOGNIZED'
          AND oi.operational_status<>'CANCELLED'
          AND oi.final_charge_snapshot_minor>0
          AND oi.payment_status IS DISTINCT FROM CASE
            WHEN COALESCE(a.allocated_minor,0)>=oi.final_charge_snapshot_minor THEN 'PAID'
            WHEN COALESCE(a.allocated_minor,0)>0 THEN 'PARTIALLY_PAID'
            ELSE 'UNPAID'
          END
        ORDER BY o.created_at,oi.item_sequence,oi.created_at
      LOOP
        UPDATE public.order_items
        SET payment_status=v_item.expected_status,
            updated_at=now(),
            version=version+1
        WHERE id=v_item.id
        RETURNING version INTO v_new_version;
        v_status_fixed := v_status_fixed+1;
        PERFORM public.record_canonical_change(
          'order_items',v_item.id,'UPDATE',
          jsonb_build_object('id',v_item.id,'payment_status',v_item.expected_status),
          v_new_version
        );
      END LOOP;
    END IF;

    v_balance_after := public.calculate_customer_authoritative_balance(v_customer.id);
    IF v_balance_after IS DISTINCT FROM v_balance_before THEN
      RAISE EXCEPTION 'Financial reconciliation changed the authoritative customer balance' USING ERRCODE='P0001';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM public.payments p
      LEFT JOIN public.payment_allocations pa ON pa.payment_id=p.id
      WHERE p.customer_id=v_customer.id
      GROUP BY p.id,p.amount_minor
      HAVING COALESCE(sum(pa.allocated_amount_minor),0)>p.amount_minor
    ) THEN
      RAISE EXCEPTION 'Payment allocation exceeded the original payment amount' USING ERRCODE='P0001';
    END IF;

    IF v_bad_allocations=0 AND EXISTS (
      SELECT 1
      FROM public.orders o
      JOIN public.order_items oi ON oi.order_id=o.id
      LEFT JOIN public.payment_allocations pa ON pa.order_item_id=oi.id
      WHERE o.customer_id=v_customer.id
        AND oi.deleted_at IS NULL
        AND oi.financial_status='RECOGNIZED'
        AND oi.operational_status<>'CANCELLED'
        AND oi.final_charge_snapshot_minor>0
      GROUP BY oi.id,oi.payment_status,oi.final_charge_snapshot_minor
      HAVING oi.payment_status IS DISTINCT FROM CASE
        WHEN COALESCE(sum(pa.allocated_amount_minor),0)>=oi.final_charge_snapshot_minor THEN 'PAID'
        WHEN COALESCE(sum(pa.allocated_amount_minor),0)>0 THEN 'PARTIALLY_PAID'
        ELSE 'UNPAID'
      END
    ) THEN
      RAISE EXCEPTION 'Payment status did not reconcile with verified allocation rows' USING ERRCODE='P0001';
    END IF;

    IF v_allocation_amount>0 OR v_status_fixed>0 THEN
      v_repaired_customers := v_repaired_customers+1;
    END IF;
    v_total_allocations := v_total_allocations+v_allocation_count;
    v_total_allocated := v_total_allocated+v_allocation_amount;
    v_total_status_fixed := v_total_status_fixed+v_status_fixed;

    IF v_allocation_amount>0 OR v_status_fixed>0 OR v_bad_allocations>0 OR v_unallocated>0 THEN
      v_reported_customers := v_reported_customers+1;
      IF jsonb_array_length(v_results)<200 THEN
        v_results := v_results || jsonb_build_array(jsonb_build_object(
        'customer_name',pg_catalog.left(v_customer.name,80),
        'customer_code',pg_catalog.upper(pg_catalog.left(pg_catalog.replace(v_customer.id::text,'-',''),4)),
        'balance_before_minor',v_balance_before,
        'balance_after_minor',v_balance_after,
        'unallocated_before_minor',v_unallocated,
        'outstanding_before_minor',v_due,
        'allocated_minor',v_allocation_amount,
        'allocations_created',v_allocation_count,
        'allocation_details',v_allocation_details,
        'retained_credit_after_minor',v_retained_credit,
        'outstanding_after_minor',v_outstanding_after,
        'payment_statuses_corrected',v_status_fixed,
        'manual_review_reason',CASE
          WHEN v_bad_allocations>0 THEN 'ALLOCATION_INTEGRITY_ERROR'
          WHEN v_unallocated>0 AND v_due>0 AND v_balance_before<>(v_unallocated-v_due) THEN 'LEDGER_RECONCILIATION_MISMATCH'
          ELSE NULL
        END,
        'classification',CASE
          WHEN v_bad_allocations>0 THEN 'MANUAL_REVIEW'
          WHEN v_unallocated>0 AND v_due>0 AND v_balance_before<>(v_unallocated-v_due) THEN 'MANUAL_REVIEW'
          WHEN v_allocation_amount>0 AND v_retained_credit>0 THEN 'REPAIRED_WITH_CREDIT_REMAINDER'
          WHEN v_allocation_amount>0 THEN 'REPAIRED'
          WHEN v_status_fixed>0 THEN 'STATUS_CORRECTED'
          WHEN v_bad_allocations=0 AND v_unallocated>0 AND v_due=0 THEN 'CREDIT_RETAINED'
          ELSE 'NO_CHANGE'
        END
        ));
      END IF;
    END IF;
  END LOOP;

  v_result := jsonb_build_object(
    'ok',true,
    'customers_scanned',v_scanned,
    'customers_repaired',v_repaired_customers,
    'manual_review_customers',v_manual_customers,
    'credit_remainder_customers',v_credit_customers,
    'allocations_created',v_total_allocations,
    'allocated_minor',v_total_allocated,
    'retained_credit_minor',v_total_retained_credit,
    'payment_statuses_corrected',v_total_status_fixed,
    'customers_with_findings',v_reported_customers,
    'customers_returned',jsonb_array_length(v_results),
    'customers_truncated',v_reported_customers>jsonb_array_length(v_results),
    'customers',v_results,
    'ledger_unchanged',true,
    'currency','ILS'
  );

  INSERT INTO public.sarah_ai_financial_reconciliation_runs(
    request_id,auth_user_id,auth_session_id,actor_admin_id,customer_id,result
  )
  VALUES(p_request_id,auth.uid(),v_session_id,v_admin_id,v_customer_id,v_result);

  UPDATE public.sarah_ai_action_idempotency
  SET result=v_result
  WHERE auth_user_id=auth.uid() AND request_id=p_request_id;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_audit_payment_allocations(text,text,integer) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_audit_payment_allocations(text,text,integer) TO authenticated;
REVOKE ALL ON FUNCTION public.sarah_ai_repair_payment_allocations(uuid,text,text,text) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_repair_payment_allocations(uuid,text,text,text) TO authenticated;

COMMIT;
