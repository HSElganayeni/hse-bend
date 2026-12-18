-- Phase 8: messaging — push notifications (Apple + Android), WhatsApp, email.
-- Messages are queued here and sent by the "messaging" service (with retries); everything is logged.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hse_messaging') THEN
    CREATE ROLE hse_messaging LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
-- (password set by the migration runner from MESSAGING_DB_PASSWORD)
ALTER ROLE hse_messaging SET search_path = messaging;
-- To check a user's token/session the way the REST API does (SET LOCAL ROLE + claims).
GRANT anon, authenticated TO hse_messaging;

CREATE SCHEMA IF NOT EXISTS messaging;
REVOKE ALL ON SCHEMA messaging FROM PUBLIC;
GRANT USAGE ON SCHEMA messaging TO hse_messaging, service_role;

-- One row. Secrets (*_enc) are AES-256-GCM encrypted by the dashboard; only the dashboard and
-- the messaging service can read them, and the dashboard never sends them back to the browser.
CREATE TABLE IF NOT EXISTS messaging.settings (
  id              boolean PRIMARY KEY DEFAULT true CHECK (id),
  apns_key_id     text,
  apns_team_id    text,
  apns_bundle_id  text,
  apns_sandbox    boolean NOT NULL DEFAULT false,
  apns_p8_enc     text,
  fcm_project_id  text,
  fcm_client_email text,
  fcm_sa_enc      text,                 -- service-account JSON
  push_minimal    boolean NOT NULL DEFAULT false,
  minimal_title   text NOT NULL DEFAULT 'New update',
  minimal_body    text NOT NULL DEFAULT 'Open the app to see it.',
  wa_phone_number_id text,
  wa_api_version  text NOT NULL DEFAULT 'v25.0',
  wa_token_enc    text,
  dev_endpoints   jsonb,                -- stand-in providers for tests (ignored in production)
  updated_at      timestamptz NOT NULL DEFAULT now()
);
INSERT INTO messaging.settings DEFAULT VALUES ON CONFLICT DO NOTHING;

-- Phones / tablets that can receive push notifications (registered by the app, per user).
CREATE TABLE IF NOT EXISTS messaging.devices (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  platform     text NOT NULL CHECK (platform IN ('ios', 'android')),
  token        text NOT NULL UNIQUE CHECK (length(token) BETWEEN 8 AND 4096),
  app_version  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  disabled_at  timestamptz,             -- set when Apple/Google say the token is dead
  last_error   text
);
CREATE INDEX IF NOT EXISTS devices_user ON messaging.devices (user_id) WHERE disabled_at IS NULL;

CREATE TABLE IF NOT EXISTS messaging.messages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel     text NOT NULL CHECK (channel IN ('push', 'whatsapp', 'email')),
  source      text NOT NULL DEFAULT 'api' CHECK (source IN ('api', 'sql', 'dashboard')),
  content     jsonb NOT NULL,           -- push: title/body/data · whatsapp: template or text · email: subject/html/text
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'partial', 'failed')),
  recipients  int NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS messages_created ON messaging.messages (created_at DESC);

CREATE TABLE IF NOT EXISTS messaging.deliveries (
  id              bigserial PRIMARY KEY,
  message_id      uuid NOT NULL REFERENCES messaging.messages (id) ON DELETE CASCADE,
  device_id       uuid REFERENCES messaging.devices (id) ON DELETE SET NULL,
  user_id         uuid,
  address         text NOT NULL,        -- device token, phone number or email address
  platform        text,                 -- ios / android for push
  status          text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  error           text,
  provider_id     text,                 -- apns-id / FCM name / wamid
  sent_at         timestamptz
);
CREATE INDEX IF NOT EXISTS deliveries_due ON messaging.deliveries (next_attempt_at) WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS deliveries_message ON messaging.deliveries (message_id);

GRANT SELECT ON messaging.settings TO hse_messaging;
GRANT SELECT, INSERT, UPDATE, DELETE ON messaging.devices, messaging.messages, messaging.deliveries TO hse_messaging;
GRANT USAGE ON SEQUENCE messaging.deliveries_id_seq TO hse_messaging;

