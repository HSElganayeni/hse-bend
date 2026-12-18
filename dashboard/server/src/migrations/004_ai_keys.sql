-- AI access keys (MCP): each AI assistant gets its own key; stored as SHA-256, shown once.
CREATE TABLE IF NOT EXISTS hse_dashboard.ai_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  can_write    boolean NOT NULL DEFAULT false,
  created_by   uuid REFERENCES hse_dashboard.admins(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz,
  last_used_at timestamptz,
  revoked_at   timestamptz
);
