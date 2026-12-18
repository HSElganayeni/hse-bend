-- Projects, step 4 (docs/PROJECTS.md): moving database changes dev → staging → production.
-- Runs in every database (the install's own and each project environment's).
--
-- Every change to the database's structure made from the dashboard (table editor, SQL editor,
-- access rules, realtime switch…) is recorded here, one row per transaction, with its SQL.
-- In dev these are the changes to promote; in staging / production a recorded row means a change
-- was made there directly (outside promotion), which the dashboard points out.
-- Changes made by the stack itself (upgrades, setting up, promoting) are not recorded.
CREATE TABLE IF NOT EXISTS hse_platform.schema_changes (
  id          bigserial PRIMARY KEY,
  version     text NOT NULL UNIQUE,                 -- the same in every environment it reaches
  name        text CHECK (length(name) <= 200),
  statements  text[] NOT NULL,
  origin      text NOT NULL DEFAULT 'local' CHECK (origin IN ('local', 'promoted', 'copied')),
  from_env    text,                                 -- promoted / copied from (environment address name)
  by_admin    text,                                 -- who promoted it
  txid        xid8,                                 -- groups the statements of one transaction while recording
  created_at  timestamptz NOT NULL DEFAULT now(),   -- when it was first made (kept when promoted)
  applied_at  timestamptz NOT NULL DEFAULT now(),   -- when it reached this database
  ignored_at  timestamptz                           -- dev: not to be promoted; elsewhere: "seen, fine"
);
CREATE INDEX IF NOT EXISTS schema_changes_txid ON hse_platform.schema_changes (txid) WHERE txid IS NOT NULL;
REVOKE ALL ON hse_platform.schema_changes FROM PUBLIC;

-- Objects that belong to the stack, not to the app: never recorded.
CREATE OR REPLACE FUNCTION hse_platform.change_ignored(schema_name text, identity text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  -- a schema itself has no schema_name: its identity is its name
  SELECT coalesce(schema_name, identity, '') IN ('hse_platform', 'hse_dashboard', 'hse_scheduler', 'messaging', 'auth', 'extensions')
      OR coalesce(schema_name, identity, '') LIKE 'pg\_%'
      OR coalesce(identity, '') LIKE 'hse\_wh\_%'          -- webhook triggers (settings, not structure)
$$;

CREATE OR REPLACE FUNCTION hse_platform.record_change() RETURNS event_trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  q    text := current_query();
  tx   xid8;
  r    record;
  seen boolean := false;
  keep boolean := false;
BEGIN
  -- only what people do in the dashboard; the stack's own work is marked "off"
  IF coalesce(current_setting('application_name', true), '') <> 'hse-dashboard'
     OR coalesce(current_setting('hse.capture', true), '') = 'off' OR q IS NULL THEN
    RETURN;
  END IF;
  IF TG_EVENT = 'sql_drop' THEN
    FOR r IN SELECT o.schema_name, o.object_identity FROM pg_event_trigger_dropped_objects() o WHERE o.original LOOP
      seen := true;
      IF NOT hse_platform.change_ignored(r.schema_name, r.object_identity) THEN keep := true; END IF;
    END LOOP;
  ELSE
    IF TG_TAG LIKE 'DROP %' THEN RETURN; END IF;           -- recorded by the sql_drop trigger
    FOR r IN SELECT c.schema_name, c.object_identity FROM pg_event_trigger_ddl_commands() c LOOP
      seen := true;
      IF NOT hse_platform.change_ignored(r.schema_name, r.object_identity) THEN keep := true; END IF;
    END LOOP;
  END IF;
  IF seen AND NOT keep THEN RETURN; END IF;
  IF NOT seen AND TG_TAG NOT IN ('GRANT', 'REVOKE', 'ALTER DEFAULT PRIVILEGES', 'ALTER PUBLICATION', 'COMMENT') THEN RETURN; END IF;

  tx := pg_current_xact_id();
  UPDATE hse_platform.schema_changes
     SET statements = CASE WHEN q = ANY (statements) THEN statements ELSE statements || q END
   WHERE txid = tx;
  IF NOT FOUND THEN
    INSERT INTO hse_platform.schema_changes (version, statements, txid)
    VALUES (to_char(clock_timestamp() AT TIME ZONE 'utc', 'YYYYMMDD"-"HH24MISS') || '-' || substr(md5(tx::text || q), 1, 6), ARRAY[q], tx);
  END IF;
END
$$;
REVOKE ALL ON FUNCTION hse_platform.record_change() FROM PUBLIC;

DROP EVENT TRIGGER IF EXISTS hse_record_change;
DROP EVENT TRIGGER IF EXISTS hse_record_drop;
CREATE EVENT TRIGGER hse_record_change ON ddl_command_end EXECUTE FUNCTION hse_platform.record_change();
CREATE EVENT TRIGGER hse_record_drop ON sql_drop EXECUTE FUNCTION hse_platform.record_change();
