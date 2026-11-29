-- Deep operational order cleanup: preserve evidence and accounting history,
-- reverse recognized charges, keep payments, and physically remove operational rows.

CREATE TABLE IF NOT EXISTS public.order_cleanup_operations (
  id uuid PRIMARY KEY,
  business_date date NOT NULL,
  actor_admin_id uuid NOT NULL REFERENCES public.admins(id),
  auth_user_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  preview_hash text NOT NULL,
  selected_order_ids uuid[] NOT NULL,
  selected_item_ids uuid[] NOT NULL,
  preview_snapshot jsonb NOT NULL,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.order_cleanup_archive (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES public.order_cleanup_operations(id) ON DELETE RESTRICT,
  entity_type text NOT NULL CHECK (entity_type IN ('orders','order_items')),
  original_entity_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  original_payload jsonb NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(operation_id, entity_type, original_entity_id)
);

CREATE TABLE IF NOT EXISTS public.order_cleanup_goal_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES public.order_cleanup_operations(id) ON DELETE RESTRICT,
  goal_id uuid NOT NULL REFERENCES public.goals(id) ON DELETE RESTRICT,
  original_bonus_ledger_id uuid NOT NULL REFERENCES public.financial_ledger(id) ON DELETE RESTRICT,
  reversal_ledger_id uuid NOT NULL REFERENCES public.financial_ledger(id) ON DELETE RESTRICT,
  removed_progress integer NOT NULL CHECK (removed_progress > 0),
  remaining_progress integer NOT NULL CHECK (remaining_progress >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(goal_id, original_bonus_ledger_id)
);

-- Keep immutable financial rows as historical evidence after the operational
-- order/item rows are physically removed. The original UUIDs remain in ledger
-- rows and in the cleanup archive; they are intentionally no longer FK targets.
ALTER TABLE public.financial_ledger
  DROP CONSTRAINT IF EXISTS financial_ledger_order_id_fkey;
ALTER TABLE public.financial_ledger
  DROP CONSTRAINT IF EXISTS financial_ledger_order_item_id_fkey;

-- Keep QR payment submission and delivery notification references as historical
-- evidence, even though their referenced operational rows are removed.
ALTER TABLE public.qr_payment_submissions
  DROP CONSTRAINT IF EXISTS qr_payment_submissions_order_id_fkey;
ALTER TABLE public.customer_delivery_push_logs
  DROP CONSTRAINT IF EXISTS customer_delivery_push_logs_order_item_id_fkey;

DO $cleanup_sync_contract$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid='public.orders'::regclass
      AND tgname='trg_change_capture' AND NOT tgisinternal AND tgenabled <> 'D'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid='public.order_items'::regclass
      AND tgname='trg_change_capture' AND NOT tgisinternal AND tgenabled <> 'D'
  ) THEN
    RAISE EXCEPTION 'Canonical DELETE change-capture triggers are required before deep cleanup can be enabled';
  END IF;
END;
$cleanup_sync_contract$;

ALTER TABLE public.goals
  ADD COLUMN IF NOT EXISTS administratively_adjusted_at timestamptz,
  ADD COLUMN IF NOT EXISTS administratively_adjusted_by uuid REFERENCES public.admins(id),
  ADD COLUMN IF NOT EXISTS administrative_adjustment_reason text,
  ADD COLUMN IF NOT EXISTS administrative_adjustment_operation_id uuid REFERENCES public.order_cleanup_operations(id);

ALTER TABLE public.goals
  DROP CONSTRAINT IF EXISTS goals_administrative_adjustment_reason_check;
ALTER TABLE public.goals
  ADD CONSTRAINT goals_administrative_adjustment_reason_check
  CHECK (administrative_adjustment_reason IS NULL OR length(administrative_adjustment_reason) <= 500);

