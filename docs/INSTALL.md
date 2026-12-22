# Install HSE BEnd

This guide sets up HSE BEnd on your server once, then shows how to update it, back it up, and restore it.
Your data lives in Docker volumes: updating never touches it.

**What you need:**
- A Linux server or VPS (any provider, any recent 64-bit Linux that runs Docker) with at least 2 CPUs, 4 GB of
  memory and 30 GB of disk, and SSH access.
- A domain name, for example `example.com`, where you can add DNS records.
- An email account that can send mail (SMTP), for sign-up and password emails.

**What you get:**
- Your API at `https://api.example.com` (HTTPS certificate from Let's Encrypt, renewed automatically).
- The dashboard, either kept off the internet and opened through a secure SSH tunnel (the default), or on its
  own address like `https://dashboard.example.com` if you prefer (step 5).
- A daily backup, copied off the server and encrypted.

Replace `example.com` with your own domain everywhere below. Run the commands on the server unless a step says
"on your computer".

---

## 1. Prepare the server (once)

Use your system's own tools for these. Most providers' guides cover them; the exact commands depend on your Linux.

1. **Your own user with an SSH key** (here `admin`: pick any name, and use it below), allowed to use `sudo`.
   If the server says `sudo: command not found`, sign in as `root` once, install the `sudo` package, and add your
   user to the `sudo` group (`wheel` on some systems). Then sign in as your user again: everything below runs as
   that user, not as `root`.
   Check that `ssh admin@SERVER` works from your computer, then **turn off password and root logins** for SSH
   (`PasswordAuthentication no` and `PermitRootLogin no` in `/etc/ssh/sshd_config`, then restart SSH).
2. **A firewall that allows only SSH (22), HTTP (80) and HTTPS (443 TCP and UDP).** Your system's firewall or your
   provider's cloud firewall both work.
3. **Automatic security updates** turned on.
4. **git, curl and openssl** installed.
5. **Docker Engine with the Compose plugin**, from Docker's official guide for your system:
   <https://docs.docker.com/engine/install/>. Then let your user run it (`$USER` is filled in for you: type it as it is):

   ```sh
   sudo usermod -aG docker $USER
   ```

   Log out and sign in again, or Docker will say "permission denied".

Check it: `docker compose version` should print a version.

> Docker sets its own firewall rules for published ports. The stack publishes only 80/443 (HTTPS)
> to the internet. The API's port and the dashboard's port are bound to 127.0.0.1, so they can't be
> reached from outside even if your firewall doesn't list them.

## 2. DNS (with or without Cloudflare)

At your DNS provider, point `api.example.com` to the server: an **A** record (IPv4) and, if the server has
one, an **AAAA** record (IPv6). Want the dashboard on its own address too (step 5)? Add the same records for
`dashboard.example.com`.

**The server works the same with or without Cloudflare, and with its proxy on or off.** Nothing to set:
it recognises Cloudflare's addresses by itself, so it always sees each visitor's real address (rate limits
and the security logs depend on that), and the API keeps answering if the cloud is switched between orange
and grey.

### Server setups

| Setup | DNS | Cloudflare settings | In `.env` |
|---|---|---|---|
| **A. No Cloudflare** (any DNS provider) | A / AAAA record → server | — | nothing |
| **B. Cloudflare, DNS only** (grey cloud) | A / AAAA record, grey | — | nothing |
| **C. Cloudflare proxy** (orange cloud): hides the server's address, filters attacks | A / AAAA record, orange | SSL/TLS mode **Full (strict)** | nothing |
| **D. C + lock**: only Cloudflare may reach the API | as C | as C | `PROXY_MODE=cloudflare-only` |
| **E. Cloudflare Tunnel**: no open ports (e.g. a machine at home or behind a firewall) | made by the tunnel | a tunnel with two routes | its own steps: [Tunnel setup](#tunnel-setup-no-open-ports) |

Recommended: **B** to start (simplest), **C** once it works. A–D use this guide as written (Caddy gets the
HTTPS certificate). The dashboard's own address (step 5) works in A–D the same way.

**Good to know for C and D:**
- **Get the certificate first on grey** (step 4 issues it), then switch to orange. If the record is already
  orange and no certificate comes, set it to grey for a few minutes and run `sh scripts/deploy.sh` again.
  Renewals work through Cloudflare afterwards.
- SSL/TLS mode must be **Full (strict)**. Never **Flexible**: it makes the API loop between http and https.
- **D** drops every connection that doesn't come from Cloudflare's addresses, so nobody can skip Cloudflare
  by finding the server's address. Then the API answers **only** with the orange cloud: if you ever switch
  the record to grey, remove `PROXY_MODE=cloudflare-only` and deploy first. `preflight.sh` reminds you.
- Cloudflare's address list is in `deploy/Caddyfile` (it rarely changes: https://www.cloudflare.com/ips/).

**E is different:** no Caddy, no ports 80/443 and no `deploy.sh`. Do step 1, then follow
[Tunnel setup](#tunnel-setup-no-open-ports) instead of steps 2–5.

## 3. Get the code and the settings

One folder per app: the backend next to your app's own repo (where its `db/migrations` folder is).
Here the folder is `/opt/myapp`: use any name.

```sh
sudo mkdir -p /opt/myapp && sudo chown $USER: /opt/myapp && cd /opt/myapp
git clone https://github.com/HSElganayeni/hse-bend.git backend
git clone https://github.com/YOUR-ACCOUNT/YOUR-APP.git app     # optional: only if your app has SQL migrations
cd backend
bash scripts/generate-secrets.sh      # makes .env with new random secrets
chmod 600 .env
nano .env                             # or any text editor
```

Is your app's repo private? Give the server read-only access first: on github.com → Settings → Developer
settings → Fine-grained tokens → *Generate new token*, only that repo, **Contents: Read-only**, then on the
server install the GitHub CLI (<https://cli.github.com>), then `gh auth login --with-token` (paste it, Enter, Ctrl+D) and `gh auth setup-git`.

In `.env`, set:

| Setting | Value |
|---|---|
| `HSE_ENV` | `production` |
| `COMPOSE_FILE` | `docker-compose.yml:docker-compose.prod.yml` (so plain `docker compose …` includes HTTPS) |
| `COMPOSE_PROJECT_NAME` | a short name, e.g. `myapp` |
| `PROJECT_DISPLAY_NAME` | e.g. `"My App"` |
| `API_DOMAIN` | `api.example.com` |
| `API_EXTERNAL_URL` | `https://api.example.com` |
| `SITE_URL` | your website or app link, `https://…` |
| `ACME_EMAIL` | your email (Let's Encrypt sends expiry warnings here) |
| `CORS_ALLOWED_ORIGINS` | your website(s), e.g. `https://example.com,https://www.example.com` |
| `PROJECT_MIGRATIONS_DIR` | `../app/db/migrations` (the project repo's migrations; leave empty if none) |
| `DASHBOARD_DOMAIN` | optional, e.g. `dashboard.example.com` (step 5); empty = SSH tunnel only |

Moving an existing project from another server? Copy its `.env` secrets (at least `JWT_SECRET`, `ANON_KEY`,
`SERVICE_ROLE_KEY`) so the apps' keys and the saved encrypted settings keep working. Then restore a backup
(section 7).

## 4. First start

```sh
sh scripts/preflight.sh     # checks everything; fix any ✗
sh scripts/deploy.sh        # builds and starts; prints a status report at the end
```

The first start takes a few minutes (building images, getting the certificate). Then
`https://api.example.com/health` answers `{"status":"ok"}`.

## 5. Open the dashboard

The first time, get the one-time setup code on the server:

```sh
docker compose logs dashboard | grep "SETUP CODE" | tail -1
```

Then open the dashboard in one of two ways, enter the code, and create your admin account.

**A. Through an SSH tunnel (the default, safest).** The dashboard is not on the internet at all. On your
computer, run this and leave it running:

```sh
ssh -N -L 8001:127.0.0.1:8001 admin@SERVER
```

Then open http://localhost:8001 in your browser.

**B. On its own address (optional).** Handy if you want to open it from anywhere without a tunnel, or link it
in the HSE BEnd desktop app.

1. Add the DNS records for `dashboard.example.com` (step 2).
2. In `.env`, set `DASHBOARD_DOMAIN=dashboard.example.com`.
3. Optional but recommended: allow only your own addresses, separated by spaces:
   `DASHBOARD_ALLOWED_IPS=203.0.113.7 198.51.100.0/24`. Everyone else is refused.
4. Run `sh scripts/deploy.sh`. The dashboard gets its own HTTPS certificate, like the API.
5. Open https://dashboard.example.com.

With option B, anyone who finds the address can try to sign in, so **turn on 2-step sign-in for every admin
right after the first sign-in** (Your account, bottom-left). The Security check flags admins without it. The
SSH tunnel keeps working too. To go back to tunnel only, empty `DASHBOARD_DOMAIN` and deploy again.

**Connect your app:** in the dashboard, **API & Settings → Connect your app** shows the address
(`https://api.example.com`) and the key to put in your app.

Forgot the dashboard password? `sh scripts/reset-admin.sh` (removes only the dashboard admins).

## 6. Backups

Local backups go to `backups/` (the newest 7 are kept). **Off-site is a must before going live:**

1. Create a bucket at any S3-compatible storage (Backblaze B2, Wasabi, Cloudflare R2…) and an access key for it.
2. `cp backup.env.example backup.env && chmod 600 backup.env && nano backup.env`, then fill in the bucket
   address, keys and a long `RESTIC_PASSWORD`. **Save that password somewhere off the server** (password
   manager). Without it, the backups can't be opened.
3. Test it: `sh scripts/backup.sh`. It should end with "copied off the server (restic)".
4. Run it every night at 03:15 server time:

```sh
crontab -e
# add these two lines:
15 3 * * * cd /opt/myapp/backend && sh scripts/backup.sh >> backups/backup.log 2>&1
*/15 * * * * cd /opt/myapp/backend && sh scripts/backup.sh --pitr-offsite >> backups/backup.log 2>&1
```

The first line is the daily backup. It also keeps a **point-in-time backup** of the database (pgBackRest,
encrypted with `PITR_KEY` from `.env`): every change is saved within a minute, so the database can go back
to any minute of the last 7 days (section 7). The second line copies those changes off the server every
15 minutes, so even a lost server loses at most about 15 minutes of data.
**Save `PITR_KEY` in your password manager too** (it's also inside every daily backup's `env.backup`).

Tip: turn on **object lock / file versioning** for the bucket if your provider has it (B2, Wasabi and S3 do), with a
30-day hold. Then even someone who breaks into the server can't delete your off-site backups.

Each backup contains the database, the stored files, and `.env`. Off-site copies keep 7 daily, 4 weekly
and 6 monthly versions.

## 7. Restore

**Undo a mistake in the database** (e.g. a table deleted at 14:07): put the database back to just before it.
Write the time with your offset from UTC (for example `+03` for UTC+3):

```sh
sh scripts/restore.sh --to "2026-11-20 14:05+03"
```

It shows the oldest restore point, makes a safety backup, asks you to type `restore`, puts the database
back, and makes a fresh full backup. **Only the database goes back; stored files are not changed.**
On a new server, add `--from-offsite` to use the off-site copy (after `backup.env` and `.env` are in place).

From a daily backup (database **and** files):

```sh
ls backups/
sh scripts/restore.sh backups/20261120-031500
```

It checks the backup, makes a safety backup of the current state, and asks you to type `restore`. Then it
replaces the database and files and starts everything again.

From the off-site copy (e.g. on a new server, after steps 1–3):

```sh
cp /path/to/your/backup.env . && chmod 600 backup.env
docker run --rm --env-file backup.env restic/restic:0.18.1 snapshots
docker run --rm --env-file backup.env -v "$PWD/backups":/restore restic/restic:0.18.1 restore latest --target /restore
ls backups/backups/                     # the folders inside the snapshot
cp backups/backups/<date>/env.backup .env && chmod 600 .env    # new server: take the old settings
sh scripts/deploy.sh                     # start an empty stack once
sh scripts/restore.sh backups/backups/<date>
```

**Test a restore every few months** (e.g. on a cheap temporary server). A backup that has never been
restored is only a hope.

## 8. Updating

When there's a new version (with a tunnel, use [its own update steps](#updating-with-a-tunnel)):

```sh
cd /opt/myapp/backend
sh scripts/deploy.sh
```

It runs the checks, makes a backup, pulls the code, adds any new secrets to `.env`, rebuilds, and shows the status.

## 9. Everyday checks

```sh
sh scripts/status.sh                       # services, HTTPS, certificate, last backup, disk
docker compose logs --tail 100 auth        # one service's log (auth, rest, storage, gateway, …)
```

Things to keep an eye on: `status.sh` all green, a backup in the last 24 h, and free disk space.

**Alerts:** in the dashboard, API & Settings → Alerts, add your email (and WhatsApp, if set up), turn on
"Send alerts" and press "Send test alert". You're then told when a service stops for 2 minutes, the disk
passes the limit, a backup fails or is late, the database's change log can't be saved, or the HTTPS
certificate is close to expiring — and again when it's fixed. Email goes through the email (SMTP) settings
in Authentication; WhatsApp needs an approved Meta template with one value (`{{1}}`) for the alert text.
Alerts come from the server itself, so if the whole server is down nothing arrives: add a free outside
uptime check (e.g. Uptime Kuma on another machine, or any uptime service) on `https://api.example.com/health`.

## Tunnel setup (no open ports)

For a machine at home, a virtual machine, or a server behind a firewall. Cloudflare's `cloudflared` program connects
out from your server, so nothing has to be opened. You need your domain on Cloudflare (the free plan is enough).
Do step 1 first; the firewall then only needs SSH (22).

**1. Get the code and make the settings:**

```sh
sudo mkdir -p /opt/myapp && sudo chown $USER: /opt/myapp && cd /opt/myapp
git clone https://github.com/HSElganayeni/hse-bend.git backend
cd backend
bash scripts/generate-secrets.sh
chmod 600 .env
nano .env
```

In `.env`, set only these. Leave `HSE_ENV` as it is, and don't add `COMPOSE_FILE`, `API_DOMAIN` or `ACME_EMAIL`:

| Setting | Value |
|---|---|
| `API_EXTERNAL_URL` | `https://api.example.com` |
| `SITE_URL` | your website or app link, `https://…` |
| `DASHBOARD_ALLOWED_HOSTS` | `dashboard.example.com` (add this line; without it the dashboard refuses that address) |

**2. Start it.** The first time takes several minutes:

```sh
docker compose up -d --build
sh scripts/status.sh
```

Every service should have a ✓. "No backup yet" is normal.

**3. Make the tunnel.** In the Cloudflare dashboard, open **Zero Trust → Networks → Tunnels** (or **Connectors**),
create a **Cloudflared** tunnel, choose your server's system, and run the install command it shows on the server.
That command contains a secret token: don't share it. When the tunnel shows as connected, add two public addresses:

| Address | Type | URL |
|---|---|---|
| `api.example.com` | HTTP | `localhost:8000` |
| `dashboard.example.com` | HTTP | `localhost:8001` |

Cloudflare makes the DNS records and the HTTPS certificates. Don't want the dashboard on the internet? Leave out the
second address and use the SSH tunnel in step 5 (A).

**4. Check and sign in.** `https://api.example.com/health` answers `{"status":"ok"}`. Get the setup code (step 5),
open `https://dashboard.example.com`, and create your admin account. **Turn on 2-step sign-in right away** (Your
account, bottom-left): anyone who finds the address can try to sign in.

**5. Before real users:**
- Set up email in the dashboard (**Authentication → Emails**). Until you do, sign-up and password emails are
  **not sent**: they are written to the server's log, with their links.
- Set up backups (section 6).

The server knows each API visitor's real address through the tunnel. Cloudflare's address is believed only when it
comes from the server itself, where `cloudflared` runs.

### Updating with a tunnel

```sh
cd /opt/myapp/backend
sh scripts/backup.sh
git pull --ff-only
sh scripts/update-env.sh
docker compose rm -f -s -v db-migrate db-project-migrate
docker compose up -d --build
docker compose exec -T gateway nginx -s reload
sh scripts/status.sh
```

Run them one at a time, and stop if one shows an error. Afterwards `dashboard` should say it started a moment ago when
the update changed it. Never run `docker compose down -v`: it deletes all the data.

## Notes

- The production files are `docker-compose.yml` plus `docker-compose.prod.yml`. The scripts pick both
  automatically when `HSE_ENV=production`, and `COMPOSE_FILE` in `.env` makes plain `docker compose …`
  commands do the same.
- The HTTPS proxy (Caddy) keeps no access log, because links can carry one-time tokens. The gateway logs
  requests without their query strings.
- Do not run the test kit (`sh tests/run.sh`) on a server with real users.
- **Names:** every container, volume and network starts with `BE_` (`BE_db`, `BE_db_data`, `BE_net_backend`, …). `docker ps` and `docker volume ls` show them directly. The data volumes are `BE_db_data`, `BE_pitr_repo` and `BE_storage_data`: never delete them.
