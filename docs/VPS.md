# HSE - BEnd on a VPS (Debian)

This guide sets up a production server once, then shows how to update it, back it up, and restore it.
Your data lives in Docker volumes: updating the code never touches it.

**What you get:**
- Your API at `https://api.your-domain` (HTTPS certificate from Let's Encrypt, renewed automatically).
- The dashboard is **not** on the internet. You open it through an SSH tunnel from your Mac.
- A daily backup, copied off the server and encrypted.

Run the commands on the server unless a step says "on your Mac".

---

## 1. Prepare the server (once)

Log in as root the first time, create your own user (here `admin`: pick any name, and use it below) and give it your SSH key:

```sh
adduser admin
usermod -aG sudo admin
mkdir -p /home/admin/.ssh && cp ~/.ssh/authorized_keys /home/admin/.ssh/
chown -R admin:admin /home/admin/.ssh && chmod 700 /home/admin/.ssh
```

Check that `ssh admin@SERVER` works from your Mac **before** the next step. Then switch off password and root logins:

```sh
sudo sed -i -e 's/^#\?PasswordAuthentication .*/PasswordAuthentication no/' \
            -e 's/^#\?PermitRootLogin .*/PermitRootLogin no/' /etc/ssh/sshd_config
sudo systemctl restart ssh
```

Firewall (only SSH, HTTP and HTTPS) and automatic security updates:

```sh
sudo apt update && sudo apt -y upgrade
sudo apt -y install ufw unattended-upgrades git curl ca-certificates
sudo ufw allow OpenSSH && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw allow 443/udp
sudo ufw enable
sudo dpkg-reconfigure -plow unattended-upgrades     # answer "Yes"
```

> Docker sets its own firewall rules for published ports. The stack publishes only 80/443 (HTTPS)
> to the internet. The API's port and the dashboard's port are bound to 127.0.0.1, so they can't be
> reached from outside even though ufw doesn't list them.

Install Docker (official packages):

```sh
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list
sudo apt update && sudo apt -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker admin       # log out and back in after this
```

## 2. DNS (with or without Cloudflare)

At your DNS provider, point `api.your-domain` to the server: an **A** record (IPv4) and, if the server has
one, an **AAAA** record (IPv6).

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
| **E. Cloudflare Tunnel**: no open ports (e.g. a machine at home or behind a firewall) | tunnel route → `http://localhost:8000` | Zero Trust → Tunnels | nothing (see below) |

Recommended: **B** to start (simplest), **C** once it works. A–D use this guide as written (Caddy gets the
HTTPS certificate). The dashboard is never on the internet in any setup (SSH tunnel, step 5).

**Good to know for C and D:**
- **Get the certificate first on grey** (step 4 issues it), then switch to orange. If the record is already
  orange and no certificate comes, set it to grey for a few minutes and run `sh scripts/deploy.sh` again.
  Renewals work through Cloudflare afterwards.
- SSL/TLS mode must be **Full (strict)**. Never **Flexible**: it makes the API loop between http and https.
- **D** drops every connection that doesn't come from Cloudflare's addresses, so nobody can skip Cloudflare
  by finding the server's address. Then the API answers **only** with the orange cloud: if you ever switch
  the record to grey, remove `PROXY_MODE=cloudflare-only` and deploy first. `preflight.sh` reminds you.
- Cloudflare's address list is in `deploy/Caddyfile` (it rarely changes: https://www.cloudflare.com/ips/).

**E. Cloudflare Tunnel:** no Caddy and no ports 80/443. Install `cloudflared` on the server, create a
tunnel in Cloudflare Zero Trust, and route `api.your-domain` → `http://localhost:8000`. Start the stack
with plain `docker compose up -d --build` (not `deploy.sh`, which adds Caddy), with `API_EXTERNAL_URL=https://api.your-domain`
in `.env`. The gateway believes Cloudflare's visitor address only from the server itself (where
`cloudflared` runs); from anywhere else it is ignored.

## 3. Get the code and the settings

One folder per app: the backend next to your app's own repo (where its `db/migrations` folder is).
Here the folder is `/opt/myapp`: use any name.

```sh
sudo mkdir -p /opt/myapp && sudo chown admin:admin /opt/myapp && cd /opt/myapp
git clone https://github.com/hs-elganayeni/hse-bend.git backend
git clone https://github.com/YOUR-ACCOUNT/YOUR-APP.git app     # optional: only if your app has SQL migrations
cd backend
bash scripts/generate-secrets.sh      # makes .env with new random secrets
chmod 600 .env
nano .env
```

Is your app's repo private? Give the server read-only access first: on github.com → Settings → Developer
settings → Fine-grained tokens → *Generate new token*, only that repo, **Contents: Read-only**, then on the
server `sudo apt -y install gh`, `gh auth login --with-token` (paste it, Enter, Ctrl+D) and `gh auth setup-git`.

In `.env`, set:

| Setting | Value |
|---|---|
| `HSE_ENV` | `production` |
| `COMPOSE_FILE` | `docker-compose.yml:docker-compose.prod.yml` (so plain `docker compose …` includes HTTPS) |
| `COMPOSE_PROJECT_NAME` | a short name, e.g. `myapp` |
| `PROJECT_DISPLAY_NAME` | e.g. `"My App"` |
| `API_DOMAIN` | `api.your-domain` |
| `API_EXTERNAL_URL` | `https://api.your-domain` |
| `SITE_URL` | your website or app link, `https://…` |
| `ACME_EMAIL` | your email (Let's Encrypt sends expiry warnings here) |
| `CORS_ALLOWED_ORIGINS` | your website(s), e.g. `https://example.com,https://www.example.com` |
| `PROJECT_MIGRATIONS_DIR` | `../app/db/migrations` (the project repo's migrations) |

Moving an existing project from your Mac? Copy its `.env` secrets (at least `JWT_SECRET`, `ANON_KEY`,
`SERVICE_ROLE_KEY`) so the apps' keys and the saved encrypted settings keep working. Then restore a backup
(section 7).

## 4. First start

```sh
sh scripts/preflight.sh     # checks everything; fix any ✗
sh scripts/deploy.sh        # builds and starts; prints a status report at the end
```

The first start takes a few minutes (building images, getting the certificate). Then
`https://api.your-domain/health` answers `{"status":"ok"}`.

## 5. Open the dashboard (on your Mac)

```sh
ssh -N -L 8001:127.0.0.1:8001 admin@SERVER
```

Leave that running and open http://localhost:8001. The first time, create the admin with the setup code:

```sh
docker compose logs dashboard | grep "SETUP CODE" | tail -1     # on the server
```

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

When there's a new version (after merging a PR):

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
uptime check (e.g. Uptime Kuma on another machine, or any uptime service) on `https://api.<domain>/health`.

## Notes

- The production files are `docker-compose.yml` plus `docker-compose.prod.yml`. The scripts pick both
  automatically when `HSE_ENV=production`, and `COMPOSE_FILE` in `.env` makes plain `docker compose …`
  commands do the same.
- The HTTPS proxy (Caddy) keeps no access log, because links can carry one-time tokens. The gateway logs
  requests without their query strings.
- Do not run the test kit (`sh tests/run.sh`) on a server with real users.
- **Names:** every container, volume and network starts with `BE_` (`BE_db`, `BE_db_data`, `BE_net_backend`, …). `docker ps` and `docker volume ls` show them directly. The data volumes are `BE_db_data`, `BE_pitr_repo` and `BE_storage_data`: never delete them.
