#!/usr/bin/env bash
# HSE - BEnd — generates a fresh .env with strong random secrets and API keys.
# Run once per environment (local, staging, each production server).
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -f .env ]; then
  echo "❌ .env already exists — refusing to overwrite. Delete it first if you really mean it."
  exit 1
fi

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

make_jwt() {
  local role="$1" secret="$2"
  local iat exp header payload sig
  iat=$(date +%s)
  exp=$((iat + 10 * 365 * 24 * 3600))   # 10 years, like Supabase keys
  header=$(printf '{"alg":"HS256","typ":"JWT"}' | b64url)
  payload=$(printf '{"role":"%s","iss":"hse-stack","iat":%d,"exp":%d}' "$role" "$iat" "$exp" | b64url)
  sig=$(printf '%s.%s' "$header" "$payload" | openssl dgst -sha256 -hmac "$secret" -binary | b64url)
  printf '%s.%s.%s' "$header" "$payload" "$sig"
}

POSTGRES_PASSWORD=$(openssl rand -hex 32)
AUTHENTICATOR_PASSWORD=$(openssl rand -hex 32)
AUTH_DB_PASSWORD=$(openssl rand -hex 32)
STORAGE_DB_PASSWORD=$(openssl rand -hex 32)
SCHEDULER_DB_PASSWORD=$(openssl rand -hex 32)
REALTIME_DB_PASSWORD=$(openssl rand -hex 32)
MESSAGING_DB_PASSWORD=$(openssl rand -hex 32)
MESSAGING_SECRETS_KEY=$(openssl rand -hex 32)
INTERNAL_EMAIL_KEY=$(openssl rand -hex 32)
AI_DB_PASSWORD=$(openssl rand -hex 32)
PITR_KEY=$(openssl rand -hex 32)
S3_ACCESS_KEY=$(openssl rand -hex 16)
S3_SECRET_KEY=$(openssl rand -hex 32)
VALKEY_PASSWORD=$(openssl rand -hex 32)
JWT_SECRET=$(openssl rand -hex 32)
ANON_KEY=$(make_jwt anon "$JWT_SECRET")
SERVICE_ROLE_KEY=$(make_jwt service_role "$JWT_SECRET")

# Name shown in the dashboard. Asked only when run in a terminal; plain text only.
PROJECT_DISPLAY_NAME="${PROJECT_DISPLAY_NAME:-}"
if [ -z "$PROJECT_DISPLAY_NAME" ] && [ -t 0 ]; then
  read -r -p "Project name shown in the dashboard [HSE - BEnd]: " PROJECT_DISPLAY_NAME || true
fi
PROJECT_DISPLAY_NAME=$(printf '%s' "$PROJECT_DISPLAY_NAME" | tr -d '"$`\\\000-\037' )
PROJECT_DISPLAY_NAME="${PROJECT_DISPLAY_NAME:0:60}"
PROJECT_DISPLAY_NAME="${PROJECT_DISPLAY_NAME:-HSE - BEnd}"

umask 077
cat > .env <<EOF
# HSE - BEnd — generated $(date -u +"%Y-%m-%dT%H:%M:%SZ")
# NEVER commit this file. NEVER share SERVICE_ROLE_KEY.

POSTGRES_DB=hse
POSTGRES_PASSWORD=${POSTGRES_PASSWORD}
AUTHENTICATOR_PASSWORD=${AUTHENTICATOR_PASSWORD}
AUTH_DB_PASSWORD=${AUTH_DB_PASSWORD}
STORAGE_DB_PASSWORD=${STORAGE_DB_PASSWORD}
SCHEDULER_DB_PASSWORD=${SCHEDULER_DB_PASSWORD}
REALTIME_DB_PASSWORD=${REALTIME_DB_PASSWORD}
MESSAGING_DB_PASSWORD=${MESSAGING_DB_PASSWORD}
MESSAGING_SECRETS_KEY=${MESSAGING_SECRETS_KEY}
INTERNAL_EMAIL_KEY=${INTERNAL_EMAIL_KEY}
AI_DB_PASSWORD=${AI_DB_PASSWORD}
# Encrypts the point-in-time database backups. Keep a copy off the server: without it they cannot be restored.
PITR_KEY=${PITR_KEY}

JWT_SECRET=${JWT_SECRET}

# Public key — safe to use in apps (RLS protects data)
ANON_KEY=${ANON_KEY}
# Admin key — bypasses RLS. Server-side only.
SERVICE_ROLE_KEY=${SERVICE_ROLE_KEY}

HTTP_PORT=8000

# ---- Auth ----
HSE_ENV=development
API_EXTERNAL_URL=http://localhost:8000
SITE_URL=http://localhost:3000
ADDITIONAL_REDIRECT_URLS=
REQUIRE_EMAIL_CONFIRM=true
DISABLE_SIGNUP=false
MIN_PASSWORD_LENGTH=8

# Email: "log" prints links to the auth log (dev only). Use "smtp" for real email.
MAILER_MODE=log
SMTP_HOST=
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=
SMTP_PASS=
SMTP_FROM=

# ---- Storage & cache ----
S3_ACCESS_KEY=${S3_ACCESS_KEY}
S3_SECRET_KEY=${S3_SECRET_KEY}
MAX_FILE_SIZE_MB=50
VALKEY_PASSWORD=${VALKEY_PASSWORD}

# ---- Project ----
# Folder with your project's SQL migrations (relative to this folder), e.g. ../supabase/migrations
PROJECT_MIGRATIONS_DIR=./db/project-migrations
# Name shown in the dashboard (sidebar, login, tab title). Plain text, max 60 characters.
PROJECT_DISPLAY_NAME="${PROJECT_DISPLAY_NAME}"
# Start of every container / volume / network name (BE_db, BE_db_data, BE_net_backend…).
# Use a different one per stack if you run two on the same machine, e.g. BE_test_
BE_PREFIX=BE_

# ---- Browser apps (CORS) ----
# Web addresses allowed to call the API from a browser, comma-separated, exact match
# (scheme + host + port, no path, no "*"). Mobile apps don't need this.
# e.g. CORS_ALLOWED_ORIGINS=https://example.com,https://www.example.com
CORS_ALLOWED_ORIGINS=http://localhost:3000
EOF
chmod 600 .env

echo "✅ .env created with fresh secrets."
