-- Run this SQL in the Supabase SQL Editor.
-- This schema stores encrypted Baileys credentials and Signal keys separately.
-- No public/anon policies are created. Only the trusted server may access it.

create table if not exists public.whatsapp_sessions (
  id uuid primary key,
  phone_hash text not null unique,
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
