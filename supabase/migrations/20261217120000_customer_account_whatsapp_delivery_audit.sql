alter table public.customer_account_reset_requests
  add column if not exists recovery_method text,
  add column if not exists whatsapp_delivery_status text;

alter table public.customer_account_reset_requests
  add constraint customer_account_reset_requests_recovery_method_check
  check (recovery_method is null or recovery_method in ('MANUAL', 'WHATSAPP_AUTO'));

alter table public.customer_account_reset_requests
  add constraint customer_account_reset_requests_whatsapp_status_check
  check (whatsapp_delivery_status is null or whatsapp_delivery_status in (
    'NOT_REQUESTED', 'PENDING', 'PARTIAL', 'DELIVERED', 'FAILED'
  ));

create table if not exists public.customer_account_whatsapp_deliveries (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.customer_account_reset_requests(id) on delete cascade,
  customer_id uuid not null references public.customer_account_links(customer_id) on delete cascade,
  destination_prefix text not null check (destination_prefix in ('+970', '+972')),
  provider_message_id text,
  delivery_status text not null default 'QUEUED'
    check (delivery_status in ('QUEUED', 'ACCEPTED', 'SENT', 'DELIVERED', 'READ', 'FAILED')),
  provider_error_code text,
  accepted_at timestamptz,
  delivered_at timestamptz,
  failed_at timestamptz,
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp(),
  constraint customer_account_whatsapp_deliveries_request_prefix_key unique (request_id, destination_prefix)
);

create unique index if not exists customer_account_whatsapp_deliveries_provider_message_id_key
  on public.customer_account_whatsapp_deliveries(provider_message_id)
  where provider_message_id is not null;

create index if not exists customer_account_whatsapp_deliveries_request_status_idx
  on public.customer_account_whatsapp_deliveries(request_id, delivery_status);

alter table public.customer_account_whatsapp_deliveries enable row level security;
revoke all on public.customer_account_whatsapp_deliveries from anon, authenticated;
grant all on public.customer_account_whatsapp_deliveries to service_role;

comment on table public.customer_account_whatsapp_deliveries is
  'Service-role-only audit of WhatsApp OTP delivery attempts for customer account recovery. Never stores OTP values or full recipient numbers.';

alter table public.customer_account_events
  drop constraint if exists customer_account_events_event_type_check;

alter table public.customer_account_events
  add constraint customer_account_events_event_type_check
  check (event_type = any (array[
    'RESET_REQUESTED', 'TEMP_PASSWORD_ISSUED', 'PASSWORD_CHANGED', 'EMAIL_RESET_SENT',
    'ACCOUNT_FROZEN', 'ACCOUNT_REACTIVATED', 'ACCOUNT_CANCELLED', 'TERMS_ACCEPTED',
    'DEBT_PAYMENT_REMINDER', 'HISTORY_ACCESS_REQUESTED', 'HISTORY_ACCESS_APPROVED',
    'HISTORY_ACCESS_REJECTED', 'WALLET_ACTIVATION_REQUESTED', 'WALLET_ACTIVATION_APPROVED',
    'WALLET_ACTIVATION_REJECTED', 'CUSTOMER_PORTAL_EVENT_PUBLISHED',
    'WHATSAPP_RESET_AUTO_REQUESTED', 'WHATSAPP_RESET_DELIVERED', 'WHATSAPP_RESET_MANUAL_REVIEW'
  ]::text[]));
