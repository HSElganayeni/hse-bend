-- HSE Dashboard — functions (the database is the source of truth; the dashboard writes the
-- deployed code to the functions volume, which the functions service reads).
CREATE TABLE hse_dashboard.functions (
  name            text PRIMARY KEY CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  access          text NOT NULL DEFAULT 'signed_in' CHECK (access IN ('signed_in', 'api_key', 'public')),
  timeout_s       int  NOT NULL DEFAULT 60  CHECK (timeout_s BETWEEN 1 AND 300),
  memory_mb       int  NOT NULL DEFAULT 128 CHECK (memory_mb BETWEEN 32 AND 1024),
  service_key     boolean NOT NULL DEFAULT true,
  active_version  int,
  draft           text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE hse_dashboard.function_versions (
  name        text NOT NULL REFERENCES hse_dashboard.functions(name) ON DELETE CASCADE,
  version     int  NOT NULL,
  source      text NOT NULL,          -- what the admin wrote (TypeScript or JavaScript)
  compiled    text NOT NULL,          -- what runs (JavaScript module)
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (name, version)
);

-- Values are AES-256-GCM encrypted and never sent back to the browser.
CREATE TABLE hse_dashboard.function_secrets (
  name        text NOT NULL REFERENCES hse_dashboard.functions(name) ON DELETE CASCADE,
  key         text NOT NULL CHECK (key ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  value_enc   text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (name, key)
);
