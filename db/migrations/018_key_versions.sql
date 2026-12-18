-- Projects (docs/PROJECTS.md, "Keys"): "Reset keys" gives an environment new keys. Its key version
-- goes up, so its token secret changes and every old key and token is refused.
-- CONTROL ONLY: this file runs in the install's own database, not in environment databases.
ALTER TABLE hse_platform.environments ADD COLUMN IF NOT EXISTS key_version int NOT NULL DEFAULT 0;
ALTER TABLE hse_platform.environments ADD COLUMN IF NOT EXISTS keys_reset_at timestamptz;

DROP VIEW IF EXISTS hse_platform.environment_registry;   -- a view only (no data): recreated as a whole
CREATE VIEW hse_platform.environment_registry AS
  SELECT e.id, e.ref, p.ref AS project_ref, e.kind, e.db_name, e.is_default, e.created_at, e.status, e.key_version
    FROM hse_platform.environments e
    JOIN hse_platform.projects p ON p.id = e.project_id
   WHERE e.status IN ('creating', 'ready') OR e.is_default;   -- 'creating': its services set it up

REVOKE ALL ON hse_platform.environment_registry FROM PUBLIC;
GRANT SELECT ON hse_platform.environment_registry TO authenticator, hse_auth, hse_storage, hse_scheduler, hse_realtime, hse_messaging;
