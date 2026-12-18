-- HSE Auth — security hardening
-- Re-authentication codes (needed to change a password when the last sign-in is not recent).
ALTER TABLE auth.one_time_tokens DROP CONSTRAINT IF EXISTS one_time_tokens_token_type_check;
ALTER TABLE auth.one_time_tokens
  ADD CONSTRAINT one_time_tokens_token_type_check
  CHECK (token_type IN ('confirmation', 'recovery', 'magiclink', 'reauthentication'));

-- When a refresh token was used (rotated). A second use within a few seconds is a normal
-- race (two tabs, an app waking up), not theft.
ALTER TABLE auth.refresh_tokens ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
