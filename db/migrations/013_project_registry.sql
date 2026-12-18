-- Projects, step 2 (docs/PROJECTS.md): the services read the environment list so they can serve
-- every environment. They see only what they need to find an environment's database — no secrets
-- (each environment's token secret is derived from JWT_SECRET by the services that hold it).
-- CONTROL ONLY: this file runs in the install's own database, not in environment databases.
ALTER TABLE hse_platform.environments
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'ready' CHECK (status IN ('creating', 'ready', 'failed')),
  ADD COLUMN IF NOT EXISTS status_detail text CHECK (length(status_detail) <= 2000);

DROP VIEW IF EXISTS hse_platform.environment_registry;   -- a view only (no data): recreated as a whole
CREATE VIEW hse_platform.environment_registry AS
  SELECT e.id, e.ref, p.ref AS project_ref, e.kind, e.db_name, e.is_default, e.created_at, e.status
    FROM hse_platform.environments e
    JOIN hse_platform.projects p ON p.id = e.project_id
   WHERE e.status IN ('creating', 'ready') OR e.is_default;   -- 'creating': its services set it up

REVOKE ALL ON hse_platform.environment_registry FROM PUBLIC;
GRANT USAGE ON SCHEMA hse_platform TO authenticator, hse_auth, hse_storage, hse_scheduler, hse_realtime, hse_messaging;
GRANT SELECT ON hse_platform.environment_registry TO authenticator, hse_auth, hse_storage, hse_scheduler, hse_realtime, hse_messaging;
