# Projects and environments

One HSE - BEnd server can host **several projects**. Each project has up to three
**environments**: `dev`, `staging` and `production`. Everything is managed from the one
dashboard.

> Status: built in steps (see [Roadmap](#roadmap)). Projects and environments can be created
> and switched from the dashboard. The existing install is the first project and keeps its
> address and keys. Changes move dev → staging → production from the **Changes** page
> ([Moving changes](#moving-changes)). Moving a project to its own server comes later.

## How it works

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

This keeps a small VPS enough for several projects (one Postgres, one set of services)
while a project's data never mixes with another's.

**Moving a project out.** A project can outgrow the shared server. Because each environment
is a whole database plus its own files, it can be exported and imported into a new server
(or a second Docker install on the same machine) without touching the other projects.
*(Export / import is a later step.)*

## Addresses (how apps connect)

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

## In the dashboard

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

## Environments

| | `dev` | `staging` | `production` |
|---|---|---|---|
| Purpose | build and try changes | final check with real-like data | the live app |
| Data | separate | separate | separate |
| Schema changes | written here first | promoted from dev | promoted from staging |

A new `dev` or `staging` starts with the **same structure as production** (tables, columns,
access rules, database functions, bucket rules, realtime), without its data.

## Moving changes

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

## Archive and delete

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

## Export and import

*Project settings → Backup & export* → **Export…** on an environment makes one file with everything in it:
the database (tables, users and their passwords, access rules, functions and their secrets,
sign-in settings, jobs, webhooks), and the files. You choose a password (at least 10
characters): the file is encrypted with it and can't be opened or changed without it. Download
it within a day (exports are removed after 24 hours).

**Import project…** (top of the same page) makes a **new project** from such a file, on this
server or another one: give it a name and address, pick the file, type its password. It gets
its own new keys (put them in your apps); users keep their passwords; secrets are encrypted
again with the new project's keys.

- An archived environment: restore it first (its files are only reachable while it runs), then
  export, then archive or delete it again.
- The first project is the install itself (it also holds the dashboard's admins): back it up
  with `scripts/backup.sh` instead; it can't be exported yet.
- Not in the file: function logs, the activity log, dashboard admins.
- **Only import files you or someone you trust made:** importing runs the file's database code on
  the server with full rights (like the SQL editor). The password protects the file from others.

## Keys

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

### Token signing key (ES256)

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

## Server sizing

Each environment is one more database and a few more connections (REST keeps a small pool per
environment; the other services open theirs on first use). The database allows
`DB_MAX_CONNECTIONS` (optional in `.env`, default 200) in total, enough for about 10–15
environments on a small VPS. Raise it together with the server's memory if you host more.
The REST service runs one small PostgREST per environment (about 5 MB and 8 threads each for
the extra ones); `REST_MEM_LIMIT` (default 512m) is enough for dozens.

## Known limits (for now)

- AI access (MCP) works on the first project only.
- Your own SQL files (`PROJECT_MIGRATIONS_DIR`) are applied to the first project only, and
  are not part of promotion.
- Promotion moves changes; it doesn't compare two databases. A change made outside the
  dashboard has to be made in each environment by hand.

## Upgrading an existing install

Nothing moves. The existing database stays exactly where it is and is registered as the
first project's `production` environment, with its current keys and address. The upgrade
only adds the project list (`hse_platform.projects`, `hse_platform.environments`).

## Roadmap

1. ✅ Project list; the existing install becomes the first project.
2. ✅ Services serve several environments: routing `/p/<ref>/…`, a database and keys per environment.
3. ✅ Create projects and `dev` / `staging` environments from the dashboard; project switcher.
4. ✅ Moving changes dev → staging → production (Changes page, backup first), function code too.
5. Export / import a project (move it to its own server).
