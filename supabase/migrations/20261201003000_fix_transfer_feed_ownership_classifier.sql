BEGIN;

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
        AND EXISTS (SELECT 1 FROM public.customers owner WHERE owner.id::text=owner_customer_id)
        AND (
          -- Source-side reversal: event is owned by the customer being erased
          -- and records the surviving target customer.
          (owner_customer_id=p_customer_id::text
            AND target_customer_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM public.customers target WHERE target.id::text=target_customer_id))
          OR
          -- Target-side rebook: event is owned by the survivor and identifies
          -- the erased source customer.
          (owner_customer_id<>p_customer_id::text
            AND source_customer_id=p_customer_id::text)
        )
        AND (
          nullif(payload->>'reference_id','') IS NULL
          OR (payload->>'reference_id')=ANY(coalesce(p_ledger_ids,'{}'::uuid[])::text[])
          OR NOT EXISTS (SELECT 1 FROM public.financial_ledger l WHERE l.id::text=payload->>'reference_id')
        )
      ) AS safely_separable
    FROM shared
  )
  SELECT jsonb_build_object(
    'shared_records',count(*),
    'safely_separable',count(*) FILTER (WHERE safely_separable IS TRUE),
    'blocked_records',count(*) FILTER (WHERE safely_separable IS DISTINCT FROM TRUE),
    'strategy','customer_owned_rows_removed_survivor_metadata_scrubbed'
  )
  FROM classified;
$function$;

COMMIT;
