-- Projects (docs/PROJECTS.md): archive and delete environments.
-- CONTROL ONLY: this file runs in the install's own database, not in environment databases.
--
-- Archived: kept (database, files, functions) but not served, and no jobs run. The services read
-- hse_platform.environment_registry, which lists only 'creating' / 'ready', so nothing else changes.
-- Deleted: the database is dropped right away (a backup is taken first); the row moves to
-- deleted_environments, where HSE Storage picks up the files to remove (only for those ids).
ALTER TABLE hse_platform.environments DROP CONSTRAINT IF EXISTS environments_status_check;
ALTER TABLE hse_platform.environments
  ADD CONSTRAINT environments_status_check CHECK (status IN ('creating', 'ready', 'failed', 'archived')),
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE TABLE IF NOT EXISTS hse_platform.deleted_environments (
  id               uuid PRIMARY KEY,
  ref              text NOT NULL,
  project_ref      text NOT NULL,
  kind             text NOT NULL,
  db_name          text NOT NULL,
  backup_file      text,
  deleted_by       text,
  deleted_at       timestamptz NOT NULL DEFAULT now(),
  files_removed_at timestamptz
);
REVOKE ALL ON hse_platform.deleted_environments FROM PUBLIC;
GRANT SELECT (id, files_removed_at), UPDATE (files_removed_at) ON hse_platform.deleted_environments TO hse_storage;
