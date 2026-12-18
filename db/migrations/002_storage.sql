-- Phase 4: storage service role + schema (owned by hse_storage)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hse_storage') THEN
    CREATE ROLE hse_storage LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
ALTER ROLE hse_storage PASSWORD :'storage_pw';
ALTER ROLE hse_storage SET search_path = storage;

CREATE SCHEMA IF NOT EXISTS storage AUTHORIZATION hse_storage;
REVOKE ALL ON SCHEMA storage FROM PUBLIC;
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;

-- The storage service acts as the caller's role so RLS policies apply (like PostgREST).
GRANT anon, authenticated, service_role TO hse_storage;
GRANT USAGE ON SCHEMA auth TO hse_storage;
GRANT EXECUTE ON FUNCTION auth.jwt(), auth.uid(), auth.role() TO hse_storage;
