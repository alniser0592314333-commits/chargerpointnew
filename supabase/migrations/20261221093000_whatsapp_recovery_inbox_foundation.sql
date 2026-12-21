begin;

create table if not exists public.customer_whatsapp_conversations (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  channel text not null default 'WHATSAPP' check (channel = 'WHATSAPP'),
  purpose text not null default 'ACCOUNT_RECOVERY' check (purpose = 'ACCOUNT_RECOVERY'),
  status text not null default 'OPEN' check (status in ('OPEN','CLOSED')),
  last_message_at timestamptz,
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp(),
  constraint customer_whatsapp_conversations_customer_purpose_key unique (customer_id, channel, purpose)
);

create table if not exists public.customer_whatsapp_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.customer_whatsapp_conversations(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  reset_request_id uuid references public.customer_account_reset_requests(id) on delete set null,
  direction text not null check (direction in ('SYSTEM','OUTBOUND')),
  message_type text not null check (message_type in ('RECOVERY_REQUEST','RECOVERY_CODE')),
  body text not null,
  delivery_status text not null default 'PENDING'
    check (delivery_status in ('PENDING','ACCEPTED','SENT','PARTIAL','DELIVERED','READ','FAILED','MANUAL_REVIEW')),
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp(),
  idempotency_key text not null unique,
  constraint customer_whatsapp_messages_request_type_key unique (reset_request_id, message_type)
);

create index if not exists customer_whatsapp_conversations_last_message_idx
  on public.customer_whatsapp_conversations(last_message_at desc nulls last);
create index if not exists customer_whatsapp_messages_conversation_created_idx
  on public.customer_whatsapp_messages(conversation_id, created_at asc);
create index if not exists customer_whatsapp_messages_customer_created_idx
  on public.customer_whatsapp_messages(customer_id, created_at desc);

alter table public.customer_whatsapp_conversations enable row level security;
alter table public.customer_whatsapp_conversations force row level security;
alter table public.customer_whatsapp_messages enable row level security;
alter table public.customer_whatsapp_messages force row level security;
revoke all on public.customer_whatsapp_conversations, public.customer_whatsapp_messages from public, anon, authenticated;
grant all on public.customer_whatsapp_conversations, public.customer_whatsapp_messages to service_role;

create or replace function public.customer_whatsapp_create_recovery_thread()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_conversation_id uuid;
begin
  if new.recovery_method is distinct from 'WHATSAPP_AUTO' then
    return new;
  end if;

  insert into public.customer_whatsapp_conversations(customer_id, channel, purpose, status, last_message_at)
  values (new.customer_id, 'WHATSAPP', 'ACCOUNT_RECOVERY', 'OPEN', statement_timestamp())
  on conflict (customer_id, channel, purpose)
  do update set status = 'OPEN', updated_at = statement_timestamp()
  returning id into v_conversation_id;

  insert into public.customer_whatsapp_messages(
    conversation_id, customer_id, reset_request_id, direction, message_type, body, delivery_status, idempotency_key
  ) values
    (v_conversation_id, new.customer_id, new.id, 'SYSTEM', 'RECOVERY_REQUEST',
     'طلب الزبون استعادة كلمة المرور عبر واتساب.', 'PENDING', 'recovery-request:' || new.id::text),
    (v_conversation_id, new.customer_id, new.id, 'OUTBOUND', 'RECOVERY_CODE',
     'طلب إرسال رمز استعادة كلمة المرور عبر واتساب.', 'PENDING', 'recovery-code:' || new.id::text)
  on conflict (reset_request_id, message_type) do nothing;

  update public.customer_whatsapp_conversations
  set last_message_at = statement_timestamp(), updated_at = statement_timestamp()
  where id = v_conversation_id;

  return new;
end;
$function$;

revoke all on function public.customer_whatsapp_create_recovery_thread() from public, anon, authenticated;

drop trigger if exists customer_whatsapp_recovery_thread_after_insert on public.customer_account_reset_requests;
create trigger customer_whatsapp_recovery_thread_after_insert
after insert on public.customer_account_reset_requests
for each row execute function public.customer_whatsapp_create_recovery_thread();

comment on table public.customer_whatsapp_conversations is
  'Admin-only WhatsApp recovery conversation index. No free-form messaging in the initial recovery phase.';
comment on table public.customer_whatsapp_messages is
  'Admin-only recovery timeline. Never stores OTP values, access tokens, full recipient numbers, or message payload secrets.';

commit;
