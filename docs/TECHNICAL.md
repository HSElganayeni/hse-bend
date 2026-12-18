# HSE BEnd: technical reference

For developers: every service, API and setting in one place. New here? Start with the [README](../README.md);
putting it on a server: [VPS.md](VPS.md); several projects on one server: [PROJECTS.md](PROJECTS.md).

## What's running

| Service | Role | Exposed? |
|---|---|---|
| `dashboard` (HSE - BEnd dashboard) | Manage tables, access rules, SQL, users, keys | `127.0.0.1:8001` only |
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

## First run (local)

Requires Docker Desktop.

```bash
chmod +x scripts/generate-secrets.sh
./scripts/generate-secrets.sh      # creates .env with strong secrets
docker compose up -d --build
docker compose ps                  # all should be "running" / "healthy"
curl http://localhost:8000/health  # → ok
```

## Dashboard

Open **http://localhost:8001**. On first run, get the one-time setup code:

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

**Two stacks on one machine** (e.g. a test copy next to a project) need different prefixes, e.g. `BE_PREFIX=BE_test_` in the test copy's `.env`. `scripts/update-env.sh` picks one for you if `BE_` is already taken.

Each stack uses 17 private networks. Docker Desktop has room for about 30 by default, so two stacks on one Mac fail with *"all predefined address pools have been fully subnetted"*. Fix once in Docker Desktop → Settings → Docker Engine, then Apply & restart:

```json
"default-address-pools": [ { "base": "10.210.0.0/16", "size": 24 } ],
```

No unnamed volumes are left behind: folders that the images mark as volumes but the stack doesn't keep (Valkey's `/data`, the migration runners' database folder) are in-memory.

## Upgrading

```bash
cd hse-bend
git pull
sh scripts/update-env.sh
docker compose rm -f -v db-migrate db-project-migrate
docker compose up -d --build
```

The `rm` line only removes the two finished upgrade runners (and the unnamed scratch folder an older version left with them); your data is in named volumes and is not touched. Stack upgrades (`db-migrate`) and your project migrations (`db-project-migrate`) are applied automatically — existing data is kept.

**Coming from a version before the `BE_` names (one time only):** after `git pull` and `sh scripts/update-env.sh`, run `sh scripts/rename-to-be.sh` instead of `docker compose up`. It stops the stack, **copies** your data into the new `BE_` volumes, checks the copy, and starts again. The old volumes are kept until you delete them yourself (it prints the command). On the VPS, `sh scripts/deploy.sh` does this step for you.

## Functions (`/functions/v1/<name>`)

Write and deploy server code from **Dashboard → Functions** (TypeScript or JavaScript). Apps call it like
Supabase Edge Functions: `supabase.functions.invoke('name', { body })`.

- Handler: `Deno.serve(async (req) => Response.json({...}))` or `export default async (req) => …`.
- Imports: Node built-ins (`node:crypto`, …) and `@supabase/supabase-js` (`npm:` / `jsr:` / esm.sh forms work).
- Always set: `SUPABASE_URL` (reaches the stack through the gateway), `SUPABASE_ANON_KEY`, `SUPABASE_PUBLIC_URL`;
  `SUPABASE_SERVICE_ROLE_KEY` unless turned off per function. Your secrets: `Deno.env.get('NAME')`.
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
`http://localhost:<dashboard port>/mcp` (on the VPS: through the SSH tunnel). Make a key in **API & Settings → AI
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
(docs/VPS.md). Stored files come back only from the daily backups.

## Production (VPS)

Step-by-step guide: **[docs/VPS.md](docs/VPS.md)**. Server setup, HTTPS, dashboard over an SSH tunnel,
backups (local + encrypted off-site), restore, and updates.
Works with or without Cloudflare (proxy on or off, or a Cloudflare Tunnel) with nothing to set; the
setups side by side: [docs/VPS.md, "DNS (with or without Cloudflare)"](docs/VPS.md#2-dns-with-or-without-cloudflare).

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

## Tests (dev/test instances only)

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

## Reset (deletes all local data)

Only for a test copy you want to start again from zero — never on a stack with real data:

```bash
docker compose down -v
```

## Roadmap

**Ready now:** auth, database and REST API, storage, functions, jobs & webhooks, realtime, messaging, access rules,
projects with dev / staging / production, AI access (MCP), alerts, backups with point-in-time recovery, spam protection,
the dashboard, and a desktop app (macOS).

**Coming:** iPhone, iPad and Android apps; a Supabase import tool; git-based migrations; rotating signing keys; Huawei push.
