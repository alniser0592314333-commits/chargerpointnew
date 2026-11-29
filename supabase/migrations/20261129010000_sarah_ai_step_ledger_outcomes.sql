-- Extend Sarah's durable task journal with the privacy-safe step ledger.
-- The journal records only step IDs, capability names, outcome categories, and
-- sanitized reason codes. It never stores arguments or tool results.

ALTER TABLE public.sarah_ai_task_history
  ADD COLUMN IF NOT EXISTS waiting_confirmation_count integer NOT NULL DEFAULT 0
    CHECK (waiting_confirmation_count >= 0),
  ADD COLUMN IF NOT EXISTS unknown_count integer NOT NULL DEFAULT 0
    CHECK (unknown_count >= 0),
  ADD COLUMN IF NOT EXISTS execution_outcome text NOT NULL DEFAULT 'UNKNOWN'
    CHECK (execution_outcome IN (
      'NO_ACTION_REQUIRED','EXECUTION_RESULTS_CONFIRMED','PARTIALLY_COMPLETED',
      'FAILED','NOT_EXECUTED','WAITING','IN_PROGRESS','OUTCOME_UNKNOWN','UNKNOWN'
    ));

CREATE OR REPLACE FUNCTION public.sarah_ai_task_history_capture()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_calls jsonb := CASE
    WHEN jsonb_typeof(NEW.state -> 'requestedCalls') = 'array' THEN NEW.state -> 'requestedCalls'
    ELSE '[]'::jsonb
  END;
  v_results jsonb := CASE
    WHEN jsonb_typeof(NEW.state -> 'resultsByIndex') = 'object' THEN NEW.state -> 'resultsByIndex'
    ELSE '{}'::jsonb
  END;
  v_ledger jsonb := CASE
    WHEN jsonb_typeof(NEW.state -> 'stepLedger') = 'array' THEN NEW.state -> 'stepLedger'
    ELSE '[]'::jsonb
  END;
  v_steps jsonb;
  v_succeeded integer := 0;
  v_failed integer := 0;
  v_not_executed integer := 0;
  v_pending integer := 0;
  v_waiting_confirmation integer := 0;
  v_unknown integer := 0;
  v_execution_outcome text;
