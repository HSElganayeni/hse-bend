# HSE BEnd

**Your own backend, on your own server.** HSE BEnd gives your app everything it needs behind the scenes:
user accounts and sign-in, a database, file storage, server code, live updates, push / email / WhatsApp
messages, scheduled jobs, and backups. You manage all of it from one simple dashboard.

It works like Supabase, so apps made for Supabase (web, iPhone, Android, Flutter / FlutterFlow) connect to it
with the same official libraries: you only change the address and the key. There's no account to make and no
outside company in the middle. Your data stays on your server.

- **Free and open source** (Apache-2.0).
- **Runs anywhere Docker runs:** your laptop for testing, any Linux server or VPS for real use.
- **Built for people who aren't server experts:** plain words in the dashboard, one command to install,
  safe updates that never touch your data, and backups that run by themselves.

## What you get

| | |
|---|---|
| **Sign-in** | Email + password, email codes, Google, Apple, 2-step sign-in, spam protection |
| **Database** | PostgreSQL with a ready API, a table editor, access rules in plain words, an SQL editor |
| **Files** | Upload and serve images and files, with access rules |
| **Server code** | Functions you write and deploy from the dashboard |
| **Live updates** | Your app sees database changes the moment they happen |
| **Messages** | Push notifications, email and WhatsApp |
| **Automations** | Scheduled jobs and webhooks |
| **Projects** | Several projects on one server, each with dev, staging and production |
| **Safety** | Daily encrypted backups, off-site copies, undo to any minute of the last 7 days, alerts |
| **AI help (optional)** | Let an AI tool look at (or, if you allow it, change) your project, with every action logged |

## Try it on your computer (10 minutes)

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/) and git. Then, in a terminal:

```bash
git clone https://github.com/hs-elganayeni/hse-bend.git
cd hse-bend
bash scripts/generate-secrets.sh
docker compose up -d --build
```

The first start takes a few minutes. When it's done:

1. Get your one-time setup code: `docker compose logs dashboard | grep "SETUP CODE"`
2. Open **http://localhost:8001**, enter the code, and create your admin account.
3. In the dashboard, **API & Settings → Connect your app** shows the address and key to put in your app.

Your app talks to **http://localhost:8000**.

## Put it on a server

Follow [docs/VPS.md](docs/VPS.md): a step-by-step guide for a Debian server, with HTTPS, backups and
updates. The dashboard stays off the internet; you open it safely through an SSH tunnel.

## Update

```bash
git pull
sh scripts/update-env.sh
docker compose rm -f -v db-migrate db-project-migrate
docker compose up -d --build
```

Your data is kept. On a server, `sh scripts/deploy.sh` does all of this, with a backup first.

## Apps

- **Dashboard:** in your browser.
- **Desktop app (macOS):** the dashboard in its own window, with all your servers in one place.
- **iPhone, iPad and Android:** coming soon.

## Learn more

- [Technical reference](docs/TECHNICAL.md): every service, API and setting.
- [Server guide](docs/VPS.md): install, back up, restore, update.
- [Projects and environments](docs/PROJECTS.md): how several projects share one server.

## Help and contributing

- Found a bug or have an idea? Open an issue.
- Found a security problem? Please report it privately: see [SECURITY.md](SECURITY.md).
- Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md).
- Like the project? You can support it with GitHub Sponsors (coming soon).

## Licence and credits

Apache License 2.0: free to use, change and share, also in paid products. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
HSE BEnd is built on great open-source software, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Built by hs-elganayeni with the help of an AI coding assistant (HSE Agent).

HSE BEnd is an independent project, not affiliated with or endorsed by Supabase, Inc.
