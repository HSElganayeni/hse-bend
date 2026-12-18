-- Messaging service, least privilege (security review 2): it no longer gets JWT_SECRET or the
-- service key. Users are checked by HSE Auth; server code is recognised by a hash of the service
-- key, written here by the dashboard at start.
ALTER TABLE messaging.settings ADD COLUMN IF NOT EXISTS service_key_sha256 text;
REVOKE anon, authenticated FROM hse_messaging;
