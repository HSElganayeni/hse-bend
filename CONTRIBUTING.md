# Contributing

Thanks for wanting to help. HSE BEnd is a small project, so please keep changes small and focused.

## Before you start

- **Bug?** Open an issue with the steps to show it. (Security problem? See `SECURITY.md`, not an issue.)
- **New feature?** Open an issue first, so we can agree on it before you spend time on it.

## Working on the code

1. Fork the repository and make a branch from `main`.
2. Start a local copy: `bash scripts/generate-secrets.sh`, then `docker compose up -d --build`.
3. Make your change. Code shared by several services lives in `shared/`: after editing it, run
   `sh scripts/sync-shared.sh`.
4. Add or update tests in `tests/`, then run them all: `sh tests/run.sh` (only on a test copy).
5. Open a pull request against `main` that says what changed and why, and how you tested it.

## Rules the project keeps

- **Never lose users' data.** Database changes are new migration files that only add; updates must
  upgrade an existing install in place.
- **Security first.** No secrets in the code or in logs; every new endpoint checks who is calling.
- **Plain words** in the dashboard and the docs: many users are not developers.
- Use only mature, permissively licensed open-source dependencies, and run
  `node scripts/third-party-notices.mjs` when dependencies change.

By contributing you agree that your contribution is licensed under the Apache License 2.0 (see `LICENSE`).