-- ---------------------------------------------------------------- send from SQL (jobs, triggers, functions)
-- Only service_role (and the messaging service) may call these: never the app's users.
CREATE OR REPLACE FUNCTION messaging.send_push(user_ids uuid[], title text, body text, data jsonb DEFAULT '{}',
                                               source text DEFAULT 'sql')
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE mid uuid; n int;
BEGIN
  IF coalesce(array_length(user_ids, 1), 0) = 0 OR array_length(user_ids, 1) > 1000 THEN
    RAISE EXCEPTION 'send_push: give 1 to 1000 users';
  END IF;
  IF length(coalesce(title, '')) > 200 OR length(coalesce(body, '')) > 2000 THEN
    RAISE EXCEPTION 'send_push: title max 200, body max 2000 characters';
  END IF;
  IF data IS NOT NULL AND jsonb_typeof(data) <> 'object' THEN RAISE EXCEPTION 'send_push: data must be an object'; END IF;
  INSERT INTO messaging.messages (channel, source, content)
  VALUES ('push', source, jsonb_build_object('title', title, 'body', body, 'data', coalesce(data, '{}'::jsonb), 'user_ids', to_jsonb(user_ids)))
  RETURNING id INTO mid;
  INSERT INTO messaging.deliveries (message_id, device_id, user_id, address, platform)
  SELECT mid, d.id, d.user_id, d.token, d.platform
    FROM messaging.devices d WHERE d.user_id = ANY (user_ids) AND d.disabled_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE messaging.messages SET recipients = n,
         status = CASE WHEN n = 0 THEN 'failed' ELSE 'queued' END,
         finished_at = CASE WHEN n = 0 THEN now() END
   WHERE id = mid;
  PERFORM pg_notify('hse_messaging', '');
  RETURN mid;
END;
$$;

CREATE OR REPLACE FUNCTION messaging.send_email(to_address text, subject text, html text, text_body text DEFAULT NULL,
                                                source text DEFAULT 'sql')
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE mid uuid;
BEGIN
  IF to_address IS NULL OR to_address !~ '^[^@\s<>(),;:"]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' OR length(to_address) > 254 THEN
    RAISE EXCEPTION 'send_email: invalid address';
  END IF;
  IF length(coalesce(subject, '')) = 0 OR length(subject) > 300 THEN RAISE EXCEPTION 'send_email: subject 1 to 300 characters'; END IF;
  IF length(coalesce(html, '')) + length(coalesce(text_body, '')) = 0 THEN RAISE EXCEPTION 'send_email: give html or text'; END IF;
  IF length(coalesce(html, '')) > 500000 OR length(coalesce(text_body, '')) > 200000 THEN RAISE EXCEPTION 'send_email: too long'; END IF;
  INSERT INTO messaging.messages (channel, source, content, recipients)
  VALUES ('email', source, jsonb_build_object('subject', subject, 'html', html, 'text', text_body), 1)
  RETURNING id INTO mid;
  INSERT INTO messaging.deliveries (message_id, address) VALUES (mid, lower(to_address));
  PERFORM pg_notify('hse_messaging', '');
  RETURN mid;
END;
$$;

-- template: approved template name + language + body parameters; or text (only inside the 24-hour
-- window after the customer wrote to you).
CREATE OR REPLACE FUNCTION messaging.send_whatsapp(to_phone text, template text DEFAULT NULL, language text DEFAULT 'en',
                                                   params text[] DEFAULT '{}', message_text text DEFAULT NULL,
                                                   source text DEFAULT 'sql')
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE mid uuid; phone text := regexp_replace(coalesce(to_phone, ''), '[\s()+-]', '', 'g');
BEGIN
  IF phone !~ '^[1-9][0-9]{7,14}$' THEN RAISE EXCEPTION 'send_whatsapp: phone must be in international format, e.g. +966500000000'; END IF;
  IF (template IS NULL) = (message_text IS NULL) THEN RAISE EXCEPTION 'send_whatsapp: give a template or a text'; END IF;
  IF template IS NOT NULL AND (template !~ '^[a-z0-9_]+$' OR length(template) > 512) THEN RAISE EXCEPTION 'send_whatsapp: invalid template name'; END IF;
  IF language !~ '^[a-z]{2,3}(_[A-Z]{2})?$' THEN RAISE EXCEPTION 'send_whatsapp: invalid language code'; END IF;
  IF coalesce(array_length(params, 1), 0) > 20 OR length(coalesce(message_text, '')) > 4096 THEN RAISE EXCEPTION 'send_whatsapp: too long'; END IF;
  INSERT INTO messaging.messages (channel, source, content, recipients)
  VALUES ('whatsapp', source,
          CASE WHEN template IS NOT NULL
               THEN jsonb_build_object('template', template, 'language', language, 'params', to_jsonb(coalesce(params, '{}')))
               ELSE jsonb_build_object('text', message_text) END, 1)
  RETURNING id INTO mid;
  INSERT INTO messaging.deliveries (message_id, address) VALUES (mid, phone);
  PERFORM pg_notify('hse_messaging', '');
  RETURN mid;
END;
$$;

REVOKE ALL ON FUNCTION messaging.send_push(uuid[], text, text, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION messaging.send_email(text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION messaging.send_whatsapp(text, text, text, text[], text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION messaging.send_push(uuid[], text, text, jsonb, text) TO service_role, hse_messaging;
GRANT EXECUTE ON FUNCTION messaging.send_email(text, text, text, text, text) TO service_role, hse_messaging;
GRANT EXECUTE ON FUNCTION messaging.send_whatsapp(text, text, text, text[], text, text) TO service_role, hse_messaging;
