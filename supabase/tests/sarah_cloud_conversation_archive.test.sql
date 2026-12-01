\set ON_ERROR_STOP on

select set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', false);

select public.sarah_conversation_get_daily('2026-12-01', 'محادثة اختبار الأرشيف');
select public.sarah_conversation_save_messages(
  '2026-12-01',
  'محادثة اختبار الأرشيف',
  0,
  (
    select jsonb_agg(
      jsonb_build_object(
        'messageKey', 'message-' || i,
        'role', case when i % 2 = 0 then 'assistant' else 'user' end,
        'text', 'اختبار أرشيف سارة ومراجعة المكافأة رقم ' || i,
        'createdAt', (timestamptz '2026-12-01 08:00:00+00' + (i || ' minutes')::interval)::text,
        'status', 'sent'
      )
      order by i
    )
    from generate_series(1, 30) as series(i)
  )
);

do $test$
declare
  v_count integer;
  v_cursor_created_at timestamptz;
  v_cursor_id uuid;
  v_older_count integer;
  v_search_count integer;
  v_generation bigint;
begin
  select count(*) into v_count
  from public.sarah_conversation_load_page('2026-12-01', null, null, 25);
  if v_count <> 26 then
    raise exception 'Expected 25 messages plus one has-more sentinel, got %', v_count;
  end if;

  select created_at, message_id into v_cursor_created_at, v_cursor_id
  from (
    select created_at, message_id,
      row_number() over (order by created_at desc, message_id desc) as rn
    from public.sarah_conversation_load_page('2026-12-01', null, null, 25)
  ) page
  where rn = 25;

  select count(*) into v_older_count
  from public.sarah_conversation_load_page('2026-12-01', v_cursor_created_at, v_cursor_id, 25);
  if v_older_count <> 5 then
    raise exception 'Expected five older messages after cursor, got %', v_older_count;
  end if;

  select count(*) into v_search_count
  from public.sarah_conversation_search('المكافأة', 30);
  if v_search_count <> 30 then
    raise exception 'Expected search to find all 30 messages, got %', v_search_count;
  end if;

  if has_table_privilege('authenticated', 'public.sarah_conversations', 'SELECT')
     or has_table_privilege('authenticated', 'public.sarah_conversation_messages', 'SELECT') then
    raise exception 'Authenticated clients must use the scoped RPC interface, not direct table access';
  end if;

  if has_function_privilege('anon', 'public.sarah_conversation_get_daily(date,text)', 'EXECUTE') then
    raise exception 'Anonymous role must not execute Sarah archive RPCs';
  end if;

  v_generation := public.sarah_conversation_clear_daily('2026-12-01', 'محادثة اختبار الأرشيف');
  if v_generation <> 1 then
    raise exception 'Expected first clear generation to be 1, got %', v_generation;
  end if;

  begin
    perform public.sarah_conversation_save_messages(
      '2026-12-01', 'محادثة اختبار الأرشيف', 0, '[]'::jsonb
    );
    raise exception 'A stale client generation must not restore cleared messages';
  exception
    when sqlstate '40001' then null;
  end;

  select count(*) into v_count
  from public.sarah_conversation_load_page('2026-12-01', null, null, 25);
  if v_count <> 0 then
    raise exception 'Clear must remove all messages from the selected daily conversation';
  end if;
end;
$test$;

-- A different authenticated user must not list, search, or page the first user's archive.
select set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000002', false);

do $isolation$
declare
  v_count integer;
begin
  select count(*) into v_count from public.sarah_conversation_list_daily(100);
  if v_count <> 0 then
    raise exception 'Conversation list leaked across account boundary';
  end if;

  select count(*) into v_count from public.sarah_conversation_load_page('2026-12-01', null, null, 25);
  if v_count <> 0 then
    raise exception 'Message page leaked across account boundary';
  end if;

  select count(*) into v_count from public.sarah_conversation_search('المكافأة', 30);
  if v_count <> 0 then
    raise exception 'Conversation search leaked across account boundary';
  end if;
end;
$isolation$;
