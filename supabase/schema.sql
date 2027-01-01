-- Run this SQL in the Supabase SQL Editor.
-- This schema stores encrypted Baileys credentials and Signal keys separately.
-- No public/anon policies are created. Only the trusted server may access it.

create table if not exists public.whatsapp_sessions (
  id uuid primary key,
  phone_hash text not null,
  session_code text not null unique,
  encrypted_creds text not null,
  session_id_delivered boolean not null default false,
  status text not null default 'pending'
    check (status in ('pending', 'connected', 'logged_out', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Compatibility for projects that may have applied the earlier draft schema.
alter table public.whatsapp_sessions
  add column if not exists session_code text,
  add column if not exists encrypted_creds text,
  add column if not exists session_id_delivered boolean not null default false,
  add column if not exists encryption_version smallint not null default 1,
  add column if not exists encrypted_auth_state text;

-- The earlier draft required encrypted_auth_state; the current code writes encrypted_creds.
alter table public.whatsapp_sessions
  alter column encrypted_auth_state drop not null;

create unique index if not exists whatsapp_sessions_session_code_uidx
  on public.whatsapp_sessions (session_code);

-- A phone number can have multiple independent pairing sessions.
create index if not exists whatsapp_sessions_phone_hash_idx
  on public.whatsapp_sessions (phone_hash);

create table if not exists public.whatsapp_session_keys (
  session_id uuid not null references public.whatsapp_sessions(id) on delete cascade,
  key_type text not null,
  key_id text not null,
  encrypted_value text not null,
  updated_at timestamptz not null default now(),
  primary key (session_id, key_type, key_id)
);

create index if not exists whatsapp_sessions_status_idx
  on public.whatsapp_sessions (status);

create index if not exists whatsapp_session_keys_session_idx
  on public.whatsapp_session_keys (session_id);

alter table public.whatsapp_sessions enable row level security;
alter table public.whatsapp_session_keys enable row level security;

-- Intentionally no policies for anon/authenticated roles.
-- The server uses a Supabase secret/service-role key and performs authorization itself.
-- Never expose that key or SESSION_ENCRYPTION_KEY to browser code.

-- Durable, ordered delivery state for the two private pairing handoff messages.
-- Only the trusted server service_role can access this table or claim queue work.
create table if not exists public.whatsapp_session_deliveries (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.whatsapp_sessions(id) on delete cascade,
  step smallint not null check (step between 1 and 3),
  state text not null default 'pending'
    check (state in ('pending', 'leased', 'sending', 'awaiting_ack', 'accepted', 'delivered', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  whatsapp_message_id text,
  whatsapp_message_ids text[] not null default '{}',
  next_attempt_at timestamptz not null default now(),
  lease_owner uuid,
  lease_expires_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  delivered_at timestamptz,
  unique (session_id, step),
  check ((lease_owner is null) = (lease_expires_at is null))
);

create index if not exists whatsapp_session_deliveries_due_idx
  on public.whatsapp_session_deliveries (session_id, step, next_attempt_at)
  where state <> 'delivered';

alter table public.whatsapp_session_deliveries
  add column if not exists whatsapp_message_ids text[] not null default '{}';

alter table public.whatsapp_session_deliveries enable row level security;
revoke all on table public.whatsapp_session_deliveries from anon, authenticated;
grant all on table public.whatsapp_session_deliveries to service_role;

create or replace function public.claim_whatsapp_session_delivery(
  p_session_id uuid,
  p_worker_id uuid,
  p_lease_seconds integer default 90
)
returns setof public.whatsapp_session_deliveries
language sql
security invoker
set search_path = public
as $$
  with candidate as (
    select delivery.id
    from public.whatsapp_session_deliveries as delivery
    where delivery.session_id = p_session_id
      and delivery.step in (1, 2)
      and delivery.state in ('pending', 'leased')
      and delivery.next_attempt_at <= now()
      and (delivery.lease_expires_at is null or delivery.lease_expires_at <= now())
      and not exists (
        select 1
        from public.whatsapp_session_deliveries as earlier
        where earlier.session_id = delivery.session_id
          and earlier.step < delivery.step
          and earlier.state not in ('accepted', 'delivered', 'failed')
      )
    order by delivery.step
    for update of delivery skip locked
    limit 1
  )
  update public.whatsapp_session_deliveries as delivery
  set state = 'leased',
      attempts = delivery.attempts + 1,
      lease_owner = p_worker_id,
      lease_expires_at = now() + make_interval(secs => greatest(15, least(p_lease_seconds, 300))),
      updated_at = now()
  from candidate
  where delivery.id = candidate.id
  returning delivery.*;
$$;

revoke all on function public.claim_whatsapp_session_delivery(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_whatsapp_session_delivery(uuid, uuid, integer) to service_role;


create or replace function public.begin_whatsapp_session_delivery_send(
  p_delivery_id uuid,
  p_worker_id uuid
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $
declare
  updated_count integer;
begin
  update public.whatsapp_session_deliveries
  set state = 'sending',
      lease_owner = null,
      lease_expires_at = null,
      updated_at = now()
  where id = p_delivery_id
    and state = 'leased'
    and lease_owner = p_worker_id;

  get diagnostics updated_count = row_count;
  return updated_count = 1;
end;
$;

create or replace function public.fail_whatsapp_session_delivery(
  p_delivery_id uuid,
  p_worker_id uuid,
  p_reason text
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $
declare
  updated_count integer;
begin
  update public.whatsapp_session_deliveries
  set state = 'failed',
      lease_owner = null,
      lease_expires_at = null,
      last_error = left(coalesce(p_reason, 'One-time send failed.'), 300),
      updated_at = now()
  where id = p_delivery_id
    and (
      (state = 'leased' and lease_owner = p_worker_id)
      or state = 'sending'
    );

  get diagnostics updated_count = row_count;
  return updated_count = 1;
end;
$;

create or replace function public.record_whatsapp_session_delivery_message(
  p_delivery_id uuid,
  p_worker_id uuid,
  p_message_id text
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  updated_count integer;
begin
  update public.whatsapp_session_deliveries
  set state = 'accepted',
      whatsapp_message_id = p_message_id,
      whatsapp_message_ids = case
        when p_message_id = any(whatsapp_message_ids) then whatsapp_message_ids
        else array_append(whatsapp_message_ids, p_message_id)
      end,
      delivered_at = coalesce(delivered_at, now()),
      lease_owner = null,
      lease_expires_at = null,
      last_error = null,
      updated_at = now()
  where id = p_delivery_id
    and (
      (state = 'leased' and lease_owner = p_worker_id)
      or state = 'sending'
    );

  get diagnostics updated_count = row_count;
  return updated_count = 1;
end;
$$;

create or replace function public.mark_whatsapp_session_delivery_ack(
  p_message_id text
)
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  updated_count integer;
begin
  update public.whatsapp_session_deliveries
  set state = 'delivered',
      delivered_at = coalesce(delivered_at, now()),
      lease_owner = null,
      lease_expires_at = null,
      last_error = null,
      updated_at = now()
  where p_message_id = any(whatsapp_message_ids)
    and state not in ('accepted', 'delivered', 'failed');

  get diagnostics updated_count = row_count;
  if updated_count > 0 then return true; end if;

  return exists (
    select 1
    from public.whatsapp_session_deliveries
    where p_message_id = any(whatsapp_message_ids)
      and state in ('accepted', 'delivered')
  );
end;
$$;

revoke all on function public.begin_whatsapp_session_delivery_send(uuid, uuid) from public, anon, authenticated;
revoke all on function public.fail_whatsapp_session_delivery(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.record_whatsapp_session_delivery_message(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.mark_whatsapp_session_delivery_ack(text) from public, anon, authenticated;
grant execute on function public.begin_whatsapp_session_delivery_send(uuid, uuid) to service_role;
grant execute on function public.fail_whatsapp_session_delivery(uuid, uuid, text) to service_role;
grant execute on function public.record_whatsapp_session_delivery_message(uuid, uuid, text) to service_role;
grant execute on function public.mark_whatsapp_session_delivery_ack(text) to service_role;
