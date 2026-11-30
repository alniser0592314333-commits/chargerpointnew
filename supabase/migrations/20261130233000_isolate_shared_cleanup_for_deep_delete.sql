BEGIN;

-- Isolate a customer's archived rows inside a shared batch cleanup operation.
-- This helper is only called by the Super-Admin deep-delete transaction.
CREATE OR REPLACE FUNCTION public.admin_scrub_shared_cleanup_operation(
  p_operation_id uuid,
  p_customer_id uuid,
  p_order_ids uuid[],
  p_item_ids uuid[]
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_op public.order_cleanup_operations%ROWTYPE;
  v_snapshot jsonb;
  v_result jsonb;
  v_orders jsonb;
  v_items jsonb;
  v_reversals jsonb;
  v_removed_orders integer := 0;
  v_removed_items integer := 0;
  v_removed_reversal_minor bigint := 0;
BEGIN
  SELECT * INTO v_op
  FROM public.order_cleanup_operations
  WHERE id=p_operation_id
  FOR UPDATE;

  IF NOT FOUND THEN RETURN; END IF;

  v_snapshot := coalesce(v_op.preview_snapshot,'{}'::jsonb);
  v_result := coalesce(v_op.result,'{}'::jsonb);

  SELECT count(*)::integer INTO v_removed_orders
  FROM jsonb_array_elements(coalesce(v_snapshot->'orders','[]'::jsonb)) e
  WHERE e->>'customer_id'=p_customer_id::text
     OR (e->>'id')=ANY(coalesce(p_order_ids,'{}'::uuid[])::text[]);

  SELECT count(*)::integer INTO v_removed_items
  FROM jsonb_array_elements(coalesce(v_snapshot->'items','[]'::jsonb)) e
  WHERE (e->>'order_id')=ANY(coalesce(p_order_ids,'{}'::uuid[])::text[])
     OR (e->>'id')=ANY(coalesce(p_item_ids,'{}'::uuid[])::text[]);

  SELECT coalesce(sum(abs(coalesce(nullif(e->>'amount_minor','')::numeric,0))),0)::bigint
    INTO v_removed_reversal_minor
  FROM jsonb_array_elements(coalesce(v_snapshot->'charge_reversals','[]'::jsonb)) e
  WHERE e->>'customer_id'=p_customer_id::text
     OR (e->>'order_id')=ANY(coalesce(p_order_ids,'{}'::uuid[])::text[])
     OR (e->>'order_item_id')=ANY(coalesce(p_item_ids,'{}'::uuid[])::text[]);

  SELECT coalesce(jsonb_agg(e),'[]'::jsonb) INTO v_orders
  FROM jsonb_array_elements(coalesce(v_snapshot->'orders','[]'::jsonb)) e
  WHERE coalesce(e->>'customer_id','')<>p_customer_id::text
    AND NOT ((e->>'id')=ANY(coalesce(p_order_ids,'{}'::uuid[])::text[]));

  SELECT coalesce(jsonb_agg(e),'[]'::jsonb) INTO v_items
  FROM jsonb_array_elements(coalesce(v_snapshot->'items','[]'::jsonb)) e
  WHERE NOT ((e->>'order_id')=ANY(coalesce(p_order_ids,'{}'::uuid[])::text[]))
    AND NOT ((e->>'id')=ANY(coalesce(p_item_ids,'{}'::uuid[])::text[]));

  SELECT coalesce(jsonb_agg(e),'[]'::jsonb) INTO v_reversals
  FROM jsonb_array_elements(coalesce(v_snapshot->'charge_reversals','[]'::jsonb)) e
  WHERE coalesce(e->>'customer_id','')<>p_customer_id::text
    AND NOT ((e->>'order_id')=ANY(coalesce(p_order_ids,'{}'::uuid[])::text[]))
    AND NOT ((e->>'order_item_id')=ANY(coalesce(p_item_ids,'{}'::uuid[])::text[]));

  v_snapshot := jsonb_set(v_snapshot,'{orders}',v_orders,true);
  v_snapshot := jsonb_set(v_snapshot,'{items}',v_items,true);
  v_snapshot := jsonb_set(v_snapshot,'{charge_reversals}',v_reversals,true);
  IF v_snapshot ? 'order_ids' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(x.value)),'[]'::jsonb) INTO v_orders
    FROM jsonb_array_elements_text(v_snapshot->'order_ids') AS x(value)
    WHERE x.value <> ALL(coalesce(p_order_ids,'{}'::uuid[])::text[]);
    v_snapshot := jsonb_set(v_snapshot,'{order_ids}',v_orders,true);
  END IF;
  IF v_snapshot ? 'item_ids' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(x.value)),'[]'::jsonb) INTO v_items
    FROM jsonb_array_elements_text(v_snapshot->'item_ids') AS x(value)
    WHERE x.value <> ALL(coalesce(p_item_ids,'{}'::uuid[])::text[]);
    v_snapshot := jsonb_set(v_snapshot,'{item_ids}',v_items,true);
  END IF;

  v_snapshot := jsonb_set(v_snapshot,'{charge_reversal_minor}',
    to_jsonb(greatest(0,coalesce((v_snapshot->>'charge_reversal_minor')::bigint,0)-v_removed_reversal_minor)),true);
  v_snapshot := jsonb_set(v_snapshot,'{net_balance_adjustment_minor}',
    to_jsonb(greatest(0,coalesce((v_snapshot->>'net_balance_adjustment_minor')::bigint,0)-v_removed_reversal_minor)),true);
  v_snapshot := jsonb_set(v_snapshot,'{preview_hash}','null'::jsonb,true);

  v_result := jsonb_set(v_result,'{deleted_orders}',
    to_jsonb(greatest(0,coalesce((v_result->>'deleted_orders')::integer,0)-v_removed_orders)),true);
  v_result := jsonb_set(v_result,'{deleted_items}',
    to_jsonb(greatest(0,coalesce((v_result->>'deleted_items')::integer,0)-v_removed_items)),true);
  v_result := jsonb_set(v_result,'{reversed_charge_minor}',
    to_jsonb(greatest(0,coalesce((v_result->>'reversed_charge_minor')::bigint,0)-v_removed_reversal_minor)),true);
  v_result := jsonb_set(v_result,'{net_balance_adjustment_minor}',
    to_jsonb(greatest(0,coalesce((v_result->>'net_balance_adjustment_minor')::bigint,0)-v_removed_reversal_minor)),true);

  UPDATE public.order_cleanup_operations
  SET preview_snapshot=v_snapshot,
      result=v_result,
      selected_order_ids=ARRAY(
        SELECT x FROM unnest(coalesce(selected_order_ids,'{}'::uuid[])) x
        WHERE NOT (x=ANY(coalesce(p_order_ids,'{}'::uuid[])))
      ),
      selected_item_ids=ARRAY(
        SELECT x FROM unnest(coalesce(selected_item_ids,'{}'::uuid[])) x
        WHERE NOT (x=ANY(coalesce(p_item_ids,'{}'::uuid[])))
      )
  WHERE id=p_operation_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_scrub_shared_cleanup_operation(uuid,uuid,uuid[],uuid[]) FROM PUBLIC, anon, authenticated, service_role;

