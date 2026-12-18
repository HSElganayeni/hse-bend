-- HSE Auth — initial schema (Supabase-compatible column names for easy migration)

CREATE TABLE auth.users (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  aud                 text NOT NULL DEFAULT 'authenticated',
  role                text NOT NULL DEFAULT 'authenticated',
  email               text,
  encrypted_password  text,
  email_confirmed_at  timestamptz,
  last_sign_in_at     timestamptz,
  raw_app_meta_data   jsonb NOT NULL DEFAULT '{"provider":"email","providers":["email"]}',
  raw_user_meta_data  jsonb NOT NULL DEFAULT '{}',
  banned_until        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON auth.users (lower(email));

CREATE TABLE auth.sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  user_agent  text,
  ip          inet,
  created_at  timestamptz NOT NULL DEFAULT now(),
  refreshed_at timestamptz,
  revoked_at  timestamptz
);
CREATE INDEX sessions_user_id_idx ON auth.sessions (user_id);

-- Refresh tokens are stored as SHA-256 hashes, never in plain text.
CREATE TABLE auth.refresh_tokens (
  id          bigserial PRIMARY KEY,
  token_hash  text NOT NULL UNIQUE,
  session_id  uuid NOT NULL REFERENCES auth.sessions(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  revoked     boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX refresh_tokens_session_idx ON auth.refresh_tokens (session_id);

-- Email confirmation and password recovery links (hashed, single use, expiring).
CREATE TABLE auth.one_time_tokens (
  id          bigserial PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  token_type  text NOT NULL CHECK (token_type IN ('confirmation', 'recovery')),
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX one_time_tokens_user_idx ON auth.one_time_tokens (user_id, token_type);

CREATE TABLE auth.audit_log (
  id          bigserial PRIMARY KEY,
  user_id     uuid,
  action      text NOT NULL,
  ip          inet,
  user_agent  text,
  details     jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_created_idx ON auth.audit_log (created_at DESC);
CREATE INDEX audit_log_user_idx ON auth.audit_log (user_id);

-- RLS on, no policies: API roles can never read these tables directly.
ALTER TABLE auth.users           ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.sessions        ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.refresh_tokens  ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.one_time_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.audit_log       ENABLE ROW LEVEL SECURITY;

-- Called by PostgREST before every API request.
-- Rejects tokens whose session was logged out / revoked, or whose user is banned or deleted.
CREATE FUNCTION auth.check_request() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  claims jsonb := auth.jwt();
  sid uuid;
BEGIN
  IF claims ->> 'role' IS DISTINCT FROM 'authenticated' THEN
    RETURN; -- anon / service_role keys are not session-based
  END IF;

  BEGIN
    sid := (claims ->> 'session_id')::uuid;
  EXCEPTION WHEN others THEN
    sid := NULL;
  END;

  IF sid IS NULL OR NOT EXISTS (
    SELECT 1
    FROM auth.sessions s
    JOIN auth.users u ON u.id = s.user_id
    WHERE s.id = sid
      AND s.revoked_at IS NULL
      AND u.id::text = claims ->> 'sub'
      AND (u.banned_until IS NULL OR u.banned_until < now())
  ) THEN
    RAISE SQLSTATE 'PT401' USING MESSAGE = 'Session expired or revoked';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION auth.check_request() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.check_request() TO anon, authenticated, service_role;
