begin;

-- Sarah's durable text archive is separate from the business tables. Message
-- bodies are stored as rows so the client can page by an indexed cursor and
-- never download an entire conversation just to open it.
create table if not exists public.sarah_conversations (
  id uuid primary key default gen_random_uuid(),
  owner_auth_user_id uuid not null references auth.users(id) on delete cascade,
  conversation_date date not null,
  title text not null default '',
  generation bigint not null default 0 check (generation >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_message_at timestamptz,
  constraint sarah_conversations_owner_date_unique unique (owner_auth_user_id, conversation_date),
  constraint sarah_conversations_id_owner_unique unique (id, owner_auth_user_id)
);

create table if not exists public.sarah_conversation_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null,
  owner_auth_user_id uuid not null,
  message_key text not null,
  role text not null check (role in ('user', 'assistant')),
  content text not null check (length(content) <= 50000),
  created_at timestamptz not null default now(),
  status text check (status is null or status in ('sending', 'sent', 'offline', 'running', 'waiting_confirmation', 'failed')),
  queue_id text,
  status_text text check (status_text is null or length(status_text) <= 500),
  search_vector tsvector generated always as (to_tsvector('simple'::regconfig, content)) stored,
  constraint sarah_conversation_messages_key_unique unique (conversation_id, message_key),
  constraint sarah_conversation_messages_owner_fk
    foreign key (conversation_id, owner_auth_user_id)
    references public.sarah_conversations (id, owner_auth_user_id)
    on delete cascade,
  constraint sarah_conversation_messages_key_length check (length(message_key) between 1 and 240)
);

create index if not exists sarah_conversations_owner_recent_idx
  on public.sarah_conversations (owner_auth_user_id, conversation_date desc);

create index if not exists sarah_conversation_messages_page_idx
  on public.sarah_conversation_messages (conversation_id, created_at desc, id desc);

create index if not exists sarah_conversation_messages_owner_recent_idx
  on public.sarah_conversation_messages (owner_auth_user_id, created_at desc, id desc);

create index if not exists sarah_conversation_messages_search_idx
  on public.sarah_conversation_messages using gin (search_vector);

alter table public.sarah_conversations enable row level security;
alter table public.sarah_conversation_messages enable row level security;

-- Access is deliberately RPC-only. The SECURITY DEFINER RPCs below validate
-- the live Sarah permission/session and always scope queries to auth.uid().
revoke all on table public.sarah_conversations from anon, authenticated;
revoke all on table public.sarah_conversation_messages from anon, authenticated;

