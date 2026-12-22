-- Run this SQL in the Supabase SQL Editor.
-- WhatsApp credentials must be encrypted by the Node.js server before insertion.
-- Do not add public or anon access policies to this table.

create table if not exists public.whatsapp_sessions (
  id uuid primary key,
  phone_hash text not null unique,
  encrypted_auth_state text not null,
  encryption_version smallint not null default 1,
  status text not null default 'pending'
    check (status in ('pending', 'connected', 'logged_out', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists whatsapp_sessions_status_idx
  on public.whatsapp_sessions (status);

alter table public.whatsapp_sessions enable row level security;

-- Intentionally no anon/authenticated policies.
-- Only the server may access this table using the Supabase service-role key.
-- Never expose that key to the browser or commit it to GitHub.