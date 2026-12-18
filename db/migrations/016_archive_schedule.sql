-- Projects (docs/PROJECTS.md, "Archive and delete"): an archived environment can be deleted
-- automatically after some days (the dashboard checks every minute; a last backup is taken first).
-- CONTROL ONLY: this file runs in the install's own database, not in environment databases.
ALTER TABLE hse_platform.environments ADD COLUMN IF NOT EXISTS delete_at timestamptz;
