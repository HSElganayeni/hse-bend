-- HSE Auth — Phase 5: email codes, social sign-in, 2-step verification, settings

-- ---- One-time tokens: link token + 6-digit code, PKCE, attempt counter
ALTER TABLE auth.one_time_tokens DROP CONSTRAINT IF EXISTS one_time_tokens_token_type_check;
ALTER TABLE auth.one_time_tokens
  ADD CONSTRAINT one_time_tokens_token_type_check
  CHECK (token_type IN ('confirmation', 'recovery', 'magiclink'));
ALTER TABLE auth.one_time_tokens
  ADD COLUMN code_hash text,
  ADD COLUMN attempts int NOT NULL DEFAULT 0,
  ADD COLUMN code_challenge text,
  ADD COLUMN code_challenge_method text;

-- ---- Sessions remember their assurance level (aal1 = password/code, aal2 = + 2-step)
ALTER TABLE auth.sessions
  ADD COLUMN aal text NOT NULL DEFAULT 'aal1',
  ADD COLUMN amr jsonb NOT NULL DEFAULT '[]';

-- ---- Social / external identities (Supabase-compatible shape)
CREATE TABLE auth.identities (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider        text NOT NULL,
  provider_id     text NOT NULL,
  identity_data   jsonb NOT NULL DEFAULT '{}',
  email           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  last_sign_in_at timestamptz,
  UNIQUE (provider, provider_id)
);
CREATE INDEX identities_user_idx ON auth.identities (user_id);

-- ---- PKCE flow state (OAuth and email links for web apps)
CREATE TABLE auth.flow_state (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_code_hash         text NOT NULL UNIQUE,
  code_challenge         text NOT NULL,
  code_challenge_method  text NOT NULL,
  user_id                uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  authentication_method  text NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  expires_at             timestamptz NOT NULL,
  used_at                timestamptz
);

-- ---- 2-step verification (MFA) — email codes
CREATE TABLE auth.mfa_factors (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  factor_type    text NOT NULL CHECK (factor_type IN ('email')),
  status         text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified', 'verified')),
  friendly_name  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mfa_factors_user_idx ON auth.mfa_factors (user_id);

CREATE TABLE auth.mfa_challenges (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  factor_id    uuid NOT NULL REFERENCES auth.mfa_factors(id) ON DELETE CASCADE,
  code_hash    text NOT NULL,
  attempts     int NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  verified_at  timestamptz
);

-- ---- Settings managed from the dashboard (secrets stored encrypted)
CREATE TABLE auth.settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE auth.identities     ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.flow_state     ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.mfa_factors    ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.mfa_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.settings       ENABLE ROW LEVEL SECURITY;

-- ---- For access rules: true when the user has 2-step verification on and passed it this session,
--      or has not turned it on. Use in a RESTRICTIVE policy to enforce 2-step where enabled.
CREATE FUNCTION auth.mfa_satisfied() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
      OR NOT EXISTS (
        SELECT 1 FROM auth.mfa_factors f
        WHERE f.user_id = auth.uid() AND f.status = 'verified'
      )
$$;
REVOKE ALL ON FUNCTION auth.mfa_satisfied() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.mfa_satisfied() TO anon, authenticated, service_role;
