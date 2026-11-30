BEGIN;

-- Deep customer deletion. The normal sync feed is retained as the device
-- invalidation mechanism, but DELETE events created by this operation carry
-- only opaque row IDs and versions, never the deleted row's old payload.
CREATE TABLE IF NOT EXISTS public.customer_deep_delete_storage_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text NOT NULL,
  object_path text NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  UNIQUE(bucket_id, object_path)
);
ALTER TABLE public.customer_deep_delete_storage_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.customer_deep_delete_storage_queue FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.customer_deep_delete_storage_queue TO service_role;

CREATE OR REPLACE FUNCTION public.trg_change_capture()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_payload jsonb;
  v_id uuid;
  v_version integer;
  v_action text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_id := OLD.id;
    v_version := NULLIF(to_jsonb(OLD)->>'version','')::integer;
    v_action := 'DELETE';
    IF current_setting('app.customer_deep_delete', true) = 'on' THEN
      v_payload := jsonb_build_object('id',v_id,'version',v_version);
    ELSE
      v_payload := to_jsonb(OLD);
    END IF;
  ELSE
    v_payload := to_jsonb(NEW);
    v_id := NEW.id;
    v_version := NULLIF(v_payload->>'version','')::integer;
    v_action := CASE WHEN TG_OP='INSERT' THEN 'INSERT' ELSE 'UPDATE' END;
  END IF;

  PERFORM public.record_canonical_change(TG_TABLE_NAME,v_id,v_action,v_payload,v_version);
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;

-- The existing financial-ledger immutability guard remains in force for every
-- normal operation. Only the private, Super-Admin-checked deep-delete RPC may
-- set this transaction-local flag while physically purging one customer's data.
-- A stale offline CREATE_CUSTOMER command must not recreate a customer whose
-- opaque DELETE tombstone is still in the canonical feed.
CREATE OR REPLACE FUNCTION public.admin_search_customers_for_deep_delete(
  p_query text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_role text;
  v_query text := lower(trim(coalesce(p_query,'')));
  v_rows jsonb;
  v_total integer;
BEGIN
  v_admin_id := public._cp_assert_active_admin_permission(NULL);
  SELECT a.role INTO v_role FROM public.admins a
   WHERE a.id=v_admin_id AND a.is_active IS TRUE AND a.disabled_at IS NULL;
  IF upper(replace(trim(coalesce(v_role,'')), ' ', '_')) <> 'SUPER_ADMIN' THEN
    RAISE EXCEPTION 'Super Admin only' USING ERRCODE='42501';
  END IF;

  SELECT count(*)::integer INTO v_total
  FROM public.customers c
  WHERE v_query='' OR lower(c.name) LIKE '%'||v_query||'%'
     OR lower(coalesce(c.phone,'')) LIKE '%'||v_query||'%'
     OR c.id::text ILIKE '%'||v_query||'%';

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id',q.id,'name',q.name,'phone',q.phone,'status',q.status,
    'is_active',q.is_active,'created_at',q.created_at
  ) ORDER BY q.created_at DESC,q.id),'[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT c.id,c.name,c.phone,c.status,c.is_active,c.created_at
    FROM public.customers c
    WHERE v_query='' OR lower(c.name) LIKE '%'||v_query||'%'
       OR lower(coalesce(c.phone,'')) LIKE '%'||v_query||'%'
       OR c.id::text ILIKE '%'||v_query||'%'
    ORDER BY c.created_at DESC,c.id
    LIMIT 100
  ) q;

  RETURN jsonb_build_object('customers',v_rows,'total',v_total,'limit',100);
END;
$function$;

-- Some customer-owned support tables intentionally have no direct FK.
-- This guard prevents stale/offline operations from recreating their rows
-- after the parent customer (or order for QR tokens) has been deleted.
CREATE OR REPLACE FUNCTION public.guard_customer_linked_reference()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_row jsonb := to_jsonb(NEW);
  v_customer_id uuid;
  v_order_id uuid;
  v_kind text;
BEGIN
  IF TG_TABLE_NAME='qr_tokens' THEN
    v_kind := upper(coalesce(v_row->>'token_type',''));
    IF v_kind='CUSTOMER' THEN
      v_customer_id := nullif(v_row->>'target_id','')::uuid;
    ELSIF v_kind='ORDER' THEN
      v_order_id := nullif(v_row->>'target_id','')::uuid;
    END IF;
  ELSIF TG_TABLE_NAME IN ('account_biometric_credentials','account_biometric_challenges') THEN
    IF lower(coalesce(v_row->>'account_type',''))='customer' THEN
      v_customer_id := nullif(v_row->>'subject_id','')::uuid;
    END IF;
  ELSE
    v_customer_id := nullif(v_row->>'customer_id','')::uuid;
  END IF;

  IF v_customer_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.customers c WHERE c.id=v_customer_id
  ) THEN
    RAISE EXCEPTION 'CUSTOMER_NOT_FOUND: linked customer was deleted'
      USING ERRCODE='23503';
  END IF;
  IF v_order_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.orders o WHERE o.id=v_order_id
  ) THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: linked order was deleted'
      USING ERRCODE='23503';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_guard_wallet_account_customer ON public.wallet_accounts;
CREATE TRIGGER trg_guard_wallet_account_customer
BEFORE INSERT OR UPDATE OF customer_id ON public.wallet_accounts
FOR EACH ROW EXECUTE FUNCTION public.guard_customer_linked_reference();

