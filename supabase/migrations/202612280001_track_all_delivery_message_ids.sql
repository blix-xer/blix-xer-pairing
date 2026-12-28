alter table public.whatsapp_session_deliveries
  add column if not exists whatsapp_message_ids text[] not null default '{}';

update public.whatsapp_session_deliveries
set whatsapp_message_ids = array[whatsapp_message_id]
where whatsapp_message_id is not null
  and cardinality(whatsapp_message_ids) = 0;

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
  set state = 'awaiting_ack',
      whatsapp_message_id = p_message_id,
      whatsapp_message_ids = case
        when p_message_id = any(whatsapp_message_ids) then whatsapp_message_ids
        else array_append(whatsapp_message_ids, p_message_id)
      end,
      updated_at = now()
  where id = p_delivery_id
    and lease_owner = p_worker_id
    and state = 'leased';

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
    and state <> 'delivered';

  get diagnostics updated_count = row_count;
  if updated_count > 0 then return true; end if;

  return exists (
    select 1
    from public.whatsapp_session_deliveries
    where p_message_id = any(whatsapp_message_ids)
      and state = 'delivered'
  );
end;
$$;

revoke all on function public.record_whatsapp_session_delivery_message(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.mark_whatsapp_session_delivery_ack(text) from public, anon, authenticated;
grant execute on function public.record_whatsapp_session_delivery_message(uuid, uuid, text) to service_role;
grant execute on function public.mark_whatsapp_session_delivery_ack(text) to service_role;
