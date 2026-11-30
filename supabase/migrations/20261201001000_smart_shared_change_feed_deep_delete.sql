BEGIN;

-- Classify shared change-feed rows by ownership. Known transfer ledger pairs can
-- be safely separated; every unknown multi-customer shape remains a hard blocker.
CREATE OR REPLACE FUNCTION public.admin_deep_delete_change_feed_assessment(
  p_customer_id uuid,
  p_ledger_ids uuid[]
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public','pg_temp'
AS $function$
  WITH shared AS (
    SELECT cl.*,
      cl.payload->>'customer_id' AS owner_customer_id,
      cl.payload->'metadata'->>'source_customer_id' AS source_customer_id,
      cl.payload->'metadata'->>'target_customer_id' AS target_customer_id
    FROM public.change_log cl
    WHERE cl.payload::text LIKE '%'||p_customer_id::text||'%'
      AND EXISTS (
        SELECT 1 FROM public.customers other_customer
        WHERE other_customer.id<>p_customer_id
          AND cl.payload::text LIKE '%'||other_customer.id::text||'%'
      )
  ), classified AS (
    SELECT *,
      (
        entity_type='financial_ledger'
        AND owner_customer_id IS NOT NULL
        AND (source_customer_id=p_customer_id::text OR target_customer_id=p_customer_id::text)
        AND EXISTS (SELECT 1 FROM public.customers owner WHERE owner.id::text=owner_customer_id)
        AND (
          nullif(payload->>'reference_id','') IS NULL
          OR (payload->>'reference_id')::text=ANY(coalesce(p_ledger_ids,'{}'::uuid[])::text[])
          OR NOT EXISTS (SELECT 1 FROM public.financial_ledger l WHERE l.id::text=payload->>'reference_id')
        )
      ) AS safely_separable
    FROM shared
  )
  SELECT jsonb_build_object(
    'shared_records',count(*),
    'safely_separable',count(*) FILTER (WHERE safely_separable),
    'blocked_records',count(*) FILTER (WHERE NOT safely_separable),
    'strategy','customer_owned_rows_removed_survivor_metadata_scrubbed'
  )
  FROM classified;
$function$;

CREATE OR REPLACE FUNCTION public.admin_scrub_shared_customer_change_feed(
  p_customer_id uuid,
  p_ledger_ids uuid[]
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public','pg_temp'
AS $function$
DECLARE
  v_count integer := 0;
BEGIN
  -- Preserve the surviving customer's own ledger event, while removing only
  -- references identifying the customer being erased and links to its ledger rows.
  UPDATE public.change_log cl
  SET payload =
    (CASE
      WHEN cl.payload->>'reference_id'=ANY(coalesce(p_ledger_ids,'{}'::uuid[])::text[])
        THEN cl.payload - 'reference_id'
      ELSE cl.payload
    END)
    || jsonb_build_object(
      'metadata',
      coalesce(cl.payload->'metadata','{}'::jsonb)
        - 'source_customer_id' - 'target_customer_id'
    )
    - CASE
        WHEN cl.payload->>'linked_ledger_id'=ANY(coalesce(p_ledger_ids,'{}'::uuid[])::text[])
          THEN 'linked_ledger_id'
        ELSE '__no_such_key__'
      END
  WHERE cl.entity_type='financial_ledger'
    AND cl.payload->>'customer_id' IS DISTINCT FROM p_customer_id::text
    AND (
      cl.payload->'metadata'->>'source_customer_id'=p_customer_id::text
      OR cl.payload->'metadata'->>'target_customer_id'=p_customer_id::text
      OR cl.payload->>'reference_id'=ANY(coalesce(p_ledger_ids,'{}'::uuid[])::text[])
      OR cl.payload->>'linked_ledger_id'=ANY(coalesce(p_ledger_ids,'{}'::uuid[])::text[])
    );
  GET DIAGNOSTICS v_count=ROW_COUNT;
  RETURN v_count;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_deep_delete_change_feed_assessment(uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.admin_scrub_shared_customer_change_feed(uuid,uuid[]) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE
  v_preview text;
  v_execute text;
  v_old text;
  v_new text;
BEGIN
  v_preview := pg_get_functiondef('public.admin_preview_customer_deep_delete(uuid)'::regprocedure);
  v_execute := pg_get_functiondef('public.admin_execute_customer_deep_delete(uuid,text)'::regprocedure);

  v_old := $old$  IF EXISTS (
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
  END IF;$old$;
  v_new := $new$  IF coalesce((public.admin_deep_delete_change_feed_assessment(p_customer_id,v_ledger_ids)->>'blocked_records')::integer,0)>0 THEN
    v_blockers := v_blockers || jsonb_build_array('Some shared change-feed records have an unknown or unsafe ownership pattern. The page identified them but will not alter another customer''s history.');
  END IF;$new$;
  IF position(v_old IN v_preview)=0 THEN
    RAISE EXCEPTION 'Shared change-feed blocker anchor not found; refusing to patch preview';
  END IF;
  v_preview := replace(v_preview,v_old,v_new);

  v_old := $old$    'related_entity_ids',v_entity_ids,$old$;
  v_new := $new$    'related_entity_ids',v_entity_ids,
    'change_feed_assessment',public.admin_deep_delete_change_feed_assessment(p_customer_id,v_ledger_ids),$new$;
  IF position(v_old IN v_preview)=0 THEN
    RAISE EXCEPTION 'Preview fingerprint anchor not found; refusing to patch';
  END IF;
  v_preview := replace(v_preview,v_old,v_new);

  v_old := $old$  RETURN v_result || jsonb_build_object('preview_hash',encode(digest(v_fingerprint::text,'sha256'),'hex'));$old$;
  v_new := $new$  RETURN v_result
    || jsonb_build_object('shared_change_feed',public.admin_deep_delete_change_feed_assessment(p_customer_id,v_ledger_ids))
    || jsonb_build_object('preview_hash',encode(digest(v_fingerprint::text,'sha256'),'hex'));$new$;
  IF position(v_old IN v_preview)=0 THEN
    RAISE EXCEPTION 'Preview response anchor not found; refusing to patch';
  END IF;
  v_preview := replace(v_preview,v_old,v_new);

  v_old := $old$  DELETE FROM public.change_log
   WHERE (entity_id=ANY(v_entity_ids) OR payload::text LIKE '%'||p_customer_id::text||'%')
     AND NOT (xmin=pg_current_xact_id()::xid AND action='DELETE');$old$;
  v_new := $new$  PERFORM public.admin_scrub_shared_customer_change_feed(p_customer_id,v_ledger_ids);
  DELETE FROM public.change_log
   WHERE (entity_id=ANY(v_entity_ids)
       OR payload->>'customer_id'=p_customer_id::text
       OR (payload::text LIKE '%'||p_customer_id::text||'%'
           AND NOT (entity_type='financial_ledger'
                    AND payload->>'customer_id' IS DISTINCT FROM p_customer_id::text)))
     AND NOT (xmin=pg_current_xact_id()::xid AND action='DELETE');$new$;
  IF position(v_old IN v_execute)=0 THEN
    RAISE EXCEPTION 'Change-feed cleanup anchor not found; refusing to patch execution';
  END IF;
  v_execute := replace(v_execute,v_old,v_new);

  EXECUTE v_preview;
  EXECUTE v_execute;
END;
$patch$;

COMMIT;
