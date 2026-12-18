-- Admins page: one-time links to join as a new admin (invite) or to set a new password (reset).
-- No email is sent: the admin who makes the link passes it on. The link holds a random token; only its
-- SHA-256 is stored. Each link works once and ends after 72 hours.
CREATE TABLE IF NOT EXISTS hse_dashboard.admin_links (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash  text NOT NULL UNIQUE,
  kind        text NOT NULL CHECK (kind IN ('invite', 'reset')),
  email       text NOT NULL,                                                        -- invite: the new admin
  admin_id    uuid REFERENCES hse_dashboard.admins(id) ON DELETE CASCADE,           -- reset: whose password
  created_by  uuid REFERENCES hse_dashboard.admins(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  CHECK ((kind = 'reset') = (admin_id IS NOT NULL))
);
ALTER TABLE hse_dashboard.admin_links ENABLE ROW LEVEL SECURITY;