ALTER TABLE public.order_cleanup_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_cleanup_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_cleanup_goal_adjustments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.order_cleanup_operations FROM anon, authenticated;
REVOKE ALL ON public.order_cleanup_archive FROM anon, authenticated;
REVOKE ALL ON public.order_cleanup_goal_adjustments FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.admin_get_day_orders_for_cleanup(
  p_business_date date
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_role text;
  v_day_id uuid;
  v_orders jsonb;
BEGIN
  v_admin_id := public._cp_assert_active_admin_permission(NULL);
  SELECT a.role INTO v_role FROM public.admins a
   WHERE a.id=v_admin_id AND a.is_active IS TRUE AND a.disabled_at IS NULL;
  IF upper(replace(trim(coalesce(v_role,'')), ' ', '_')) <> 'SUPER_ADMIN' THEN
    RAISE EXCEPTION 'Super Admin only' USING ERRCODE='42501';
  END IF;
  SELECT id INTO v_day_id FROM public.business_days WHERE business_date=p_business_date;
  IF v_day_id IS NULL THEN
    RETURN jsonb_build_object('found',false,'business_date',p_business_date,'orders','[]'::jsonb);
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id',o.id,'display_number',o.display_number,'status',o.status,
    'customer_id',o.customer_id,'customer_name',c.name,
    'created_at',o.created_at,'delivered_at',o.delivered_at,'deleted_at',o.deleted_at,
    'items',coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id',i.id,'item_sequence',i.item_sequence,
        'device_name',i.device_name_snapshot,'status',i.status,
        'operational_status',i.operational_status,
        'financial_status',i.financial_status,
        'final_charge_minor',i.final_charge_snapshot_minor,
        'delivered_at',i.delivered_at,'has_charger',i.has_charger
      ) ORDER BY i.item_sequence,i.created_at,i.id)
      FROM public.order_items i WHERE i.order_id=o.id
    ),'[]'::jsonb)
  ) ORDER BY o.display_number,o.internal_sequence,o.id),'[]'::jsonb)
  INTO v_orders
  FROM public.orders o
  JOIN public.customers c ON c.id=o.customer_id
  WHERE o.day_id=v_day_id;

  RETURN jsonb_build_object(
    'found',true,'business_date',p_business_date,'day_id',v_day_id,
    'order_count',jsonb_array_length(v_orders),'orders',v_orders
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_preview_order_cleanup(
  p_business_date date,
  p_order_ids uuid[] DEFAULT '{}'::uuid[],
  p_item_ids uuid[] DEFAULT '{}'::uuid[]
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_role text;
  v_day_id uuid;
  v_orders uuid[] := '{}'::uuid[];
  v_items uuid[] := '{}'::uuid[];
  v_order_snapshots jsonb := '[]'::jsonb;
  v_item_snapshots jsonb := '[]'::jsonb;
  v_charge_rows jsonb := '[]'::jsonb;
  v_allocation_rows jsonb := '[]'::jsonb;
  v_goal_rows jsonb := '[]'::jsonb;
  v_replacement_rows jsonb := '[]'::jsonb;
  v_charge_reversal_minor bigint := 0;
  v_goal_bonus_reversal_minor bigint := 0;
  v_goal_bonus_award_minor bigint := 0;
  v_allocation_minor bigint := 0;
  v_allocation_count integer := 0;
  v_blockers jsonb := '[]'::jsonb;
  v_payload jsonb;
  v_hash text;
BEGIN
  v_admin_id := public._cp_assert_active_admin_permission(NULL);
  SELECT a.role INTO v_role FROM public.admins a
   WHERE a.id = v_admin_id AND a.is_active IS TRUE AND a.disabled_at IS NULL;
  IF upper(replace(trim(coalesce(v_role,'')), ' ', '_')) <> 'SUPER_ADMIN' THEN
    RAISE EXCEPTION 'Super Admin only' USING ERRCODE='42501';
  END IF;
  IF p_business_date IS NULL OR
     (coalesce(cardinality(p_order_ids),0)=0 AND coalesce(cardinality(p_item_ids),0)=0) THEN
    RAISE EXCEPTION 'A business date and at least one order or item are required' USING ERRCODE='22023';
  END IF;

  SELECT id INTO v_day_id FROM public.business_days WHERE business_date=p_business_date;
  IF v_day_id IS NULL THEN RAISE EXCEPTION 'Business day not found' USING ERRCODE='P0002'; END IF;

  IF EXISTS (
    SELECT 1 FROM unnest(coalesce(p_order_ids,'{}'::uuid[])) x
    WHERE NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.id=x AND o.day_id=v_day_id)
  ) THEN RAISE EXCEPTION 'One or more selected orders do not belong to this business day' USING ERRCODE='22023'; END IF;

  IF EXISTS (
    SELECT 1 FROM unnest(coalesce(p_item_ids,'{}'::uuid[])) x
    WHERE NOT EXISTS (
      SELECT 1 FROM public.order_items i JOIN public.orders o ON o.id=i.order_id
      WHERE i.id=x AND o.day_id=v_day_id
    )
  ) THEN RAISE EXCEPTION 'One or more selected items do not belong to this business day' USING ERRCODE='22023'; END IF;

  SELECT coalesce(array_agg(DISTINCT i.id ORDER BY i.id),'{}'::uuid[])
    INTO v_items
  FROM public.order_items i JOIN public.orders o ON o.id=i.order_id
  WHERE o.day_id=v_day_id
    AND (o.id=ANY(coalesce(p_order_ids,'{}'::uuid[])) OR i.id=ANY(coalesce(p_item_ids,'{}'::uuid[])));

  SELECT coalesce(array_agg(DISTINCT o.id ORDER BY o.id),'{}'::uuid[])
    INTO v_orders
  FROM public.orders o
  WHERE o.day_id=v_day_id
    AND (
      o.id=ANY(coalesce(p_order_ids,'{}'::uuid[]))
      OR NOT EXISTS (
        SELECT 1 FROM public.order_items i
        WHERE i.order_id=o.id AND NOT (i.id=ANY(v_items))
      )
    )
    AND (
      o.id=ANY(coalesce(p_order_ids,'{}'::uuid[]))
      OR EXISTS (SELECT 1 FROM public.order_items i WHERE i.order_id=o.id AND i.id=ANY(v_items))
    );

  IF coalesce(cardinality(v_items),0)=0 AND coalesce(cardinality(v_orders),0)=0 THEN
    RAISE EXCEPTION 'No matching operational rows were selected' USING ERRCODE='P0002';
  END IF;

  SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.id),'[]'::jsonb)
    INTO v_order_snapshots
  FROM public.orders o WHERE o.id=ANY(v_orders);

  SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.order_id,i.item_sequence,i.id),'[]'::jsonb)
    INTO v_item_snapshots
  FROM public.order_items i WHERE i.id=ANY(v_items);

  SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id),'[]'::jsonb)
    INTO v_replacement_rows
  FROM public.order_items i
  WHERE i.replacement_of_item_id=ANY(v_items) AND NOT (i.id=ANY(v_items));

  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'ledger_id',fl.id,'customer_id',fl.customer_id,'order_id',fl.order_id,
      'order_item_id',fl.order_item_id,'amount_minor',fl.amount_minor,
      'reversal_remaining_minor',(-fl.amount_minor-coalesce(rv.reversed_minor,0))
    ) ORDER BY fl.sequence_number),'[]'::jsonb),
    coalesce(sum(-fl.amount_minor-coalesce(rv.reversed_minor,0)),0)::bigint
  INTO v_charge_rows,v_charge_reversal_minor
  FROM public.financial_ledger fl
  LEFT JOIN LATERAL (
    SELECT sum(r.amount_minor)::bigint AS reversed_minor
    FROM public.financial_ledger r
    WHERE r.event_type='REVERSAL' AND r.linked_ledger_id=fl.id
  ) rv ON true
  WHERE fl.event_type='ORDER_ITEM_CHARGE'
    AND fl.amount_minor<0
    AND fl.order_item_id=ANY(v_items)
    AND (-fl.amount_minor-coalesce(rv.reversed_minor,0))>0;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id',pa.id,'payment_id',pa.payment_id,'order_id',pa.order_id,
      'order_item_id',pa.order_item_id,'allocated_amount_minor',pa.allocated_amount_minor
    ) ORDER BY pa.created_at,pa.id),'[]'::jsonb),
    coalesce(sum(pa.allocated_amount_minor),0)::bigint,
    count(*)::integer
  INTO v_allocation_rows,v_allocation_minor,v_allocation_count
  FROM public.payment_allocations pa
  WHERE pa.order_item_id=ANY(v_items) OR pa.order_id=ANY(v_orders);

  IF EXISTS (
    SELECT 1 FROM public.payment_allocations pa
    WHERE pa.order_id IN (
      SELECT DISTINCT i.order_id FROM public.order_items i
      WHERE i.id=ANY(v_items) AND NOT (i.order_id=ANY(v_orders))
    )
    AND pa.order_item_id IS NULL
  ) THEN
    v_blockers := v_blockers || jsonb_build_array(
      'يوجد توزيع دفعة على مستوى الطلب بالكامل بينما التحديد يشمل عناصر جزئية؛ يلزم تحديد التوزيع بدقة أولاً'
    );
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.payment_allocations pa
    JOIN public.payments p ON p.id=pa.payment_id
    LEFT JOIN public.order_items i ON i.id=pa.order_item_id
    LEFT JOIN public.orders item_order ON item_order.id=i.order_id
    LEFT JOIN public.orders direct_order ON direct_order.id=pa.order_id
    WHERE (pa.order_item_id=ANY(v_items) OR pa.order_id=ANY(v_orders))
      AND (
        p.customer_id IS DISTINCT FROM coalesce(direct_order.customer_id,item_order.customer_id)
        OR (pa.order_id IS NOT NULL AND item_order.id IS NOT NULL
            AND pa.order_id IS DISTINCT FROM i.order_id)
        OR (pa.order_id=ANY(v_orders) AND pa.order_item_id IS NOT NULL
            AND NOT (pa.order_item_id=ANY(v_items)))
      )
  ) THEN
    v_blockers := v_blockers || jsonb_build_array(
      'يوجد توزيع دفعة غير متطابق مع العميل أو الطلب المرتبط؛ يلزم إصلاح التوزيع قبل الحذف'
    );
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'goal_id',g.id,'customer_id',g.customer_id,'customer_name',gc.name,'status',g.status,
      'target_quantity',g.target_quantity,'current_progress',g.current_progress,
      'removed_progress',x.removed_progress,'remaining_progress',x.remaining_progress,
      'bonus_ledger_id',g.bonus_ledger_id,'bonus_amount_minor',g.bonus_amount_minor,
      'existing_bonus_reversal_minor',coalesce(br.reversed_minor,0),
      'remaining_bonus_reversal_minor',greatest(
        g.bonus_amount_minor + coalesce(br.reversed_minor,0),0
      ),
      'requires_bonus_reversal',(
        g.status='COMPLETED' AND g.bonus_ledger_id IS NOT NULL
        AND x.remaining_progress < g.target_quantity
        AND g.bonus_amount_minor + coalesce(br.reversed_minor,0)>0
        AND NOT EXISTS (
          SELECT 1 FROM public.order_cleanup_goal_adjustments ga
          WHERE ga.goal_id=g.id AND ga.original_bonus_ledger_id=g.bonus_ledger_id
        )
      ),
      'will_complete_active_goal',(
        g.status='ACTIVE' AND x.remaining_progress >= g.target_quantity
      ),
      'bonus_to_be_awarded_minor',CASE
        WHEN g.status='ACTIVE' AND x.remaining_progress >= g.target_quantity
        THEN g.bonus_amount_minor ELSE 0 END,
      'will_fail_active_goal',(
        g.status='ACTIVE' AND now()>g.expires_at
        AND x.remaining_progress < g.target_quantity
      )
    ) ORDER BY g.id),'[]'::jsonb)
  INTO v_goal_rows
  FROM public.goals g
  JOIN LATERAL (
    SELECT
      count(*) FILTER (WHERE i.id=ANY(v_items))::integer AS removed_progress,
      count(*) FILTER (WHERE NOT (i.id=ANY(v_items)))::integer AS remaining_progress
    FROM public.order_items i
    JOIN public.orders o ON o.id=i.order_id
    WHERE o.customer_id=g.customer_id
      AND i.status='delivered'
      AND i.operational_status='DELIVERED'
      AND i.financial_status='RECOGNIZED'
      AND i.delivered_at>=g.started_at AND i.delivered_at<=g.expires_at
      AND i.deleted_at IS NULL
  ) x ON x.removed_progress>0
  LEFT JOIN public.customers gc ON gc.id=g.customer_id
  LEFT JOIN LATERAL (
    SELECT coalesce(sum(r.amount_minor),0)::bigint AS reversed_minor
    FROM public.financial_ledger r
    WHERE r.event_type='REVERSAL' AND r.linked_ledger_id=g.bonus_ledger_id
  ) br ON true
  WHERE g.status IN ('ACTIVE','COMPLETED');

  SELECT
    coalesce(sum(CASE WHEN (value->>'requires_bonus_reversal')::boolean
      THEN (value->>'remaining_bonus_reversal_minor')::bigint ELSE 0 END),0)::bigint,
    coalesce(sum((value->>'bonus_to_be_awarded_minor')::bigint),0)::bigint
  INTO v_goal_bonus_reversal_minor,v_goal_bonus_award_minor
  FROM jsonb_array_elements(v_goal_rows) AS goal_row(value);

  v_payload := jsonb_build_object(
    'business_date',p_business_date,'day_id',v_day_id,
    'order_ids',to_jsonb(v_orders),'item_ids',to_jsonb(v_items),
    'orders',v_order_snapshots,'items',v_item_snapshots,
    'dependent_replacement_items',v_replacement_rows,
    'charge_reversals',v_charge_rows,'charge_reversal_minor',v_charge_reversal_minor,
    'payment_allocations',v_allocation_rows,'allocation_count',v_allocation_count,
    'allocation_amount_minor',v_allocation_minor,'payments_preserved',true,
    'goal_effects',v_goal_rows,
    'goal_bonus_reversal_minor',v_goal_bonus_reversal_minor,
    'goal_bonus_award_minor',v_goal_bonus_award_minor,
    'net_balance_adjustment_minor',v_charge_reversal_minor-v_goal_bonus_reversal_minor+v_goal_bonus_award_minor,
    'blockers',v_blockers
  );
  IF EXISTS (
    SELECT 1
    FROM public.financial_ledger fl
    WHERE fl.event_type='ORDER_ITEM_CHARGE' AND fl.amount_minor<0
      AND fl.order_item_id=ANY(v_items)
      AND coalesce((
        SELECT sum(r.amount_minor) FROM public.financial_ledger r
        WHERE r.event_type='REVERSAL' AND r.linked_ledger_id=fl.id
      ),0) > -fl.amount_minor
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('يوجد قيد عكس مالي يتجاوز قيمة رسم الطلب الأصلي؛ يلزم تدقيق محاسبي قبل الحذف');
    v_payload := v_payload || jsonb_build_object('blockers',v_blockers);
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_goal_rows) AS goal_row(value)
    WHERE (value->>'bonus_amount_minor')::bigint
        + (value->>'existing_bonus_reversal_minor')::bigint < 0
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('يوجد عكس سابق لمكافأة هدف يتجاوز قيمتها الأصلية؛ يلزم تدقيق محاسبي');
    v_payload := v_payload || jsonb_build_object('blockers',v_blockers);
  END IF;

  v_hash := md5(v_payload::text);
  RETURN v_payload || jsonb_build_object('preview_hash',v_hash);
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_execute_order_cleanup(
  p_business_date date,
  p_order_ids uuid[] DEFAULT '{}'::uuid[],
  p_item_ids uuid[] DEFAULT '{}'::uuid[],
  p_reason text DEFAULT NULL,
  p_preview_hash text DEFAULT NULL,
  p_operation_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_role text;
  v_session_id uuid;
  v_preview jsonb;
  v_existing jsonb;
  v_order_ids uuid[];
  v_item_ids uuid[];
  v_goal jsonb;
  v_charge record;
  v_reversal_id uuid;
  v_deleted_items integer := 0;
  v_deleted_orders integer := 0;
  v_deleted_allocations integer := 0;
  v_customer_id uuid;
  v_result jsonb;
BEGIN
  v_admin_id := public._cp_assert_active_admin_permission(NULL);
  SELECT a.role INTO v_role FROM public.admins a
   WHERE a.id=v_admin_id AND a.is_active IS TRUE AND a.disabled_at IS NULL;
  IF upper(replace(trim(coalesce(v_role,'')), ' ', '_')) <> 'SUPER_ADMIN' THEN
    RAISE EXCEPTION 'Super Admin only' USING ERRCODE='42501';
  END IF;

  IF p_operation_id IS NULL OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'A stable operation id and a reason of 3 to 500 characters are required' USING ERRCODE='22023';
  END IF;

  v_session_id := nullif(auth.jwt()->>'session_id','')::uuid;
  IF v_session_id IS NULL THEN RAISE EXCEPTION 'Authenticated session id required' USING ERRCODE='28000'; END IF;

  -- The BIN is entered only through the secure app prompt and verified by the
  -- existing RPC. Consume its short-lived, session-bound proof in this transaction.
  PERFORM 1
  FROM public.admin_bin_session_proofs proof
  WHERE proof.auth_session_id=v_session_id
    AND proof.auth_user_id=auth.uid()
    AND proof.expires_at>now()
    AND proof.verified_at>=now()-interval '5 minutes'
    AND proof.consumed_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Fresh BIN verification is required' USING ERRCODE='P0003';
  END IF;
  UPDATE public.admin_bin_session_proofs
  SET consumed_at=now()
  WHERE auth_session_id=v_session_id AND auth_user_id=auth.uid()
    AND consumed_at IS NULL AND expires_at>now();

  -- Consume a fresh BIN proof even on a retry. A stable operation id makes a
  -- response-lost retry return the prior result without repeating any mutation.
  SELECT result INTO v_existing FROM public.order_cleanup_operations WHERE id=p_operation_id;
  IF FOUND THEN
    IF EXISTS (
      SELECT 1 FROM public.order_cleanup_operations
      WHERE id=p_operation_id AND actor_admin_id=v_admin_id
        AND business_date=p_business_date AND reason=btrim(p_reason)
        AND preview_hash=p_preview_hash
    ) THEN
      RETURN coalesce(v_existing,jsonb_build_object('ok',true,'status','ALREADY_COMPLETED','operation_id',p_operation_id))
        || jsonb_build_object('idempotent_replay',true);
    END IF;
    RAISE EXCEPTION 'Operation id already belongs to another cleanup request' USING ERRCODE='P0409';
  END IF;

  v_preview := public.admin_preview_order_cleanup(p_business_date,p_order_ids,p_item_ids);
  IF v_preview->>'preview_hash' IS DISTINCT FROM p_preview_hash THEN
    RAISE EXCEPTION 'Cleanup preview is stale; refresh the preview before confirming' USING ERRCODE='P0409';
  END IF;
  IF jsonb_array_length(coalesce(v_preview->'blockers','[]'::jsonb))>0 THEN
    RAISE EXCEPTION 'Cleanup is blocked: %', v_preview->'blockers' USING ERRCODE='P0001';
  END IF;

  v_order_ids := ARRAY(SELECT jsonb_array_elements_text(v_preview->'order_ids')::uuid);
  v_item_ids := ARRAY(SELECT jsonb_array_elements_text(v_preview->'item_ids')::uuid);

  -- Lock affected customers first. New orders, payments, or goals that reference
  -- these customers must wait until this cleanup transaction commits.
  PERFORM 1 FROM public.customers c
  WHERE c.id IN (
    SELECT o.customer_id FROM public.orders o WHERE o.id=ANY(v_order_ids)
    UNION
    SELECT o.customer_id FROM public.order_items i
      JOIN public.orders o ON o.id=i.order_id WHERE i.id=ANY(v_item_ids)
  )
  ORDER BY c.id FOR UPDATE;

  -- Lock all affected rows after revalidating the preview to prevent concurrent edits.
  PERFORM 1 FROM public.orders WHERE id=ANY(v_order_ids) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.order_items WHERE id=ANY(v_item_ids) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.order_items
    WHERE replacement_of_item_id=ANY(v_item_ids) AND NOT (id=ANY(v_item_ids))
    ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.financial_ledger WHERE order_item_id=ANY(v_item_ids) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.payment_allocations
    WHERE order_item_id=ANY(v_item_ids) OR order_id=ANY(v_order_ids)
    ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.goals
    WHERE id IN (
      SELECT (value->>'goal_id')::uuid
      FROM jsonb_array_elements(v_preview->'goal_effects')
    )
    ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.financial_ledger
    WHERE id IN (
      SELECT (value->>'bonus_ledger_id')::uuid
      FROM jsonb_array_elements(v_preview->'goal_effects')
      WHERE value->>'bonus_ledger_id' IS NOT NULL
    )
    ORDER BY id FOR UPDATE;

  -- Recompute after acquiring locks. Any concurrent order, allocation, charge,
  -- or goal change invalidates the user's preview rather than being overwritten.
  v_preview := public.admin_preview_order_cleanup(p_business_date,p_order_ids,p_item_ids);
  IF v_preview->>'preview_hash' IS DISTINCT FROM p_preview_hash THEN
    RAISE EXCEPTION 'Cleanup data changed while locking; refresh the preview' USING ERRCODE='P0409';
  END IF;
  IF jsonb_array_length(coalesce(v_preview->'blockers','[]'::jsonb))>0 THEN
    RAISE EXCEPTION 'Cleanup is blocked: %', v_preview->'blockers' USING ERRCODE='P0001';
  END IF;

  INSERT INTO public.order_cleanup_operations(
    id,business_date,actor_admin_id,auth_user_id,reason,preview_hash,
    selected_order_ids,selected_item_ids,preview_snapshot
  ) VALUES (
    p_operation_id,p_business_date,v_admin_id,auth.uid(),btrim(p_reason),p_preview_hash,
    v_order_ids,v_item_ids,v_preview
  );

  INSERT INTO public.order_cleanup_archive(operation_id,entity_type,original_entity_id,customer_id,original_payload)
  SELECT p_operation_id,'orders',o.id,o.customer_id,to_jsonb(o)
  FROM public.orders o WHERE o.id=ANY(v_order_ids);

  INSERT INTO public.order_cleanup_archive(operation_id,entity_type,original_entity_id,customer_id,original_payload)
  SELECT p_operation_id,'order_items',i.id,o.customer_id,to_jsonb(i)
  FROM public.order_items i JOIN public.orders o ON o.id=i.order_id
  WHERE i.id=ANY(v_item_ids);

  -- Reverse each still-effective original item charge exactly once.
  FOR v_charge IN
    SELECT fl.id,fl.customer_id,fl.order_id,fl.order_item_id,fl.amount_minor,
      (-fl.amount_minor-coalesce((
        SELECT sum(r.amount_minor) FROM public.financial_ledger r
        WHERE r.event_type='REVERSAL' AND r.linked_ledger_id=fl.id
      ),0))::bigint AS remaining_minor
    FROM public.financial_ledger fl
    WHERE fl.event_type='ORDER_ITEM_CHARGE'
      AND fl.amount_minor<0 AND fl.order_item_id=ANY(v_item_ids)
    ORDER BY fl.sequence_number
    FOR UPDATE
  LOOP
    IF v_charge.remaining_minor<0 THEN
      RAISE EXCEPTION 'An existing reversal exceeds the original charge for ledger row %',v_charge.id USING ERRCODE='P0001';
    END IF;
    IF v_charge.remaining_minor>0 THEN
      INSERT INTO public.financial_ledger(
        event_type,amount_minor,customer_id,actor_admin_id,order_id,order_item_id,
        linked_ledger_id,metadata
      ) VALUES (
        'REVERSAL',v_charge.remaining_minor,v_charge.customer_id,v_admin_id,
        v_charge.order_id,v_charge.order_item_id,v_charge.id,
        jsonb_build_object('reason','DEEP_OPERATIONAL_ORDER_CLEANUP',
          'operation_id',p_operation_id,'business_date',p_business_date)
      );
    END IF;
  END LOOP;

  -- Reverse completed-goal bonuses only if the remaining qualifying delivered
  -- items no longer reach the original target. The completed goal remains an
  -- immutable historical record, with an explicit adjustment marker.
  FOR v_goal IN SELECT value FROM jsonb_array_elements(v_preview->'goal_effects')
  LOOP
    IF coalesce((v_goal->>'requires_bonus_reversal')::boolean,false) IS TRUE THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.order_cleanup_goal_adjustments ga
        WHERE ga.goal_id=(v_goal->>'goal_id')::uuid
          AND ga.original_bonus_ledger_id=(v_goal->>'bonus_ledger_id')::uuid
      ) THEN
        INSERT INTO public.financial_ledger(
          event_type,amount_minor,customer_id,actor_admin_id,reference_id,
          linked_ledger_id,metadata
        ) VALUES (
          'REVERSAL',-((v_goal->>'remaining_bonus_reversal_minor')::bigint),
          (v_goal->>'customer_id')::uuid,v_admin_id,(v_goal->>'goal_id')::uuid,
          (v_goal->>'bonus_ledger_id')::uuid,
          jsonb_build_object('reason','GOAL_BONUS_REVERSED_BY_ORDER_CLEANUP',
            'operation_id',p_operation_id,'removed_progress',v_goal->>'removed_progress',
            'remaining_progress',v_goal->>'remaining_progress')
        ) RETURNING id INTO v_reversal_id;

        INSERT INTO public.order_cleanup_goal_adjustments(
          operation_id,goal_id,original_bonus_ledger_id,reversal_ledger_id,
          removed_progress,remaining_progress
        ) VALUES (
          p_operation_id,(v_goal->>'goal_id')::uuid,(v_goal->>'bonus_ledger_id')::uuid,
          v_reversal_id,(v_goal->>'removed_progress')::integer,
          (v_goal->>'remaining_progress')::integer
        );

        UPDATE public.goals SET
          administratively_adjusted_at=now(),
          administratively_adjusted_by=v_admin_id,
          administrative_adjustment_reason=btrim(p_reason),
          administrative_adjustment_operation_id=p_operation_id,
          updated_at=now(),version=version+1
        WHERE id=(v_goal->>'goal_id')::uuid;
      END IF;
    END IF;
  END LOOP;

  -- Active goals are recalculated by the existing authoritative goal trigger
  -- after their qualifying items have been physically removed.
  DELETE FROM public.payment_allocations
   WHERE order_item_id=ANY(v_item_ids) OR order_id=ANY(v_order_ids);
  GET DIAGNOSTICS v_deleted_allocations = ROW_COUNT;

  UPDATE public.order_items
     SET replacement_of_item_id=NULL,updated_at=now(),version=version+1
   WHERE replacement_of_item_id=ANY(v_item_ids) AND NOT (id=ANY(v_item_ids));

  UPDATE public.qr_tokens SET is_active=false
   WHERE token_type='ORDER' AND target_id=ANY(v_order_ids);

  -- Delete child rows first. The existing canonical change-capture triggers
  -- emit DELETE tombstones consumed by the offline sync engine.
  DELETE FROM public.order_items WHERE id=ANY(v_item_ids);
  GET DIAGNOSTICS v_deleted_items = ROW_COUNT;

  DELETE FROM public.orders WHERE id=ANY(v_order_ids);
  GET DIAGNOSTICS v_deleted_orders = ROW_COUNT;

  -- Re-run the authoritative goal evaluator for each affected customer.
  -- It recalculates ACTIVE progress and also applies expiry/completion rules.
  PERFORM set_config('app.suppress_goal_completion_push','1',true);
  FOR v_customer_id IN
    SELECT DISTINCT a.customer_id
    FROM public.order_cleanup_archive a
    WHERE a.operation_id=p_operation_id
      AND a.entity_type='order_items'
      AND a.original_payload->>'delivered_at' IS NOT NULL
    ORDER BY a.customer_id
  LOOP
    PERFORM public.evaluate_customer_active_goal_internal(v_customer_id);
  END LOOP;
  PERFORM set_config('app.suppress_goal_completion_push','0',true);

  v_result := jsonb_build_object(
    'ok',true,'status','COMPLETED','operation_id',p_operation_id,
    'business_date',p_business_date,
    'deleted_orders',v_deleted_orders,'deleted_items',v_deleted_items,
    'reversed_charge_minor',(v_preview->>'charge_reversal_minor')::bigint,
    'goal_bonus_reversal_minor',(v_preview->>'goal_bonus_reversal_minor')::bigint,
    'goal_bonus_award_minor',(v_preview->>'goal_bonus_award_minor')::bigint,
    'net_balance_adjustment_minor',(v_preview->>'net_balance_adjustment_minor')::bigint,
    'removed_payment_allocations',v_deleted_allocations,
    'payments_preserved',true,
    'goal_effects',v_preview->'goal_effects',
    'note','Original ledger entries and payment records were preserved; linked reversals and operational DELETE tombstones were written.'
  );

  UPDATE public.order_cleanup_operations SET result=v_result WHERE id=p_operation_id;

  INSERT INTO public.audit_logs(actor_admin_id,action,entity_type,entity_id,details)
  VALUES (
    v_admin_id,'ORDER_DEEP_CLEANUP','order_cleanup',p_operation_id,
    jsonb_build_object('business_date',p_business_date,'reason',btrim(p_reason),
      'deleted_orders',v_deleted_orders,'deleted_items',v_deleted_items,
      'reversed_charge_minor',v_preview->'charge_reversal_minor',
      'goal_bonus_reversal_minor',v_preview->'goal_bonus_reversal_minor',
      'goal_bonus_award_minor',v_preview->'goal_bonus_award_minor',
      'net_balance_adjustment_minor',v_preview->'net_balance_adjustment_minor',
      'removed_payment_allocations',v_deleted_allocations,
      'payments_preserved',true,'preview_hash',p_preview_hash)
  );

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_get_day_orders_for_cleanup(date) FROM PUBLIC,anon;
REVOKE ALL ON FUNCTION public.admin_preview_order_cleanup(date,uuid[],uuid[]) FROM PUBLIC,anon;
REVOKE ALL ON FUNCTION public.admin_execute_order_cleanup(date,uuid[],uuid[],text,text,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.admin_get_day_orders_for_cleanup(date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_preview_order_cleanup(date,uuid[],uuid[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_execute_order_cleanup(date,uuid[],uuid[],text,text,uuid) TO authenticated;
