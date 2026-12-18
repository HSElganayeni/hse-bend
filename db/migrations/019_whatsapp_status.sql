-- WhatsApp delivery status: Meta calls the messaging service's webhook when a message is sent,
-- delivered, read or fails (docs: README, Messaging → WhatsApp). Each call is signed with the
-- Meta app secret; the verify token is for Meta's one-time address check.
ALTER TABLE messaging.settings
  ADD COLUMN IF NOT EXISTS wa_app_secret_enc  text,   -- encrypted like the other provider secrets
  ADD COLUMN IF NOT EXISTS wa_verify_token    text;   -- random, made by the dashboard (shown to the admin)

ALTER TABLE messaging.deliveries
  ADD COLUMN IF NOT EXISTS delivered_at timestamptz,   -- reached the phone
  ADD COLUMN IF NOT EXISTS read_at      timestamptz;   -- opened (only if the person allows read receipts)

-- The webhook finds a delivery by WhatsApp's message id (wamid).
CREATE INDEX IF NOT EXISTS deliveries_provider_id ON messaging.deliveries (provider_id) WHERE provider_id IS NOT NULL;
