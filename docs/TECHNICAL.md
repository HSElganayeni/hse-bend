# HSE BEnd: technical reference

For developers and anyone who wants to understand how HSE BEnd works: every service, API and setting in one
place. New here? Start with the [README](../README.md); to install it, see [INSTALL.md](INSTALL.md).

## What's running

| Service | Role | Exposed? |
|---|---|---|
| `dashboard` (HSE - BEnd dashboard) | Manage tables, access rules, SQL, users, keys | `127.0.0.1:8001` only (SSH tunnel); optional own address through Caddy |
| `storage` (HSE Storage) | Files API at `/storage/v1/` (Supabase-compatible) | Private |
| `seaweedfs` | File storage engine (S3) on the server disk | Private, no internet |
| `valkey` | Cache: shared rate limits | Private, no internet |
| `db-migrate` | Applies stack database upgrades, then exits | — |
| `db-project-migrate` | Applies your project's SQL migrations, then exits | — |
| `gateway` (Nginx) | Single entry point, rate limits, security headers | `127.0.0.1:8000` only |
| `auth` (HSE Auth, Node.js) | Sign up, login, sessions, email links, admin API at `/auth/v1/` | Private |
| `rest` (PostgREST) | REST API at `/rest/v1/` | Private |
| `functions` (HSE Functions) | Your server code at `/functions/v1/<name>` | Private |
| `scheduler` (HSE Scheduler) | Scheduled jobs + outgoing webhooks | Private |
| `realtime` (HSE Realtime) | Live database changes, broadcast, presence at `/realtime/v1/` | Private, no internet |
| `messaging` (HSE Messaging) | Push, WhatsApp, email at `/messaging/v1/` | Private; internet only to send |
| `db` (PostgreSQL 17) | Database | Private, no internet |

## Dashboard

