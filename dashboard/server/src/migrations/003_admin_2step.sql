-- Dashboard admins: 2-step sign-in with an authenticator app (TOTP) + one-time recovery codes.
ALTER TABLE hse_dashboard.admins
  ADD COLUMN IF NOT EXISTS totp_secret_enc  text,          -- AES-256-GCM, key derived from JWT_SECRET
  ADD COLUMN IF NOT EXISTS totp_pending_enc text,          -- during set-up, until the first code is right
  ADD COLUMN IF NOT EXISTS totp_enabled_at  timestamptz,
  ADD COLUMN IF NOT EXISTS totp_last_step   bigint,        -- a code works only once
  ADD COLUMN IF NOT EXISTS recovery_codes   text[] NOT NULL DEFAULT '{}';  -- SHA-256 of unused codes

-- After the password is right: a short-lived ticket for the second step (no session yet).
CREATE TABLE IF NOT EXISTS hse_dashboard.login_challenges (
  token_hash  text PRIMARY KEY,
  admin_id    uuid NOT NULL REFERENCES hse_dashboard.admins(id) ON DELETE CASCADE,
  attempts    int NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL
);
