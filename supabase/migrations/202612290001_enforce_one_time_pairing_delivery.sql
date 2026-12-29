-- Enforce one group-link message and one Session ID message per pairing.
-- Reserve a send before network I/O and never reclaim an uncertain send.

alter table public.whatsapp_session_deliveries
  drop constraint if exists whatsapp_session_deliveries_state_check;

alter table public.whatsapp_session_deliveries
  add constraint whatsapp_session_deliveries_state_check
  check (state in ('pending', 'leased', 'sending', 'awaiting_ack', 'accepted', 'delivered', 'failed'));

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

create or replace function public.begin_whatsapp_session_delivery_send(
  p_delivery_id uuid,
  p_worker_id uuid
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
$$;

create or replace function public.fail_whatsapp_session_delivery(
  p_delivery_id uuid,
  p_worker_id uuid,
  p_reason text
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
$$;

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

revoke all on function public.claim_whatsapp_session_delivery(uuid, uuid, integer) from public, anon, authenticated;
revoke all on function public.begin_whatsapp_session_delivery_send(uuid, uuid) from public, anon, authenticated;
revoke all on function public.fail_whatsapp_session_delivery(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.record_whatsapp_session_delivery_message(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.mark_whatsapp_session_delivery_ack(text) from public, anon, authenticated;
grant execute on function public.claim_whatsapp_session_delivery(uuid, uuid, integer) to service_role;
grant execute on function public.begin_whatsapp_session_delivery_send(uuid, uuid) to service_role;
grant execute on function public.fail_whatsapp_session_delivery(uuid, uuid, text) to service_role;
grant execute on function public.record_whatsapp_session_delivery_message(uuid, uuid, text) to service_role;
grant execute on function public.mark_whatsapp_session_delivery_ack(text) to service_role;

-- The active account's group-link send already has a persisted WhatsApp message ID.
-- Treat it as accepted so the old retry timer cannot send it again after this migration.
update public.whatsapp_session_deliveries d
set state = 'accepted',
    lease_owner = null,
    lease_expires_at = null,
    last_error = null,
    delivered_at = coalesce(delivered_at, now()),
    updated_at = now()
from public.whatsapp_sessions s
where d.session_id = s.id
  and s.status = 'connected'
  and d.step = 1
  and d.state = 'awaiting_ack'
  and cardinality(d.whatsapp_message_ids) > 0;
