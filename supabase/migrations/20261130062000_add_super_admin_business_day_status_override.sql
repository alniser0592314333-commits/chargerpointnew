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

  select * into v_day
  from public.business_days
  where id = p_day_id
  for update;

  if not found then
    raise exception 'Business day not found' using errcode = 'P0002';
  end if;

  v_previous_closed := coalesce(v_day.is_closed, false);
  if v_previous_closed = p_is_closed then
    return jsonb_build_object('success', true, 'changed', false, 'day_id', v_day.id, 'is_closed', v_previous_closed);
  end if;

  -- Change only business-day status and audit metadata. Financial/order tables are untouched.
  update public.business_days
  set is_closed = p_is_closed,
      status = case when p_is_closed then 'CLOSED' else 'OPEN' end,
      closed_at = case when p_is_closed then v_now else null end,
      closed_by = case when p_is_closed then v_actor_id else null end,
      opened_at = case when p_is_closed then opened_at else v_now end,
      updated_at = v_now,
      version = coalesce(version, 0) + 1
  where id = p_day_id;

  insert into public.admin_audit_logs (actor_admin_id, action, target_admin_id, metadata, created_at)
  values (
    v_actor_id,
    case when p_is_closed then 'BUSINESS_DAY_CLOSED' else 'BUSINESS_DAY_REOPENED' end,
    null,
    jsonb_build_object(
      'day_id', v_day.id,
      'business_date', v_day.business_date,
      'previous_is_closed', v_previous_closed,
      'is_closed', p_is_closed,
      'source', 'super_admin_settings'
    ),
    v_now
  );

  return jsonb_build_object('success', true, 'changed', true, 'day_id', p_day_id, 'is_closed', p_is_closed, 'updated_at', v_now, 'actor_admin_id', v_actor_id);
end;
$function$;

revoke all on function public.admin_set_business_day_status(uuid, boolean, text) from public, anon;
grant execute on function public.admin_set_business_day_status(uuid, boolean, text) to authenticated;