Open it through an SSH tunnel (**http://localhost:8001** on your computer) or at its own address, if you gave it one
(`DASHBOARD_DOMAIN`, see [INSTALL.md, step 5](INSTALL.md#5-open-the-dashboard)). On first run, get the one-time
setup code on the server:

```bash
docker compose logs dashboard | grep "SETUP CODE"
```

- **Layout:** the icon rail on the left (grouped: overview · data · users · code · settings), the list for the open
  page next to it, and the open item in the rounded area. The bar along the bottom shows the project, environment,
  services, alerts, database size and the HSE - BEnd version on every page. ⌘K / Ctrl+K jumps anywhere.
- **Overview** — is everything running, what's in the project, what needs a look, recent changes
- **Table Editor** — open tables stay as tabs along the bottom (like spreadsheet sheets; remembered in the browser;
  ⌥/Alt+W close, ⌥/Alt+[ and ] switch, ⌥/Alt+N new table). Search, sort, access rules, realtime and refresh along the
  top. Drag any column edge (header or cells) to resize; click a header to sort. Create and edit tables in one popup:
  name, description, access, realtime, columns (drag to reorder), links to other tables. Edits are saved in one
  transaction; column types aren't changed there (use SQL).
- **Database** — **functions** that run inside the database (SQL or PL/pgSQL; templates). Apps call them with
  `supabase.rpc('name', {...})`; choose who may (signed-in users, anyone, or only your server) and whether it runs
  as the caller (access rules apply, the default) or as the owner: with **limited rights** (role `hse_definer`:
  skips access rules and can use your own tables, but can't read auth.users, run programs or change roles) or,
  only if you must, **full rights** (the database superuser; the security check flags it). "Safe search path" on. Changing
  the arguments or name replaces the old function. **Triggers** run a function before / after rows are added,
  changed or deleted (optionally only when some columns change, or under a condition); pause, edit, delete.
  Webhook triggers stay in Jobs & Webhooks. **Enums: fixed lists of values (e.g. `order_status`: pending, paid, shipped). Make one, then pick it
  as a column's type in the Table Editor ("Your lists"); the grid shows a dropdown and the database refuses other
  values (apps too). Values can be added (at the end, or before / after one) and renamed (rows follow); Postgres
  can't remove a value: make a new list and change the columns to it. A list in use can't be deleted.
  **Schemas:** the API serves `public`; make another (e.g. `api`) and turn it on to let apps use it with
  `supabase.schema('api')` (per environment; keep helpers in a schema that stays off). The security check covers
  every served schema. **Browse:** a read-only look at any table, the stack's own too (auth, storage, jobs…),
  first rows 50 at a time; passwords, tokens, keys and stored secrets are never shown.
- **SQL editor** — the SQL button in the rail (or Ctrl/⌘ + \`): a window, or docked along the bottom
- **Authentication** — users (add, confirm, ban, delete), sign-in methods, spam protection, emails, security log
- **Jobs & Webhooks** — pick a kind on the left; its list and each item open on the right
- **API & Settings** — sections: connect your app, secret key, alerts, AI assistants, migrations, activity log

Dashboard security: separate admin accounts (Argon2id), httpOnly + SameSite=Strict cookies, CSRF protection,
strict Content-Security-Policy, login lockout, every admin action logged. The service key never reaches the browser
unless you click "Reveal" (logged).

## Auth API (Supabase-compatible)

Works with the official libraries: `supabase-js` (Next.js), `supabase-swift` (iOS), `supabase-kt` (Android).
All requests need the `apikey` header (`ANON_KEY` for apps).

| Method | Path | What it does |
|---|---|---|
| POST | `/auth/v1/signup` | Create account → email with 6-digit code + link |
| POST | `/auth/v1/otp` | Passwordless: email a 6-digit sign-in code (+ link) |
| POST | `/auth/v1/verify` | Check a code (`{type, email, token}`) or link (`{type, token_hash}`) → session |
| POST | `/auth/v1/token?grant_type=password` | Log in with password |
| POST | `/auth/v1/token?grant_type=refresh_token` | Refresh session |
| POST | `/auth/v1/token?grant_type=id_token` | Native "Sign in with Apple / Google" (iOS, Android) |
| POST | `/auth/v1/token?grant_type=pkce` | Web apps: swap `?code=` + verifier for a session |
| GET | `/auth/v1/authorize?provider=google\|apple` | Web sign-in with Google / Apple (redirect) |
| POST | `/auth/v1/recover` | Password reset email (code + link) |
| POST | `/auth/v1/resend` | Resend confirmation |
| POST | `/auth/v1/logout` | Log out (`?scope=global` = all devices) |
| GET / PUT | `/auth/v1/user` | Current user (identities, 2-step factors) / update (password, data, email) |
| POST | `/auth/v1/factors` … `/challenge`, `/verify` | 2-step verification: authenticator app (TOTP, QR code) or email codes |
| — | `/auth/v1/admin/…` | Admin (service_role key only) |

**Configure in the dashboard → Authentication:**
- *Sign-in methods*: email settings, site & redirect URLs, Google, Apple
- *Emails*: SMTP server, editable templates (code `{{ .Token }}`, link `{{ .ConfirmationURL }}`), test email

In development without SMTP, emails (with codes) are printed in `docker compose logs auth`.

## Storage API (Supabase-compatible)

Works with `supabase.storage` in supabase-js / FlutterFlow.

| Method | Path | What it does |
|---|---|---|
| POST / PUT | `/storage/v1/object/<bucket>/<path>` | Upload (raw body or form). `x-upsert: true` to overwrite |
| GET | `/storage/v1/object/<bucket>/<path>` | Download (access rules apply) |
| GET | `/storage/v1/object/public/<bucket>/<path>` | Public bucket download — no key needed |
| POST | `/storage/v1/object/sign/<bucket>/<path>` | Create a temporary download link |
| POST | `/storage/v1/object/list/<bucket>` | List files and folders |
| DELETE | `/storage/v1/object/<bucket>` | Delete files (`{"prefixes": [...]}`) |
| POST | `/storage/v1/object/move` / `copy` | Move or copy a file |
| — | `/storage/v1/bucket…` | Manage buckets (service key only) |

Access to files is decided by RLS policies on `storage.objects` — same as Supabase, so existing
policies (e.g. `(storage.foldername(name))[1] = auth.uid()::text`) work unchanged.

## Using the stack in a project

Clone the stack into the project (don't copy it), and keep project files outside it:

```
my-project/
├── hse-bend/               ← git clone — only pull, never edit
│   └── .env                ← this project's secrets (never committed)
├── supabase/migrations/    ← your SQL migrations (Supabase-style)
└── web/ ios/ android/
```

In `hse-bend/.env`:

```
COMPOSE_PROJECT_NAME=myproject                 # lowercase; own containers + data per project
PROJECT_MIGRATIONS_DIR=../supabase/migrations
PROJECT_DISPLAY_NAME="My Project"              # name shown in the dashboard
CORS_ALLOWED_ORIGINS=http://localhost:3000     # web apps allowed to call the API (comma-separated)
```

**Browser apps (CORS):** only the exact origins in `CORS_ALLOWED_ORIGINS` (scheme + host + port, no
`*`) can call the API from a browser. Invalid entries are skipped and shown in `docker compose logs gateway`.
After changing it: `docker compose up -d gateway`. Mobile apps don't need it.

**Project migrations:** every `docker compose up` applies new `.sql` files once each, in name order
(e.g. `20261119120000_create_orders.sql`), each in one transaction. A broken file is fully rolled back and
reported in `docker compose logs db-project-migrate`. Never edit an applied file — add a new one.
Applied files are listed in the dashboard → API & Settings. Supabase SQL works unchanged
(`auth.uid()`, `auth.jwt()`, `auth.email()`, `auth.users`, `storage.buckets`, `storage.foldername()`,
`extensions` schema with `uuid-ossp` / `pgcrypto`).

## Names

Everything the stack creates has a fixed, readable name starting with `BE_PREFIX` (from `.env`, default `BE_`):

| Kind | Names |
|---|---|
| Containers | `BE_db`, `BE_auth`, `BE_rest`, `BE_gateway`, `BE_dashboard`, `BE_storage`, `BE_seaweedfs`, `BE_valkey`, `BE_functions`, `BE_scheduler`, `BE_realtime`, `BE_messaging`, `BE_db_migrate`, `BE_db_project_migrate`, `BE_https` (production), `BE_tests` |
| Volumes (your data) | `BE_db_data`, `BE_pitr_repo`, `BE_storage_data`, `BE_functions_code`, `BE_function_logs`, `BE_caddy_data`, `BE_caddy_config`, `BE_restic_cache` |
| Networks | `BE_net_frontend`, `BE_net_backend`, `BE_net_edge`, … (one per private network) |
| Images we build | `be_db:17`, `be_gateway:1.28`, `be_auth:1.0.0`, `be_dashboard:1.0.0`, … (Docker image names must be lowercase) |

Images from others keep their own names: `postgrest/postgrest`, `valkey/valkey`, `chrislusf/seaweedfs`, `caddy`.

**Two stacks on one server** need different prefixes, e.g. `BE_PREFIX=BE_two_` in the second one's `.env`. `scripts/update-env.sh` picks one for you if `BE_` is already taken.

No unnamed volumes are left behind: folders that the images mark as volumes but the stack doesn't keep (Valkey's `/data`, the migration runners' database folder) are in-memory.

## Upgrading

On a server, `sh scripts/deploy.sh` does all of this, with a backup first ([INSTALL.md, step 8](INSTALL.md#8-updating)). By hand:

```bash
cd hse-bend
git pull
sh scripts/update-env.sh
docker compose rm -f -v db-migrate db-project-migrate
docker compose up -d --build
```

The `rm` line only removes the two finished upgrade runners (and the unnamed scratch folder an older version left with them); your data is in named volumes and is not touched. Stack upgrades (`db-migrate`) and your project migrations (`db-project-migrate`) are applied automatically — existing data is kept.

**Coming from a version before the `BE_` names (one time only):** after `git pull` and `sh scripts/update-env.sh`, run `sh scripts/rename-to-be.sh` instead of `docker compose up`. It stops the stack, **copies** your data into the new `BE_` volumes, checks the copy, and starts again. The old volumes are kept until you delete them yourself (it prints the command). On a server, `sh scripts/deploy.sh` does this step for you.

## Functions (`/functions/v1/<name>`)

Write and deploy server code from **Dashboard → Functions** (TypeScript or JavaScript). Apps call it like
Supabase Edge Functions: `supabase.functions.invoke('name', { body })`.

- Handler: `Deno.serve(async (req) => Response.json({...}))` or `export default async (req) => …`.
- Imports: Node built-ins (`node:crypto`, …) and `@supabase/supabase-js` (`npm:` / `jsr:` / esm.sh forms work).
- Always set: `SUPABASE_URL` (reaches the stack through the gateway), `SUPABASE_ANON_KEY`, `SUPABASE_PUBLIC_URL`;
  `SUPABASE_SERVICE_ROLE_KEY` unless turned off per function. The same keys also come under Supabase's newer names:
  `SUPABASE_PUBLISHABLE_KEY`, and `SUPABASE_PUBLISHABLE_KEYS` / `SUPABASE_SECRET_KEYS` (JSON, `{"default": key}`). Your secrets: `Deno.env.get('NAME')`.
- Who can call it, per function: **signed-in users** (default; session checked), **anyone with the app key**,
  or **public** (webhooks — check the sender's signature in your code).
- Every deploy is a version; roll back from the Versions tab. Logs (incl. `console.log`) in the Logs tab.

**Isolation:** each function runs in its own Node.js process with the permission model: it can read only its
own code, can't write files, start programs, load native add-ons or `eval`, and sees only its own secrets.
Per-function time limit (default 60 s, max 300) and memory limit (default 128 MB). The functions container
has no database, cache or file-store access — only the gateway and the internet.
Code is stored in the database (versions) and published to the `functions-code` volume by the dashboard.

## Jobs & Webhooks

**Dashboard → Jobs & Webhooks** (run by the `scheduler` service).

- **Scheduled jobs:** cron schedule (5 fields, per-job time zone, e.g. `0 3 * * *` in `Asia/Riyadh`) that runs
  SQL (as `service_role`, never the owner), calls a function, or calls a URL. "Run now", history, time limit,
  no overlapping runs. Runs missed while the scheduler was stopped are not caught up (like cron).
- **Outgoing webhooks:** when rows in a table are added / changed / deleted, the change is sent to a function or a
  URL as `{ type, table, schema, record, old_record }` (Supabase format). Captured inside the same transaction
  (rolled-back changes send nothing), delivered within a second, retried 6 times over ~1.5 h on errors
  (400-type answers are not retried). Every call is signed: `X-HSE-Signature: t=<unix>,v1=<hmac-sha256(secret, "t.body")>`.
- URL targets must be public: private / internal addresses are refused when saving **and** at connect time
  (also when a public-looking name points to a private address).
- **Incoming webhooks** (payments, WhatsApp…) = a function with access "Public" that checks the sender's signature.

**Upgrading an existing stack:** this version needs a new secret. After `git pull`, run `sh scripts/update-env.sh`
once (adds `SCHEDULER_DB_PASSWORD` to `.env`), then `docker compose up -d --build`.

## Realtime (`/realtime/v1`)

Supabase-compatible, so apps use the normal client: `supabase.channel(...)`.

- **Database changes** (`postgres_changes`): turn a table on in **Table Editor → Realtime**, or in SQL exactly like
  on Supabase: `ALTER PUBLICATION supabase_realtime ADD TABLE public.messages;`. Every change is checked **as each
  subscriber** (their role and token): a user only gets rows the table's access rules let them read. Signed-out or
  revoked sessions get nothing. Filters: `eq, neq, lt, lte, gt, gte, in`. The table needs a primary key.
  - Like Supabase: when access rules are on, `old` holds only the primary key; deletes carry only the primary key and
    go to everyone allowed to read the table (a deleted row can't be checked any more).
- **Broadcast** (send / receive messages, `ack`, `self`) and **Presence** (who is online).
- **Private channels** (`{ config: { private: true } }`): allowed by access rules on `realtime.messages`, the same
  SQL as Supabase, e.g. `CREATE POLICY ... ON realtime.messages FOR SELECT TO authenticated USING (realtime.topic() = 'room:' || auth.uid())`
  (SELECT = may receive, INSERT = may send). No rules = nobody may join.
- From the database: `realtime.send(payload, event, topic, private)` and `realtime.broadcast_changes(...)`.
  REST: `POST /realtime/v1/api/broadcast`.
- **Realtime page** in the dashboard: status, live connections, the switch per table, private-channel rules, copy-paste code for JS / Swift / Kotlin, and a switch to turn **public channels** off (`REALTIME_PRIVATE_ONLY=true` in `.env` locks them off).
- Limits: 100 channels per connection, 100 messages/s per connection, 256 KB per message, 50 open sockets per address.

**Upgrading an existing stack:** this version needs a new secret. After `git pull`, run `sh scripts/update-env.sh`
once (adds `REALTIME_DB_PASSWORD` to `.env`), then `docker compose up -d --build`.

## Messaging (`/messaging/v1`)

Push notifications (iPhone + Android), WhatsApp and email, sent from **server code only** (functions,
jobs, triggers — the service key), queued, retried and logged. Set it up in **Dashboard → Messaging**.

- **Push:** upload Apple's `.p8` key (+ Key ID, Team ID, bundle ID) and Firebase's service-account file.
  Secrets are encrypted and never shown again. Apps register their push token after sign-in:
  `POST /messaging/v1/devices {"token": "...", "platform": "ios" | "android"}` with the user's token.
  - **Private notifications** (switch): Apple/Google only carry a generic text; the app reads the real one from
    `GET /messaging/v1/messages/<hse_message_id>` (only the recipient can).
  - Dead tokens (app removed) are switched off automatically.
- **WhatsApp** (Meta Cloud API): phone number ID + access token; approved templates with values, or text inside
  the 24-hour window.
  **Delivery status:** save the Meta app secret too, then in the Meta app → WhatsApp → Configuration → Webhook
  paste the callback URL and verify token shown in Messaging → WhatsApp and subscribe to `messages`. The log then
  shows when each message was delivered and read, and messages Meta drops later show as failed with the reason.
  Each project has its own address (`…/p/<ref>/messaging/v1/whatsapp/webhook`); every call must carry Meta's
  signature. Messages customers send you are acknowledged but not stored yet.
- **Email:** uses the mail server from Authentication → Emails.
- Send from a function: `POST /messaging/v1/push | /whatsapp | /email` with the service key. From SQL (jobs,
  triggers): `messaging.send_push(user_ids, title, body, data)`, `messaging.send_whatsapp(to, template, language,
  params)`, `messaging.send_email(to, subject, html)`. App users can never send.
- Retries: 30 s, 2 min, 10 min, 1 h (5 tries) for temporary errors; the log keeps 30 days.

**Upgrading:** `sh scripts/update-env.sh` once (adds `MESSAGING_DB_PASSWORD`), then `docker compose up -d --build`.

## Access rules and dashboard sign-in

- **Access rules** page: every table, file bucket and private-channel rule in one place, explained in plain words.
  Risky rules are flagged, and the Security check results are at the top. You can add rules (ready-made or custom
  SQL; each condition is checked and can't carry a second SQL command), edit or delete them, and turn a table's
  rules on or off.
- **Your account** (bottom-left): 2-step sign-in with an authenticator app (codes work once; 10 one-time recovery
  codes), password change, signed-in browsers. Turning on 2-step or changing the password signs out the other
  browsers. Security check flags admins without 2-step (high in production).

## AI assistants (MCP)

AI tools that support MCP (Model Context Protocol) can work on the project through the dashboard at
`https://<dashboard address>/mcp`, or `http://localhost:8001/mcp` through the SSH tunnel. Make a key in **API & Settings → AI
assistants**; the page shows the exact setup for each tool.

- **Read-only keys** (default): tables, access rules, functions + logs, migrations, activity, Security check, and
  read-only SQL. Queries run as `hse_ai`: a read-only role that sees the app's data but not password hashes,
  sessions, the dashboard's tables or encrypted settings, and can't read server files.
- **"Can change" keys:** also `execute_sql` (as the database owner, one transaction) and `deploy_function`.
- Keys are stored as hashes, can expire, can be turned off at once, max 120 calls a minute. Every call is in the
  activity log.

## Spam protection (CAPTCHA)

Off by default. **Authentication → Sign-in methods → Spam protection** turns it on. Sign-up, password
sign-in, email codes, password reset and "resend" are then refused (`captcha_failed`) without a valid token.
Apps pass the token exactly as with Supabase (`captchaToken`).

- **ALTCHA (recommended):** open source, runs on your own server, no other company involved. The app gets a
  small puzzle from `GET /auth/v1/captcha/challenge` (no key needed), solves it in well under a second and sends
  the answer as the token. Each answer works once and for 10 minutes.
- **Cloudflare Turnstile / hCaptcha:** add the site key + secret key; tokens are checked with that company.

Web (supabase-js) with the open-source [ALTCHA widget](https://altcha.org) (`npm i altcha`):

```html
<altcha-widget challengeurl="https://api.example.com/auth/v1/captcha/challenge" hidefooter></altcha-widget>
```
```js
import 'altcha';
const widget = document.querySelector('altcha-widget');
let captchaToken = null;
widget.addEventListener('statechange', (e) => { if (e.detail.state === 'verified') captchaToken = e.detail.payload; });
await supabase.auth.signUp({ email, password, options: { captchaToken } });
await supabase.auth.signInWithPassword({ email, password, options: { captchaToken } });
```

iOS / Android: fetch the challenge, find the number (`sha256(salt + n) == challenge`, n from 0 to `maxnumber`)
and send base64 of `{"algorithm","challenge","number","salt","signature"}` as `captchaToken`
(supabase-swift / supabase-kt have the same option). Use a fresh token for every attempt.

## Alerts

**API & Settings → Alerts:** email and/or WhatsApp when a service stops for 2 minutes, the disk passes the limit
(85 % by default), the daily or point-in-time backup fails or is late, the database's change log can't be saved,
or the HTTPS certificate expires within 14 days — one message per problem (a reminder every 24 h while it
lasts) and one when it's fixed. Checked every minute by the dashboard. Email uses the auth email (SMTP) settings;
WhatsApp uses Messaging with an approved template that has one value (`{{1}}`). "Check now" and "Send test alert"
are on the page. Can't help when the whole server is down: use an outside uptime check for that.

## Point-in-time recovery

The database keeps every change for 7 days (pgBackRest, encrypted with `PITR_KEY`), so it can go back to any
minute: `sh scripts/restore.sh --to "2026-11-20 14:05+03"`. It turns on with the first `sh scripts/backup.sh`
(until then nothing is kept), and `backup.sh --pitr-offsite` copies the changes off the server every 15 minutes
(docs/INSTALL.md). Stored files come back only from the daily backups.

## Production

Step-by-step guide: **[INSTALL.md](INSTALL.md)**. Server setup, HTTPS, the dashboard (SSH tunnel or its own
address), backups (local + encrypted off-site), restore, and updates.
Works with or without Cloudflare (proxy on or off, or a Cloudflare Tunnel) with nothing to set; the
setups side by side: [INSTALL.md, "DNS (with or without Cloudflare)"](INSTALL.md#2-dns-with-or-without-cloudflare).

| Script | What it does |
|---|---|
| `sh scripts/preflight.sh` | Checks the server and `.env` before going live (changes nothing) |
| `sh scripts/deploy.sh` | Checks → backup → `git pull` → new secrets → build + start → status |
| `sh scripts/backup.sh` | Database + files + `.env` with checksums, point-in-time backup; off-site with restic when `backup.env` exists |
| `sh scripts/backup.sh --pitr-offsite` | Every 15 min: copies the newest database changes off the server |
| `sh scripts/restore.sh backups/<date>` | Verifies, makes a safety backup, then restores (asks first) |
| `sh scripts/restore.sh --to "<time>"` | The database as it was at that minute (last 7 days) |
| `sh scripts/status.sh` | Services, HTTPS + certificate, last backup, disk |
| `sh scripts/reset-admin.sh` | Forgot the dashboard password: new setup code (data untouched) |

`docker-compose.prod.yml` adds Caddy for HTTPS (Let's Encrypt). The gateway only trusts the visitor
address that Caddy passes on from Caddy's own network (`TRUSTED_PROXY_CIDR`), so rate limits stay per visitor.

**Dashboard on its own address** (optional, `DASHBOARD_DOMAIN`): Caddy also serves the dashboard with its own
certificate. The dashboard believes the visitor's address and `https` only from Caddy's network
(`DASHBOARD_TRUSTED_PROXY`), so sign-in lockouts stay per visitor and cookies are `Secure`; it answers only to
its own host name. `DASHBOARD_ALLOWED_IPS` (addresses or ranges, separated by spaces) refuses everyone else at
Caddy. `PROXY_MODE=cloudflare-only` applies to it too. Not set: Caddy keeps a placeholder site that refuses
every request, and the dashboard is reachable only through the SSH tunnel (`127.0.0.1:8001`).

## Tests (for contributors, on a test copy only)

```
sh tests/run.sh                 # everything (~1 min), then the network check
sh tests/run.sh auth storage    # only some: auth, data, storage, functions, automations, realtime, messaging
```
Runs inside a temporary `tests` container on the stack's own networks (never started by a normal `up`).
Everything it creates uses the `hse-test` prefix (users `@hse-test.invalid`) and is removed at the end.
Refuses to run when `HSE_ENV=production`. If SMTP is set up, a few test emails to `@hse-test.invalid`
addresses may show as failed deliveries on your mail server — that's expected.

## Security defaults

**Gateway & containers**
- Only the gateway (and the dashboard) publish a port, bound to `127.0.0.1`.
- Each service joins only the networks it needs: no internet for the database, REST, storage, cache or
  file store; only auth can send email / fetch Google-Apple keys; SeaweedFS is reachable only by storage,
  Valkey only by auth. Check it any time: `sh scripts/check-network.sh` (stack must be running).
- Containers: read-only filesystems, non-root, all capabilities dropped, `no-new-privileges`.
- Rate limits at the gateway (stricter for auth). Client IP can't be spoofed via headers.
- Every service has a memory and process limit. Access logs never contain query strings (tokens).

**Database**
- Row-level security enabled automatically on every new `public` table.
- `anon` gets no table access unless granted explicitly. Query timeouts per role.
- Supabase-compatible `auth.uid()`, `auth.jwt()`, `auth.role()`.
- Every API request checks the session is still active — logged-out or banned users are rejected immediately.
- Views in `public` automatically follow their tables' access rules (`security_invoker`); materialized views
  are not reachable from the API unless granted on purpose.
- Dashboard → Overview → **Security check** lists anything risky (tables without access rules, unsafe views,
  owner-rights functions, write rules that don't check the user).

**Storage**
- Files are only reachable through the storage service; SeaweedFS is never exposed.
- Every file action runs as the caller's database role, so RLS access rules decide (no rules = private).
- Logged-out / banned users are rejected; signed links are tamper-proof and expire.
- Downloaded files can never run scripts (`sandbox` CSP + `nosniff`); path tricks like `../` are refused.
- Per-bucket size and file-type limits. Uploads run a few at a time (`MAX_CONCURRENT_UPLOADS`); extra ones get 503 + Retry-After.

**Auth**
- Passwords hashed with Argon2id. Supabase bcrypt hashes accepted and upgraded on login.
- Refresh tokens rotate on every use and are stored hashed; a reused token kills the session (theft detection).
  Two refreshes within 10 seconds (two tabs, an app waking up) are a normal race and both succeed.
- Changing a password needs a sign-in within the last hour, or a code from `reauthenticate()`
  (`updateUser({ password, nonce })`); users with 2-step on must have passed it in that session.
- Email links: single-use, hashed, expiring (24h confirm / 1h reset); redirects only to allowed URLs.
- No account enumeration: signup, recover and resend give the same answer whether an email exists or not.
- Brute-force protection: 5 wrong passwords → 15-minute lock for that email.
- Password change or ban signs the user out on every device.
- 6-digit codes: random, stored as keyed hashes, expire (default 15 min), dead after 5 wrong tries, 1 email per minute per address.
- Google / Apple: ID tokens verified against the provider's keys (signature, issuer, audience, expiry, nonce).
  A verified email links to the existing account; an unconfirmed account holding that email loses its password first.
- 2-step verification per user: an authenticator app (TOTP; each code works once, the secret is stored encrypted)
  or an email code. Access rules can require it ("Require 2-step verification").
- Email change (`updateUser({ email })`): the address changes only after a code / link from the new address and,
  by default, also from the current one (setting: Authentication → Sign-in methods). Needs the second step when
  2-step is on; an address already in use is refused. Admins can set an address directly.
- OAuth / Apple secrets and the SMTP password are stored encrypted (AES-256-GCM) and never shown again.
- Every security event is written to `auth.audit_log`. Tokens are never logged.
- Refuses to start in production without SMTP and https URLs.

## Projects and environments

One HSE - BEnd server can host **several projects**. Each project has up to three
**environments**: `dev`, `staging` and `production`. Everything is managed from the one
dashboard.

### How it works

**Shared services, separate databases.** Projects do not each get their own copy of the
stack. One set of services (auth, REST, storage, functions, realtime, messaging, jobs)
serves every project. Each environment of each project gets:

| Kept separate per environment | How |
|---|---|
| Database (tables, users, files list, rules, jobs…) | its own Postgres database in the shared server |
| API keys and token signing secret | its own `anon` / `service_role` keys; a token from one environment is refused by every other |
| Files | its own area in the file store |
| Functions, their secrets and logs | their own folder |
| Auth settings (email, Google / Apple, captcha), messaging providers | stored in its own database |

This keeps a small server enough for several projects (one Postgres, one set of services)
while a project's data never mixes with another's.

**Moving a project out.** A project can outgrow the shared server. Because each environment
is a whole database plus its own files, it can be exported and imported into a new server
(or a second Docker install on the same machine) without touching the other projects.
*(Export / import is a later step.)*

### Addresses (how apps connect)

All projects use the same API address. The project and environment are chosen by the path:

```
https://api.example.com/p/<ref>/rest/v1/…      e.g. ref = shop, shop-dev, shop-staging
```

With the official Supabase libraries, the project URL is simply that prefix:

```js
createClient('https://api.example.com/p/shop-dev', ANON_KEY)
```

- One domain, one HTTPS certificate, no extra DNS records: the cheapest setup for a single VPS.
- The **first project** (the converted install) also keeps answering at the root
  (`https://api.example.com/rest/v1/…`), so existing apps never need a change.
- Own domain per project (e.g. `api.shop.com`) can be added later on top of this.

### In the dashboard

- **Overview** shows one card per project (its numbers, and a button per environment to switch);
  the numbers below the cards are those of the environment you are in.
- **Switch:** click the logo at the top left (or an environment button on Overview). It lists every project and its environments; pick one
  and the whole dashboard (tables, users, files, functions, jobs, settings, keys) works in it.
  A small **D** / **S** on the logo means you are in dev / staging.
- **New project:** same menu → *New project*: a name, an address name (e.g. `shop`) and which
  environments to make. Production is always made; dev / staging can be added any time in
  *Project settings → Environments*. Setting one up takes up to a minute.
- **Project settings** (menu, *Project* group) is everything about the project you are in: its
  name (rename any time; the address name stays), environments, backup & export, and the risky
  actions together in a *Danger zone*. *API & Settings → All projects* lists every project, with
  *New project*, *Import* and *Restore* for archived ones.
- *API & Settings → Connect your app* shows the address and keys of the environment you are in.
- Admins, the activity log, alerts and AI access keys belong to the whole server, not to a project.

**Demo projects** (test / dev installs only, refused when `HSE_ENV=production`):
`sh scripts/demo-projects.sh` makes *Demo Shop* (+ dev) and *Demo Notes* (+ dev, staging) with tables,
access rules, users, public and private files, functions (with a secret), a webhook, jobs and
realtime, then checks they work. Running it again leaves filled environments as they are.
Demo users sign in as `<name>@demo.invalid`; the password is in `tests/demo.mjs`.

If setting up an environment fails half-way (e.g. the server was restarted), *Projects* shows
**Retry**: every step can be repeated safely.

### Environments

| | `dev` | `staging` | `production` |
|---|---|---|---|
| Purpose | build and try changes | final check with real-like data | the live app |
| Data | separate | separate | separate |
| Schema changes | written here first | promoted from dev | promoted from staging |

A new `dev` or `staging` starts with the **same structure as production** (tables, columns,
access rules, database functions, bucket rules, realtime), without its data.

### Moving changes

The **Changes** page (left menu) shows the environments of the selected project in order,
dev → staging → production, and what each one is still missing.

**What is recorded.** Every change to the structure made from the dashboard (Table Editor,
SQL editor, Access rules, Storage rules, realtime switch…) is recorded in the environment
where it was made, one entry per action, with its exact SQL. Data (inserting or editing rows),
users, files, webhooks and the dashboard's own tables are not recorded. Changes made by other
tools (an app's own migrations, `psql`) are not recorded either: make them in every
environment the same way.

**Before promoting**, in the environment where a change was made you can:

- give it a name (e.g. "Add a phone column to customers");
- edit its SQL, as long as it hasn't been promoted yet (e.g. take out test rows);
- set it aside, so it is never promoted.

**Promote** applies everything the next environment is missing, oldest first:

1. The list is shown with its SQL; it must still be the same when you confirm.
2. A full backup of the target database is taken first (last 10 kept per environment,
   downloadable from the page).
3. All the SQL runs in **one transaction**: if any part fails, nothing changes there and the
   error says which change failed.
4. Changes go one step at a time: dev → staging → production. Skipping a step or going
   backwards is refused.

A change with its own `BEGIN` / `COMMIT` (or `CREATE INDEX CONCURRENTLY`) can't run inside the
promotion's transaction: edit it first (a function body's `BEGIN … END` is fine).

**Changes made directly** in staging or production (not through promotion) are flagged on the
page: make the same change in dev too, then mark it as seen.

**Function code** is promoted per function: its live code in one environment becomes a new
live version in the next (roll back there as usual). Secrets are not copied; the page warns
when the next environment is missing one the function uses.

**Putting a backup back** (a promotion backup, or the last one before deleting). It replaces that
environment's database: stop writing to it first. From the install folder, with the file from the
Changes page (for a deleted environment: `docker compose cp dashboard:/data/backups/<name>/<file>.dump .`):

```sh
docker compose exec -T db pg_restore -U postgres -d <database> --clean --if-exists --no-owner < <file>.dump
```

`<database>` is `hse_p_` + the environment's name with `-` as `_` (e.g. `shop-dev` →
`hse_p_shop_dev`); for the first project's production it is `DB_NAME` from `.env`. The daily backup
(`scripts/backup.sh`) also saves every environment's database (`db-hse_p_….dump`) and
`scripts/restore.sh` puts them all back.

`HSE_ENV` in `.env` (`development` / `production`) is a different thing: it is the mode of
the whole server (production refuses unsafe settings, runs no tests).

### Archive and delete

Archive and delete are in *Project settings → Danger zone*; restore is in *API & Settings → All
projects*, where a project can be deleted too:

- **Archive** a project (all its environments) or a dev / staging environment. It is kept as it
  is (database, users, files, functions) but switched off: its address answers "not found", its
  jobs, webhooks and realtime stop. **Restore** brings it back; it first gets the upgrades it
  missed while archived. Production alone can't be archived while the project has dev or staging
  (archive the whole project).
- **Delete a project** removes all its environments in one step, also while it is in use: it is
  switched off first, then deleted. A single dev / staging environment is archived first (or its
  setup failed). You type the name to confirm. First a last backup of its database is taken (kept
  on the server, never pruned, see below). Then its database and functions are removed at once,
  and its files within a minute.
  When a project's last environment is deleted, the project goes too. The name can be used again.
- **Delete by itself:** when archiving, or later on the archived row, choose "in 7 / 30 / 90
  days" (or never, the default). On that day it is deleted exactly as above, last backup
  included; the activity log shows it as done by the schedule. Restoring clears the date. On a
  whole project the date applies to all its environments.
- The first project's production is the install itself: it can't be archived or deleted.

Deleted environments are listed in `hse_platform.deleted_environments` (with the backup file
name). To bring one back: create the environment again with the same name, then restore the
backup into it as for a promotion backup (below). Files and function code are not in that backup.

### Export and import

*Project settings → Backup & export* → **Export…** on an environment makes one file with everything in it:
the database (tables, users and their passwords, access rules, functions and their secrets,
sign-in settings, jobs, webhooks), and the files. You choose a password (at least 10
characters): the file is encrypted with it and can't be opened or changed without it. Download
it within a day (exports are removed after 24 hours).

**Import project…** (top of the same page) makes a **new project** from such a file, on this
server or another one: give it a name and address, pick the file, type its password. It gets
its own new keys (put them in your apps); users keep their passwords; secrets are encrypted
again with the new project's keys.

Links to the project's public files that are saved in its rows (`…/p/<old address>/storage/v1/object/public/…`)
are switched to the new project; the app's triggers don't run for this. Signed links and addresses
written in code (functions, jobs, webhooks) are not changed.

- An archived environment: restore it first (its files are only reachable while it runs), then
  export, then archive or delete it again.
- The first project is the install itself (it also holds the dashboard's admins): back it up
  with `scripts/backup.sh` instead; it can't be exported yet.
- Not in the file: function logs, the activity log, dashboard admins.
- **Only import files you or someone you trust made:** importing runs the file's database code on
  the server with full rights (like the SQL editor). The password protects the file from others.

### Keys

Each environment has its own anon and service keys (the first project's are in `.env`). If a key
may have leaked: *Project settings → Danger zone* → **New keys…** for that environment (type its name to
confirm). Then:

- its old anon / service keys and users' current access tokens are refused within about 15
  seconds, everywhere (API, auth, files, functions);
- the new keys are shown in Connect your app / Secret key: put them in your apps and servers;
- signed-in users stay signed in: their app gets a new token with its refresh token;
- saved secrets (auth settings, function secrets, provider keys) stay readable;
- signed file links made before stop working; realtime connections already open keep running
  until they reconnect.

The first project's keys come from `.env` (`JWT_SECRET`, `ANON_KEY`, `SERVICE_ROLE_KEY`): change
them there (`scripts/generate-secrets.sh` makes new values) and restart.

#### Token signing key (ES256)

Users' access tokens are signed with an ES256 key pair per environment (`auth/src/signing.ts`); the
anon / service keys stay HS256 with the environment's secret. Public keys:
`<API>/auth/v1/.well-known/jwks.json` (`/p/<ref>/auth/v1/…` for other environments), no API key needed,
so apps and your own servers can check a token without any secret.

- The first key is made on first use. A new key is published about 45 s before it signs (REST reads
  the keys every 15 s); until then tokens are HS256 as before, and those keep working until they expire.
- **Rotate:** *API & Settings → Secret key → Token signing key → Rotate*. Nobody is signed out and
  apps need no change: the old key stops signing when the new one starts and stays published until
  its last tokens have expired (about an hour), then it is removed. For a leak, use **New keys…**: it
  drops the old keys within seconds.
- **New keys…** (above) also drops every signing key of that environment.
- Services check tokens with `shared/tokens.ts` (storage, realtime, functions: through the gateway)
  and a key file per environment (REST: PostgREST reloads it without a restart).
- A key belongs to one environment (its id starts with the environment's): an imported project gets its
  own signing key and doesn't trust tokens of the project it was copied from.

### Server sizing

Each environment is one more database and a few more connections (REST keeps a small pool per
environment; the other services open theirs on first use). The database allows
`DB_MAX_CONNECTIONS` (optional in `.env`, default 200) in total, enough for about 10–15
environments on a small VPS. Raise it together with the server's memory if you host more.
The REST service runs one small PostgREST per environment (about 5 MB and 8 threads each for
the extra ones); `REST_MEM_LIMIT` (default 512m) is enough for dozens.

### Known limits (for now)

- AI access (MCP) works on the first project only.
- Your own SQL files (`PROJECT_MIGRATIONS_DIR`) are applied to the first project only, and
  are not part of promotion.
- Promotion moves changes; it doesn't compare two databases. A change made outside the
  dashboard has to be made in each environment by hand.

### Upgrading an existing install

Nothing moves. The existing database stays exactly where it is and is registered as the
first project's `production` environment, with its current keys and address. The upgrade
only adds the project list (`hse_platform.projects`, `hse_platform.environments`).

### Import from Supabase

API & Settings → All projects → **Import from Supabase…** copies a Supabase project into a **new** project
here. The Supabase project is only read. You give it:

- **Database address:** Supabase → Connect → **Session pooler** (port 5432), with your database password.
  The direct address needs IPv6 and the transaction pooler (6543) can't be copied from.
- **Project URL + service key:** only needed to copy the files.
- **Access token (optional):** Supabase → Account → Access Tokens, one that can only read. It lets the import also read
  the Edge Functions, their secrets and the sign-in settings. None of these three is saved.

| Copied | Set up again by you |
|---|---|
| Your schemas: tables, rows, views, functions, enums, sequences, indexes, links, grants, access rules | Users without an email (phone, anonymous), open sessions (they sign in again) |
| Users with the same ids and passwords, Google / Apple links, authenticator apps | Secrets Supabase hides: the email server password, Google's client secret, Apple's key, secret values of Edge Functions |
| Storage buckets, files, file access rules | Edge Functions that import other libraries or files (saved as drafts, the report says which import), packed ones |
| Triggers on `auth.users`, realtime switches | Vault secrets, SMS sign-in, captcha, auth hooks |
| Database webhooks, scheduled jobs (pg_cron) | Jobs that call a web address are copied **off**: check their body and headers, then turn on |
| With the token: Edge Functions that run here, their secrets (where Supabase gives the value), sign-in settings, email texts | |

Links to public files kept in your rows (`https://….supabase.co/storage/v1/object/public/…`) are switched to this
server's address, when the files are copied too. Other mentions of the old address are listed in the report.

The report is kept with the project: All projects → **Import report** (also in the project's Settings).

Edge Functions run on Node here, not Deno. `Deno.serve`, `Deno.env.get` and `@supabase/supabase-js` work as they
are; other imports (`npm:stripe`, `deno.land/std`, a `_shared` folder) have to be changed by hand. A function
with "verify JWT" on becomes "anyone with the app key", with it off "public".

Where this server is stricter than Supabase, the report says so: tables whose access rules were off are
switched **on** (no rows through the API until you add a rule), and functions that run as their owner get the
limited owner `hse_definer`. Read the report before pointing your app at the new project. It gets new keys.

Only import a project you trust: its database code runs on this server. The certificate of Supabase's own addresses
is checked; for any other address it can't be, so import those only over a network you trust. If an import fails or the
dashboard restarts during it, the new project shows as failed: delete it and import again.

## Roadmap

**Ready now:** auth, database and REST API, storage, functions, jobs & webhooks, realtime, messaging, access rules,
projects with dev / staging / production, AI access (MCP), alerts, backups with point-in-time recovery, spam protection,
the dashboard, and a desktop app for macOS.

**Coming:** iPhone, iPad and Android apps; a Supabase import tool; git-based migrations; rotating signing keys; Huawei push.
