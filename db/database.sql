-- HSE - BEnd — setup of one database (docs/TECHNICAL.md). Runs once in the install's own database
-- on first start (db/init/00-init.sh) and in every new project environment's database (the dashboard
-- runs it when the environment is created). The roles it uses already exist (00-init.sh).

-- ---------------------------------------------------------------
-- 2. Lock down the public schema
-- ---------------------------------------------------------------
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

-- New tables: authenticated + service_role get access, anon gets NOTHING
-- unless you grant it explicitly. RLS still decides which rows.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO authenticated, service_role;

-- ---------------------------------------------------------------
-- 3. auth schema — Supabase-compatible helpers for RLS policies
-- ---------------------------------------------------------------
CREATE SCHEMA auth;
REVOKE ALL ON SCHEMA auth FROM PUBLIC;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

CREATE FUNCTION auth.jwt() RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;

CREATE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(auth.jwt() ->> 'sub', '')::uuid
$$;

CREATE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT nullif(auth.jwt() ->> 'role', '')::text
$$;

REVOKE ALL ON FUNCTION auth.jwt(), auth.uid(), auth.role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.jwt(), auth.uid(), auth.role()
  TO anon, authenticated, service_role;

-- HSE Auth service role (created with the other roles): owns and manages the auth schema tables only.
GRANT USAGE, CREATE ON SCHEMA auth TO hse_auth;
GRANT EXECUTE ON FUNCTION auth.jwt(), auth.uid(), auth.role() TO hse_auth;

-- ---------------------------------------------------------------
-- 4. Row-level security ON by default for every new public table
-- ---------------------------------------------------------------
CREATE FUNCTION auth.enforce_rls() RETURNS event_trigger
LANGUAGE plpgsql AS $$
DECLARE obj record;
BEGIN
  FOR obj IN
    SELECT * FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND schema_name = 'public'
      AND object_type = 'table'
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', obj.object_identity);
  END LOOP;
END;
$$;

CREATE EVENT TRIGGER hse_enforce_rls
  ON ddl_command_end
  WHEN TAG IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
  EXECUTE FUNCTION auth.enforce_rls();

-- ---------------------------------------------------------------
-- 5. Let PostgREST reload its schema cache automatically on DDL
-- ---------------------------------------------------------------
CREATE FUNCTION auth.notify_pgrst() RETURNS event_trigger
LANGUAGE plpgsql AS $$
BEGIN
  NOTIFY pgrst, 'reload schema';
END;
$$;

CREATE EVENT TRIGGER hse_pgrst_reload
  ON ddl_command_end
  EXECUTE FUNCTION auth.notify_pgrst();

