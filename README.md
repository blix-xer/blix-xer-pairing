# BLIX-XER Pairing

A public, multi-user WhatsApp pairing website built with Express, Baileys, and Supabase. It is a standalone project and is independent of SPIDER-MD.

**Live website:** https://blix-xer-pairing.onrender.com  
**Health endpoint:** https://blix-xer-pairing.onrender.com/api/health

## Current deployment

- Hosted as a Render Node.js web service on the Free plan.
- Connected to the `main` branch of this repository with automatic deployment enabled.
- Uses a Supabase PostgreSQL project for persistent session and authentication data.
- The latest code adds a WhatsApp connection-settling period, visible sync/send states, and at-most-once Session ID delivery.
- Each of the two handoff messages has a durable Supabase queue record with ordered claiming, a pre-send reservation, and a persisted WhatsApp message ID. A reserved or accepted send is never automatically repeated, including after a restart.
- Each account receives at most one group-link message and one Session ID message. The database reserves each send before contacting WhatsApp, records the returned message ID, and never automatically retries an uncertain send. This strict at-most-once policy prevents duplicate spam; if a send fails or the process stops mid-send, that message may require manual follow-up.
- The account JID is normalized before sending the Session ID to the user's own chat, avoiding device-suffixed JID routing.
- Session ID handoff is marked complete after `sendMessage()` returns a WhatsApp message ID and that one-time submission is persisted. This confirms WhatsApp accepted the submission, not that the recipient opened or read it.
- The website keeps progress visible during pairing and shows success only after both one-time message submissions and the final handoff state are persisted.
- Sanitized diagnostics cover connection-state changes, one-time send results, and delivery-state persistence.
- Diagnostic logs deliberately omit phone numbers, pairing codes, Session IDs, access tokens, and WhatsApp credentials.

The service deployment and health check have been confirmed. Successful pairing with a real WhatsApp account should be treated as **not yet verified** until an end-to-end pairing attempt completes successfully.

## Features

- Public web interface for requesting a WhatsApp pairing code using a phone number with country code.
- Baileys 7.2.4 pairing-code integration.
- Separate database-backed authentication state for each WhatsApp session.
- Encrypted storage of WhatsApp credentials and Signal keys in Supabase.
- AES-256-GCM authenticated encryption with per-record context.
- Keyed HMAC hashing of phone numbers instead of storing them as plaintext.
- Session ID delivery to the connected WhatsApp account's own chat, after a short connection-settling period.
- Live browser progress states for WhatsApp syncing and one-time message submission.
- Each message's one-time submission state is persisted before and after `sendMessage()`; uncertain sends are never retried.
- Session restoration for saved connected sessions when the server starts.
- Authenticated, short-lived pairing-status polling.
- HTTP security headers, request-size limits, and API/pairing rate limits.
- A health endpoint that reports whether the required server configuration is present.

## Requirements

- Node.js 20 or newer.
- A Supabase project with the schema in `supabase/schema.sql` applied.
- A Render web service or another Node.js hosting environment.
- Server-side environment variables:
  - `SUPABASE_URL`
  - `SUPABASE_SECRET_KEY` (the legacy `SUPABASE_SERVICE_ROLE_KEY` name is also accepted)
  - `SESSION_ENCRYPTION_KEY`
  - `PHONE_HASH_SECRET`

Never put server secrets in frontend code or expose them to website visitors.

## Local setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Copy `.env.example` to `.env`.
3. Set the required environment variables in `.env`. Generate a 32-byte random encryption key and encode it as 64 hexadecimal characters for `SESSION_ENCRYPTION_KEY`. Set `PHONE_HASH_SECRET` to a separate random value of at least 32 characters.
4. Apply the SQL in `supabase/schema.sql` to your Supabase project.
5. Run the syntax checks:

   ```bash
   npm run check
   ```

6. Start the server:

   ```bash
   npm start
   ```

7. Open http://localhost:3000.

Do not commit `.env`, Supabase secret keys, encryption keys, pairing codes, Session IDs, or WhatsApp authentication data.

## Pairing flow

