-- Supabase compatibility, so project migrations written for Supabase run unchanged.

-- Supabase keeps extensions in an "extensions" schema (e.g. CREATE EXTENSION ... WITH SCHEMA extensions)
CREATE SCHEMA IF NOT EXISTS extensions;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions;

-- Same search path as Supabase: unqualified names find extension functions (uuid_generate_v4, crypt, …)
ALTER ROLE postgres      SET search_path = "$user", public, extensions;
ALTER ROLE anon          SET search_path = "$user", public, extensions;
ALTER ROLE authenticated SET search_path = "$user", public, extensions;
ALTER ROLE service_role  SET search_path = "$user", public, extensions;
ALTER ROLE authenticator SET search_path = "$user", public, extensions;

-- auth.email() — used by some Supabase policies
CREATE OR REPLACE FUNCTION auth.email() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT nullif(auth.jwt() ->> 'email', '')::text
$$;
REVOKE ALL ON FUNCTION auth.email() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.email() TO anon, authenticated, service_role;
