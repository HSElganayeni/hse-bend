-- Signing keys for access tokens (ES256, one key pair at a time, rotated from the dashboard).
-- The public half is published at /auth/v1/.well-known/jwks.json; the private half is encrypted.
-- A new key is published a little before it signs (active_from), so every service knows it in time;
-- an old key stops signing (retired_at) but stays published until its last tokens have expired.
CREATE TABLE IF NOT EXISTS auth.signing_keys (
  kid              text PRIMARY KEY,           -- "<environment>-v<key version>-<random>": others are never trusted
  public_jwk       jsonb NOT NULL,
  private_jwk_enc  text NOT NULL,              -- AES-256-GCM (same as the settings secrets)
  created_at       timestamptz NOT NULL DEFAULT now(),
  active_from      timestamptz NOT NULL,
  retired_at       timestamptz
);
REVOKE ALL ON auth.signing_keys FROM PUBLIC;
