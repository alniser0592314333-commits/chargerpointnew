begin;

alter table public.sarah_conversation_messages
  add column if not exists message_type text not null default 'text',
  add column if not exists audio_object_path text,
  add column if not exists audio_mime_type text,
  add column if not exists audio_duration_ms integer;

alter table public.sarah_conversation_messages
  drop constraint if exists sarah_conversation_messages_media_check;
alter table public.sarah_conversation_messages
  add constraint sarah_conversation_messages_media_check check (
    (message_type = 'text'
      and audio_object_path is null
      and audio_mime_type is null
      and audio_duration_ms is null)
    or
    (message_type = 'audio'
      and role = 'user'
      and audio_object_path is not null
      and audio_mime_type is not null
      and audio_duration_ms is not null
      and audio_mime_type in ('audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/3gpp')
      and audio_duration_ms between 1 and 120000)
  );

create or replace function public.sarah_conversation_save_messages(
  p_conversation_date date,
  p_title text,
  p_generation bigint,
  p_messages jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
  v_conversation_id uuid;
  v_generation bigint;
  v_item jsonb;
  v_message_key text;
  v_role text;
  v_content text;
  v_created_at timestamptz;
  v_status text;
  v_queue_id text;
  v_status_text text;
  v_message_type text;
  v_audio_object_path text;
  v_audio_mime_type text;
  v_audio_duration_ms integer;
  v_latest timestamptz;
  v_saved integer := 0;
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null or p_generation is null or p_generation < 0
     or pg_catalog.jsonb_typeof(p_messages) is distinct from 'array'
     or pg_catalog.jsonb_array_length(p_messages) > 50 then
    raise exception 'INVALID_CONVERSATION_BATCH' using errcode = '22023';
  end if;

  insert into public.sarah_conversations (owner_auth_user_id, conversation_date, title)
  values (v_actor, p_conversation_date, pg_catalog.left(coalesce(p_title, ''), 160))
  on conflict (owner_auth_user_id, conversation_date) do nothing;

  select id, generation into v_conversation_id, v_generation
  from public.sarah_conversations
  where owner_auth_user_id = v_actor
    and conversation_date = p_conversation_date
  for update;

  if v_generation is distinct from p_generation then
    raise exception 'CONVERSATION_GENERATION_CONFLICT' using errcode = '40001';
  end if;

  for v_item in select value from pg_catalog.jsonb_array_elements(p_messages)
  loop
    if pg_catalog.jsonb_typeof(v_item) is distinct from 'object' then
      raise exception 'INVALID_CONVERSATION_MESSAGE' using errcode = '22023';
    end if;

    v_message_key := pg_catalog.left(coalesce(v_item->>'messageKey', ''), 240);
    v_role := v_item->>'role';
    v_content := v_item->>'text';
    v_created_at := coalesce(nullif(v_item->>'createdAt', '')::timestamptz, pg_catalog.now());
    v_status := nullif(v_item->>'status', '');
    v_queue_id := nullif(pg_catalog.left(coalesce(v_item->>'queueId', ''), 120), '');
    v_status_text := nullif(pg_catalog.left(coalesce(v_item->>'statusText', ''), 500), '');
    v_message_type := coalesce(nullif(v_item->>'messageType', ''), 'text');
    v_audio_object_path := nullif(pg_catalog.left(coalesce(v_item->>'audioObjectPath', ''), 500), '');
    v_audio_mime_type := nullif(pg_catalog.left(coalesce(v_item->>'audioMimeType', ''), 80), '');
    v_audio_duration_ms := case
      when pg_catalog.jsonb_typeof(v_item->'audioDurationMs') = 'number'
        then (v_item->>'audioDurationMs')::integer
      else null
    end;

    if v_message_key = ''
       or v_role is null or v_role not in ('user', 'assistant')
       or v_content is null
       or pg_catalog.length(v_content) > 50000
       or (v_status is not null and v_status not in ('sending', 'sent', 'offline', 'running', 'waiting_confirmation', 'failed'))
       or v_message_type not in ('text', 'audio') then
      raise exception 'INVALID_CONVERSATION_MESSAGE' using errcode = '22023';
    end if;

    if v_message_type = 'audio' then
      if v_role <> 'user'
         or v_audio_object_path is null
         or v_audio_object_path !~* (
           '^' || v_actor::text || '/' || p_conversation_date::text
           || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](webm|m4a|ogg|wav|mp3|aac|3gp)
         or v_audio_mime_type is null
         or v_audio_mime_type not in ('audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/3gpp')
         or v_audio_duration_ms is null
         or v_audio_duration_ms < 1 or v_audio_duration_ms > 120000 then
        raise exception 'INVALID_AUDIO_MESSAGE_METADATA' using errcode = '22023';
      end if;
    elsif v_audio_object_path is not null or v_audio_mime_type is not null or v_audio_duration_ms is not null then
      raise exception 'TEXT_MESSAGE_CANNOT_CONTAIN_AUDIO_METADATA' using errcode = '22023';
    end if;

    insert into public.sarah_conversation_messages as existing (
      conversation_id, owner_auth_user_id, message_key, role, content,
      created_at, status, queue_id, status_text,
      message_type, audio_object_path, audio_mime_type, audio_duration_ms
    )
    values (
      v_conversation_id, v_actor, v_message_key, v_role, v_content,
      v_created_at, v_status, v_queue_id, v_status_text,
      v_message_type, v_audio_object_path, v_audio_mime_type, v_audio_duration_ms
    )
    on conflict (conversation_id, message_key) do update
      set content = excluded.content,
          status = excluded.status,
          queue_id = excluded.queue_id,
          status_text = excluded.status_text,
          message_type = excluded.message_type,
          audio_object_path = excluded.audio_object_path,
          audio_mime_type = excluded.audio_mime_type,
          audio_duration_ms = excluded.audio_duration_ms
      where existing.content is distinct from excluded.content
         or existing.status is distinct from excluded.status
         or existing.queue_id is distinct from excluded.queue_id
         or existing.status_text is distinct from excluded.status_text
         or existing.message_type is distinct from excluded.message_type
         or existing.audio_object_path is distinct from excluded.audio_object_path
         or existing.audio_mime_type is distinct from excluded.audio_mime_type
         or existing.audio_duration_ms is distinct from excluded.audio_duration_ms;

    v_saved := v_saved + 1;
    v_latest := greatest(v_latest, v_created_at);
  end loop;

  update public.sarah_conversations
  set title = case when coalesce(p_title, '') = '' then title else pg_catalog.left(p_title, 160) end,
      updated_at = case when v_saved > 0 then pg_catalog.now() else updated_at end,
      last_message_at = case
        when v_latest is null then last_message_at
        else greatest(coalesce(last_message_at, v_latest), v_latest)
      end
  where id = v_conversation_id
    and owner_auth_user_id = v_actor;

  return pg_catalog.jsonb_build_object('ok', true, 'conversationId', v_conversation_id, 'savedCount', v_saved);
end;
$function$;

drop function if exists public.sarah_conversation_load_page(date, timestamptz, uuid, integer);
create function public.sarah_conversation_load_page(
  p_conversation_date date,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null,
  p_limit integer default 25
)
returns table (
  message_id uuid,
  message_key text,
  role text,
  content text,
  created_at timestamptz,
  status text,
  queue_id text,
  status_text text,
  message_type text,
  audio_object_path text,
  audio_mime_type text,
  audio_duration_ms integer
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
  v_conversation_id uuid;
  v_limit integer := least(greatest(coalesce(p_limit, 25), 1), 50);
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null
     or ((p_before_created_at is null) <> (p_before_id is null)) then
    raise exception 'INVALID_CONVERSATION_CURSOR' using errcode = '22023';
  end if;

  select c.id into v_conversation_id
  from public.sarah_conversations c
  where c.owner_auth_user_id = v_actor
    and c.conversation_date = p_conversation_date;

  if v_conversation_id is null then
    return;
  end if;

  return query
    select m.id, m.message_key, m.role, m.content, m.created_at,
           m.status, m.queue_id, m.status_text, m.message_type,
           m.audio_object_path, m.audio_mime_type, m.audio_duration_ms
    from public.sarah_conversation_messages m
    where m.conversation_id = v_conversation_id
      and m.owner_auth_user_id = v_actor
      and (
        p_before_created_at is null
        or (m.created_at, m.id) < (p_before_created_at, p_before_id)
      )
    order by m.created_at desc, m.id desc
    limit (v_limit + 1);
end;
$function$;

create or replace function public.sarah_conversation_list_audio_paths(
  p_conversation_date date
)
returns table (audio_object_path text)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null then
    raise exception 'CONVERSATION_DATE_REQUIRED' using errcode = '22023';
  end if;
  return query
    select m.audio_object_path
    from public.sarah_conversation_messages m
    join public.sarah_conversations c on c.id = m.conversation_id
    where c.owner_auth_user_id = v_actor
      and c.conversation_date = p_conversation_date
      and m.owner_auth_user_id = v_actor
      and m.audio_object_path is not null;
end;
$function$;

create or replace function public.sarah_voice_storage_allowed()
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  perform public.sarah_ai_assert_use_permission();
  return true;
exception when others then
  return false;
end;
$function$;

revoke all on function public.sarah_voice_storage_allowed() from public, anon;
grant execute on function public.sarah_voice_storage_allowed() to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'sarah-voice-messages',
  'sarah-voice-messages',
  false,
  8388608,
  array['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/3gpp']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists sarah_voice_audio_select on storage.objects;
drop policy if exists sarah_voice_audio_insert on storage.objects;
drop policy if exists sarah_voice_audio_delete on storage.objects;

create policy sarah_voice_audio_select
on storage.objects for select to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and name ~* (
    '^' || auth.uid()::text || '/[0-9]{4}-[0-9]{2}-[0-9]{2}/'
    || '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]'
    || '(webm|m4a|ogg|wav|mp3|aac|3gp)
);

create policy sarah_voice_audio_insert
on storage.objects for insert to authenticated
with check (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_delete
on storage.objects for delete to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_list_audio_paths(date) from public, anon;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_list_audio_paths(date) to authenticated;

commit;

         )
         or v_audio_mime_type is null
         or v_audio_mime_type not in ('audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/3gpp')
         or v_audio_duration_ms is null
         or v_audio_duration_ms < 1 or v_audio_duration_ms > 120000 then
        raise exception 'INVALID_AUDIO_MESSAGE_METADATA' using errcode = '22023';
      end if;
    elsif v_audio_object_path is not null or v_audio_mime_type is not null or v_audio_duration_ms is not null then
      raise exception 'TEXT_MESSAGE_CANNOT_CONTAIN_AUDIO_METADATA' using errcode = '22023';
    end if;

    insert into public.sarah_conversation_messages as existing (
      conversation_id, owner_auth_user_id, message_key, role, content,
      created_at, status, queue_id, status_text,
      message_type, audio_object_path, audio_mime_type, audio_duration_ms
    )
    values (
      v_conversation_id, v_actor, v_message_key, v_role, v_content,
      v_created_at, v_status, v_queue_id, v_status_text,
      v_message_type, v_audio_object_path, v_audio_mime_type, v_audio_duration_ms
    )
    on conflict (conversation_id, message_key) do update
      set content = excluded.content,
          status = excluded.status,
          queue_id = excluded.queue_id,
          status_text = excluded.status_text,
          message_type = excluded.message_type,
          audio_object_path = excluded.audio_object_path,
          audio_mime_type = excluded.audio_mime_type,
          audio_duration_ms = excluded.audio_duration_ms
      where existing.content is distinct from excluded.content
         or existing.status is distinct from excluded.status
         or existing.queue_id is distinct from excluded.queue_id
         or existing.status_text is distinct from excluded.status_text
         or existing.message_type is distinct from excluded.message_type
         or existing.audio_object_path is distinct from excluded.audio_object_path
         or existing.audio_mime_type is distinct from excluded.audio_mime_type
         or existing.audio_duration_ms is distinct from excluded.audio_duration_ms;

    v_saved := v_saved + 1;
    v_latest := greatest(v_latest, v_created_at);
  end loop;

  update public.sarah_conversations
  set title = case when coalesce(p_title, '') = '' then title else pg_catalog.left(p_title, 160) end,
      updated_at = case when v_saved > 0 then pg_catalog.now() else updated_at end,
      last_message_at = case
        when v_latest is null then last_message_at
        else greatest(coalesce(last_message_at, v_latest), v_latest)
      end
  where id = v_conversation_id
    and owner_auth_user_id = v_actor;

  return pg_catalog.jsonb_build_object('ok', true, 'conversationId', v_conversation_id, 'savedCount', v_saved);
end;
$function$;

drop function if exists public.sarah_conversation_load_page(date, timestamptz, uuid, integer);
create function public.sarah_conversation_load_page(
  p_conversation_date date,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null,
  p_limit integer default 25
)
returns table (
  message_id uuid,
  message_key text,
  role text,
  content text,
  created_at timestamptz,
  status text,
  queue_id text,
  status_text text,
  message_type text,
  audio_object_path text,
  audio_mime_type text,
  audio_duration_ms integer
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
  v_conversation_id uuid;
  v_limit integer := least(greatest(coalesce(p_limit, 25), 1), 50);
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null
     or ((p_before_created_at is null) <> (p_before_id is null)) then
    raise exception 'INVALID_CONVERSATION_CURSOR' using errcode = '22023';
  end if;

  select c.id into v_conversation_id
  from public.sarah_conversations c
  where c.owner_auth_user_id = v_actor
    and c.conversation_date = p_conversation_date;

  if v_conversation_id is null then
    return;
  end if;

  return query
    select m.id, m.message_key, m.role, m.content, m.created_at,
           m.status, m.queue_id, m.status_text, m.message_type,
           m.audio_object_path, m.audio_mime_type, m.audio_duration_ms
    from public.sarah_conversation_messages m
    where m.conversation_id = v_conversation_id
      and m.owner_auth_user_id = v_actor
      and (
        p_before_created_at is null
        or (m.created_at, m.id) < (p_before_created_at, p_before_id)
      )
    order by m.created_at desc, m.id desc
    limit (v_limit + 1);
end;
$function$;

create or replace function public.sarah_conversation_list_audio_paths(
  p_conversation_date date
)
returns table (audio_object_path text)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null then
    raise exception 'CONVERSATION_DATE_REQUIRED' using errcode = '22023';
  end if;
  return query
    select m.audio_object_path
    from public.sarah_conversation_messages m
    join public.sarah_conversations c on c.id = m.conversation_id
    where c.owner_auth_user_id = v_actor
      and c.conversation_date = p_conversation_date
      and m.owner_auth_user_id = v_actor
      and m.audio_object_path is not null;
end;
$function$;

create or replace function public.sarah_voice_storage_allowed()
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  perform public.sarah_ai_assert_use_permission();
  return true;
exception when others then
  return false;
end;
$function$;

revoke all on function public.sarah_voice_storage_allowed() from public, anon;
grant execute on function public.sarah_voice_storage_allowed() to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'sarah-voice-messages',
  'sarah-voice-messages',
  false,
  8388608,
  array['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/3gpp']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists sarah_voice_audio_select on storage.objects;
drop policy if exists sarah_voice_audio_insert on storage.objects;
drop policy if exists sarah_voice_audio_delete on storage.objects;

create policy sarah_voice_audio_select
on storage.objects for select to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_insert
on storage.objects for insert to authenticated
with check (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_delete
on storage.objects for delete to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_list_audio_paths(date) from public, anon;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_list_audio_paths(date) to authenticated;

commit;

  )
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_insert
on storage.objects for insert to authenticated
with check (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and name ~* (
    '^' || auth.uid()::text || '/[0-9]{4}-[0-9]{2}-[0-9]{2}/'
    || '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]'
    || '(webm|m4a|ogg|wav|mp3|aac|3gp)
);

create policy sarah_voice_audio_delete
on storage.objects for delete to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_list_audio_paths(date) from public, anon;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_list_audio_paths(date) to authenticated;

commit;

         )
         or v_audio_mime_type is null
         or v_audio_mime_type not in ('audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/3gpp')
         or v_audio_duration_ms is null
         or v_audio_duration_ms < 1 or v_audio_duration_ms > 120000 then
        raise exception 'INVALID_AUDIO_MESSAGE_METADATA' using errcode = '22023';
      end if;
    elsif v_audio_object_path is not null or v_audio_mime_type is not null or v_audio_duration_ms is not null then
      raise exception 'TEXT_MESSAGE_CANNOT_CONTAIN_AUDIO_METADATA' using errcode = '22023';
    end if;

    insert into public.sarah_conversation_messages as existing (
      conversation_id, owner_auth_user_id, message_key, role, content,
      created_at, status, queue_id, status_text,
      message_type, audio_object_path, audio_mime_type, audio_duration_ms
    )
    values (
      v_conversation_id, v_actor, v_message_key, v_role, v_content,
      v_created_at, v_status, v_queue_id, v_status_text,
      v_message_type, v_audio_object_path, v_audio_mime_type, v_audio_duration_ms
    )
    on conflict (conversation_id, message_key) do update
      set content = excluded.content,
          status = excluded.status,
          queue_id = excluded.queue_id,
          status_text = excluded.status_text,
          message_type = excluded.message_type,
          audio_object_path = excluded.audio_object_path,
          audio_mime_type = excluded.audio_mime_type,
          audio_duration_ms = excluded.audio_duration_ms
      where existing.content is distinct from excluded.content
         or existing.status is distinct from excluded.status
         or existing.queue_id is distinct from excluded.queue_id
         or existing.status_text is distinct from excluded.status_text
         or existing.message_type is distinct from excluded.message_type
         or existing.audio_object_path is distinct from excluded.audio_object_path
         or existing.audio_mime_type is distinct from excluded.audio_mime_type
         or existing.audio_duration_ms is distinct from excluded.audio_duration_ms;

    v_saved := v_saved + 1;
    v_latest := greatest(v_latest, v_created_at);
  end loop;

  update public.sarah_conversations
  set title = case when coalesce(p_title, '') = '' then title else pg_catalog.left(p_title, 160) end,
      updated_at = case when v_saved > 0 then pg_catalog.now() else updated_at end,
      last_message_at = case
        when v_latest is null then last_message_at
        else greatest(coalesce(last_message_at, v_latest), v_latest)
      end
  where id = v_conversation_id
    and owner_auth_user_id = v_actor;

  return pg_catalog.jsonb_build_object('ok', true, 'conversationId', v_conversation_id, 'savedCount', v_saved);
end;
$function$;

drop function if exists public.sarah_conversation_load_page(date, timestamptz, uuid, integer);
create function public.sarah_conversation_load_page(
  p_conversation_date date,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null,
  p_limit integer default 25
)
returns table (
  message_id uuid,
  message_key text,
  role text,
  content text,
  created_at timestamptz,
  status text,
  queue_id text,
  status_text text,
  message_type text,
  audio_object_path text,
  audio_mime_type text,
  audio_duration_ms integer
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
  v_conversation_id uuid;
  v_limit integer := least(greatest(coalesce(p_limit, 25), 1), 50);
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null
     or ((p_before_created_at is null) <> (p_before_id is null)) then
    raise exception 'INVALID_CONVERSATION_CURSOR' using errcode = '22023';
  end if;

  select c.id into v_conversation_id
  from public.sarah_conversations c
  where c.owner_auth_user_id = v_actor
    and c.conversation_date = p_conversation_date;

  if v_conversation_id is null then
    return;
  end if;

  return query
    select m.id, m.message_key, m.role, m.content, m.created_at,
           m.status, m.queue_id, m.status_text, m.message_type,
           m.audio_object_path, m.audio_mime_type, m.audio_duration_ms
    from public.sarah_conversation_messages m
    where m.conversation_id = v_conversation_id
      and m.owner_auth_user_id = v_actor
      and (
        p_before_created_at is null
        or (m.created_at, m.id) < (p_before_created_at, p_before_id)
      )
    order by m.created_at desc, m.id desc
    limit (v_limit + 1);
end;
$function$;

create or replace function public.sarah_conversation_list_audio_paths(
  p_conversation_date date
)
returns table (audio_object_path text)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null then
    raise exception 'CONVERSATION_DATE_REQUIRED' using errcode = '22023';
  end if;
  return query
    select m.audio_object_path
    from public.sarah_conversation_messages m
    join public.sarah_conversations c on c.id = m.conversation_id
    where c.owner_auth_user_id = v_actor
      and c.conversation_date = p_conversation_date
      and m.owner_auth_user_id = v_actor
      and m.audio_object_path is not null;
end;
$function$;

create or replace function public.sarah_voice_storage_allowed()
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  perform public.sarah_ai_assert_use_permission();
  return true;
exception when others then
  return false;
end;
$function$;

revoke all on function public.sarah_voice_storage_allowed() from public, anon;
grant execute on function public.sarah_voice_storage_allowed() to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'sarah-voice-messages',
  'sarah-voice-messages',
  false,
  8388608,
  array['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/3gpp']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists sarah_voice_audio_select on storage.objects;
drop policy if exists sarah_voice_audio_insert on storage.objects;
drop policy if exists sarah_voice_audio_delete on storage.objects;

create policy sarah_voice_audio_select
on storage.objects for select to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_insert
on storage.objects for insert to authenticated
with check (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_delete
on storage.objects for delete to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_list_audio_paths(date) from public, anon;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_list_audio_paths(date) to authenticated;

commit;

  )
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_delete
on storage.objects for delete to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and name ~* (
    '^' || auth.uid()::text || '/[0-9]{4}-[0-9]{2}-[0-9]{2}/'
    || '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]'
    || '(webm|m4a|ogg|wav|mp3|aac|3gp)
);

revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_list_audio_paths(date) from public, anon;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_list_audio_paths(date) to authenticated;

commit;

         )
         or v_audio_mime_type is null
         or v_audio_mime_type not in ('audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/3gpp')
         or v_audio_duration_ms is null
         or v_audio_duration_ms < 1 or v_audio_duration_ms > 120000 then
        raise exception 'INVALID_AUDIO_MESSAGE_METADATA' using errcode = '22023';
      end if;
    elsif v_audio_object_path is not null or v_audio_mime_type is not null or v_audio_duration_ms is not null then
      raise exception 'TEXT_MESSAGE_CANNOT_CONTAIN_AUDIO_METADATA' using errcode = '22023';
    end if;

    insert into public.sarah_conversation_messages as existing (
      conversation_id, owner_auth_user_id, message_key, role, content,
      created_at, status, queue_id, status_text,
      message_type, audio_object_path, audio_mime_type, audio_duration_ms
    )
    values (
      v_conversation_id, v_actor, v_message_key, v_role, v_content,
      v_created_at, v_status, v_queue_id, v_status_text,
      v_message_type, v_audio_object_path, v_audio_mime_type, v_audio_duration_ms
    )
    on conflict (conversation_id, message_key) do update
      set content = excluded.content,
          status = excluded.status,
          queue_id = excluded.queue_id,
          status_text = excluded.status_text,
          message_type = excluded.message_type,
          audio_object_path = excluded.audio_object_path,
          audio_mime_type = excluded.audio_mime_type,
          audio_duration_ms = excluded.audio_duration_ms
      where existing.content is distinct from excluded.content
         or existing.status is distinct from excluded.status
         or existing.queue_id is distinct from excluded.queue_id
         or existing.status_text is distinct from excluded.status_text
         or existing.message_type is distinct from excluded.message_type
         or existing.audio_object_path is distinct from excluded.audio_object_path
         or existing.audio_mime_type is distinct from excluded.audio_mime_type
         or existing.audio_duration_ms is distinct from excluded.audio_duration_ms;

    v_saved := v_saved + 1;
    v_latest := greatest(v_latest, v_created_at);
  end loop;

  update public.sarah_conversations
  set title = case when coalesce(p_title, '') = '' then title else pg_catalog.left(p_title, 160) end,
      updated_at = case when v_saved > 0 then pg_catalog.now() else updated_at end,
      last_message_at = case
        when v_latest is null then last_message_at
        else greatest(coalesce(last_message_at, v_latest), v_latest)
      end
  where id = v_conversation_id
    and owner_auth_user_id = v_actor;

  return pg_catalog.jsonb_build_object('ok', true, 'conversationId', v_conversation_id, 'savedCount', v_saved);
end;
$function$;

drop function if exists public.sarah_conversation_load_page(date, timestamptz, uuid, integer);
create function public.sarah_conversation_load_page(
  p_conversation_date date,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null,
  p_limit integer default 25
)
returns table (
  message_id uuid,
  message_key text,
  role text,
  content text,
  created_at timestamptz,
  status text,
  queue_id text,
  status_text text,
  message_type text,
  audio_object_path text,
  audio_mime_type text,
  audio_duration_ms integer
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
  v_conversation_id uuid;
  v_limit integer := least(greatest(coalesce(p_limit, 25), 1), 50);
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null
     or ((p_before_created_at is null) <> (p_before_id is null)) then
    raise exception 'INVALID_CONVERSATION_CURSOR' using errcode = '22023';
  end if;

  select c.id into v_conversation_id
  from public.sarah_conversations c
  where c.owner_auth_user_id = v_actor
    and c.conversation_date = p_conversation_date;

  if v_conversation_id is null then
    return;
  end if;

  return query
    select m.id, m.message_key, m.role, m.content, m.created_at,
           m.status, m.queue_id, m.status_text, m.message_type,
           m.audio_object_path, m.audio_mime_type, m.audio_duration_ms
    from public.sarah_conversation_messages m
    where m.conversation_id = v_conversation_id
      and m.owner_auth_user_id = v_actor
      and (
        p_before_created_at is null
        or (m.created_at, m.id) < (p_before_created_at, p_before_id)
      )
    order by m.created_at desc, m.id desc
    limit (v_limit + 1);
end;
$function$;

create or replace function public.sarah_conversation_list_audio_paths(
  p_conversation_date date
)
returns table (audio_object_path text)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null then
    raise exception 'CONVERSATION_DATE_REQUIRED' using errcode = '22023';
  end if;
  return query
    select m.audio_object_path
    from public.sarah_conversation_messages m
    join public.sarah_conversations c on c.id = m.conversation_id
    where c.owner_auth_user_id = v_actor
      and c.conversation_date = p_conversation_date
      and m.owner_auth_user_id = v_actor
      and m.audio_object_path is not null;
end;
$function$;

create or replace function public.sarah_voice_storage_allowed()
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  perform public.sarah_ai_assert_use_permission();
  return true;
exception when others then
  return false;
end;
$function$;

revoke all on function public.sarah_voice_storage_allowed() from public, anon;
grant execute on function public.sarah_voice_storage_allowed() to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'sarah-voice-messages',
  'sarah-voice-messages',
  false,
  8388608,
  array['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/3gpp']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists sarah_voice_audio_select on storage.objects;
drop policy if exists sarah_voice_audio_insert on storage.objects;
drop policy if exists sarah_voice_audio_delete on storage.objects;

create policy sarah_voice_audio_select
on storage.objects for select to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_insert
on storage.objects for insert to authenticated
with check (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_delete
on storage.objects for delete to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_list_audio_paths(date) from public, anon;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_list_audio_paths(date) to authenticated;

commit;

  )
  and public.sarah_voice_storage_allowed()
);

revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_list_audio_paths(date) from public, anon;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_list_audio_paths(date) to authenticated;

commit;

         )
         or v_audio_mime_type is null
         or v_audio_mime_type not in ('audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/3gpp')
         or v_audio_duration_ms is null
         or v_audio_duration_ms < 1 or v_audio_duration_ms > 120000 then
        raise exception 'INVALID_AUDIO_MESSAGE_METADATA' using errcode = '22023';
      end if;
    elsif v_audio_object_path is not null or v_audio_mime_type is not null or v_audio_duration_ms is not null then
      raise exception 'TEXT_MESSAGE_CANNOT_CONTAIN_AUDIO_METADATA' using errcode = '22023';
    end if;

    insert into public.sarah_conversation_messages as existing (
      conversation_id, owner_auth_user_id, message_key, role, content,
      created_at, status, queue_id, status_text,
      message_type, audio_object_path, audio_mime_type, audio_duration_ms
    )
    values (
      v_conversation_id, v_actor, v_message_key, v_role, v_content,
      v_created_at, v_status, v_queue_id, v_status_text,
      v_message_type, v_audio_object_path, v_audio_mime_type, v_audio_duration_ms
    )
    on conflict (conversation_id, message_key) do update
      set content = excluded.content,
          status = excluded.status,
          queue_id = excluded.queue_id,
          status_text = excluded.status_text,
          message_type = excluded.message_type,
          audio_object_path = excluded.audio_object_path,
          audio_mime_type = excluded.audio_mime_type,
          audio_duration_ms = excluded.audio_duration_ms
      where existing.content is distinct from excluded.content
         or existing.status is distinct from excluded.status
         or existing.queue_id is distinct from excluded.queue_id
         or existing.status_text is distinct from excluded.status_text
         or existing.message_type is distinct from excluded.message_type
         or existing.audio_object_path is distinct from excluded.audio_object_path
         or existing.audio_mime_type is distinct from excluded.audio_mime_type
         or existing.audio_duration_ms is distinct from excluded.audio_duration_ms;

    v_saved := v_saved + 1;
    v_latest := greatest(v_latest, v_created_at);
  end loop;

  update public.sarah_conversations
  set title = case when coalesce(p_title, '') = '' then title else pg_catalog.left(p_title, 160) end,
      updated_at = case when v_saved > 0 then pg_catalog.now() else updated_at end,
      last_message_at = case
        when v_latest is null then last_message_at
        else greatest(coalesce(last_message_at, v_latest), v_latest)
      end
  where id = v_conversation_id
    and owner_auth_user_id = v_actor;

  return pg_catalog.jsonb_build_object('ok', true, 'conversationId', v_conversation_id, 'savedCount', v_saved);
end;
$function$;

drop function if exists public.sarah_conversation_load_page(date, timestamptz, uuid, integer);
create function public.sarah_conversation_load_page(
  p_conversation_date date,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null,
  p_limit integer default 25
)
returns table (
  message_id uuid,
  message_key text,
  role text,
  content text,
  created_at timestamptz,
  status text,
  queue_id text,
  status_text text,
  message_type text,
  audio_object_path text,
  audio_mime_type text,
  audio_duration_ms integer
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
  v_conversation_id uuid;
  v_limit integer := least(greatest(coalesce(p_limit, 25), 1), 50);
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null
     or ((p_before_created_at is null) <> (p_before_id is null)) then
    raise exception 'INVALID_CONVERSATION_CURSOR' using errcode = '22023';
  end if;

  select c.id into v_conversation_id
  from public.sarah_conversations c
  where c.owner_auth_user_id = v_actor
    and c.conversation_date = p_conversation_date;

  if v_conversation_id is null then
    return;
  end if;

  return query
    select m.id, m.message_key, m.role, m.content, m.created_at,
           m.status, m.queue_id, m.status_text, m.message_type,
           m.audio_object_path, m.audio_mime_type, m.audio_duration_ms
    from public.sarah_conversation_messages m
    where m.conversation_id = v_conversation_id
      and m.owner_auth_user_id = v_actor
      and (
        p_before_created_at is null
        or (m.created_at, m.id) < (p_before_created_at, p_before_id)
      )
    order by m.created_at desc, m.id desc
    limit (v_limit + 1);
end;
$function$;

create or replace function public.sarah_conversation_list_audio_paths(
  p_conversation_date date
)
returns table (audio_object_path text)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null then
    raise exception 'CONVERSATION_DATE_REQUIRED' using errcode = '22023';
  end if;
  return query
    select m.audio_object_path
    from public.sarah_conversation_messages m
    join public.sarah_conversations c on c.id = m.conversation_id
    where c.owner_auth_user_id = v_actor
      and c.conversation_date = p_conversation_date
      and m.owner_auth_user_id = v_actor
      and m.audio_object_path is not null;
end;
$function$;

create or replace function public.sarah_voice_storage_allowed()
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
begin
  perform public.sarah_ai_assert_use_permission();
  return true;
exception when others then
  return false;
end;
$function$;

revoke all on function public.sarah_voice_storage_allowed() from public, anon;
grant execute on function public.sarah_voice_storage_allowed() to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'sarah-voice-messages',
  'sarah-voice-messages',
  false,
  8388608,
  array['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/mpeg', 'audio/aac', 'audio/3gpp']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists sarah_voice_audio_select on storage.objects;
drop policy if exists sarah_voice_audio_insert on storage.objects;
drop policy if exists sarah_voice_audio_delete on storage.objects;

create policy sarah_voice_audio_select
on storage.objects for select to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and name ~* (
    '^' || auth.uid()::text || '/[0-9]{4}-[0-9]{2}-[0-9]{2}/'
    || '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]'
    || '(webm|m4a|ogg|wav|mp3|aac|3gp)
);

create policy sarah_voice_audio_insert
on storage.objects for insert to authenticated
with check (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_delete
on storage.objects for delete to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_list_audio_paths(date) from public, anon;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_list_audio_paths(date) to authenticated;

commit;

  )
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_insert
on storage.objects for insert to authenticated
with check (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and name ~* (
    '^' || auth.uid()::text || '/[0-9]{4}-[0-9]{2}-[0-9]{2}/'
    || '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]'
    || '(webm|m4a|ogg|wav|mp3|aac|3gp)
);

create policy sarah_voice_audio_delete
on storage.objects for delete to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and public.sarah_voice_storage_allowed()
);

revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_list_audio_paths(date) from public, anon;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_list_audio_paths(date) to authenticated;

commit;

  )
  and public.sarah_voice_storage_allowed()
);

create policy sarah_voice_audio_delete
on storage.objects for delete to authenticated
using (
  bucket_id = 'sarah-voice-messages'
  and (storage.foldername(name))[1] = auth.uid()::text
  and name ~* (
    '^' || auth.uid()::text || '/[0-9]{4}-[0-9]{2}-[0-9]{2}/'
    || '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]'
    || '(webm|m4a|ogg|wav|mp3|aac|3gp)
);

revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_list_audio_paths(date) from public, anon;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_list_audio_paths(date) to authenticated;

commit;

  )
  and public.sarah_voice_storage_allowed()
);

revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_list_audio_paths(date) from public, anon;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_list_audio_paths(date) to authenticated;

commit;
