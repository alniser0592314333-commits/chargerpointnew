BEGIN;

-- Search-only Arabic normalization. This deliberately folds a few common
-- spelling/keyboard variants for candidate discovery only; it never changes
-- the stored customer name or silently chooses a customer.
CREATE OR REPLACE FUNCTION public.sarah_ai_normalize_customer_lookup_text(p_text text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = ''
AS $function$
  SELECT pg_catalog.btrim(
    pg_catalog.regexp_replace(
      pg_catalog.regexp_replace(
        pg_catalog.translate(
          pg_catalog.regexp_replace(pg_catalog.lower(p_text), '[ًٌٍَُِّْٰـ]', '', 'g'),
          'أإآٱىةض',
          'اااايهد'
        ),
        '(^| )ال',
        '\1',
        'g'
      ),
      '\s+',
      ' ',
      'g'
    )
  );
$function$;

CREATE OR REPLACE FUNCTION public.sarah_ai_customer_name_edit_distance(
  p_left text,
  p_right text
)
RETURNS integer
LANGUAGE plpgsql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = ''
AS $function$
DECLARE
  v_left_length integer := pg_catalog.char_length(p_left);
  v_right_length integer := pg_catalog.char_length(p_right);
  v_previous integer[];
  v_current integer[];
  v_i integer;
  v_j integer;
  v_cost integer;
BEGIN
  IF v_left_length > 128 OR v_right_length > 128 THEN
    RETURN 1000;
  END IF;

  v_previous := ARRAY(
    SELECT value
    FROM pg_catalog.generate_series(0, v_right_length) AS series(value)
  );

  FOR v_i IN 1..v_left_length LOOP
    v_current := ARRAY[v_i];
    FOR v_j IN 1..v_right_length LOOP
      v_cost := CASE
        WHEN pg_catalog.substr(p_left, v_i, 1) = pg_catalog.substr(p_right, v_j, 1) THEN 0
        ELSE 1
      END;
      v_current := pg_catalog.array_append(
        v_current,
        LEAST(
          v_previous[v_j + 1] + 1,
          v_current[v_j] + 1,
          v_previous[v_j] + v_cost
        )
      );
    END LOOP;
    v_previous := v_current;
  END LOOP;

  RETURN v_previous[v_right_length + 1];
END;
$function$;

-- A score below 1000 means "plausible candidate", not identity confirmation.
-- Every query token must match a name token exactly or within one edit.
CREATE OR REPLACE FUNCTION public.sarah_ai_customer_name_match_score(
  p_query text,
  p_customer_name text
)
RETURNS integer
LANGUAGE plpgsql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = ''
AS $function$
DECLARE
  v_query text;
  v_name text;
  v_query_token text;
  v_name_token text;
  v_best_distance integer;
  v_total_distance integer := 0;
  v_distance integer;
BEGIN
  IF pg_catalog.strpos(pg_catalog.lower(p_customer_name), pg_catalog.lower(p_query)) > 0 THEN
    RETURN 0;
  END IF;

  v_query := public.sarah_ai_normalize_customer_lookup_text(p_query);
  v_name := public.sarah_ai_normalize_customer_lookup_text(p_customer_name);

  IF v_query = '' OR v_name = '' THEN
    RETURN 1000;
  END IF;
  IF pg_catalog.strpos(v_name, v_query) > 0 THEN
    RETURN 1;
  END IF;
  IF pg_catalog.char_length(v_query) < 4 THEN
    RETURN 1000;
  END IF;

  FOR v_query_token IN
    SELECT token
    FROM pg_catalog.regexp_split_to_table(v_query, '\s+') AS split(token)
  LOOP
    v_best_distance := 1000;
    FOR v_name_token IN
      SELECT token
      FROM pg_catalog.regexp_split_to_table(v_name, '\s+') AS split(token)
    LOOP
      IF v_query_token = v_name_token THEN
        v_best_distance := 0;
        EXIT;
      END IF;

      IF pg_catalog.char_length(v_query_token) >= 4
         AND pg_catalog.char_length(v_name_token) >= 4 THEN
        v_distance := public.sarah_ai_customer_name_edit_distance(v_query_token, v_name_token);
        IF v_distance <= 1 THEN
          v_best_distance := LEAST(v_best_distance, v_distance);
        END IF;
      END IF;
    END LOOP;

    IF v_best_distance = 1000 THEN
      RETURN 1000;
    END IF;
    v_total_distance := v_total_distance + v_best_distance;
  END LOOP;

  RETURN 2 + v_total_distance;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_normalize_customer_lookup_text(text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_customer_name_edit_distance(text,text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.sarah_ai_customer_name_match_score(text,text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sarah_ai_lookup_customers(p_query text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_query text;
  v_session_id uuid;
  v_result jsonb;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public._cp_assert_active_admin_permission('customers:view');

  IF auth.uid() IS NULL OR COALESCE(auth.jwt()->>'session_id', '') = '' THEN
    RAISE EXCEPTION 'Authenticated session required' USING ERRCODE = '28000';
  END IF;
  v_session_id := (auth.jwt()->>'session_id')::uuid;

  IF p_query IS NULL OR pg_catalog.char_length(p_query) > 64 OR p_query ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Customer lookup query must be 2 to 64 printable characters' USING ERRCODE = '22023';
  END IF;
  v_query := pg_catalog.regexp_replace(pg_catalog.btrim(p_query), '\s+', ' ', 'g');
  IF pg_catalog.char_length(v_query) < 2 THEN
    RAISE EXCEPTION 'Customer lookup query must be 2 to 64 printable characters' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.sarah_ai_customer_lookup_proofs
  WHERE expires_at <= now();

  WITH candidate_rows AS (
    SELECT
      c.id,
      pg_catalog.left(pg_catalog.regexp_replace(pg_catalog.btrim(c.name), '[[:cntrl:]]', ' ', 'g'), 80) AS customer_name,
      pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text, '-', ''), 4)) AS customer_code,
      CASE
        WHEN pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text, '-', ''), 4)) = pg_catalog.upper(v_query) THEN -1
        ELSE public.sarah_ai_customer_name_match_score(v_query, c.name)
      END AS match_score
    FROM public.customers c
    WHERE c.is_active IS TRUE
      AND c.deleted_at IS NULL
      AND COALESCE(c.status, '') <> 'DELETED'
  ),
  ranked AS (
    SELECT
      candidate_rows.*,
      pg_catalog.row_number() OVER (ORDER BY match_score, customer_name, id) AS match_number
    FROM candidate_rows
    WHERE match_score < 1000
    ORDER BY match_score, customer_name, id
    LIMIT 6
  ),
  proofs AS (
    INSERT INTO public.sarah_ai_customer_lookup_proofs
      (auth_user_id, auth_session_id, customer_id, customer_code, expires_at)
    SELECT
      auth.uid(),
      v_session_id,
      ranked.id,
      ranked.customer_code,
      now() + interval '5 minutes'
    FROM ranked
    WHERE match_number <= 5
    ON CONFLICT (auth_user_id, auth_session_id, customer_id)
    DO UPDATE SET
      customer_code = EXCLUDED.customer_code,
      created_at = now(),
      expires_at = now() + interval '5 minutes'
    RETURNING customer_id
  ),
  summary AS (
    SELECT
      pg_catalog.jsonb_build_object(
        'matches',
        COALESCE(
          pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'customer_name', customer_name,
              'customer_code', customer_code
            )
            ORDER BY match_number
          ) FILTER (WHERE match_number <= 5),
          '[]'::jsonb
        ),
        'match_count', LEAST(pg_catalog.count(*)::integer, 5),
        'has_more', pg_catalog.count(*) > 5
      ) AS result
    FROM ranked
  )
  SELECT summary.result
  INTO v_result
  FROM summary
  CROSS JOIN (SELECT pg_catalog.count(*) FROM proofs) AS proof_write_count;

  RETURN COALESCE(v_result, pg_catalog.jsonb_build_object(
    'matches', '[]'::jsonb,
    'match_count', 0,
    'has_more', false
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_lookup_customers(text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_lookup_customers(text) TO authenticated;

-- Enforce the same fuzzy duplicate guard inside the database mutation boundary.
-- The advisory lock serializes Sarah customer creations so concurrent requests
-- cannot both pass the duplicate check at the same time.
CREATE OR REPLACE FUNCTION public.sarah_ai_create_customer(
  p_request_id uuid,
  p_name text,
  p_phone text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_session_id uuid;
  v_customer_id uuid;
  v_name text;
  v_phone text;
  v_request_payload jsonb;
  v_existing_action text;
  v_existing_payload jsonb;
  v_saved_result jsonb;
  v_command_result jsonb;
  v_result jsonb;
  v_possible_matches jsonb;
BEGIN
  PERFORM public.sarah_ai_assert_use_permission();
  PERFORM public.assert_my_account_session_active();
  PERFORM public._cp_assert_active_admin_permission('customers:create');

  IF p_request_id IS NULL OR auth.uid() IS NULL
     OR COALESCE(auth.jwt()->>'session_id', '') = '' THEN
    RAISE EXCEPTION 'Authenticated session and stable request id required' USING ERRCODE = '28000';
  END IF;
  v_session_id := (auth.jwt()->>'session_id')::uuid;
  v_name := pg_catalog.regexp_replace(pg_catalog.btrim(COALESCE(p_name, '')), '\s+', ' ', 'g');
  v_phone := NULLIF(pg_catalog.btrim(COALESCE(p_phone, '')), '');
  IF v_name = '' OR pg_catalog.char_length(v_name) > 80 OR v_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Customer name must be 1 to 80 printable characters' USING ERRCODE = '22023';
  END IF;
  IF v_phone IS NOT NULL AND (pg_catalog.char_length(v_phone) > 32 OR v_phone ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'Customer phone must be at most 32 printable characters' USING ERRCODE = '22023';
  END IF;

  v_request_payload := jsonb_build_object(
    'name', v_name,
    'phone', v_phone,
    'debt_limit_minor', 2000,
    'charger_fee_exempt', false
  );
  INSERT INTO public.sarah_ai_action_idempotency(auth_user_id, auth_session_id, request_id, action_name, request_payload)
  VALUES (auth.uid(), v_session_id, p_request_id, 'create_customer', v_request_payload)
  ON CONFLICT (auth_user_id, request_id) DO NOTHING;

  SELECT action_name, request_payload, result
    INTO v_existing_action, v_existing_payload, v_saved_result
  FROM public.sarah_ai_action_idempotency
  WHERE auth_user_id = auth.uid() AND request_id = p_request_id
  FOR UPDATE;

  IF v_existing_action IS DISTINCT FROM 'create_customer' THEN
    RAISE EXCEPTION 'Request id was already used for a different action' USING ERRCODE = 'P0409';
  END IF;
  IF v_saved_result IS NOT NULL THEN
    IF v_existing_payload IS DISTINCT FROM v_request_payload THEN
      RAISE EXCEPTION 'Completed request id cannot be reused with different input' USING ERRCODE = 'P0409';
    END IF;
    RETURN v_saved_result || jsonb_build_object('idempotent_replay', true);
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('sarah_customer_create_duplicate_guard', 0)
  );

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'customer_name', candidate.customer_name,
        'customer_code', candidate.customer_code
      )
      ORDER BY candidate.match_score, candidate.customer_name
    ),
    '[]'::jsonb
  )
  INTO v_possible_matches
  FROM (
    SELECT scored.*
    FROM (
      SELECT
        pg_catalog.left(pg_catalog.regexp_replace(pg_catalog.btrim(c.name), '[[:cntrl:]]', ' ', 'g'), 80) AS customer_name,
        pg_catalog.upper(pg_catalog.left(pg_catalog.replace(c.id::text, '-', ''), 4)) AS customer_code,
        public.sarah_ai_customer_name_match_score(v_name, c.name) AS match_score
      FROM public.customers c
      WHERE c.is_active IS TRUE
        AND c.deleted_at IS NULL
        AND COALESCE(c.status, '') <> 'DELETED'
    ) scored
    WHERE scored.match_score < 1000
    ORDER BY scored.match_score, scored.customer_name
    LIMIT 5
  ) candidate;

  IF pg_catalog.jsonb_array_length(v_possible_matches) > 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'created', false,
      'reasonCode', 'CUSTOMER_POSSIBLE_DUPLICATE',
      'matches', v_possible_matches
    );
  END IF;

  v_customer_id := gen_random_uuid();
  v_command_result := public.execute_sync_command(
    v_customer_id, 'CREATE_CUSTOMER', 'customers', v_customer_id,
    jsonb_build_object(
      'id', v_customer_id,
      'name', v_name,
      'phone', v_phone,
      'notes', '',
      'debtLimitMinor', 2000,
      'chargerFeeExempt', false,
      'isActive', true
    ),
    NULL
  );
  IF COALESCE((v_command_result->>'success')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Canonical CREATE_CUSTOMER command did not confirm success' USING ERRCODE = 'P0001';
  END IF;

  v_result := jsonb_build_object(
    'ok', true,
    'customer_id', v_customer_id,
    'customer_name', v_name,
    'customer_code', public.derive_customer_code(v_customer_id),
    'phone', v_phone,
    'debt_limit_minor', 2000,
    'charger_fee_exempt', false
  );
  UPDATE public.sarah_ai_action_idempotency
  SET result = v_result
  WHERE auth_user_id = auth.uid() AND request_id = p_request_id;
  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_create_customer(uuid,text,text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_create_customer(uuid,text,text) TO authenticated;

COMMIT;
