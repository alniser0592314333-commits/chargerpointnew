-- Low-latency, account-scoped Sarah task progress over private Realtime Broadcast.
-- The durable task row remains the source of truth; Broadcast is only a notification hint.

create policy "authenticated_receive_own_sarah_task_progress"
on realtime.messages
for select
to authenticated
using (
  extension = 'broadcast'
  and (select realtime.topic()) = 'sarah-task:' || (select auth.uid())::text
);

-- This channel is server-to-client only. Clients may subscribe to their own
-- topic but must not publish progress or inject forged task state.
revoke insert on table realtime.messages from public, anon, authenticated;

create or replace function public.sarah_ai_broadcast_task_progress()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  -- Broadcast is a best-effort hint. A Realtime outage must never roll back
  -- the durable checkpoint that protects Sarah's task execution.
  begin
    perform realtime.send(
      jsonb_build_object(
        'request_id', new.request_id,
        'version', new.version,
        'status', new.status,
        'phase', coalesce(new.state->>'phase', 'INITIAL'),
        'current_capability', new.state->>'currentCapability',
        'step_ledger', coalesce(new.state->'stepLedger', '[]'::jsonb),
        'failure_code', new.state->>'failureCode',
        'last_provider_error', new.state->>'lastProviderError',
        'provider_retry_count', coalesce(new.state->'providerRetryCount', '0'::jsonb),
        'updated_at', new.updated_at
      ),
      'task_progress',
      'sarah-task:' || new.auth_user_id::text,
      true
    );
  exception when others then
    raise warning 'Sarah task progress broadcast unavailable (SQLSTATE %).', SQLSTATE;
  end;
  return new;
end;
$function$;

revoke all on function public.sarah_ai_broadcast_task_progress() from public, anon, authenticated;

drop trigger if exists sarah_ai_task_progress_broadcast on public.sarah_ai_tasks;
create trigger sarah_ai_task_progress_broadcast
after insert or update of status, state, version on public.sarah_ai_tasks
for each row
execute function public.sarah_ai_broadcast_task_progress();
