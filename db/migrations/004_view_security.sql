-- Security: views and materialized views must not bypass access rules (RLS).
--
-- A normal view runs with its owner's rights, so it would show every row of the tables
-- behind it, ignoring their access rules. From now on every view created in "public" gets
-- security_invoker = on: it runs as the caller, so the tables' access rules apply.
-- Materialized views can't have access rules at all, so API roles lose access to them
-- automatically; grant it on purpose only if the data is safe for those users.

CREATE OR REPLACE FUNCTION auth.enforce_view_security() RETURNS event_trigger
LANGUAGE plpgsql AS $$
DECLARE obj record;
BEGIN
  FOR obj IN
    SELECT * FROM pg_event_trigger_ddl_commands()
    WHERE schema_name = 'public'
      AND command_tag IN ('CREATE VIEW', 'CREATE MATERIALIZED VIEW')
  LOOP
    IF obj.object_type = 'view' THEN
      EXECUTE format('ALTER VIEW %s SET (security_invoker = on)', obj.object_identity);
    ELSIF obj.object_type = 'materialized view' THEN
      EXECUTE format('REVOKE ALL ON %s FROM anon, authenticated', obj.object_identity);
    END IF;
  END LOOP;
END;
$$;

DROP EVENT TRIGGER IF EXISTS hse_enforce_view_security;
CREATE EVENT TRIGGER hse_enforce_view_security
  ON ddl_command_end
  WHEN TAG IN ('CREATE VIEW', 'CREATE MATERIALIZED VIEW')
  EXECUTE FUNCTION auth.enforce_view_security();

-- Fix views and materialized views that already exist.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS ident, c.relkind
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
  LOOP
    IF r.relkind = 'v' THEN
      EXECUTE format('ALTER VIEW %s SET (security_invoker = on)', r.ident);
      RAISE NOTICE 'view % now follows the access rules of its tables', r.ident;
    ELSE
      EXECUTE format('REVOKE ALL ON %s FROM anon, authenticated', r.ident);
      RAISE NOTICE 'materialized view % is no longer reachable from the API', r.ident;
    END IF;
  END LOOP;
END $$;
