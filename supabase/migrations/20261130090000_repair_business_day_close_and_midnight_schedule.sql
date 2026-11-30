-- Persist manual day-status choices so the midnight job never overrides them.
alter table public.business_days
  add column if not exists manual_status_override boolean not null default false;

-- Keep the protected settings action authoritative and mark every explicit choice,
-- including a choice that repeats the current visible status.
create or replace function public.admin_set_business_day_status(
  p_day_id uuid,
  p_is_closed boolean,
  p_bin text
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_actor_id uuid;
  v_day public.business_days%rowtype;
  v_previous_closed boolean;
  v_now timestamptz := now();
begin
  if p_day_id is null or p_is_closed is null then
    raise exception 'Day and target status are required' using errcode = '22023';
  end if;
  v_actor_id := public.authorize_super_admin_admin_management(p_bin);
  select * into v_day from public.business_days where id = p_day_id for update;
  if not found then raise exception 'Business day not found' using errcode = 'P0002'; end if;

  v_previous_closed := coalesce(v_day.is_closed, false);
  if v_previous_closed = p_is_closed then
    if v_day.manual_status_override is not true then
      update public.business_days
      set manual_status_override = true, updated_at = v_now, version = version + 1
      where id = p_day_id;
    end if;
    return jsonb_build_object('success', true, 'changed', false, 'manual_override', true,
      'day_id', v_day.id, 'is_closed', v_previous_closed);
  end if;

  update public.business_days
  set is_closed = p_is_closed,
      status = case when p_is_closed then 'CLOSED' else 'OPEN' end,
      closed_at = case when p_is_closed then v_now else null end,
      closed_by = case when p_is_closed then v_actor_id else null end,
      opened_at = case when p_is_closed then opened_at else v_now end,
      manual_status_override = true,
      updated_at = v_now,
      version = coalesce(version, 0) + 1
  where id = p_day_id;

  insert into public.admin_audit_logs (actor_admin_id, action, target_admin_id, metadata, created_at)
  values (v_actor_id,
    case when p_is_closed then 'BUSINESS_DAY_CLOSED' else 'BUSINESS_DAY_REOPENED' end,
    null,
    jsonb_build_object('day_id', v_day.id, 'business_date', v_day.business_date,
      'previous_is_closed', v_previous_closed, 'is_closed', p_is_closed,
      'manual_status_override', true, 'source', 'super_admin_settings'),
    v_now);

  return jsonb_build_object('success', true, 'changed', true, 'manual_override', true,
    'day_id', p_day_id, 'is_closed', p_is_closed, 'updated_at', v_now, 'actor_admin_id', v_actor_id);
end;
$function$;

revoke all on function public.admin_set_business_day_status(uuid, boolean, text) from public, anon;
grant execute on function public.admin_set_business_day_status(uuid, boolean, text) to authenticated;

-- Repair the canonical command executor. It previously checked CLOSE_DAY
-- permissions but had no execution branch; OPEN_DAY was also missing.
do $migration$
declare
  v_def text;
  v_insert text := $insert$
        WHEN 'OPEN_DAY' THEN
            v_day_uuid := COALESCE((p_payload->>'id')::UUID, p_command_id);
            v_expected_version := NULL;
            IF NULLIF(COALESCE(p_payload->>'businessDate', p_payload->>'business_date'), '') IS NULL THEN
                RAISE EXCEPTION 'Business date is required' USING ERRCODE = '22023';
            END IF;
            SELECT id INTO v_entity_uuid
            FROM public.business_days
            WHERE business_date = COALESCE((p_payload->>'businessDate')::DATE, (p_payload->>'business_date')::DATE)
            FOR UPDATE;
            IF v_entity_uuid IS NULL THEN
                INSERT INTO public.business_days (
                    id, business_date, display_number, status, is_closed,
                    manual_status_override, opened_at, created_at, updated_at, version
                )
                VALUES (
                    v_day_uuid,
                    COALESCE((p_payload->>'businessDate')::DATE, (p_payload->>'business_date')::DATE),
                    COALESCE((SELECT MAX(display_number) + 1 FROM public.business_days), 1),
                    'OPEN', FALSE, FALSE, NOW(), NOW(), NOW(), 1
                )
                RETURNING id INTO v_entity_uuid;
                PERFORM public.record_canonical_change(
                    'business_days'::TEXT, v_entity_uuid, 'INSERT'::TEXT, p_payload, 1
                );
            END IF;
            v_result := jsonb_build_object('businessDayId', v_entity_uuid);

        WHEN 'CLOSE_DAY' THEN
            v_day_uuid := COALESCE((p_payload->>'id')::UUID, (p_payload->>'dayId')::UUID);
            IF v_day_uuid IS NULL THEN
                RAISE EXCEPTION 'Business day id is required' USING ERRCODE = '22023';
            END IF;
            SELECT version INTO v_current_version
            FROM public.business_days WHERE id = v_day_uuid FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Business day not found' USING ERRCODE = 'P0002';
            END IF;
            v_expected_version := COALESCE(
                NULLIF(p_payload->>'expectedVersion', '')::INTEGER,
                NULLIF(p_payload->>'expected_version', '')::INTEGER,
                NULLIF(p_payload->>'version', '')::INTEGER
            );
            IF v_expected_version IS NOT NULL AND v_current_version <> v_expected_version THEN
                RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = 'P0002';
            END IF;
            UPDATE public.business_days
            SET status = 'CLOSED',
                is_closed = TRUE,
                closed_at = NOW(),
                closed_by = v_actor_id,
                manual_status_override = TRUE,
                updated_at = NOW(),
                version = version + 1
            WHERE id = v_day_uuid;
            PERFORM public.record_canonical_change(
                'business_days'::TEXT, v_day_uuid, 'UPDATE'::TEXT,
                jsonb_build_object('id', v_day_uuid, 'status', 'CLOSED',
                    'is_closed', TRUE, 'manual_status_override', TRUE),
                v_current_version + 1
            );
            v_result := jsonb_build_object('businessDayId', v_day_uuid, 'isClosed', TRUE);

$insert$;
  v_marker text := '        WHEN ''CREATE_CUSTOMER'' THEN';
begin
  SELECT pg_get_functiondef(
    'public.execute_canonical_sync_command_unlocked_internal(uuid,text,jsonb,text,text,uuid)'::regprocedure
  ) INTO v_def;

  IF strpos(v_def, v_marker) = 0 THEN
    RAISE EXCEPTION 'Canonical command route marker not found; migration aborted';
  END IF;
  IF strpos(v_def, 'WHEN ''OPEN_DAY'' THEN') > 0 THEN
    RAISE EXCEPTION 'OPEN_DAY route already exists; refusing duplicate patch';
  END IF;

  v_def := replace(v_def, v_marker, v_insert || v_marker);
  EXECUTE v_def;
end;
$migration$;

-- Server-side midnight close. It targets yesterday only (never bulk-closes
-- historical days), and skips any day explicitly opened/closed by an admin.
create or replace function public.close_previous_business_day_automatically()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_local_now timestamp := timezone('Asia/Gaza', clock_timestamp());
  v_target_date date;
  v_day public.business_days%rowtype;
  v_closed_count integer := 0;
begin
  -- The cron invokes this every five minutes to remain correct across Gaza DST.
  IF EXTRACT(HOUR FROM v_local_now)::INTEGER <> 0
     OR EXTRACT(MINUTE FROM v_local_now)::INTEGER <> 5 THEN
    RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 'outside_local_close_minute');
  END IF;

  v_target_date := v_local_now::date - 1;
  SELECT * INTO v_day
  FROM public.business_days
  WHERE business_date = v_target_date
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', true, 'closed', false, 'reason', 'business_day_not_found',
      'business_date', v_target_date);
  END IF;

  IF v_day.manual_status_override IS TRUE THEN
    RETURN jsonb_build_object('success', true, 'closed', false, 'reason', 'manual_override',
      'business_date', v_target_date, 'is_closed', v_day.is_closed);
  END IF;

  IF v_day.is_closed IS TRUE THEN
    RETURN jsonb_build_object('success', true, 'closed', false, 'reason', 'already_closed',
      'business_date', v_target_date);
  END IF;

  UPDATE public.business_days
  SET status = 'CLOSED',
      is_closed = TRUE,
      closed_at = clock_timestamp(),
      closed_by = NULL,
      updated_at = clock_timestamp(),
      version = version + 1
  WHERE id = v_day.id
    AND manual_status_override IS NOT TRUE
    AND is_closed IS NOT TRUE;

  IF FOUND THEN
    INSERT INTO public.admin_audit_logs (actor_admin_id, action, target_admin_id, metadata, created_at)
    VALUES (NULL, 'BUSINESS_DAY_AUTO_CLOSED', NULL,
      jsonb_build_object('day_id', v_day.id, 'business_date', v_target_date,
        'source', 'scheduled_midnight_close', 'timezone', 'Asia/Gaza'),
      clock_timestamp());
    v_closed_count := 1;
  END IF;

  RETURN jsonb_build_object('success', true, 'closed', v_closed_count = 1,
    'business_date', v_target_date, 'day_id', v_day.id);
end;
$function$;

revoke all on function public.close_previous_business_day_automatically() from public, anon, authenticated;

-- Replace the named job idempotently. */5 plus the local-time guard handles DST.
do $cron$
declare
  v_job_id bigint;
begin
  FOR v_job_id IN SELECT jobid FROM cron.job WHERE jobname = 'chargerpoint-business-day-auto-close'
  LOOP
    PERFORM cron.unschedule(v_job_id);
  END LOOP;
  PERFORM cron.schedule(
    'chargerpoint-business-day-auto-close',
    '*/5 * * * *',
    'SELECT public.close_previous_business_day_automatically();'
  );
end;
$cron$;
