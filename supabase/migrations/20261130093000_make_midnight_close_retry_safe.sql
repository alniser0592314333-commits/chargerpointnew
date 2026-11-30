-- Make the five-minute schedule resilient if a run is delayed or installed
-- after 00:05. It still targets only yesterday in Asia/Gaza, never older dates.
create or replace function public.close_previous_business_day_automatically()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $function$
declare
  v_local_now timestamp := timezone('Asia/Gaza', clock_timestamp());
  v_target_date date := v_local_now::date - 1;
  v_day public.business_days%rowtype;
begin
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
  END IF;

  RETURN jsonb_build_object('success', true, 'closed', FOUND,
    'business_date', v_target_date, 'day_id', v_day.id);
end;
$function$;