DROP TRIGGER IF EXISTS trg_guard_wallet_activation_customer ON public.wallet_activation_requests;
CREATE TRIGGER trg_guard_wallet_activation_customer
BEFORE INSERT OR UPDATE OF customer_id ON public.wallet_activation_requests
FOR EACH ROW EXECUTE FUNCTION public.guard_customer_linked_reference();

DROP TRIGGER IF EXISTS trg_guard_wallet_entitlement_customer ON public.wallet_service_entitlements;
CREATE TRIGGER trg_guard_wallet_entitlement_customer
BEFORE INSERT OR UPDATE OF customer_id ON public.wallet_service_entitlements
FOR EACH ROW EXECUTE FUNCTION public.guard_customer_linked_reference();

DROP TRIGGER IF EXISTS trg_guard_customer_biometric_credentials ON public.account_biometric_credentials;
CREATE TRIGGER trg_guard_customer_biometric_credentials
BEFORE INSERT OR UPDATE OF account_type,subject_id ON public.account_biometric_credentials
FOR EACH ROW EXECUTE FUNCTION public.guard_customer_linked_reference();

DROP TRIGGER IF EXISTS trg_guard_customer_biometric_challenges ON public.account_biometric_challenges;
CREATE TRIGGER trg_guard_customer_biometric_challenges
BEFORE INSERT OR UPDATE OF account_type,subject_id ON public.account_biometric_challenges
FOR EACH ROW EXECUTE FUNCTION public.guard_customer_linked_reference();

DROP TRIGGER IF EXISTS trg_guard_qr_token_target ON public.qr_tokens;
CREATE TRIGGER trg_guard_qr_token_target
BEFORE INSERT OR UPDATE OF token_type,target_id ON public.qr_tokens
FOR EACH ROW EXECUTE FUNCTION public.guard_customer_linked_reference();

REVOKE ALL ON FUNCTION public.guard_customer_linked_reference() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.reject_recreation_of_deleted_customer()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.change_log cl
    WHERE cl.entity_type='customers'
      AND cl.entity_id=NEW.id
      AND cl.action='DELETE'
  ) THEN
    RAISE EXCEPTION 'CUSTOMER_ID_TOMBSTONED: this customer identity was permanently deleted'
      USING ERRCODE='P0001';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_reject_deleted_customer_recreation ON public.customers;
CREATE TRIGGER trg_reject_deleted_customer_recreation
BEFORE INSERT ON public.customers
FOR EACH ROW EXECUTE FUNCTION public.reject_recreation_of_deleted_customer();

