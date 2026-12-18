-- HSE Auth — 2-step with an authenticator app (TOTP), and changing a user's email address.

-- ---- TOTP factors: the shared secret (encrypted with this environment's key) and the last
--      30-second step used, so a code can't be used twice.
ALTER TABLE auth.mfa_factors DROP CONSTRAINT IF EXISTS mfa_factors_factor_type_check;
ALTER TABLE auth.mfa_factors
  ADD CONSTRAINT mfa_factors_factor_type_check CHECK (factor_type IN ('email', 'totp'));
ALTER TABLE auth.mfa_factors
  ADD COLUMN IF NOT EXISTS secret_enc text,
  ADD COLUMN IF NOT EXISTS last_step bigint;

-- ---- Email change (Supabase column names): the new address waits here until confirmed.
--      confirm_status 1 = one of the two emails (old / new) is confirmed, the other not yet.
ALTER TABLE auth.users
  ADD COLUMN IF NOT EXISTS email_change text,
  ADD COLUMN IF NOT EXISTS email_change_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS email_change_confirm_status smallint NOT NULL DEFAULT 0;

ALTER TABLE auth.one_time_tokens DROP CONSTRAINT IF EXISTS one_time_tokens_token_type_check;
ALTER TABLE auth.one_time_tokens
  ADD CONSTRAINT one_time_tokens_token_type_check
  CHECK (token_type IN ('confirmation', 'recovery', 'magiclink', 'reauthentication', 'email_change_new', 'email_change_current'));
