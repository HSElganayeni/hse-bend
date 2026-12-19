# Security

Security comes first in HSE BEnd. Thank you for helping keep it safe.

## Report a problem privately

**Please don't open a public issue for a security problem.** Use GitHub's private report instead:
the repository's **Security** tab → **Report a vulnerability**. Only the maintainers can see it.

Please include:
- what is affected (service, page or script) and the version or commit,
- the steps to show the problem,
- what someone could do with it.

We reply as soon as we can, usually within a week, and keep you posted until it is fixed. When the fix
is out we can credit you in the release notes if you'd like.

## Supported versions

Only the latest release on `main` gets security fixes. Please update before reporting.

## Running it safely

- Keep `.env` and `backup.env` private (`chmod 600`), never commit them, and keep an off-site backup.
- Leave the dashboard off the internet: open it through an SSH tunnel, or if you give it its own address, allow only your IP addresses (`DASHBOARD_ALLOWED_IPS`) and turn on 2-step sign-in (see `docs/INSTALL.md`).
- Turn on 2-step sign-in for every dashboard admin.
- Never run the test kit (`sh tests/run.sh`) on a server with real users.
