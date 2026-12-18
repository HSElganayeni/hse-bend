-- Realtime settings managed from the dashboard (Realtime page).
-- private_only: refuse public channels (anyone with the app's API key could join those).
CREATE TABLE IF NOT EXISTS realtime.settings (
  id           boolean PRIMARY KEY DEFAULT true CHECK (id),
  private_only boolean NOT NULL DEFAULT false,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
INSERT INTO realtime.settings DEFAULT VALUES ON CONFLICT DO NOTHING;
REVOKE ALL ON realtime.settings FROM PUBLIC;
GRANT SELECT ON realtime.settings TO hse_realtime;
