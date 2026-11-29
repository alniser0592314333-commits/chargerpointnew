-- Read-only, session-bound progress view for Sarah's durable task gateway.
-- The browser never receives the full task state or tool arguments/results.

CREATE OR REPLACE FUNCTION public.sarah_ai_task_gateway_read_progress(
  p_actor_id uuid,
  p_session_id uuid,
  p_request_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_task public.sarah_ai_tasks%ROWTYPE;
BEGIN
  PERFORM public.sarah_ai_task_assert_gateway_actor(p_actor_id, p_session_id);

  IF p_request_id IS NULL THEN
    RAISE EXCEPTION 'Invalid Sarah progress request'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_task
  FROM public.sarah_ai_tasks
  WHERE auth_user_id = p_actor_id
    AND auth_session_id = p_session_id
    AND request_id = p_request_id
    AND expires_at > now();

  IF NOT FOUND THEN
    IF EXISTS (
      SELECT 1
      FROM public.sarah_ai_tasks
      WHERE auth_user_id = p_actor_id
        AND request_id = p_request_id
    ) THEN
      RAISE EXCEPTION 'Sarah task belongs to another or expired session'
        USING ERRCODE = '28000';
    END IF;
    RAISE EXCEPTION 'Sarah task progress unavailable'
      USING ERRCODE = 'P0002';
  END IF;

  RETURN jsonb_build_object(
    'request_id', v_task.request_id,
    'status', v_task.status,
    'phase', COALESCE(v_task.state->>'phase', 'INITIAL'),
    'current_capability', v_task.state->>'currentCapability',
    'execution_plan', COALESCE(v_task.state->'executionPlan', 'null'::jsonb),
    'step_ledger', COALESCE(v_task.state->'stepLedger', '[]'::jsonb),
    'failure_code', v_task.state->>'failureCode',
    'last_provider_error', v_task.state->>'lastProviderError',
    'provider_retry_count', COALESCE(v_task.state->'providerRetryCount', '0'::jsonb),
    'updated_at', v_task.updated_at
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.sarah_ai_task_gateway_read_progress(uuid,uuid,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sarah_ai_task_gateway_read_progress(uuid,uuid,uuid)
  TO service_role;
