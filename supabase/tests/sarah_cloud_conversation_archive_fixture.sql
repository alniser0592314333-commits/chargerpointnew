create role anon nologin;
create role authenticated nologin;
create role service_role nologin;

create schema auth;
create schema storage;

create table storage.buckets (
  id text primary key,
  name text not null,
  public boolean not null default false,
  file_size_limit bigint,
  allowed_mime_types text[]
);

create table storage.objects (
  id uuid primary key default gen_random_uuid(),
  bucket_id text not null references storage.buckets(id),
  name text not null
);
alter table storage.objects enable row level security;

create or replace function storage.foldername(p_name text)
returns text[]
language sql
immutable
as $function$
  select case
    when array_length(parts, 1) > 1 then parts[1:array_length(parts, 1) - 1]
    else array[]::text[]
  end
  from (select string_to_array(p_name, '/') as parts) source
$function$;

create table auth.users (
  id uuid primary key
);

create or replace function auth.uid()
returns uuid
language sql
stable
as $function$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$function$;

grant usage on schema auth to public;
grant execute on function auth.uid() to public;

create or replace function public.sarah_ai_assert_use_permission()
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if auth.uid() is null then
    raise exception 'Authenticated Sarah session required' using errcode = '28000';
  end if;
  return auth.uid();
end;
$function$;

insert into auth.users (id) values
  ('10000000-0000-4000-8000-000000000001'),
  ('10000000-0000-4000-8000-000000000002');