create or replace function public.sarah_conversation_get_daily(
  p_conversation_date date,
  p_title text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
  v_row public.sarah_conversations%rowtype;
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null then
    raise exception 'CONVERSATION_DATE_REQUIRED' using errcode = '22023';
  end if;

  insert into public.sarah_conversations (owner_auth_user_id, conversation_date, title)
  values (v_actor, p_conversation_date, left(coalesce(p_title, ''), 160))
  on conflict (owner_auth_user_id, conversation_date) do nothing;

  select * into v_row
  from public.sarah_conversations
  where owner_auth_user_id = v_actor
    and conversation_date = p_conversation_date;

  return pg_catalog.jsonb_build_object(
    'id', v_row.id,
    'date', v_row.conversation_date,
    'title', v_row.title,
    'updatedAt', v_row.updated_at,
    'lastMessageAt', v_row.last_message_at,
    'generation', v_row.generation
  );
end;
$function$;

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
  values (v_actor, p_conversation_date, left(coalesce(p_title, ''), 160))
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

    if v_message_key = ''
       or v_role is null or v_role not in ('user', 'assistant')
       or v_content is null
       or pg_catalog.length(v_content) > 50000
       or (v_status is not null and v_status not in ('sending', 'sent', 'offline', 'running', 'waiting_confirmation', 'failed')) then
      raise exception 'INVALID_CONVERSATION_MESSAGE' using errcode = '22023';
    end if;

    insert into public.sarah_conversation_messages as existing (
      conversation_id, owner_auth_user_id, message_key, role, content,
      created_at, status, queue_id, status_text
    )
    values (
      v_conversation_id, v_actor, v_message_key, v_role, v_content,
      v_created_at, v_status, v_queue_id, v_status_text
    )
    on conflict (conversation_id, message_key) do update
      set content = excluded.content,
          status = excluded.status,
          queue_id = excluded.queue_id,
          status_text = excluded.status_text
      where existing.content is distinct from excluded.content
         or existing.status is distinct from excluded.status
         or existing.queue_id is distinct from excluded.queue_id
         or existing.status_text is distinct from excluded.status_text;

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

create or replace function public.sarah_conversation_list_daily(p_limit integer default 100)
returns table (
  id uuid,
  conversation_date date,
  title text,
  updated_at timestamptz,
  last_message_at timestamptz,
  generation bigint
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 100);
begin
  v_actor := public.sarah_ai_assert_use_permission();
  return query
    select c.id, c.conversation_date, c.title, c.updated_at, c.last_message_at, c.generation
    from public.sarah_conversations c
    where c.owner_auth_user_id = v_actor
    order by c.conversation_date desc
    limit v_limit;
end;
$function$;

create or replace function public.sarah_conversation_load_page(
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
  status_text text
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
           m.status, m.queue_id, m.status_text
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

create or replace function public.sarah_conversation_search(
  p_query text,
  p_limit integer default 30
)
returns table (
  conversation_id uuid,
  conversation_date date,
  conversation_title text,
  message_id uuid,
  role text,
  content text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
  v_query text := pg_catalog.btrim(coalesce(p_query, ''));
  v_limit integer := least(greatest(coalesce(p_limit, 30), 1), 50);
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if pg_catalog.length(v_query) < 2 or pg_catalog.length(v_query) > 200 then
    raise exception 'INVALID_SEARCH_QUERY' using errcode = '22023';
  end if;

  return query
    select c.id, c.conversation_date, c.title, m.id, m.role, m.content, m.created_at
    from public.sarah_conversation_messages m
    join public.sarah_conversations c on c.id = m.conversation_id
    where m.owner_auth_user_id = v_actor
      and c.owner_auth_user_id = v_actor
      and m.search_vector @@ pg_catalog.plainto_tsquery('simple'::pg_catalog.regconfig, v_query)
    order by m.created_at desc, m.id desc
    limit v_limit;
end;
$function$;

create or replace function public.sarah_conversation_clear_daily(
  p_conversation_date date,
  p_title text default ''
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_actor uuid;
  v_conversation_id uuid;
  v_generation bigint;
begin
  v_actor := public.sarah_ai_assert_use_permission();
  if p_conversation_date is null then
    raise exception 'CONVERSATION_DATE_REQUIRED' using errcode = '22023';
  end if;

  insert into public.sarah_conversations (owner_auth_user_id, conversation_date, title)
  values (v_actor, p_conversation_date, pg_catalog.left(coalesce(p_title, ''), 160))
  on conflict (owner_auth_user_id, conversation_date) do nothing;

  select id, generation into v_conversation_id, v_generation
  from public.sarah_conversations
  where owner_auth_user_id = v_actor
    and conversation_date = p_conversation_date
  for update;

  delete from public.sarah_conversation_messages
  where conversation_id = v_conversation_id
    and owner_auth_user_id = v_actor;

  update public.sarah_conversations
  set generation = generation + 1,
      title = case when coalesce(p_title, '') = '' then title else pg_catalog.left(p_title, 160) end,
      updated_at = pg_catalog.now(),
      last_message_at = null
  where id = v_conversation_id
    and owner_auth_user_id = v_actor
  returning generation into v_generation;

  return v_generation;
end;
$function$;

revoke all on function public.sarah_conversation_get_daily(date, text) from public, anon;
revoke all on function public.sarah_conversation_save_messages(date, text, bigint, jsonb) from public, anon;
revoke all on function public.sarah_conversation_list_daily(integer) from public, anon;
revoke all on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) from public, anon;
revoke all on function public.sarah_conversation_search(text, integer) from public, anon;
revoke all on function public.sarah_conversation_clear_daily(date, text) from public, anon;

grant execute on function public.sarah_conversation_get_daily(date, text) to authenticated;
grant execute on function public.sarah_conversation_save_messages(date, text, bigint, jsonb) to authenticated;
grant execute on function public.sarah_conversation_list_daily(integer) to authenticated;
grant execute on function public.sarah_conversation_load_page(date, timestamptz, uuid, integer) to authenticated;
grant execute on function public.sarah_conversation_search(text, integer) to authenticated;
grant execute on function public.sarah_conversation_clear_daily(date, text) to authenticated;

commit;