BEGIN
  v_execution_outcome := CASE
    WHEN NEW.state ->> 'executionOutcome' IN (
      'NO_ACTION_REQUIRED','EXECUTION_RESULTS_CONFIRMED','PARTIALLY_COMPLETED',
      'FAILED','NOT_EXECUTED','WAITING','IN_PROGRESS','OUTCOME_UNKNOWN'
    ) THEN NEW.state ->> 'executionOutcome'
    WHEN NEW.status = 'FAILED' THEN 'FAILED'
    WHEN NEW.status = 'WAITING_CONFIRMATION' THEN 'WAITING'
    WHEN NEW.status = 'RUNNING' THEN 'IN_PROGRESS'
    WHEN NEW.status = 'COMPLETED' THEN 'OUTCOME_UNKNOWN'
    ELSE 'UNKNOWN'
  END;

  IF jsonb_array_length(v_ledger) > 0 THEN
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'step_id', step_id,
          'capability', capability,
          'status', step_status,
          'reason_code', reason_code
        )
        ORDER BY ordinal
      ),
      '[]'::jsonb
    )
    INTO v_steps
    FROM (
      SELECT
        ledger.ordinality AS ordinal,
        ledger.step ->> 'stepId' AS step_id,
        ledger.step ->> 'capability' AS capability,
        CASE
          WHEN ledger.step ->> 'status' IN (
            'succeeded','failed','not_executed','waiting_confirmation','pending','unknown'
          ) THEN ledger.step ->> 'status'
          ELSE 'unknown'
        END AS step_status,
        CASE
          WHEN COALESCE(ledger.step ->> 'reasonCode', '') ~ '^[A-Z][A-Z0-9_]{0,79}$'
            THEN ledger.step ->> 'reasonCode'
          ELSE NULL
        END AS reason_code
      FROM jsonb_array_elements(v_ledger) WITH ORDINALITY AS ledger(step, ordinality)
      WHERE ledger.ordinality <= 100
        AND COALESCE(ledger.step ->> 'stepId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND COALESCE(ledger.step ->> 'capability', '') ~ '^[a-z][a-z0-9_]{0,79}$'
    ) AS sanitized;
  ELSE
    -- Backward compatibility for tasks created before the step ledger existed.
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object('capability', capability, 'status', step_status)
        ORDER BY ordinal
      ),
      '[]'::jsonb
    )
    INTO v_steps
    FROM (
      SELECT
        calls.ordinality AS ordinal,
        calls.call ->> 'name' AS capability,
        CASE
          WHEN NOT (v_results ? (calls.ordinality - 1)::text) THEN 'pending'
          WHEN result.value ->> 'executed' = 'false'
            OR result.value ->> 'retry_after_prerequisites' = 'true' THEN 'not_executed'
          WHEN result.value ->> 'ok' = 'false'
            OR result.value ->> 'success' = 'false'
            OR result.value ? 'error' THEN 'failed'
          ELSE 'succeeded'
        END AS step_status
      FROM jsonb_array_elements(v_calls) WITH ORDINALITY AS calls(call, ordinality)
      CROSS JOIN LATERAL (
        SELECT v_results -> (calls.ordinality - 1)::text AS value
      ) AS result
      WHERE calls.ordinality <= 100
        AND COALESCE(calls.call ->> 'name', '') ~ '^[a-z][a-z0-9_]{0,79}$'
    ) AS sanitized;
  END IF;

  SELECT
    count(*) FILTER (WHERE value ->> 'status' = 'succeeded')::integer,
    count(*) FILTER (WHERE value ->> 'status' = 'failed')::integer,
    count(*) FILTER (WHERE value ->> 'status' = 'not_executed')::integer,
    count(*) FILTER (WHERE value ->> 'status' = 'pending')::integer,
    count(*) FILTER (WHERE value ->> 'status' = 'waiting_confirmation')::integer,
    count(*) FILTER (WHERE value ->> 'status' = 'unknown')::integer
  INTO
    v_succeeded, v_failed, v_not_executed, v_pending,
    v_waiting_confirmation, v_unknown
  FROM jsonb_array_elements(v_steps) AS step(value);

  INSERT INTO public.sarah_ai_task_history (
    auth_user_id, auth_session_id, request_id, status, steps,
    succeeded_count, failed_count, not_executed_count, pending_count,
    waiting_confirmation_count, unknown_count, execution_outcome,
    created_at, updated_at, completed_at
  ) VALUES (
    NEW.auth_user_id, NEW.auth_session_id, NEW.request_id, NEW.status, v_steps,
    v_succeeded, v_failed, v_not_executed, v_pending,
    v_waiting_confirmation, v_unknown, v_execution_outcome,
    NEW.created_at, NEW.updated_at,
    CASE WHEN NEW.status IN ('COMPLETED','FAILED','CANCELLED') THEN NEW.updated_at ELSE NULL END
  )
  ON CONFLICT (auth_user_id, auth_session_id, request_id) DO UPDATE SET
    status = EXCLUDED.status,
    steps = EXCLUDED.steps,
    succeeded_count = EXCLUDED.succeeded_count,
    failed_count = EXCLUDED.failed_count,
    not_executed_count = EXCLUDED.not_executed_count,
    pending_count = EXCLUDED.pending_count,
    waiting_confirmation_count = EXCLUDED.waiting_confirmation_count,
    unknown_count = EXCLUDED.unknown_count,
    execution_outcome = EXCLUDED.execution_outcome,
    updated_at = EXCLUDED.updated_at,
    completed_at = EXCLUDED.completed_at;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_task_history_capture() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sarah_ai_task_history_list(
  p_actor_id uuid,
  p_session_id uuid,
  p_limit integer DEFAULT 20,
  p_failed_only boolean DEFAULT false,
  p_exclude_request_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_tasks jsonb;
BEGIN
  PERFORM public.sarah_ai_task_assert_gateway_actor(p_actor_id, p_session_id);

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'request_id', task.request_id,
        'status', task.status,
        'steps', task.steps,
        'succeeded_count', task.succeeded_count,
        'failed_count', task.failed_count,
        'not_executed_count', task.not_executed_count,
        'pending_count', task.pending_count,
        'waiting_confirmation_count', task.waiting_confirmation_count,
        'unknown_count', task.unknown_count,
        'execution_outcome', task.execution_outcome,
        'created_at', task.created_at,
        'updated_at', task.updated_at
      )
      ORDER BY task.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_tasks
  FROM (
    SELECT *
    FROM public.sarah_ai_task_history
    WHERE auth_user_id = p_actor_id
      AND (p_exclude_request_id IS NULL OR request_id <> p_exclude_request_id)
      AND (
        NOT COALESCE(p_failed_only, false)
        OR failed_count > 0
        OR not_executed_count > 0
        OR unknown_count > 0
        OR execution_outcome IN ('PARTIALLY_COMPLETED','FAILED','NOT_EXECUTED','OUTCOME_UNKNOWN')
        OR status = 'FAILED'
      )
    ORDER BY created_at DESC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 50))
  ) AS task;

  RETURN jsonb_build_object('tasks', v_tasks);
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_task_history_list(uuid,uuid,integer,boolean,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sarah_ai_task_history_list(uuid,uuid,integer,boolean,uuid) TO service_role;
