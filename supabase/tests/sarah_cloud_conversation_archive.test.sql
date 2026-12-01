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

  perform public.sarah_conversation_save_messages(
    '2026-12-01',
    'محادثة اختبار الأرشيف',
    0,
    jsonb_build_array(jsonb_build_object(
      'messageKey', 'voice-message-1',
      'role', 'user',
      'text', 'أضيفي طلباً لختام أبو سلامة',
      'createdAt', '2026-12-01 09:00:00+00',
      'status', 'sent',
      'messageType', 'audio',
      'audioObjectPath', '10000000-0000-4000-8000-000000000001/2026-12-01/20000000-0000-4000-8000-000000000001.webm',
      'audioMimeType', 'audio/webm',
      'audioDurationMs', 5000
    ))
  );

  if not exists (
    select 1 from public.sarah_conversation_load_page('2026-12-01', null, null, 50)
    where message_key = 'voice-message-1'
      and message_type = 'audio'
      and audio_mime_type = 'audio/webm'
      and audio_duration_ms = 5000
  ) then
    raise exception 'Voice message metadata did not round-trip through archive pagination';
  end if;

  if (select count(*) from public.sarah_conversation_list_audio_paths('2026-12-01')) <> 1 then
    raise exception 'Expected one private voice object path for the selected conversation';
  end if;

  if not exists (
    select 1 from storage.buckets
    where id = 'sarah-voice-messages'
      and public is false
      and file_size_limit = 8388608
  ) then
    raise exception 'Sarah voice bucket must be private and limited to 8 MiB';
  end if;

  if has_function_privilege('anon', 'public.sarah_voice_storage_allowed()', 'EXECUTE')
     or not has_function_privilege('authenticated', 'public.sarah_voice_storage_allowed()', 'EXECUTE') then
    raise exception 'Voice storage permission helper must be executable only by authenticated sessions';
  end if;

  if (select count(*) from pg_policies
      where schemaname = 'storage'
        and tablename = 'objects'
        and policyname in ('sarah_voice_audio_select', 'sarah_voice_audio_insert', 'sarah_voice_audio_delete')) <> 3 then
    raise exception 'Expected all three owner-scoped voice storage policies';
  end if;

  begin
    perform public.sarah_conversation_save_messages(
      '2026-12-01',
      'محادثة اختبار الأرشيف',
      0,
      jsonb_build_array(jsonb_build_object(
        'messageKey', 'voice-message-invalid',
        'role', 'user',
        'text', 'invalid audio metadata',
        'messageType', 'audio',
        'audioObjectPath', '10000000-0000-4000-8000-000000000002/2026-12-01/20000000-0000-4000-8000-000000000002.webm',
        'audioMimeType', 'audio/webm',
        'audioDurationMs', 5000
      ))
    );
    raise exception 'Voice message metadata must not accept a different owner path';
  exception
    when sqlstate '22023' then null;
  end;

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

  select count(*) into v_count
  from public.sarah_conversation_list_audio_paths('2026-12-01');
  if v_count <> 0 then
    raise exception 'Voice object paths leaked across account boundary';
  end if;
end;
$isolation$;
