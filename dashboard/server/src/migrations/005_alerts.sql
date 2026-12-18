-- Alerts: who is told when something goes wrong, what is wrong right now, and what was sent.
CREATE TABLE IF NOT EXISTS hse_dashboard.alert_settings (
  id                int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled           boolean NOT NULL DEFAULT false,
  emails            text[] NOT NULL DEFAULT '{}',
  whatsapp          text[] NOT NULL DEFAULT '{}',
  whatsapp_template text NOT NULL DEFAULT '',
  whatsapp_language text NOT NULL DEFAULT 'en',
  disk_percent      int NOT NULL DEFAULT 85 CHECK (disk_percent BETWEEN 50 AND 99),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
INSERT INTO hse_dashboard.alert_settings (id) VALUES (1) ON CONFLICT DO NOTHING;

-- Problems seen now (one row per problem; removed when it's fixed).
CREATE TABLE IF NOT EXISTS hse_dashboard.alert_state (
  key         text PRIMARY KEY,
  title       text NOT NULL,
  detail      text,
  since       timestamptz NOT NULL DEFAULT now(),
  notified_at timestamptz,          -- when the alert went out (null = not yet)
  checked_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hse_dashboard.alert_events (
  id     bigserial PRIMARY KEY,
  at     timestamptz NOT NULL DEFAULT now(),
  kind   text NOT NULL CHECK (kind IN ('problem', 'reminder', 'resolved', 'test')),
  key    text,
  title  text NOT NULL,
  sent   text NOT NULL DEFAULT ''   -- e.g. "email ✓ · WhatsApp ✗ (reason)"
);
CREATE INDEX IF NOT EXISTS alert_events_at ON hse_dashboard.alert_events (at DESC);
