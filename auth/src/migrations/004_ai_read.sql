-- Read access for AI assistants (role hse_ai, made by platform migration 010): safe columns only,
-- never password hashes. On a fresh install 010 runs before auth.users exists, so the grant is
-- (re)done here. Harmless if already granted.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hse_ai') THEN
    EXECUTE 'GRANT SELECT (id, email, role, created_at, updated_at, last_sign_in_at, email_confirmed_at,
              raw_app_meta_data, raw_user_meta_data, banned_until) ON auth.users TO hse_ai';
  END IF;
END $$;
