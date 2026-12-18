-- Phase 7c: realtime (Supabase-compatible postgres_changes, broadcast, presence).
--
-- Database changes: tables added to the publication "supabase_realtime" (the same SQL as on
-- Supabase: ALTER PUBLICATION supabase_realtime ADD TABLE public.x) get a capture trigger.
-- The trigger writes the change to realtime.changes; the realtime service picks it up and
-- sends it only to subscribers who may read that row (it re-checks the row as each user,
-- so table access rules decide).
--
-- Private channels: access rules on realtime.messages decide who may join / send, using
-- realtime.topic() — the same policies as on Supabase.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hse_realtime') THEN
    CREATE ROLE hse_realtime LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
-- (its password is set by the migration runner from REALTIME_DB_PASSWORD on every start)
ALTER ROLE hse_realtime SET search_path = realtime;
-- The service checks every row / channel as the subscriber (SET LOCAL ROLE + JWT claims).
GRANT anon, authenticated, service_role TO hse_realtime;

CREATE SCHEMA IF NOT EXISTS realtime;
REVOKE ALL ON SCHEMA realtime FROM PUBLIC;
GRANT USAGE ON SCHEMA realtime TO hse_realtime, anon, authenticated, service_role;

-- ---------------------------------------------------------------- private channels
CREATE TABLE IF NOT EXISTS realtime.messages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic       text NOT NULL,
  extension   text NOT NULL CHECK (extension IN ('broadcast', 'presence')),
  payload     jsonb,
  event       text,
  private     boolean NOT NULL DEFAULT true,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  inserted_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
-- No policies = nobody may use private channels. Rows only exist inside the service's
-- permission checks, which are always rolled back.
GRANT SELECT, INSERT ON realtime.messages TO anon, authenticated, service_role;

-- The channel being checked (without the "realtime:" prefix), for use in policies.
CREATE OR REPLACE FUNCTION realtime.topic() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('realtime.topic', true), '') $$;
GRANT EXECUTE ON FUNCTION realtime.topic() TO anon, authenticated, service_role, hse_realtime;

-- A test row for "may this user receive on this channel?" (the caller rolls back).
CREATE OR REPLACE FUNCTION realtime.hse_probe(p_topic text, p_extension text) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  INSERT INTO realtime.messages (topic, extension, private, payload)
  VALUES (p_topic, p_extension, true, '{}') RETURNING id
$$;
REVOKE ALL ON FUNCTION realtime.hse_probe(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION realtime.hse_probe(text, text) TO hse_realtime;

-- ---------------------------------------------------------------- change queue
CREATE TABLE IF NOT EXISTS realtime.changes (
  id          bigserial PRIMARY KEY,
  relid       oid NOT NULL,                 -- table (0 for realtime.send messages)
  type        text NOT NULL CHECK (type IN ('INSERT', 'UPDATE', 'DELETE', 'BROADCAST')),
  record      jsonb,
  old_record  jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, DELETE ON realtime.changes TO hse_realtime;

CREATE OR REPLACE FUNCTION realtime.hse_capture() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO realtime.changes (relid, type, record, old_record)
  VALUES (
    TG_RELID,
    TG_OP,
    CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END,
    CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END   -- trimmed by the service
  );
  PERFORM pg_notify('hse_realtime', '');
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION realtime.hse_capture() FROM PUBLIC;

-- Supabase "broadcast from the database": realtime.send(payload, event, topic, private)
CREATE OR REPLACE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean DEFAULT true)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF topic IS NULL OR length(topic) = 0 OR length(topic) > 255 THEN
    RAISE EXCEPTION 'realtime.send: topic must be 1 to 255 characters';
  END IF;
  INSERT INTO realtime.changes (relid, type, record)
  VALUES (0, 'BROADCAST', jsonb_build_object(
    'topic', topic, 'event', event, 'payload', coalesce(payload, '{}'::jsonb), 'private', coalesce(private, true)));
  PERFORM pg_notify('hse_realtime', '');
END;
$$;
REVOKE ALL ON FUNCTION realtime.send(jsonb, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION realtime.send(jsonb, text, text, boolean) TO authenticated, service_role;

-- Supabase helper for triggers: broadcast a row change to a topic.
CREATE OR REPLACE FUNCTION realtime.broadcast_changes(
  topic_name text, event_name text, operation text, table_name text, table_schema text,
  new record, old record, level text DEFAULT 'ROW')
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM realtime.send(
    jsonb_build_object(
      'operation', operation, 'table', table_name, 'schema', table_schema,
      'record', CASE WHEN operation IN ('INSERT', 'UPDATE') THEN to_jsonb(new) END,
      'old_record', CASE WHEN operation IN ('UPDATE', 'DELETE') THEN to_jsonb(old) END),
    event_name, topic_name, true);
END;
$$;
REVOKE ALL ON FUNCTION realtime.broadcast_changes(text, text, text, text, text, record, record, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION realtime.broadcast_changes(text, text, text, text, text, record, record, text) TO authenticated, service_role;

-- ---------------------------------------------------------------- publication ↔ triggers
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime;
  END IF;
END $$;

-- Keep one capture trigger on every published table (never on the stack's own schemas).
CREATE OR REPLACE FUNCTION realtime.hse_sync() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT c.oid, format('%I.%I', n.nspname, c.relname) AS ident
    FROM pg_publication_tables p
    JOIN pg_namespace n ON n.nspname = p.schemaname
    JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = p.tablename
    WHERE p.pubname = 'supabase_realtime'
      AND c.relkind = 'r'
      AND n.nspname NOT IN ('auth', 'storage', 'realtime', 'extensions', 'information_schema')
      AND n.nspname NOT LIKE 'pg\_%' AND n.nspname NOT LIKE 'hse\_%'
      AND NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'hse_realtime_capture')
  LOOP
    EXECUTE format('CREATE TRIGGER hse_realtime_capture AFTER INSERT OR UPDATE OR DELETE ON %s '
                   'FOR EACH ROW EXECUTE FUNCTION realtime.hse_capture()', t.ident);
  END LOOP;

  FOR t IN
    SELECT format('%I.%I', n.nspname, c.relname) AS ident
    FROM pg_trigger g
    JOIN pg_class c ON c.oid = g.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE g.tgname = 'hse_realtime_capture'
      AND NOT EXISTS (SELECT 1 FROM pg_publication_tables p
                      WHERE p.pubname = 'supabase_realtime' AND p.schemaname = n.nspname AND p.tablename = c.relname)
  LOOP
    EXECUTE format('DROP TRIGGER hse_realtime_capture ON %s', t.ident);
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION realtime.hse_sync() FROM PUBLIC;

-- SECURITY DEFINER: services that create their own tables (e.g. auth) must not be blocked.
CREATE OR REPLACE FUNCTION realtime.hse_sync_ddl() RETURNS event_trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$ BEGIN PERFORM realtime.hse_sync(); END; $$;
REVOKE ALL ON FUNCTION realtime.hse_sync_ddl() FROM PUBLIC;

DROP EVENT TRIGGER IF EXISTS hse_realtime_sync;
CREATE EVENT TRIGGER hse_realtime_sync
  ON ddl_command_end
  WHEN TAG IN ('CREATE PUBLICATION', 'ALTER PUBLICATION', 'DROP PUBLICATION',
               'CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
  EXECUTE FUNCTION realtime.hse_sync_ddl();

SELECT realtime.hse_sync();
