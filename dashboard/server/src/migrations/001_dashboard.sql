-- HSE Dashboard — admin accounts and sessions (separate from app users)
CREATE SCHEMA IF NOT EXISTS hse_dashboard;
REVOKE ALL ON SCHEMA hse_dashboard FROM PUBLIC;

CREATE TABLE hse_dashboard.admins (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          text NOT NULL,
  password_hash  text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_login_at  timestamptz
);
CREATE UNIQUE INDEX admins_email_key ON hse_dashboard.admins (lower(email));

-- Session tokens stored as SHA-256 hashes
CREATE TABLE hse_dashboard.sessions (
  token_hash  text PRIMARY KEY,
  admin_id    uuid NOT NULL REFERENCES hse_dashboard.admins(id) ON DELETE CASCADE,
  ip          inet,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);

CREATE TABLE hse_dashboard.activity (
  id          bigserial PRIMARY KEY,
  admin_id    uuid,
  action      text NOT NULL,
  target      text,
  ip          inet,
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE hse_dashboard.admins   ENABLE ROW LEVEL SECURITY;
ALTER TABLE hse_dashboard.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE hse_dashboard.activity ENABLE ROW LEVEL SECURITY;