CREATE OR REPLACE FUNCTION public.prevent_goal_bonus_ledger_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public'
AS $function$
BEGIN
  IF current_setting('app.customer_deep_delete', true) = 'on'
     AND current_user = 'postgres'
     AND TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF OLD.event_type = 'BONUS' THEN
    RAISE EXCEPTION 'Goal BONUS ledger entries are immutable; post a reversal entry instead'
      USING ERRCODE = 'P0001';
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_preview_customer_deep_delete(
  p_customer_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_role text;
  v_customer public.customers%ROWTYPE;
  v_auth_user_id uuid;
  v_login_email text;
  v_order_ids uuid[] := '{}'::uuid[];
  v_item_ids uuid[] := '{}'::uuid[];
  v_payment_ids uuid[] := '{}'::uuid[];
  v_ledger_ids uuid[] := '{}'::uuid[];
  v_goal_ids uuid[] := '{}'::uuid[];
  v_goal_request_ids uuid[] := '{}'::uuid[];
  v_qr_ids uuid[] := '{}'::uuid[];
  v_wallet_ids uuid[] := '{}'::uuid[];
  v_entity_ids uuid[] := '{}'::uuid[];
  v_operation_ids uuid[] := '{}'::uuid[];
  v_fingerprint jsonb;
  v_result jsonb;
  v_blockers jsonb := '[]'::jsonb;
BEGIN
  v_admin_id := public._cp_assert_active_admin_permission(NULL);
  SELECT a.role INTO v_role FROM public.admins a
   WHERE a.id=v_admin_id AND a.is_active IS TRUE AND a.disabled_at IS NULL;
  IF upper(replace(trim(coalesce(v_role,'')), ' ', '_')) <> 'SUPER_ADMIN' THEN
    RAISE EXCEPTION 'Super Admin only' USING ERRCODE='42501';
  END IF;
  IF p_customer_id IS NULL THEN RAISE EXCEPTION 'Customer ID is required' USING ERRCODE='22023'; END IF;

  SELECT * INTO v_customer FROM public.customers WHERE id=p_customer_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('found',false,'already_deleted',true,'customer_id',p_customer_id);
  END IF;

  SELECT l.auth_user_id,l.login_email INTO v_auth_user_id,v_login_email
  FROM public.customer_account_links l WHERE l.customer_id=p_customer_id LIMIT 1;

  IF v_auth_user_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.admins a WHERE a.auth_user_id=v_auth_user_id
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('The linked Auth identity is also assigned to an admin account; it cannot be safely removed.');
  END IF;

  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_order_ids
  FROM public.orders WHERE customer_id=p_customer_id;
  SELECT coalesce(array_agg(i.id ORDER BY i.id),'{}'::uuid[]) INTO v_item_ids
  FROM public.order_items i JOIN public.orders o ON o.id=i.order_id
  WHERE o.customer_id=p_customer_id;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_payment_ids
  FROM public.payments WHERE customer_id=p_customer_id;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_ledger_ids
  FROM public.financial_ledger WHERE customer_id=p_customer_id;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_goal_ids
  FROM public.goals WHERE customer_id=p_customer_id;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_goal_request_ids
  FROM public.goal_requests WHERE customer_id=p_customer_id;
  IF EXISTS (
    SELECT 1 FROM public.qr_payment_submissions q
    WHERE q.customer_id=p_customer_id AND nullif(q.receipt_url,'') IS NOT NULL
      AND q.receipt_url !~ '/storage/v1/object/(public|sign|authenticated)/[^/]+/[^?]+'
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('One or more receipt URLs are not recognized as Supabase Storage objects; delete those files manually before deep deletion.');
  END IF;

  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_qr_ids
  FROM public.qr_tokens
  WHERE (token_type='CUSTOMER' AND target_id=p_customer_id) OR id IN (
    SELECT qr_token_id FROM public.orders WHERE customer_id=p_customer_id AND qr_token_id IS NOT NULL
  );
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_wallet_ids
  FROM public.wallet_accounts WHERE customer_id=p_customer_id;

  IF EXISTS (
    SELECT 1 FROM public.financial_ledger x
    WHERE x.linked_ledger_id = ANY(v_ledger_ids)
      AND x.customer_id IS DISTINCT FROM p_customer_id
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('A financial ledger entry belonging to another customer references this customer ledger; financial integrity review is required.');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.payment_allocations pa
    LEFT JOIN public.payments p ON p.id=pa.payment_id
    LEFT JOIN public.orders o ON o.id=pa.order_id
    LEFT JOIN public.order_items i ON i.id=pa.order_item_id
    LEFT JOIN public.orders io ON io.id=i.order_id
    WHERE
      (pa.payment_id=ANY(v_payment_ids)
        AND (pa.order_id IS NOT NULL OR pa.order_item_id IS NOT NULL)
        AND coalesce(o.customer_id,io.customer_id) IS DISTINCT FROM p_customer_id)
      OR
      ((pa.order_id=ANY(v_order_ids) OR pa.order_item_id=ANY(v_item_ids))
        AND p.customer_id IS DISTINCT FROM p_customer_id)
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('A payment allocation crosses customer ownership; correct the allocation before deleting this customer.');
  END IF;

  SELECT coalesce(array_agg(DISTINCT op.operation_id ORDER BY op.operation_id),'{}'::uuid[])
    INTO v_operation_ids
  FROM (
    SELECT a.operation_id FROM public.order_cleanup_archive a
    WHERE a.customer_id=p_customer_id
       OR a.original_entity_id=ANY(v_order_ids)
       OR a.original_entity_id=ANY(v_item_ids)
    UNION
    SELECT ga.operation_id FROM public.order_cleanup_goal_adjustments ga
    WHERE ga.goal_id=ANY(v_goal_ids)
       OR ga.original_bonus_ledger_id=ANY(v_ledger_ids)
       OR ga.reversal_ledger_id=ANY(v_ledger_ids)
    UNION
    SELECT g.administrative_adjustment_operation_id FROM public.goals g
    WHERE g.customer_id=p_customer_id AND g.administrative_adjustment_operation_id IS NOT NULL
  ) op;

  IF EXISTS (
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
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.wallet_transactions wt
    JOIN public.wallet_accounts source_wallet ON source_wallet.id=wt.source_wallet_id
    JOIN public.wallet_accounts destination_wallet ON destination_wallet.id=wt.destination_wallet_id
    WHERE (source_wallet.customer_id=p_customer_id AND destination_wallet.customer_id IS DISTINCT FROM p_customer_id)
       OR (destination_wallet.customer_id=p_customer_id AND source_wallet.customer_id IS DISTINCT FROM p_customer_id)
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('A wallet transfer connects this customer to another customer; resolve it first so the other customer''s wallet history and balance are not changed.');
  END IF;



  v_entity_ids := ARRAY(
    SELECT DISTINCT x FROM unnest(
      ARRAY[p_customer_id] || v_order_ids || v_item_ids || v_payment_ids ||
      v_ledger_ids || v_goal_ids || v_goal_request_ids || v_qr_ids
    ) x WHERE x IS NOT NULL
  );
  v_entity_ids := v_entity_ids || ARRAY(
    SELECT DISTINCT x FROM unnest(
      coalesce((SELECT array_agg(id) FROM public.payment_allocations
        WHERE payment_id=ANY(v_payment_ids) OR order_id=ANY(v_order_ids) OR order_item_id=ANY(v_item_ids)),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.qr_payment_submissions WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_activity WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.notifications WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_requests WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_delivery_push_logs WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_history_access_requests WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_jawwal_biometric_authorizations WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.account_biometric_credentials WHERE account_type='customer' AND subject_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.account_biometric_challenges WHERE account_type='customer' AND subject_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_push_subscriptions WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.native_push_devices WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.sarah_ai_financial_reconciliation_runs WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(request_id) FROM public.sarah_ai_task_history
        WHERE steps::text LIKE '%'||p_customer_id::text||'%' OR auth_user_id=v_auth_user_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(request_id) FROM public.sarah_ai_action_idempotency WHERE auth_user_id=v_auth_user_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(request_id) FROM public.sarah_ai_tasks WHERE auth_user_id=v_auth_user_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.wallet_transactions
        WHERE customer_id=p_customer_id OR source_wallet_id=ANY(v_wallet_ids) OR destination_wallet_id=ANY(v_wallet_ids)
           OR created_by_auth_user_id=v_auth_user_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.wallet_activation_requests WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.order_customer_transfer_operations
        WHERE source_customer_id=p_customer_id OR target_customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.order_cleanup_archive
        WHERE customer_id=p_customer_id OR original_entity_id=ANY(v_order_ids) OR original_entity_id=ANY(v_item_ids)),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.order_cleanup_goal_adjustments
        WHERE goal_id=ANY(v_goal_ids) OR operation_id=ANY(v_operation_ids)
           OR original_bonus_ledger_id=ANY(v_ledger_ids) OR reversal_ledger_id=ANY(v_ledger_ids)),'{}'::uuid[])
      || v_operation_ids
    ) x WHERE x IS NOT NULL
  );
 

  IF EXISTS (
    SELECT 1 FROM public.processed_commands pc
    WHERE pc.result_payload::text LIKE '%'||p_customer_id::text||'%'
      AND (
        pc.aggregate_id IS NULL
        OR NOT (pc.aggregate_id=ANY(v_entity_ids))
        OR EXISTS (
          SELECT 1 FROM public.customers other_customer
          WHERE other_customer.id<>p_customer_id
            AND pc.result_payload::text LIKE '%'||other_customer.id::text||'%'
        )
      )
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('A command result combines this customer with another aggregate; review the shared operation before deletion.');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.change_log cl
    WHERE cl.payload::text LIKE '%'||p_customer_id::text||'%'
      AND EXISTS (
        SELECT 1 FROM public.customers other_customer
        WHERE other_customer.id<>p_customer_id
          AND cl.payload::text LIKE '%'||other_customer.id::text||'%'
      )
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('A change-feed record contains multiple customers; review the shared record before deletion.');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.sarah_ai_tasks t
    WHERE t.auth_user_id=v_auth_user_id
      AND EXISTS (
        SELECT 1 FROM public.customers other_customer
        WHERE other_customer.id<>p_customer_id
          AND t.state::text LIKE '%'||other_customer.id::text||'%'
      )
  ) OR EXISTS (
    SELECT 1 FROM public.sarah_ai_action_idempotency a
    WHERE a.auth_user_id=v_auth_user_id
      AND (a.request_payload::text LIKE '%'||p_customer_id::text||'%' OR a.result::text LIKE '%'||p_customer_id::text||'%')
      AND EXISTS (
        SELECT 1 FROM public.customers other_customer
        WHERE other_customer.id<>p_customer_id
          AND (a.request_payload::text LIKE '%'||other_customer.id::text||'%'
            OR a.result::text LIKE '%'||other_customer.id::text||'%')
      )
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('A Sarah AI task or action record contains multiple customers; review the shared record before deletion.');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.sarah_ai_task_history h
    WHERE (h.steps::text LIKE '%'||p_customer_id::text||'%' OR h.auth_user_id=v_auth_user_id)
      AND EXISTS (
        SELECT 1 FROM public.customers other_customer
        WHERE other_customer.id<>p_customer_id
          AND h.steps::text LIKE '%'||other_customer.id::text||'%'
      )
  ) THEN
    v_blockers := v_blockers || jsonb_build_array('A Sarah AI task history contains multiple customers; separate the task record before deletion.');
  END IF;

  v_fingerprint := jsonb_build_object(
    'customer_id',p_customer_id,
    'customer_row',jsonb_build_object('name',v_customer.name,'phone',v_customer.phone,'status',v_customer.status,'version',v_customer.version),
    'linked_auth_user_id',v_auth_user_id,'linked_login_email',v_login_email,
    'related_entity_ids',v_entity_ids,
    'orders',v_order_ids,'items',v_item_ids,'payments',v_payment_ids,
    'ledger',v_ledger_ids,'goals',v_goal_ids,'goal_requests',v_goal_request_ids,
    'qr_tokens',v_qr_ids,'wallets',v_wallet_ids,'cleanup_operations',v_operation_ids,
    'allocations',coalesce((SELECT array_agg(id ORDER BY id) FROM public.payment_allocations
      WHERE payment_id=ANY(v_payment_ids) OR order_id=ANY(v_order_ids) OR order_item_id=ANY(v_item_ids)),'{}'::uuid[]),
    'receipt_submissions',coalesce((SELECT array_agg(id ORDER BY id) FROM public.qr_payment_submissions WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'wallet_transactions',coalesce((SELECT array_agg(id ORDER BY id) FROM public.wallet_transactions
      WHERE customer_id=p_customer_id OR source_wallet_id=ANY(v_wallet_ids) OR destination_wallet_id=ANY(v_wallet_ids)
         OR created_by_auth_user_id=v_auth_user_id),'{}'::uuid[]),
    'account_events',coalesce((SELECT array_agg(id ORDER BY id) FROM public.customer_account_events WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'account_resets',coalesce((SELECT array_agg(id ORDER BY id) FROM public.customer_account_reset_requests WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'account_sessions',coalesce((SELECT array_agg(session_id ORDER BY session_id) FROM public.customer_account_sessions WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'customer_activity',coalesce((SELECT array_agg(id ORDER BY id) FROM public.customer_activity WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'delivery_logs',coalesce((SELECT array_agg(id ORDER BY id) FROM public.customer_delivery_push_logs WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'history_requests',coalesce((SELECT array_agg(id ORDER BY id) FROM public.customer_history_access_requests WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'biometric_authorizations',coalesce((SELECT array_agg(id ORDER BY id) FROM public.customer_jawwal_biometric_authorizations WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'push_subscriptions',coalesce((SELECT array_agg(id ORDER BY id) FROM public.customer_push_subscriptions WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'customer_requests',coalesce((SELECT array_agg(id ORDER BY id) FROM public.customer_requests WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'native_push_devices',coalesce((SELECT array_agg(id ORDER BY id) FROM public.native_push_devices WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'notifications',coalesce((SELECT array_agg(id ORDER BY id) FROM public.notifications WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'sarah_reconciliation',coalesce((SELECT array_agg(id ORDER BY id) FROM public.sarah_ai_financial_reconciliation_runs WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'sarah_lookup',coalesce((SELECT array_agg(auth_user_id::text||':'||auth_session_id::text||':'||customer_code ORDER BY auth_user_id,auth_session_id) FROM public.sarah_ai_customer_lookup_proofs WHERE customer_id=p_customer_id OR auth_user_id=v_auth_user_id),'{}'::text[]),
    'sarah_task_requests',coalesce((SELECT array_agg(request_id ORDER BY request_id) FROM public.sarah_ai_task_history WHERE steps::text LIKE '%'||p_customer_id::text||'%' OR auth_user_id=v_auth_user_id),'{}'::uuid[]),
    'sarah_action_requests',coalesce((SELECT array_agg(request_id ORDER BY request_id) FROM public.sarah_ai_action_idempotency WHERE auth_user_id=v_auth_user_id),'{}'::uuid[]),
    'sarah_tasks',coalesce((SELECT array_agg(request_id ORDER BY request_id) FROM public.sarah_ai_tasks WHERE auth_user_id=v_auth_user_id),'{}'::uuid[]),
    'sarah_usage',coalesce((SELECT array_agg(quota_type||':'||window_seconds::text||':'||window_started_at::text||':'||request_count::text ORDER BY quota_type,window_seconds,window_started_at) FROM public.sarah_ai_usage_windows WHERE actor_auth_user_id=v_auth_user_id),'{}'::text[]),
    'wallet_activation',coalesce((SELECT array_agg(id ORDER BY id) FROM public.wallet_activation_requests WHERE customer_id=p_customer_id),'{}'::uuid[]),
    'wallet_entitlements',coalesce((SELECT array_agg(service_key ORDER BY service_key) FROM public.wallet_service_entitlements WHERE customer_id=p_customer_id),'{}'::text[]),
    'transfer_operations',coalesce((SELECT array_agg(id ORDER BY id) FROM public.order_customer_transfer_operations WHERE source_customer_id=p_customer_id OR target_customer_id=p_customer_id),'{}'::uuid[]),
    'cleanup_archive',coalesce((SELECT array_agg(id ORDER BY id) FROM public.order_cleanup_archive WHERE customer_id=p_customer_id OR original_entity_id=ANY(v_order_ids) OR original_entity_id=ANY(v_item_ids)),'{}'::uuid[]),
    'processed_commands',coalesce((SELECT array_agg(command_id ORDER BY command_id) FROM public.processed_commands WHERE aggregate_id=ANY(v_entity_ids) OR result_payload::text LIKE '%'||p_customer_id::text||'%'),'{}'::uuid[]),
    'rate_limit_keys',coalesce((SELECT array_agg(rate_key ORDER BY rate_key) FROM public.customer_account_rate_limits WHERE rate_key IN (p_customer_id::text,coalesce(v_login_email,''),coalesce(v_customer.phone,''))),'{}'::text[]),
    'biometric_credentials',coalesce((SELECT array_agg(id ORDER BY id) FROM public.account_biometric_credentials WHERE account_type='customer' AND subject_id=p_customer_id),'{}'::uuid[]),
    'biometric_challenges',coalesce((SELECT array_agg(id ORDER BY id) FROM public.account_biometric_challenges WHERE account_type='customer' AND subject_id=p_customer_id),'{}'::uuid[]),
    'blockers',v_blockers
  );

  v_result := jsonb_build_object(
    'found',true,
    'customer',jsonb_build_object('id',v_customer.id,'name',v_customer.name,'phone',v_customer.phone,'status',v_customer.status),
    'counts',jsonb_build_object(
      'orders',cardinality(v_order_ids),
      'order_items',cardinality(v_item_ids),
      'payments',cardinality(v_payment_ids),
      'financial_ledger',cardinality(v_ledger_ids),
      'goals',cardinality(v_goal_ids),
      'goal_requests',cardinality(v_goal_request_ids),
      'qr_tokens',cardinality(v_qr_ids),
      'payment_allocations',(SELECT count(*) FROM public.payment_allocations WHERE payment_id=ANY(v_payment_ids) OR order_id=ANY(v_order_ids) OR order_item_id=ANY(v_item_ids)),
      'account_records',(SELECT count(*) FROM public.customer_account_links WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.customer_account_sessions WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.customer_account_events WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.customer_account_reset_requests WHERE customer_id=p_customer_id),
      'activity_and_notifications',(SELECT count(*) FROM public.customer_activity WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.notifications WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.customer_requests WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.customer_delivery_push_logs WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.customer_history_access_requests WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.customer_jawwal_biometric_authorizations WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.customer_jawwal_biometric_guard WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.account_biometric_credentials WHERE account_type='customer' AND subject_id=p_customer_id)
        +(SELECT count(*) FROM public.account_biometric_challenges WHERE account_type='customer' AND subject_id=p_customer_id)
        +(SELECT count(*) FROM public.customer_push_subscriptions WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.native_push_devices WHERE customer_id=p_customer_id),
      'sarah_ai_records',(SELECT count(*) FROM public.sarah_ai_customer_lookup_proofs WHERE customer_id=p_customer_id OR auth_user_id=v_auth_user_id)
        +(SELECT count(*) FROM public.sarah_ai_financial_reconciliation_runs WHERE customer_id=p_customer_id OR auth_user_id=v_auth_user_id)
        +(SELECT count(*) FROM public.sarah_ai_task_history WHERE steps::text LIKE '%'||p_customer_id::text||'%' OR auth_user_id=v_auth_user_id)
        +(SELECT count(*) FROM public.sarah_ai_action_idempotency WHERE auth_user_id=v_auth_user_id)
        +(SELECT count(*) FROM public.sarah_ai_tasks WHERE auth_user_id=v_auth_user_id)
        +(SELECT count(*) FROM public.sarah_ai_usage_windows WHERE actor_auth_user_id=v_auth_user_id),
      'transfer_and_cleanup_history',(SELECT count(*) FROM public.order_customer_transfer_operations WHERE source_customer_id=p_customer_id OR target_customer_id=p_customer_id)
        +(SELECT count(*) FROM public.order_cleanup_archive WHERE customer_id=p_customer_id OR original_entity_id=ANY(v_order_ids) OR original_entity_id=ANY(v_item_ids))
        +(SELECT count(*) FROM public.order_cleanup_goal_adjustments WHERE goal_id=ANY(v_goal_ids) OR operation_id=ANY(v_operation_ids)),
      'wallet_accounts',cardinality(v_wallet_ids)
        +(SELECT count(*) FROM public.wallet_activation_requests WHERE customer_id=p_customer_id)
        +(SELECT count(*) FROM public.wallet_service_entitlements WHERE customer_id=p_customer_id),
      'wallet_transactions',(SELECT count(*) FROM public.wallet_transactions WHERE customer_id=p_customer_id OR source_wallet_id=ANY(v_wallet_ids) OR destination_wallet_id=ANY(v_wallet_ids) OR created_by_auth_user_id=v_auth_user_id),
      'receipt_files',(SELECT count(*) FROM public.qr_payment_submissions WHERE customer_id=p_customer_id AND nullif(receipt_url,'') IS NOT NULL)
    ),
    'blockers',v_blockers
  );
  RETURN v_result || jsonb_build_object('preview_hash',encode(digest(v_fingerprint::text,'sha256'),'hex'));
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_execute_customer_deep_delete(
  p_customer_id uuid,
  p_preview_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_admin_id uuid;
  v_role text;
  v_session_id uuid;
  v_customer public.customers%ROWTYPE;
  v_auth_user_id uuid;
  v_login_email text;
  v_preview jsonb;
  v_hash text;
  v_order_ids uuid[] := '{}'::uuid[];
  v_item_ids uuid[] := '{}'::uuid[];
  v_payment_ids uuid[] := '{}'::uuid[];
  v_ledger_ids uuid[] := '{}'::uuid[];
  v_goal_ids uuid[] := '{}'::uuid[];
  v_goal_request_ids uuid[] := '{}'::uuid[];
  v_qr_ids uuid[] := '{}'::uuid[];
  v_wallet_ids uuid[] := '{}'::uuid[];
  v_entity_ids uuid[] := '{}'::uuid[];
  v_operation_ids uuid[] := '{}'::uuid[];
  v_receipt_url text;
  v_match text[];
  v_deleted jsonb;
  v_pending_storage integer := 0;
  v_storage_before integer := 0;
BEGIN
  v_admin_id := public._cp_assert_active_admin_permission(NULL);
  SELECT a.role INTO v_role FROM public.admins a
   WHERE a.id=v_admin_id AND a.is_active IS TRUE AND a.disabled_at IS NULL;
  IF upper(replace(trim(coalesce(v_role,'')), ' ', '_')) <> 'SUPER_ADMIN' THEN
    RAISE EXCEPTION 'Super Admin only' USING ERRCODE='42501';
  END IF;
  IF p_customer_id IS NULL OR nullif(trim(p_preview_hash),'') IS NULL THEN
    RAISE EXCEPTION 'Customer ID and preview hash are required' USING ERRCODE='22023';
  END IF;

  v_session_id := nullif(auth.jwt()->>'session_id','')::uuid;
  IF v_session_id IS NULL THEN RAISE EXCEPTION 'Authenticated session id required' USING ERRCODE='28000'; END IF;
  PERFORM 1 FROM public.admin_bin_session_proofs proof
   WHERE proof.auth_session_id=v_session_id AND proof.auth_user_id=auth.uid()
     AND proof.expires_at>now() AND proof.verified_at>=now()-interval '5 minutes'
     AND proof.consumed_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Fresh BIN verification is required' USING ERRCODE='P0003'; END IF;
  UPDATE public.admin_bin_session_proofs SET consumed_at=now()
   WHERE auth_session_id=v_session_id AND auth_user_id=auth.uid()
     AND consumed_at IS NULL AND expires_at>now();

  SELECT * INTO v_customer FROM public.customers WHERE id=p_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok',true,'already_deleted',true,'customer_id',p_customer_id);
  END IF;

  v_preview := public.admin_preview_customer_deep_delete(p_customer_id);
  IF v_preview->>'preview_hash' IS DISTINCT FROM p_preview_hash THEN
    RAISE EXCEPTION 'Customer data changed after preview; refresh before confirming' USING ERRCODE='P0409';
  END IF;
  IF jsonb_array_length(coalesce(v_preview->'blockers','[]'::jsonb))>0 THEN
    RAISE EXCEPTION 'Deep deletion blocked: %',v_preview->'blockers' USING ERRCODE='P0001';
  END IF;

  SELECT l.auth_user_id,l.login_email INTO v_auth_user_id,v_login_email
    FROM public.customer_account_links l WHERE l.customer_id=p_customer_id LIMIT 1;
  IF v_auth_user_id IS NULL THEN
    SELECT s.auth_user_id INTO v_auth_user_id
    FROM public.customer_account_sessions s
    WHERE s.customer_id=p_customer_id AND s.auth_user_id IS NOT NULL LIMIT 1;
  END IF;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_order_ids FROM public.orders WHERE customer_id=p_customer_id;
  SELECT coalesce(array_agg(i.id ORDER BY i.id),'{}'::uuid[]) INTO v_item_ids
    FROM public.order_items i JOIN public.orders o ON o.id=i.order_id WHERE o.customer_id=p_customer_id;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_payment_ids FROM public.payments WHERE customer_id=p_customer_id;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_ledger_ids FROM public.financial_ledger WHERE customer_id=p_customer_id;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_goal_ids FROM public.goals WHERE customer_id=p_customer_id;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_goal_request_ids FROM public.goal_requests WHERE customer_id=p_customer_id;
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_qr_ids FROM public.qr_tokens
    WHERE target_id=p_customer_id OR id IN (SELECT qr_token_id FROM public.orders WHERE customer_id=p_customer_id AND qr_token_id IS NOT NULL);
  SELECT coalesce(array_agg(id ORDER BY id),'{}'::uuid[]) INTO v_wallet_ids FROM public.wallet_accounts WHERE customer_id=p_customer_id;
  SELECT coalesce(array_agg(DISTINCT a.operation_id ORDER BY a.operation_id),'{}'::uuid[])
    INTO v_operation_ids FROM public.order_cleanup_archive a
    WHERE a.customer_id=p_customer_id OR a.original_entity_id=ANY(v_order_ids) OR a.original_entity_id=ANY(v_item_ids);

  v_entity_ids := ARRAY(
    SELECT DISTINCT x FROM unnest(
      ARRAY[p_customer_id] || v_order_ids || v_item_ids || v_payment_ids ||
      v_ledger_ids || v_goal_ids || v_goal_request_ids || v_qr_ids
    ) x WHERE x IS NOT NULL
  );

  SELECT count(*)::integer INTO v_storage_before FROM public.customer_deep_delete_storage_queue;

  v_entity_ids := v_entity_ids || ARRAY(
    SELECT DISTINCT x FROM unnest(
      coalesce((SELECT array_agg(id) FROM public.payment_allocations
        WHERE payment_id=ANY(v_payment_ids) OR order_id=ANY(v_order_ids) OR order_item_id=ANY(v_item_ids)),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.qr_payment_submissions WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_activity WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.notifications WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_requests WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_delivery_push_logs WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_history_access_requests WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_jawwal_biometric_authorizations WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.account_biometric_credentials WHERE account_type='customer' AND subject_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.account_biometric_challenges WHERE account_type='customer' AND subject_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.customer_push_subscriptions WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.native_push_devices WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.sarah_ai_financial_reconciliation_runs WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(request_id) FROM public.sarah_ai_task_history
        WHERE steps::text LIKE '%'||p_customer_id::text||'%' OR auth_user_id=v_auth_user_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.wallet_transactions
        WHERE customer_id=p_customer_id OR source_wallet_id=ANY(v_wallet_ids) OR destination_wallet_id=ANY(v_wallet_ids)
           OR created_by_auth_user_id=v_auth_user_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.wallet_activation_requests WHERE customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.order_customer_transfer_operations
        WHERE source_customer_id=p_customer_id OR target_customer_id=p_customer_id),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.order_cleanup_archive
        WHERE customer_id=p_customer_id OR original_entity_id=ANY(v_order_ids) OR original_entity_id=ANY(v_item_ids)),'{}'::uuid[])
      || coalesce((SELECT array_agg(id) FROM public.order_cleanup_goal_adjustments
        WHERE goal_id=ANY(v_goal_ids) OR operation_id=ANY(v_operation_ids)
           OR original_bonus_ledger_id=ANY(v_ledger_ids) OR reversal_ledger_id=ANY(v_ledger_ids)),'{}'::uuid[])
      || v_operation_ids
    ) x WHERE x IS NOT NULL
  );

  -- All writes below are one PostgreSQL transaction. The flag is transaction-local
  -- and changes only the payload of DELETE events / the immutable-ledger guard.
  PERFORM set_config('app.customer_deep_delete','on',true);

  -- Preserve only storage object locations in a server-only queue; no customer ID,
  -- name, phone, payment amount, or receipt metadata is retained in the queue.
  FOR v_receipt_url IN
    SELECT receipt_url FROM public.qr_payment_submissions
    WHERE customer_id=p_customer_id AND nullif(receipt_url,'') IS NOT NULL
  LOOP
    v_match := regexp_match(v_receipt_url,'/storage/v1/object/(?:public|sign|authenticated)/([^/]+)/([^?]+)');
    IF v_match IS NOT NULL THEN
      INSERT INTO public.customer_deep_delete_storage_queue(bucket_id,object_path)
      VALUES(v_match[1],regexp_replace(v_match[2],'%2f','/','gi'))
      ON CONFLICT(bucket_id,object_path) DO NOTHING;
    END IF;
  END LOOP;

  -- Remove all customer-owned request, access, device, and notification records.
  DELETE FROM public.customer_account_events WHERE customer_id=p_customer_id;
  DELETE FROM public.customer_account_reset_requests WHERE customer_id=p_customer_id;
  DELETE FROM public.customer_account_sessions WHERE customer_id=p_customer_id;
  DELETE FROM public.customer_activity WHERE customer_id=p_customer_id;
  DELETE FROM public.customer_delivery_push_logs WHERE customer_id=p_customer_id;
  DELETE FROM public.customer_history_access_requests WHERE customer_id=p_customer_id;
  DELETE FROM public.customer_jawwal_biometric_authorizations WHERE customer_id=p_customer_id;
  DELETE FROM public.account_biometric_credentials WHERE account_type='customer' AND subject_id=p_customer_id;
  DELETE FROM public.account_biometric_challenges WHERE account_type='customer' AND subject_id=p_customer_id;
  DELETE FROM public.customer_jawwal_biometric_guard WHERE customer_id=p_customer_id;
  DELETE FROM public.customer_push_subscriptions WHERE customer_id=p_customer_id;
  DELETE FROM public.customer_requests WHERE customer_id=p_customer_id;
  DELETE FROM public.native_push_devices WHERE customer_id=p_customer_id;
  DELETE FROM public.notifications WHERE customer_id=p_customer_id;
  DELETE FROM public.sarah_ai_customer_lookup_proofs WHERE customer_id=p_customer_id OR auth_user_id=v_auth_user_id;
  DELETE FROM public.sarah_ai_financial_reconciliation_runs WHERE customer_id=p_customer_id OR auth_user_id=v_auth_user_id;
  DELETE FROM public.sarah_ai_task_history WHERE steps::text LIKE '%'||p_customer_id::text||'%' OR auth_user_id=v_auth_user_id;
  DELETE FROM public.sarah_ai_action_idempotency WHERE auth_user_id=v_auth_user_id;
  DELETE FROM public.sarah_ai_tasks WHERE auth_user_id=v_auth_user_id;
  DELETE FROM public.sarah_ai_usage_windows WHERE actor_auth_user_id=v_auth_user_id;

  -- Remove wallet transfers that touch this customer's wallet, then the wallets.
  DELETE FROM public.wallet_transactions
   WHERE customer_id=p_customer_id OR source_wallet_id=ANY(v_wallet_ids) OR destination_wallet_id=ANY(v_wallet_ids)
      OR created_by_auth_user_id=v_auth_user_id;
  DELETE FROM public.wallet_activation_requests WHERE customer_id=p_customer_id;
  DELETE FROM public.wallet_service_entitlements WHERE customer_id=p_customer_id;
  DELETE FROM public.wallet_accounts WHERE customer_id=p_customer_id;

  -- Remove stored operational/audit copies that embed the customer's identity.
  DELETE FROM public.order_cleanup_goal_adjustments
   WHERE goal_id=ANY(v_goal_ids) OR operation_id=ANY(v_operation_ids)
      OR original_bonus_ledger_id=ANY(v_ledger_ids) OR reversal_ledger_id=ANY(v_ledger_ids);
  DELETE FROM public.order_cleanup_archive
   WHERE customer_id=p_customer_id OR original_entity_id=ANY(v_order_ids) OR original_entity_id=ANY(v_item_ids);
  DELETE FROM public.order_customer_transfer_operations
   WHERE source_customer_id=p_customer_id OR target_customer_id=p_customer_id;

  DELETE FROM public.customer_account_links WHERE customer_id=p_customer_id;
  DELETE FROM public.customer_account_rate_limits
   WHERE rate_key IN (p_customer_id::text,coalesce(v_login_email,''),coalesce(v_customer.phone,''));

  DELETE FROM public.qr_payment_submissions WHERE customer_id=p_customer_id;
  DELETE FROM public.payment_allocations
   WHERE payment_id=ANY(v_payment_ids) OR order_id=ANY(v_order_ids) OR order_item_id=ANY(v_item_ids);
  DELETE FROM public.goal_requests WHERE customer_id=p_customer_id;
  DELETE FROM public.goals WHERE customer_id=p_customer_id;
  DELETE FROM public.order_cleanup_operations WHERE id=ANY(v_operation_ids);

  -- A surviving customer's replacement item must not retain a dangling link
  -- to an item belonging to the customer being erased.
  UPDATE public.order_items SET replacement_of_item_id=NULL
   WHERE replacement_of_item_id=ANY(v_item_ids) AND NOT (id=ANY(v_item_ids));

  DELETE FROM public.order_items WHERE id=ANY(v_item_ids);
  DELETE FROM public.orders WHERE id=ANY(v_order_ids);
  DELETE FROM public.qr_tokens WHERE id=ANY(v_qr_ids) OR (token_type='CUSTOMER' AND target_id=p_customer_id);
  DELETE FROM public.payments WHERE customer_id=p_customer_id;
  DELETE FROM public.financial_ledger WHERE customer_id=p_customer_id;
  DELETE FROM public.customers WHERE id=p_customer_id;

  -- Remove stale command idempotency payloads and all prior change-feed copies.
  DELETE FROM public.processed_commands
   WHERE aggregate_id=ANY(v_entity_ids);
  DELETE FROM public.change_log
   WHERE (entity_id=ANY(v_entity_ids) OR payload::text LIKE '%'||p_customer_id::text||'%')
     AND NOT (xmin=pg_current_xact_id()::xid AND action='DELETE');

  -- Delete the customer Auth identity only when it was exclusively linked to this
  -- customer. The preview blocks any identity also used by an administrator.
  IF v_auth_user_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.admins WHERE auth_user_id=v_auth_user_id) THEN
    DELETE FROM auth.users WHERE id=v_auth_user_id;
  END IF;

  SELECT greatest(count(*)::integer-v_storage_before,0) INTO v_pending_storage
  FROM public.customer_deep_delete_storage_queue;
  v_deleted := jsonb_build_object(
    'ok',true,'deleted',true,
    'customer_id',p_customer_id,
    'deleted_counts',v_preview->'counts',
    'pending_storage_cleanup',v_pending_storage,
    'sync_tombstones_retained',true
  );
  RETURN v_deleted;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_search_customers_for_deep_delete(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_preview_customer_deep_delete(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_execute_customer_deep_delete(uuid,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_search_customers_for_deep_delete(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_preview_customer_deep_delete(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_execute_customer_deep_delete(uuid,text) TO authenticated;

COMMIT;