DO $patch$
DECLARE
  v_preview text;
  v_execute text;
  v_old text;
  v_new text;
BEGIN
  v_preview := pg_get_functiondef('public.admin_preview_customer_deep_delete(uuid)'::regprocedure);
  v_execute := pg_get_functiondef('public.admin_execute_customer_deep_delete(uuid,text)'::regprocedure);

  -- The migration may already have been applied through the database console.
  -- In that case, record it without trying to patch the functions a second time.
  IF position('v_archived_order_ids' in v_preview)>0
     AND position('admin_scrub_shared_cleanup_operation' in v_execute)>0
     AND position('NOT EXISTS (SELECT 1 FROM public.order_cleanup_archive' in v_execute)>0 THEN
    RETURN;
  END IF;

  -- Add local arrays for already-archived rows to both RPC declarations.
  v_old := $decl$v_operation_ids uuid[] := '{}'::uuid[];$decl$;
  v_new := $decl$v_operation_ids uuid[] := '{}'::uuid[];
  v_archived_order_ids uuid[] := '{}'::uuid[];
  v_archived_item_ids uuid[] := '{}'::uuid[];$decl$;
  IF position(v_old in v_preview)=0 OR position(v_old in v_execute)=0 THEN
    RAISE EXCEPTION 'Deep-delete declaration anchor not found; refusing partial patch';
  END IF;
  v_preview := replace(v_preview,v_old,v_new);
  v_execute := replace(v_execute,v_old,v_new);

  -- Both preview and execution must include archived (already non-live) order/item IDs.
  v_old := $old$  SELECT coalesce(array_agg(i.id ORDER BY i.id),'{}'::uuid[]) INTO v_item_ids
  FROM public.order_items i JOIN public.orders o ON o.id=i.order_id
  WHERE o.customer_id=p_customer_id;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_payment_ids$old$;
  v_new := $new$  SELECT coalesce(array_agg(i.id ORDER BY i.id),'{}'::uuid[]) INTO v_item_ids
  FROM public.order_items i JOIN public.orders o ON o.id=i.order_id
  WHERE o.customer_id=p_customer_id;
  SELECT coalesce(array_agg(DISTINCT a.original_entity_id),'{}'::uuid[]) INTO v_archived_order_ids
  FROM public.order_cleanup_archive a
  WHERE a.customer_id=p_customer_id AND a.entity_type='orders';
  SELECT coalesce(array_agg(DISTINCT a.original_entity_id),'{}'::uuid[]) INTO v_archived_item_ids
  FROM public.order_cleanup_archive a
  WHERE a.customer_id=p_customer_id AND a.entity_type='order_items';
  v_order_ids := ARRAY(SELECT DISTINCT x FROM unnest(v_order_ids || v_archived_order_ids) x);
  v_item_ids := ARRAY(SELECT DISTINCT x FROM unnest(v_item_ids || v_archived_item_ids) x);
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_payment_ids$new$;
  IF position(v_old in v_preview)=0 THEN
    RAISE EXCEPTION 'Preview archived-ID insertion anchor not found; refusing partial patch';
  END IF;
  v_preview := replace(v_preview,v_old,v_new);

  v_old := $old$  SELECT coalesce(array_agg(i.id ORDER BY i.id),'{}'::uuid[]) INTO v_item_ids
    FROM public.order_items i JOIN public.orders o ON o.id=i.order_id WHERE o.customer_id=p_customer_id;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_payment_ids FROM public.payments WHERE customer_id=p_customer_id;$old$;
  v_new := $new$  SELECT coalesce(array_agg(i.id ORDER BY i.id),'{}'::uuid[]) INTO v_item_ids
    FROM public.order_items i JOIN public.orders o ON o.id=i.order_id WHERE o.customer_id=p_customer_id;
  SELECT coalesce(array_agg(DISTINCT a.original_entity_id),'{}'::uuid[]) INTO v_archived_order_ids
  FROM public.order_cleanup_archive a
  WHERE a.customer_id=p_customer_id AND a.entity_type='orders';
  SELECT coalesce(array_agg(DISTINCT a.original_entity_id),'{}'::uuid[]) INTO v_archived_item_ids
  FROM public.order_cleanup_archive a
  WHERE a.customer_id=p_customer_id AND a.entity_type='order_items';
  v_order_ids := ARRAY(SELECT DISTINCT x FROM unnest(v_order_ids || v_archived_order_ids) x);
  v_item_ids := ARRAY(SELECT DISTINCT x FROM unnest(v_item_ids || v_archived_item_ids) x);
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_payment_ids FROM public.payments WHERE customer_id=p_customer_id;$new$;
  IF position(v_old in v_execute)=0 THEN
    RAISE EXCEPTION 'Execution archived-ID insertion anchor not found; refusing partial patch';
  END IF;
  v_execute := replace(v_execute,v_old,v_new);

  -- Track archived orders/items plus operations referenced only by target goal adjustments.
  v_old := $old$  SELECT coalesce(array_agg(DISTINCT a.operation_id ORDER BY a.operation_id),'{}'::uuid[])
    INTO v_operation_ids FROM public.order_cleanup_archive a
    WHERE a.customer_id=p_customer_id OR a.original_entity_id=ANY(v_order_ids) OR a.original_entity_id=ANY(v_item_ids);$old$;
  v_new := $new$  SELECT coalesce(array_agg(DISTINCT op.operation_id ORDER BY op.operation_id),'{}'::uuid[])
    INTO v_operation_ids
  FROM (
    SELECT a.operation_id FROM public.order_cleanup_archive a
    WHERE a.customer_id=p_customer_id OR a.original_entity_id=ANY(v_order_ids) OR a.original_entity_id=ANY(v_item_ids)
    UNION
    SELECT ga.operation_id FROM public.order_cleanup_goal_adjustments ga
    WHERE ga.goal_id=ANY(v_goal_ids) OR ga.original_bonus_ledger_id=ANY(v_ledger_ids)
       OR ga.reversal_ledger_id=ANY(v_ledger_ids)
    UNION
    SELECT g.administrative_adjustment_operation_id FROM public.goals g
    WHERE g.customer_id=p_customer_id AND g.administrative_adjustment_operation_id IS NOT NULL
  ) op;$new$;
  IF position(v_old in v_execute)=0 THEN
    RAISE EXCEPTION 'Execution cleanup-operation anchor not found; refusing partial patch';
  END IF;
  v_execute := replace(v_execute,v_old,v_new);

  -- Shared archive batches are isolatable. Block only when a mixed batch has
  -- non-empty complex arrays whose ownership needs a dedicated reconciliation.
  v_old := $old$  IF EXISTS (
    SELECT 1
    FROM public.order_cleanup_archive target_archive
    JOIN public.order_cleanup_archive other_archive
      ON other_archive.operation_id=target_archive.operation_id
     AND other_archive.customer_id<>p_customer_id
    WHERE target_archive.customer_id=p_customer_id
  ) OR EXISTS (
    SELECT 1
    FROM public.order_cleanup_goal_adjustments ga
    JOIN public.goals other_goal ON other_goal.id=ga.goal_id
    WHERE ga.operation_id=ANY(v_operation_ids)
      AND other_goal.customer_id<>p_customer_id
  ) OR EXISTS (
    SELECT 1 FROM public.goals other_goal
    WHERE other_goal.administrative_adjustment_operation_id=ANY(v_operation_ids)
      AND other_goal.customer_id<>p_customer_id
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('A previous cleanup operation also contains another customer''s archived data; it must be separated before this customer can be erased.');
  END IF;$old$;
  v_new := $new$  IF EXISTS (
    SELECT 1
    FROM public.order_cleanup_operations op
    WHERE op.id=ANY(v_operation_ids)
      AND (
        jsonb_array_length(coalesce(op.preview_snapshot->'goal_effects','[]'::jsonb))>0
        OR jsonb_array_length(coalesce(op.preview_snapshot->'payment_allocations','[]'::jsonb))>0
        OR jsonb_array_length(coalesce(op.preview_snapshot->'dependent_replacement_items','[]'::jsonb))>0
      )
      AND (
        EXISTS (SELECT 1 FROM public.order_cleanup_archive a
          WHERE a.operation_id=op.id AND a.customer_id<>p_customer_id)
        OR EXISTS (SELECT 1 FROM public.order_cleanup_goal_adjustments ga
          JOIN public.goals g ON g.id=ga.goal_id
          WHERE ga.operation_id=op.id AND g.customer_id<>p_customer_id)
        OR EXISTS (SELECT 1 FROM public.goals g
          WHERE g.administrative_adjustment_operation_id=op.id AND g.customer_id<>p_customer_id)
      )
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('A shared cleanup operation contains goal, allocation, or replacement effects that require a dedicated ownership review.');
  END IF;$new$;
  IF position(v_old in v_preview)=0 THEN
    RAISE EXCEPTION 'Preview shared-operation blocker anchor not found; refusing partial patch';
  END IF;
  v_preview := replace(v_preview,v_old,v_new);

  -- Shared operation rows are not owned by one customer. Delete only goal-adjustment
  -- rows tied to this customer's goals/ledger; keep other customers' rows intact.
  v_old := $old$  DELETE FROM public.order_cleanup_goal_adjustments
   WHERE goal_id=ANY(v_goal_ids) OR operation_id=ANY(v_operation_ids)
      OR original_bonus_ledger_id=ANY(v_ledger_ids) OR reversal_ledger_id=ANY(v_ledger_ids);$old$;
  v_new := $new$  DELETE FROM public.order_cleanup_goal_adjustments
   WHERE goal_id=ANY(v_goal_ids)
      OR original_bonus_ledger_id=ANY(v_ledger_ids) OR reversal_ledger_id=ANY(v_ledger_ids);$new$;
  IF position(v_old in v_execute)=0 THEN
    RAISE EXCEPTION 'Goal-adjustment deletion anchor not found; refusing partial patch';
  END IF;
  v_execute := replace(v_execute,v_old,v_new);

  -- Do not include every adjustment row in the target entity set merely because
  -- its parent operation was shared.
  v_old := $old$      || coalesce((SELECT array_agg(id) FROM public.order_cleanup_goal_adjustments
        WHERE goal_id=ANY(v_goal_ids) OR operation_id=ANY(v_operation_ids)
           OR original_bonus_ledger_id=ANY(v_ledger_ids) OR reversal_ledger_id=ANY(v_ledger_ids)),'{}'::uuid[])$old$;
  v_new := $new$      || coalesce((SELECT array_agg(id) FROM public.order_cleanup_goal_adjustments
        WHERE goal_id=ANY(v_goal_ids)
           OR original_bonus_ledger_id=ANY(v_ledger_ids) OR reversal_ledger_id=ANY(v_ledger_ids)),'{}'::uuid[])$new$;
  IF position(v_old in v_execute)=0 THEN
    RAISE EXCEPTION 'Entity-ID cleanup anchor not found; refusing partial patch';
  END IF;
  v_execute := replace(v_execute,v_old,v_new);

  -- Scrub the target customer's details from the batch snapshot before deleting
  -- its archive rows. Other customers' archived details and totals remain.
  v_old := $old$  DELETE FROM public.order_cleanup_archive
   WHERE customer_id=p_customer_id OR original_entity_id=ANY(v_order_ids) OR original_entity_id=ANY(v_item_ids);$old$;
  v_new := $new$  FOR v_hash IN SELECT unnest(v_operation_ids)::text LOOP
    PERFORM public.admin_scrub_shared_cleanup_operation(v_hash::uuid,p_customer_id,v_order_ids,v_item_ids);
  END LOOP;
  DELETE FROM public.order_cleanup_archive
   WHERE customer_id=p_customer_id OR original_entity_id=ANY(v_order_ids) OR original_entity_id=ANY(v_item_ids);$new$;
  IF position(v_old in v_execute)=0 THEN
    RAISE EXCEPTION 'Archive deletion anchor not found; refusing partial patch';
  END IF;
  v_execute := replace(v_execute,v_old,v_new);

  -- Keep the operation row whenever any archive, adjustment, or surviving goal
  -- still references it (all three tables have real foreign keys).
  v_old := $old$  DELETE FROM public.order_cleanup_operations WHERE id=ANY(v_operation_ids);$old$;
  v_new := $new$  DELETE FROM public.order_cleanup_operations op
   WHERE op.id=ANY(v_operation_ids)
     AND NOT EXISTS (SELECT 1 FROM public.order_cleanup_archive a WHERE a.operation_id=op.id)
     AND NOT EXISTS (SELECT 1 FROM public.order_cleanup_goal_adjustments ga WHERE ga.operation_id=op.id)
     AND NOT EXISTS (SELECT 1 FROM public.goals g WHERE g.administrative_adjustment_operation_id=op.id);$new$;
  IF position(v_old in v_execute)=0 THEN
    RAISE EXCEPTION 'Operation-row deletion anchor not found; refusing partial patch';
  END IF;
  v_execute := replace(v_execute,v_old,v_new);

  EXECUTE v_preview;
  EXECUTE v_execute;
END;
$patch$;

COMMIT;
