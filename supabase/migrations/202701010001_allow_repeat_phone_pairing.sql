-- Allow the same WhatsApp number to create multiple independent pairing sessions.
-- Existing sessions and their encrypted credentials are preserved.

alter table public.whatsapp_sessions
  drop constraint if exists whatsapp_sessions_phone_hash_key;

drop index if exists public.whatsapp_sessions_phone_hash_uidx;

create index if not exists whatsapp_sessions_phone_hash_idx
  on public.whatsapp_sessions (phone_hash);
