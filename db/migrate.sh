#!/bin/sh
# HSE - BEnd — database migration runner. Safe on existing data:
# each file runs once, in name order, inside one transaction, and is recorded when done.
#
#   hse-migrate            → platform upgrades shipped with the stack (db/migrations)
#   hse-migrate project    → your project's SQL (PROJECT_MIGRATIONS_DIR, Supabase-style files)
set -eu

MODE="${1:-platform}"
export PGPASSWORD="$POSTGRES_PASSWORD"
export PGOPTIONS="-c client_min_messages=warning"
PSQL="psql -v ON_ERROR_STOP=1 -X -q -h ${DB_HOST:-db} -U postgres -d $POSTGRES_DB"

# Wait until the database (and the first-run setup) is fully ready.
i=0
until $PSQL -Atc "SELECT 1 FROM pg_namespace WHERE nspname = 'auth'" 2>/dev/null | grep -q 1; do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then echo "database not ready after 120s"; exit 1; fi
  sleep 2
done

# Migration records live in each database (the install's own + every project environment's).
ensure_records() { # ensure_records <psql command>
  $1 -c "CREATE SCHEMA IF NOT EXISTS hse_platform;
         REVOKE ALL ON SCHEMA hse_platform FROM PUBLIC;
         CREATE TABLE IF NOT EXISTS hse_platform.migrations (
           version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
         CREATE TABLE IF NOT EXISTS hse_platform.project_migrations (
           version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());"
}

# apply_platform <psql command> <control|env>: each file once, in order. Files marked
# "CONTROL ONLY" (the project list, backup records…) run only in the install's own database.
apply_platform() {
  for f in /hse-migrations/*.sql; do
    [ -e "$f" ] || continue
    v=$(basename "$f")
    if [ "$2" = env ] && grep -q 'CONTROL ONLY' "$f"; then continue; fi
    if [ -z "$($1 -Atc "SELECT 1 FROM hse_platform.migrations WHERE version = '$v'")" ]; then
      echo "applying platform migration $v${3:+ ($3)}"
      $1 -1 \
        -v storage_pw="${STORAGE_DB_PASSWORD:-}" \
        -v project_name="${PROJECT_DISPLAY_NAME:-${COMPOSE_PROJECT_NAME:-}}" \
        -f "$f" \
        -c "INSERT INTO hse_platform.migrations (version) VALUES ('$v')" || return 1
    fi
  done
}

ensure_records "$PSQL"

if [ "$MODE" = "platform" ]; then
  apply_platform "$PSQL" control || exit 1
  # Every project environment's database (docs/TECHNICAL.md) gets the same upgrades.
  envs=$($PSQL -Atc "SELECT db_name FROM hse_platform.environments WHERE NOT is_default AND status = 'ready'" 2>/dev/null || true)
  for d in $envs; do
    case "$d" in *[!A-Za-z0-9_]*) echo "SKIPPED database $d (unexpected name)"; continue ;; esac
    EPSQL="psql -v ON_ERROR_STOP=1 -X -q -h ${DB_HOST:-db} -U postgres -d $d"
    ensure_records "$EPSQL" && apply_platform "$EPSQL" env "$d" || { echo "FAILED upgrading database $d"; exit 1; }
  done
  # Keep service passwords in step with .env (safe to repeat on every start).
  if [ -n "${SCHEDULER_DB_PASSWORD:-}" ] && [ -n "$($PSQL -Atc "SELECT 1 FROM pg_roles WHERE rolname = 'hse_scheduler'")" ]; then
    echo "ALTER ROLE hse_scheduler PASSWORD :'pw';" | $PSQL -v pw="$SCHEDULER_DB_PASSWORD"   # psql fills :'pw' only in scripts
  fi
  if [ -n "${REALTIME_DB_PASSWORD:-}" ] && [ -n "$($PSQL -Atc "SELECT 1 FROM pg_roles WHERE rolname = 'hse_realtime'")" ]; then
    echo "ALTER ROLE hse_realtime PASSWORD :'pw';" | $PSQL -v pw="$REALTIME_DB_PASSWORD"
  fi
  if [ -n "${MESSAGING_DB_PASSWORD:-}" ] && [ -n "$($PSQL -Atc "SELECT 1 FROM pg_roles WHERE rolname = 'hse_messaging'")" ]; then
    echo "ALTER ROLE hse_messaging PASSWORD :'pw';" | $PSQL -v pw="$MESSAGING_DB_PASSWORD"
  fi
  if [ -n "${AI_DB_PASSWORD:-}" ] && [ -n "$($PSQL -Atc "SELECT 1 FROM pg_roles WHERE rolname = 'hse_ai'")" ]; then
    echo "ALTER ROLE hse_ai PASSWORD :'pw';" | $PSQL -v pw="$AI_DB_PASSWORD"
  fi
  echo "platform database is up to date"
  exit 0
fi

# ---------------------------------------------------------------- project migrations
DIR=/project-migrations
count=0
for f in "$DIR"/*.sql; do
  [ -e "$f" ] || continue
  v=$(basename "$f")
  case "$v" in
    *[!A-Za-z0-9_.-]*) echo "SKIPPED $v — file names may only use letters, numbers, _ . -"; continue ;;
  esac
  sum=$(sha256sum "$f" | cut -d' ' -f1)
  applied=$($PSQL -Atc "SELECT checksum FROM hse_platform.project_migrations WHERE version = '$v'")
  if [ -n "$applied" ]; then
    if [ "$applied" != "$sum" ]; then
      echo "WARNING $v was changed after it was applied — changes are NOT re-run. Create a new migration file instead."
    fi
    continue
  fi
  echo "applying $v"
  if ! $PSQL -1 -f "$f" -c "INSERT INTO hse_platform.project_migrations (version, checksum) VALUES ('$v', '$sum')"; then
    echo "FAILED $v — nothing from this file was applied. Fix it and run: docker compose up -d"
    exit 1
  fi
  count=$((count + 1))
done
echo "project migrations: $count applied, database is up to date"
