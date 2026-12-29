-- Dedicated, idempotent repair RPC for a missing business-day parent.
-- Unlike OPEN_DAY, this path never updates/reopens an existing day.
BEGIN;

CREATE OR REPLACE FUNCTION public.restore_missing_business_day_for_repair(
  p_command_id uuid,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_admin_id uuid;
  v_expected_admin_id uuid;
  v_day_id uuid;
  v_business_date date;
  v_day public.business_days%ROWTYPE;
  v_created boolean := false;
  v_payload jsonb := COALESCE(p_payload, '{}'::jsonb);
  v_payload_hash text;
  v_existing_command public.processed_commands%ROWTYPE;
  v_old_command jsonb;
  v_old_payload jsonb;
  v_old_command_id uuid;
  v_old_hash text;
  v_old_existing public.processed_commands%ROWTYPE;
  v_old_result jsonb;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_my_account_session_active();

  v_admin_id := public._cp_assert_active_admin_permission('sync:manage');
  BEGIN
    v_expected_admin_id := NULLIF(v_payload->>'_expectedActorAdminId', '')::uuid;
    v_day_id := NULLIF(v_payload->>'id', '')::uuid;
    v_business_date := NULLIF(v_payload->>'businessDate', '')::date;
  EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow THEN
    RAISE EXCEPTION 'INVALID_BUSINESS_DAY_REPAIR_ARGUMENTS' USING ERRCODE = '22023';
  END;

  IF v_admin_id IS NULL OR v_expected_admin_id IS NULL OR v_admin_id <> v_expected_admin_id THEN
    RAISE EXCEPTION 'ACTIVE_ACCOUNT_CHANGED_DURING_SYNC' USING ERRCODE = '42501';
  END IF;
  IF p_command_id IS NULL OR v_day_id IS NULL OR v_business_date IS NULL THEN
    RAISE EXCEPTION 'BUSINESS_DAY_REPAIR_REQUIRES_COMMAND_ID_DAY_ID_AND_DATE' USING ERRCODE = '22023';
  END IF;

  -- Include the exact set of superseded creator commands in this repair
  -- command's idempotency identity; exclude only authentication metadata.
  v_payload_hash := encode(
    public.digest(
      convert_to((v_payload - '_expectedActorAdminId' - 'payloadHash')::text, 'UTF8'),
      'sha256'
    ),
    'hex'
  );

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('chargerpointnew:business-day-repair:' || v_business_date::text, 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_command_id::text, 0));

  SELECT * INTO v_existing_command
  FROM public.processed_commands
  WHERE command_id = p_command_id
  FOR UPDATE;

  IF v_existing_command.command_id IS NOT NULL THEN
    IF v_existing_command.actor_admin_id IS DISTINCT FROM v_admin_id
       OR v_existing_command.command_type <> 'RESTORE_MISSING_BUSINESS_DAY'
       OR v_existing_command.payload_hash <> v_payload_hash THEN
      RAISE EXCEPTION 'BUSINESS_DAY_REPAIR_IDEMPOTENCY_CONFLICT' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object(
      'success', true,
      'idempotent', true,
      'commandId', p_command_id,
      'result', v_existing_command.result_payload,
      'serverProcessedAt', v_existing_command.processed_at
    );
  END IF;

  -- A requested local UUID must never already identify another date.
  IF EXISTS (
    SELECT 1 FROM public.business_days
    WHERE id = v_day_id AND business_date <> v_business_date
  ) THEN
    RAISE EXCEPTION 'BUSINESS_DAY_ID_ALREADY_BELONGS_TO_ANOTHER_DATE' USING ERRCODE = '23505';
  END IF;

  SELECT * INTO v_day
  FROM public.business_days
  WHERE business_date = v_business_date
  FOR UPDATE;

  IF FOUND THEN
    IF v_day.status <> 'OPEN' OR v_day.is_closed IS TRUE THEN
      RAISE EXCEPTION 'BUSINESS_DAY_ALREADY_EXISTS_BUT_IS_CLOSED; repair will not reopen it' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    BEGIN
      INSERT INTO public.business_days (
        id, business_date, display_number, status, is_closed, opened_at, version
      )
      VALUES (
        v_day_id, v_business_date,
        GREATEST(COALESCE(NULLIF(v_payload->>'displayNumber','')::integer, 1), 1),
        'OPEN', FALSE, now(), 1
      )
      RETURNING * INTO v_day;
      v_created := true;
    EXCEPTION WHEN unique_violation THEN
      -- A concurrent ordinary OPEN_DAY may have inserted the date. Re-read
      -- the winner and accept it only if it is explicitly open.
      SELECT * INTO v_day
      FROM public.business_days
      WHERE business_date = v_business_date
      FOR UPDATE;
      IF NOT FOUND THEN RAISE; END IF;
      IF v_day.status <> 'OPEN' OR v_day.is_closed IS TRUE THEN
        RAISE EXCEPTION 'BUSINESS_DAY_ALREADY_EXISTS_BUT_IS_CLOSED; repair will not reopen it' USING ERRCODE = 'P0001';
      END IF;
    END;
  END IF;

  -- Supersede only explicitly supplied OPEN_DAY creators. Recording their
  -- original canonical payload hashes prevents a later Outbox retry from
  -- executing the ordinary OPEN_DAY upsert after this repair.
  IF jsonb_typeof(v_payload->'supersededOpenDayCommands') = 'array' THEN
    FOR v_old_command IN
      SELECT value FROM jsonb_array_elements(v_payload->'supersededOpenDayCommands')
    LOOP
      v_old_command_id := NULLIF(v_old_command->>'commandId','')::uuid;
      v_old_payload := COALESCE(v_old_command->'payload','{}'::jsonb)
        || jsonb_build_object('resetGeneration', v_old_command->'resetGeneration');
      IF NULLIF(v_old_command->>'expectedVersion','') IS NOT NULL THEN
        v_old_payload := v_old_payload || jsonb_build_object('expectedVersion', (v_old_command->>'expectedVersion')::integer);
      END IF;
      IF v_old_command_id IS NULL
         OR COALESCE(v_old_command->>'commandType','') NOT IN ('OPEN_DAY','CREATE_BUSINESS_DAY')
         OR COALESCE(v_old_payload->>'id', v_old_payload->>'businessDayId', v_old_payload->>'business_day_id', v_old_command->>'aggregateId', '') <> v_day_id::text
         OR COALESCE(v_old_payload->>'businessDate', v_old_payload->>'business_date', v_old_payload->>'date', '') <> v_business_date::text THEN
        RAISE EXCEPTION 'INVALID_SUPERSEDED_OPEN_DAY_COMMAND' USING ERRCODE = '22023';
      END IF;

      v_old_hash := encode(
        public.digest(
          convert_to((v_old_payload - 'payloadHash' - '_expectedActorAdminId')::text, 'UTF8'),
          'sha256'
        ),
        'hex'
      );

      SELECT * INTO v_old_existing
      FROM public.processed_commands
      WHERE command_id = v_old_command_id
      FOR UPDATE;

      IF v_old_existing.command_id IS NOT NULL THEN
        IF v_old_existing.actor_admin_id IS DISTINCT FROM v_admin_id
           OR v_old_existing.command_type <> COALESCE(v_old_command->>'commandType','')
           OR v_old_existing.payload_hash <> v_old_hash THEN
          RAISE EXCEPTION 'SUPERSEDED_OPEN_DAY_COMMAND_IDEMPOTENCY_CONFLICT' USING ERRCODE = '23505';
        END IF;
      ELSE
        v_old_result := jsonb_build_object(
          'businessDayId', v_day.id,
          'supersededByRepair', true,
          'originalDayId', v_day_id
        );
        INSERT INTO public.processed_commands (
          command_id, command_type, aggregate_type, aggregate_id, actor_admin_id, payload_hash, result_payload, created_at
        ) VALUES (
          v_old_command_id, v_old_command->>'commandType', 'business_days', v_day.id, v_admin_id, v_old_hash, v_old_result, now()
        );
      END IF;
    END LOOP;
  END IF;

  IF v_created THEN
    PERFORM public.record_canonical_change(
      'business_days', v_day.id, 'INSERT',
      jsonb_build_object(
        'id', v_day.id,
        'businessDate', v_day.business_date,
        'status', v_day.status,
        'isClosed', v_day.is_closed,
        'repairCommandId', p_command_id
      ),
      v_day.version
    );
  END IF;

  v_old_result := jsonb_build_object(
    'businessDayId', v_day.id,
    'created', v_created,
    'businessDay', jsonb_build_object(
      'id', v_day.id,
      'business_date', v_day.business_date,
      'businessDate', v_day.business_date,
      'display_number', v_day.display_number,
      'displayNumber', v_day.display_number,
      'status', v_day.status,
      'is_closed', v_day.is_closed,
      'isClosed', v_day.is_closed,
      'opened_at', v_day.opened_at,
      'closed_at', v_day.closed_at,
      'created_at', v_day.created_at,
      'updated_at', v_day.updated_at,
      'version', v_day.version
    )
  );

  INSERT INTO public.processed_commands (
    command_id, command_type, aggregate_type, aggregate_id, actor_admin_id, payload_hash, result_payload, created_at
  ) VALUES (
    p_command_id, 'RESTORE_MISSING_BUSINESS_DAY', 'business_days', v_day.id, v_admin_id, v_payload_hash, v_old_result, now()
  );

  RETURN jsonb_build_object(
    'success', true,
    'commandId', p_command_id,
    'commandType', 'RESTORE_MISSING_BUSINESS_DAY',
    'result', v_old_result,
    'serverProcessedAt', now()
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.restore_missing_business_day_for_repair(uuid, jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.restore_missing_business_day_for_repair(uuid, jsonb) TO authenticated;

COMMIT;
