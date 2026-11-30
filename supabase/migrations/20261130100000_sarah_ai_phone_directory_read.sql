BEGIN;

-- One purpose-built, read-only query for the customer phone directory.
-- The result is bounded and contains only the two fields requested by the admin.
CREATE OR REPLACE FUNCTION public.sarah_ai_list_customers_with_phone(
  p_limit integer DEFAULT 200,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_limit integer := COALESCE(p_limit, 200);
  v_offset integer := COALESCE(p_offset, 0);
  v_total integer;
  v_rows jsonb;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public._cp_assert_active_admin_permission('customers:view');

  IF v_limit < 1 OR v_limit > 200 OR v_offset < 0 OR v_offset > 100000 THEN
    RAISE EXCEPTION 'Phone directory page must be 1-200 rows with a valid offset'
      USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.count(*)::integer
    INTO v_total
  FROM public.customers AS c
  WHERE c.deleted_at IS NULL
    AND COALESCE(c.status, '') <> 'DELETED'
    AND NULLIF(pg_catalog.btrim(c.phone), '') IS NOT NULL;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'customer_name', customer_name,
        'phone', phone
      ) ORDER BY customer_name, customer_id
    ),
    '[]'::jsonb
  )
  INTO v_rows
  FROM (
    SELECT
      c.id AS customer_id,
      pg_catalog.left(pg_catalog.regexp_replace(pg_catalog.btrim(c.name), '[[:cntrl:]]', ' ', 'g'), 80) AS customer_name,
      pg_catalog.left(pg_catalog.btrim(c.phone), 32) AS phone
    FROM public.customers AS c
    WHERE c.deleted_at IS NULL
      AND COALESCE(c.status, '') <> 'DELETED'
      AND NULLIF(pg_catalog.btrim(c.phone), '') IS NOT NULL
    ORDER BY c.name, c.id
    LIMIT v_limit OFFSET v_offset
  ) AS page;

  RETURN pg_catalog.jsonb_build_object(
    'customers', v_rows,
    'total_count', v_total,
    'returned_count', pg_catalog.jsonb_array_length(v_rows),
    'has_more', v_total > (v_offset + pg_catalog.jsonb_array_length(v_rows)),
    'next_offset', CASE
      WHEN v_total > (v_offset + pg_catalog.jsonb_array_length(v_rows))
      THEN v_offset + pg_catalog.jsonb_array_length(v_rows)
      ELSE NULL
    END
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_list_customers_with_phone(integer, integer)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_list_customers_with_phone(integer, integer)
  TO authenticated;

COMMIT;
