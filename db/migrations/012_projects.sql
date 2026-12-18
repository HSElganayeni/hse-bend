-- CONTROL ONLY (runs in the install's own database, not in project environment databases)
-- Projects and environments (docs/PROJECTS.md). One server can host several projects; each has
-- up to three environments (dev / staging / production), each with its own database.
--
-- Existing installs: nothing moves. The current database is registered as the first project's
-- production environment (is_default = it also answers at the API root, as before).
-- Superuser only, like the rest of hse_platform.

CREATE TABLE IF NOT EXISTS hse_platform.projects (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- short name used in addresses (/p/<ref>/…): lowercase letters, digits, single dashes
  ref        text NOT NULL UNIQUE CHECK (ref ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$'),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hse_platform.environments (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES hse_platform.projects (id) ON DELETE RESTRICT,
  kind       text NOT NULL CHECK (kind IN ('dev', 'staging', 'production')),
  ref        text NOT NULL UNIQUE CHECK (ref ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$'),
  db_name    text NOT NULL UNIQUE CHECK (db_name ~ '^[A-Za-z_][A-Za-z0-9_]{0,62}$'),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, kind)
);
-- at most one environment answers at the API root
CREATE UNIQUE INDEX IF NOT EXISTS environments_one_default ON hse_platform.environments (is_default) WHERE is_default;

REVOKE ALL ON hse_platform.projects, hse_platform.environments FROM PUBLIC;

-- Register this install as the first project (only when the list is empty).
-- Name: PROJECT_DISPLAY_NAME (or COMPOSE_PROJECT_NAME) from .env, plain text, max 60 characters.
-- Ref: the name in lowercase letters / digits / dashes; "main" when nothing is left (e.g. Arabic names).
WITH n AS (
  SELECT coalesce(
           nullif(left(btrim(regexp_replace(regexp_replace(:'project_name', '[[:cntrl:]<>"''`]', '', 'g'), '\s+', ' ', 'g')), 60), ''),
           'Main') AS name
), r AS (
  SELECT name,
         coalesce(nullif(btrim(left(btrim(regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g'), '-'), 40), '-'), ''), 'main') AS ref
  FROM n
), p AS (
  INSERT INTO hse_platform.projects (ref, name)
  SELECT ref, name FROM r
  WHERE NOT EXISTS (SELECT 1 FROM hse_platform.projects)
  RETURNING id, ref
)
INSERT INTO hse_platform.environments (project_id, kind, ref, db_name, is_default)
SELECT id, 'production', ref, current_database(), true FROM p;
