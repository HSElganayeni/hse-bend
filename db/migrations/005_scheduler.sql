-- Phase 7b: scheduled jobs + outgoing database webhooks.
-- Definitions are managed by the dashboard (database owner). The scheduler service connects
-- as hse_scheduler: it can read definitions, record runs/deliveries, and run SQL jobs only
-- as service_role (never as the owner).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hse_scheduler') THEN
    CREATE ROLE hse_scheduler LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
-- (its password is set by the migration runner from SCHEDULER_DB_PASSWORD on every start)
ALTER ROLE hse_scheduler SET search_path = hse_scheduler;
GRANT service_role TO hse_scheduler;   -- SQL jobs run as service_role (SET LOCAL ROLE)

CREATE SCHEMA IF NOT EXISTS hse_scheduler;
REVOKE ALL ON SCHEMA hse_scheduler FROM PUBLIC;
GRANT USAGE ON SCHEMA hse_scheduler TO hse_scheduler;

-- ---------------------------------------------------------------- scheduled jobs
CREATE TABLE hse_scheduler.jobs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  schedule          text NOT NULL,                       -- cron, 5 fields
  timezone          text NOT NULL DEFAULT 'UTC',
  action            text NOT NULL CHECK (action IN ('sql', 'function', 'url')),
  sql               text,
  function_name     text,
  method            text NOT NULL DEFAULT 'POST' CHECK (method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')),
  url               text,
  headers           jsonb NOT NULL DEFAULT '{}',
  body              text,
  timeout_s         int  NOT NULL DEFAULT 30 CHECK (timeout_s BETWEEN 1 AND 300),
  enabled           boolean NOT NULL DEFAULT true,
  next_run_at       timestamptz,
  last_run_at       timestamptz,
  last_status       text,
  run_requested_at  timestamptz,                          -- "Run now" from the dashboard
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE hse_scheduler.job_runs (
  id           bigserial PRIMARY KEY,
  job_id       uuid NOT NULL REFERENCES hse_scheduler.jobs(id) ON DELETE CASCADE,
  trigger      text NOT NULL CHECK (trigger IN ('schedule', 'manual')),
  status       text NOT NULL CHECK (status IN ('running', 'ok', 'error', 'skipped')),
  message      text,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  duration_ms  int
);
CREATE INDEX job_runs_job_idx ON hse_scheduler.job_runs (job_id, started_at DESC);

-- ---------------------------------------------------------------- outgoing webhooks
CREATE TABLE hse_scheduler.webhooks (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  table_schema   text NOT NULL DEFAULT 'public',
  table_name     text NOT NULL,
  events         text[] NOT NULL CHECK (events <@ ARRAY['INSERT', 'UPDATE', 'DELETE'] AND cardinality(events) > 0),
  target         text NOT NULL CHECK (target IN ('function', 'url')),
  function_name  text,
  url            text,
  method         text NOT NULL DEFAULT 'POST' CHECK (method IN ('POST', 'PUT', 'PATCH')),
  headers        jsonb NOT NULL DEFAULT '{}',
  timeout_s      int  NOT NULL DEFAULT 10 CHECK (timeout_s BETWEEN 1 AND 30),
  secret         text NOT NULL,                           -- signs every delivery (HMAC-SHA256)
  enabled        boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Every row change becomes an event here, in the same transaction as the change
-- (rolled-back changes send nothing). The scheduler delivers them with retries.
CREATE TABLE hse_scheduler.webhook_events (
  id                bigserial PRIMARY KEY,
  webhook_id        uuid NOT NULL REFERENCES hse_scheduler.webhooks(id) ON DELETE CASCADE,
  payload           jsonb NOT NULL,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivering', 'delivered', 'failed')),
  attempts          int  NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz NOT NULL DEFAULT now(),
  last_status_code  int,
  last_error        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  delivered_at      timestamptz
);
CREATE INDEX webhook_events_due_idx ON hse_scheduler.webhook_events (next_attempt_at) WHERE status IN ('pending', 'delivering');
CREATE INDEX webhook_events_hook_idx ON hse_scheduler.webhook_events (webhook_id, created_at DESC);

CREATE FUNCTION hse_scheduler.enqueue_webhook() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  hook uuid := TG_ARGV[0]::uuid;
BEGIN
  IF EXISTS (SELECT 1 FROM hse_scheduler.webhooks WHERE id = hook AND enabled) THEN
    INSERT INTO hse_scheduler.webhook_events (webhook_id, payload) VALUES (hook, jsonb_build_object(
      'type', TG_OP,
      'table', TG_TABLE_NAME,
      'schema', TG_TABLE_SCHEMA,
      'record', CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END,
      'old_record', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END
    ));
    PERFORM pg_notify('hse_webhooks', '');
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION hse_scheduler.enqueue_webhook() FROM PUBLIC;

-- ---------------------------------------------------------------- heartbeat (dashboard health)
CREATE TABLE hse_scheduler.heartbeat (
  id       int PRIMARY KEY CHECK (id = 1),
  beat_at  timestamptz NOT NULL,
  info     jsonb NOT NULL DEFAULT '{}'
);

-- ---------------------------------------------------------------- what the scheduler may do
GRANT SELECT ON hse_scheduler.jobs, hse_scheduler.webhooks TO hse_scheduler;
GRANT UPDATE (next_run_at, last_run_at, last_status, run_requested_at) ON hse_scheduler.jobs TO hse_scheduler;
GRANT SELECT, INSERT, UPDATE, DELETE ON hse_scheduler.job_runs TO hse_scheduler;
GRANT USAGE ON SEQUENCE hse_scheduler.job_runs_id_seq TO hse_scheduler;
GRANT SELECT, UPDATE, DELETE ON hse_scheduler.webhook_events TO hse_scheduler;
GRANT SELECT, INSERT, UPDATE ON hse_scheduler.heartbeat TO hse_scheduler;
