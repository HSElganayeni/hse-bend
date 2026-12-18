-- AI access (MCP): read-only queries from AI assistants run as hse_ai — never as the superuser.
-- It can read the app's data (public, file lists, a few user columns) but nothing of the stack's own
-- secrets (sessions, password hashes, dashboard, encrypted settings), and its transactions are read-only.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hse_ai') THEN
    CREATE ROLE hse_ai LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS;
  END IF;
END $$;
-- (password set by the migration runner from AI_DB_PASSWORD)
ALTER ROLE hse_ai SET default_transaction_read_only = on;
ALTER ROLE hse_ai SET statement_timeout = '15s';
ALTER ROLE hse_ai SET search_path = public, extensions;

GRANT USAGE ON SCHEMA public TO hse_ai;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO hse_ai;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO hse_ai;

-- storage.buckets/objects and auth.users are created by the storage and auth services, which start
-- after this runner. On a fresh install they don't exist yet: those services grant hse_ai the same
-- read access in their own migrations (storage 002_ai_read.sql, auth 004_ai_read.sql).
GRANT USAGE ON SCHEMA storage TO hse_ai;
GRANT USAGE ON SCHEMA auth TO hse_ai;
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL AND to_regclass('storage.objects') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON storage.buckets, storage.objects TO hse_ai';
  END IF;
  IF to_regclass('auth.users') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT (id, email, role, created_at, updated_at, last_sign_in_at, email_confirmed_at,
              raw_app_meta_data, raw_user_meta_data, banned_until) ON auth.users TO hse_ai';
  END IF;
END $$;

DO $$
BEGIN
  IF to_regnamespace('extensions') IS NOT NULL THEN
    EXECUTE 'GRANT USAGE ON SCHEMA extensions TO hse_ai';
  END IF;
END $$;
