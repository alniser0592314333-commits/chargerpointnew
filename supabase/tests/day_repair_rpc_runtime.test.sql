DO $$
DECLARE
  v_admin_id uuid := '10000000-0000-4000-8000-000000000001';
  v_auth_user_id uuid := '20000000-0000-4000-8000-000000000001';
  v_day_id uuid := '30000000-0000-4000-8000-000000000001';
  v_other_day_id uuid := '30000000-0000-4000-8000-000000000002';
  v_command_id uuid := '40000000-0000-4000-8000-000000000001';
  v_retry_command_id uuid := '40000000-0000-4000-8000-000000000002';
  v_old_command_id uuid := '40000000-0000-4000-8000-000000000003';
  v_repair_command_id uuid := '40000000-0000-4000-8000-000000000004';
  v_result jsonb;
  v_day public.business_days%ROWTYPE;
  v_old_payload jsonb;
  v_expected_old_hash text;
BEGIN
  INSERT INTO public.admins(id,auth_user_id,is_active)
  VALUES(v_admin_id,v_auth_user_id,true);
  INSERT INTO public.admin_permissions(admin_id,permission)
  VALUES(v_admin_id,'sync:manage');
  PERFORM set_config('request.jwt.claim.sub',v_auth_user_id::text,true);

  -- Missing date is created once with the requested UUID.
  v_result := public.restore_missing_business_day_for_repair(
    v_command_id,
    jsonb_build_object('id',v_day_id,'businessDate','2026-12-19','_expectedActorAdminId',v_admin_id)
  );
  IF v_result->>'success' IS DISTINCT FROM 'true'
     OR v_result#>>'{result,businessDayId}' IS DISTINCT FROM v_day_id::text
     OR v_result#>>'{result,created}' IS DISTINCT FROM 'true'
     OR NULLIF(v_result->>'serverProcessedAt','') IS NULL THEN
    RAISE EXCEPTION 'Expected first repair call to create the requested day: %',v_result;
  END IF;

  -- Same command ID and payload return the cached result without a second insert.
  v_result := public.restore_missing_business_day_for_repair(
    v_command_id,
    jsonb_build_object('id',v_day_id,'businessDate','2026-12-19','_expectedActorAdminId',v_admin_id)
  );
  IF v_result->>'idempotent' IS DISTINCT FROM 'true'
     OR NULLIF(v_result->>'serverProcessedAt','') IS NULL THEN
    RAISE EXCEPTION 'Expected idempotent repair replay: %',v_result;
  END IF;

  -- A second repair command for the same date returns the one canonical open day.
  v_result := public.restore_missing_business_day_for_repair(
    v_retry_command_id,
    jsonb_build_object('id',v_other_day_id,'businessDate','2026-12-19','_expectedActorAdminId',v_admin_id)
  );
  IF v_result#>>'{result,businessDayId}' IS DISTINCT FROM v_day_id::text
     OR v_result#>>'{result,created}' IS DISTINCT FROM 'false' THEN
    RAISE EXCEPTION 'Expected existing canonical day without duplicate creation: %',v_result;
  END IF;
  IF (SELECT count(*) FROM public.business_days WHERE business_date='2026-12-19') <> 1 THEN
    RAISE EXCEPTION 'Duplicate business day was created for one date';
  END IF;

  -- A closed day is never reopened by the repair RPC.
  UPDATE public.business_days SET status='CLOSED',is_closed=true,closed_at=now()
  WHERE id=v_day_id;
  BEGIN
    PERFORM public.restore_missing_business_day_for_repair(
      '40000000-0000-4000-8000-000000000005',
      jsonb_build_object('id',v_day_id,'businessDate','2026-12-19','_expectedActorAdminId',v_admin_id)
    );
    RAISE EXCEPTION 'Expected closed-day repair to be rejected';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%BUSINESS_DAY_ALREADY_EXISTS_BUT_IS_CLOSED%' THEN RAISE; END IF;
  END;
  SELECT * INTO v_day FROM public.business_days WHERE id=v_day_id;
  IF v_day.status <> 'CLOSED' OR v_day.is_closed IS NOT TRUE THEN
    RAISE EXCEPTION 'Repair changed a closed day';
  END IF;

  -- A pending legacy OPEN_DAY command is atomically marked as superseded.
  v_old_payload := jsonb_build_object('id',v_other_day_id,'businessDate','2026-12-20','displayNumber',1);
  v_expected_old_hash := encode(
    public.digest(
      convert_to((v_old_payload || jsonb_build_object('resetGeneration',1))::text,'UTF8'),
      'sha256'
    ),
    'hex'
  );
  v_result := public.restore_missing_business_day_for_repair(
    v_repair_command_id,
    jsonb_build_object(
      'id',v_other_day_id,
      'businessDate','2026-12-20',
      '_expectedActorAdminId',v_admin_id,
      'supersededOpenDayCommands',jsonb_build_array(jsonb_build_object(
        'commandId',v_old_command_id,
        'commandType','OPEN_DAY',
        'aggregateId',v_other_day_id,
        'resetGeneration',1,
        'payload',v_old_payload
      ))
    )
  );
  IF v_result->>'success' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'Expected repair with superseded creator: %',v_result;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.processed_commands
    WHERE command_id=v_old_command_id
      AND command_type='OPEN_DAY'
      AND actor_admin_id=v_admin_id
      AND payload_hash=v_expected_old_hash
      AND result_payload->>'supersededByRepair'='true'
  ) THEN
    RAISE EXCEPTION 'Old OPEN_DAY was not safely superseded with its canonical hash';
  END IF;

  -- The maintenance RPC requires the sync:manage permission.
  DELETE FROM public.admin_permissions
  WHERE admin_id=v_admin_id AND permission='sync:manage';
  BEGIN
    PERFORM public.restore_missing_business_day_for_repair(
      '40000000-0000-4000-8000-000000000007',
      jsonb_build_object(
        'id','30000000-0000-4000-8000-000000000007',
        'businessDate','2026-12-22',
        '_expectedActorAdminId',v_admin_id
      )
    );
    RAISE EXCEPTION 'Expected missing sync:manage permission to be rejected';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%Missing required permission: sync:manage%' THEN RAISE; END IF;
  END;
  IF EXISTS (SELECT 1 FROM public.business_days WHERE business_date='2026-12-22') THEN
    RAISE EXCEPTION 'Unauthorized repair created a business day';
  END IF;

  INSERT INTO public.admin_permissions(admin_id,permission)
  VALUES(v_admin_id,'sync:manage');

  -- Account mismatch must be refused before any mutation.
  BEGIN
    PERFORM public.restore_missing_business_day_for_repair(
      '40000000-0000-4000-8000-000000000006',
      jsonb_build_object(
        'id','30000000-0000-4000-8000-000000000006',
        'businessDate','2026-12-21',
        '_expectedActorAdminId','10000000-0000-4000-8000-000000000099'
      )
    );
    RAISE EXCEPTION 'Expected account mismatch to be rejected';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%ACTIVE_ACCOUNT_CHANGED_DURING_SYNC%' THEN RAISE; END IF;
  END;
END;
$$;