1. A user enters their own phone number, including the country code, using digits only.
2. The server validates the number and checks whether that number already has a pending or connected session.
3. The server creates a separate session record and requests a Baileys pairing code.
4. The pairing code is returned only to the browser that initiated that request.
5. The user enters the code in WhatsApp under **Linked devices**.
6. When WhatsApp connects, the website shows a syncing state while the server allows the connection to settle for five seconds. The Session ID was already generated and stored securely when the pairing request began.
7. The server sends the group-link message once, followed by the Session ID once, to the connected WhatsApp account's own chat.
8. The server records each one-time WhatsApp submission and does not resend it if an acknowledgement is delayed or missing. Only after both message submissions and the final credential/database write succeed is the delivery flag set. Failed or interrupted sends remain recorded in Supabase and are not automatically repeated.

The pairing-status endpoint requires a random bearer token associated with the request. The token and request state are held in server memory and are short-lived. The server does not return stored WhatsApp credentials or Signal keys through the website API.

## API overview

| Endpoint | Purpose |
| --- | --- |
| `GET /api/health` | Reports service health and whether pairing configuration is present. |
| `POST /api/pairing` | Starts a pairing request. Accepts a JSON body containing a `phone` string. |
| `GET /api/pairing/:requestId` | Returns the request status when supplied with its bearer token in the Authorization header. |

Health response example:

```json
{
  "ok": true,
  "service": "blix-xer-pairing",
  "pairingConfigured": true
}
```

A configured health response confirms that the required configuration is present; it does not prove that WhatsApp pairing or Session ID delivery will succeed.

## Rate limits and expiry

- Pairing requests are limited to **2 attempts per IP address per 15-minute window**.
- General API requests are limited to **30 requests per IP address per 15-minute window**.
- Pairing requests expire after approximately **5 minutes** if they do not complete.
- Pairing-status request state is kept for approximately **10 minutes**.
- A phone number with an existing pending or connected session cannot start another session until the existing session is cleared or no longer active.

If the website reports that the pairing limit has been reached, wait for the limit window to reset before trying again. Repeated attempts can extend the delay.

## Security notes

- Only pair a WhatsApp account that you own or are authorized to use.
- Treat pairing codes and Session IDs as private. Do not share them with anyone.
- Keep Supabase secret keys, `SESSION_ENCRYPTION_KEY`, and `PHONE_HASH_SECRET` on the server only.
- Row Level Security is enabled on the session tables; do not add public access policies to them.
- Phone numbers are stored as keyed HMAC hashes, not plaintext.
- AES-256-GCM encryption uses additional authenticated data to bind encrypted records to their session and key identity.
- Pairing diagnostics are sanitized and must not be expanded to log personal numbers, pairing codes, Session IDs, tokens, or authentication data.
- Do not commit live session data or environment files.

## Hosting and operational limitations

The current Render deployment uses the Free plan. Free web services may sleep after inactivity, have limited resources, and use an ephemeral local filesystem. Supabase Free also has usage and inactivity limits. WhatsApp connectivity can be interrupted by hosting restarts, network conditions, or WhatsApp-side session changes.

Session credentials and Signal keys are stored in Supabase to support recovery after process restarts, but this does **not** guarantee uninterrupted 24/7 connectivity, permanent free hosting, unlimited users, or successful reconnection in every situation.

The current session manager assumes a **single active application instance**. Do not scale the service to multiple instances without implementing distributed session ownership/locking and coordination.

## Troubleshooting

- **Pairing limit reached:** Wait for the 15-minute IP rate-limit window to reset.
- **Pairing code not generated:** Check the Render application logs for the sanitized `[pairing]` diagnostics. Do not share pairing codes or secrets in logs or screenshots.
- **WhatsApp says it could not link the device:** Check the connection-state and sanitized close-status diagnostics around the attempt. A live web deployment alone does not establish that WhatsApp pairing succeeded.
- **Health endpoint reports `pairingConfigured: false`:** Verify that all required server-side environment variables are set in the hosting dashboard. Never paste their values into an issue or chat.
- **Session ID not received:** Keep the pairing page open during syncing and one-time message submission. Check the sanitized logs for the WhatsApp send result. The site reports when WhatsApp accepts the message submission; it cannot confirm that the recipient opened or read it. Do not post the Session ID publicly.

## Project checks

Run the available syntax checks with:

```bash
npm run check
```

The checks cover the server, database, security, authentication store, session manager, and frontend JavaScript files.
