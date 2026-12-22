# BLIX-XER Pairing

A separate multi-user WhatsApp pairing website. This repository is independent of SPIDER-MD.

## Current stage

This first project setup contains the Express website foundation, a responsive landing page, an environment-variable template, and the Supabase encrypted-session table definition.

**Pairing is not enabled yet.** The WhatsApp connection engine, encrypted auth-state persistence, pairing-code lifecycle, and private Session ID delivery must be implemented and tested before deployment.

## Requirements

- Node.js 20 or newer
- A Supabase project on a suitable free plan
- A Render web service (Free plan only, if deployed)

## Local setup

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env`.
3. Fill in the Supabase URL and server-side service-role key.
4. Generate a 32-byte encryption key and set it as 64 hexadecimal characters in `SESSION_ENCRYPTION_KEY`.
5. Set a long random `PHONE_HASH_SECRET`.
6. Run the SQL in `supabase/schema.sql` in the Supabase SQL Editor.
7. Run `npm start` and open `http://localhost:3000`.

Never commit `.env`, Supabase service-role keys, encryption keys, pairing codes, or WhatsApp session files.

## Session security design

- Each WhatsApp account must have an isolated session record.
- WhatsApp auth data must be encrypted in the Node.js server before database writes.
- The browser must never receive Supabase service-role credentials or stored auth data.
- Row Level Security is enabled on the session table with no public policies.
- Pairing codes and Session IDs must never be written to public logs.
- Session IDs must be delivered only in the paired user's private WhatsApp chat.

## Free-tier limitations

Render Free services can sleep and do not provide durable local filesystem storage. A free database can improve persistence, but its provider limits, inactivity policies, and availability still apply. This setup does not promise 24/7 WhatsApp connectivity or permanent storage.

## Deployment status

Not deployed. No hosting or database resources are created by this repository commit.