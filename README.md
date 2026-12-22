# BLIX-XER Pairing

A multi-user WhatsApp pairing website, independent of SPIDER-MD.

## Included

- Express website and phone-number pairing form.
- Baileys 7.2.4 pairing-code integration.
- Separate WhatsApp auth state for each phone number.
- AES-256-GCM encryption for credentials and Signal keys before database storage.
- Supabase PostgreSQL storage with Row Level Security enabled and no public policies.
- Per-IP request limits and an opaque, short-lived status-polling token.
- Session ID delivery to the connected account's own WhatsApp chat.

## Important status

The application code is committed, but **live pairing is not ready until a Supabase project is created, the SQL schema is applied, and server-only environment variables are configured**. It has not been deployed or tested against a live WhatsApp account.

## Requirements

- Node.js 20 or newer.
- A Supabase project.
- Render Web Service Free plan, if deployed.

## Local setup

1. Run `npm install`.
2. Copy `.env.example` to `.env`.
3. Set `SUPABASE_URL` and the server-only `SUPABASE_SECRET_KEY`. The legacy `SUPABASE_SERVICE_ROLE_KEY` variable is accepted as a fallback.
4. Generate 32 random bytes and set their 64-character hexadecimal representation as `SESSION_ENCRYPTION_KEY`.
5. Set `PHONE_HASH_SECRET` to a long random value of at least 32 characters.
6. Run the SQL in `supabase/schema.sql` in the Supabase SQL Editor.
7. Run `npm run check`.
8. Run `npm start` and open `http://localhost:3000`.

Never commit `.env`, Supabase secret keys, encryption keys, pairing codes, or WhatsApp auth data.

## Pairing flow

1. A user enters their own phone number with country code, digits only.
2. The server creates an isolated session record and requests a Baileys pairing code.
3. The user enters the code in WhatsApp under Linked devices.
4. On successful connection, the server sends the generated Session ID to that account's own WhatsApp chat.
5. Auth credentials and Signal keys are encrypted by the server before being written to Supabase.

The pairing code is shown only to the browser that requested it. The status endpoint requires a separate random bearer token held in server memory. The server never returns stored credentials or Signal keys.

## Security notes

- Pair only an account you own or are authorized to use.
- Treat pairing codes and Session IDs as private.
- Supabase secret keys and the encryption key are server-only.
- RLS is enabled on both session tables; no public access policies are created.
- AES-256-GCM uses per-record additional authenticated data to bind encrypted values to their session/key identity.
- Phone numbers are stored as keyed HMAC hashes, not plaintext.
- Do not enable public database policies for these tables.

## Free-tier limitations

Render Free services can sleep and have ephemeral local filesystems. Supabase Free has plan limits and inactivity policies. Database persistence improves recovery after process restarts, but it does not guarantee uninterrupted WhatsApp connectivity, permanent free hosting, or unlimited sessions. A single Render instance is assumed; do not scale multiple instances without adding distributed session locks.

## Deployment status

Not deployed. No hosting or database resources have been created. Live pairing has not been verified.