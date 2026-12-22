# HSE BEnd

**Your own backend, on your own server.** HSE BEnd gives your app everything it needs behind the scenes:
user accounts and sign-in, a database, file storage, server code, live updates, push / email / WhatsApp
messages, scheduled jobs, and backups. You manage all of it from one simple dashboard.

It works like Supabase, so apps made for Supabase (web, iPhone, Android, Flutter / FlutterFlow) connect to it
with the same official libraries: you only change the address and the key. There's no account to make and no
outside company in the middle. Your data stays on your server.

- **Free and open source** (Apache-2.0).
- **Runs on your own server:** any Linux server or VPS with Docker.
- **Built for people who aren't server experts:** plain words in the dashboard, a step-by-step install guide,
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
| **Move from Supabase** | Copies your tables, users (same passwords), files, webhooks, scheduled jobs, simple Edge Functions and sign-in settings into a new project |
| **Safety** | Daily encrypted backups, off-site copies, undo to any minute of the last 7 days, alerts |
| **AI help (optional)** | Let an AI tool look at (or, if you allow it, change) your project, with every action logged |

## Install

You need a Linux server (any VPS is fine), a domain name, and about 30 minutes. The
[install guide](docs/INSTALL.md) takes you through it step by step:

1. Prepare the server (security, firewall, Docker).
2. Point your domain to it, e.g. `api.example.com` (and, if you like, `dashboard.example.com`).
3. Get HSE BEnd and fill in your settings.
4. Start it: HTTPS certificates are set up for you.
5. Open the dashboard, create your admin account, and connect your app.

Then set up the daily backups (also in the guide).

## Update

On your server, in the HSE BEnd folder:

```bash
sh scripts/deploy.sh
```

It checks everything, makes a backup, gets the new version, and restarts. Your data is kept.

## Apps

- **Dashboard (web):** comes with every install. Open it through a secure SSH tunnel, or give it its own
  address like `https://dashboard.example.com`: see [Open the dashboard](docs/INSTALL.md#5-open-the-dashboard).
- **Desktop app (macOS):** the dashboard in its own window, with all your servers in one place. Intel and Apple-chip Macs, macOS 11 or newer. [Download for Mac](https://github.com/HSElganayeni/hse-bend/releases/tag/mac-v0.5.1)
- **iPhone, iPad and Android:** coming soon.

## Learn more

- [Install guide](docs/INSTALL.md): install, open the dashboard, back up, restore, update.
- [Technical guide](docs/TECHNICAL.md): how it works, every service, API and setting.

## Help and contributing

- Found a bug or have an idea? Open an issue.
- Found a security problem? Please report it privately: see [SECURITY.md](SECURITY.md).
- Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md).
- Like the project? You can support it on [Open Collective](https://opencollective.com/hselganayeni).

## Licence and credits

Apache License 2.0: free to use, change and share, also in paid products. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
HSE BEnd is built on great open-source software, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Built by HSElganayeni with the help of an AI coding assistant (HSE Agent).

HSE BEnd is an independent project, not affiliated with or endorsed by Supabase, Inc.
