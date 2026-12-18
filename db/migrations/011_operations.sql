-- CONTROL ONLY (runs in the install's own database, not in project environment databases)
-- Operations records the dashboard's alerts read: backup runs (written by scripts/backup.sh) and
-- other checks made on the server (e.g. when the HTTPS certificate expires). Superuser only.
CREATE TABLE IF NOT EXISTS hse_platform.backup_runs (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('daily', 'pitr', 'pitr_offsite')),
  ok          boolean NOT NULL,
  offsite     boolean NOT NULL DEFAULT false,   -- the copy also left the server
  finished_at timestamptz NOT NULL DEFAULT now(),
  message     text CHECK (length(message) <= 2000)
);
CREATE INDEX IF NOT EXISTS backup_runs_kind_time ON hse_platform.backup_runs (kind, finished_at DESC);

CREATE TABLE IF NOT EXISTS hse_platform.checks (
  name       text PRIMARY KEY,
  value      jsonb NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON hse_platform.backup_runs, hse_platform.checks FROM PUBLIC;
