#!/bin/sh
# HSE - BEnd — database bootstrap (runs once, on first start only)
# Creates API roles, Supabase-compatible auth helpers, and secure defaults.
set -e

psql -v ON_ERROR_STOP=1 \
     --username "$POSTGRES_USER" \
     --dbname "$POSTGRES_DB" \
     -v auth_pw="$AUTHENTICATOR_PASSWORD" \
     -v auth_svc_pw="$AUTH_DB_PASSWORD" <<'EOSQL'

-- ---------------------------------------------------------------
-- 1. API roles (same names as Supabase, for easy migration)
-- ---------------------------------------------------------------
CREATE ROLE anon          NOLOGIN NOINHERIT;
CREATE ROLE authenticated NOLOGIN NOINHERIT;
CREATE ROLE service_role  NOLOGIN NOINHERIT BYPASSRLS;

-- PostgREST logs in as "authenticator", then switches to the role in the JWT
CREATE ROLE authenticator LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER
  PASSWORD :'auth_pw';
GRANT anon, authenticated, service_role TO authenticator;

-- Query time limits (protects against slow / abusive queries)
ALTER ROLE anon          SET statement_timeout = '5s';
ALTER ROLE authenticated SET statement_timeout = '10s';
ALTER ROLE service_role  SET statement_timeout = '60s';

-- HSE Auth service role: owns and manages the auth schema tables only.
CREATE ROLE hse_auth LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
  PASSWORD :'auth_svc_pw';
ALTER ROLE hse_auth SET search_path = auth;

EOSQL

# Everything that belongs to one database (schemas, helpers, secure defaults): shared with the
# project environments the dashboard creates (docs/TECHNICAL.md).
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -f /hse-db-setup.sql
