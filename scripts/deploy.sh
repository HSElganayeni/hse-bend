#!/bin/sh
# HSE - BEnd — deploy or update on the VPS (production). Data in Docker volumes is never touched.
#   sh scripts/deploy.sh
# Steps: checks → backup (if running) → git pull (backend + project repo) → new secrets if any → build + start → health.
set -eu
cd "$(dirname "$0")/.."
. ./scripts/lib.sh
[ "$(envval HSE_ENV)" = "production" ] || die "HSE_ENV is not production in .env — this script is for the VPS."

echo "== Checks"
sh scripts/preflight.sh || die "Deploy stopped: fix the ✗ items above."

if [ -n "$($COMPOSE ps -q db 2>/dev/null)" ]; then
  echo "== Backup before updating"
  sh scripts/backup.sh
fi

echo "== Update the code"
git pull --ff-only
# The project's own repo (its SQL migrations), when PROJECT_MIGRATIONS_DIR is inside one.
md=$(envval PROJECT_MIGRATIONS_DIR)
if [ -n "$md" ] && [ -d "$md" ]; then
  top=$(git -C "$md" rev-parse --show-toplevel 2>/dev/null || true)
  if [ -n "$top" ] && [ "$top" != "$(pwd -P)" ]; then
    echo "== Update the project repo ($top)"
    git -C "$top" pull --ff-only
  fi
fi
sh scripts/update-env.sh
sh scripts/rename-to-be.sh --no-start   # one time: older installs move to the BE_ names (data copied)

echo "== Build and start"
# The one-shot upgrade runners are made fresh each time: an older install's runner keeps an unnamed
# volume across updates otherwise (-v removes only that unnamed volume, never a data volume).
$COMPOSE rm -f -s -v db-migrate db-project-migrate >/dev/null 2>&1 || true
$COMPOSE up -d --build --remove-orphans
# The gateway reads its rules from mounted files: an update to them alone doesn't restart it.
$COMPOSE exec -T gateway nginx -s reload >/dev/null 2>&1 || true
# Same for the HTTPS proxy (no admin API by design): restart it when its Caddyfile changed.
if [ -f deploy/Caddyfile ] && $COMPOSE ps --services --status running 2>/dev/null | grep -qx https; then
  sum=$(cksum < deploy/Caddyfile)
  if [ "$sum" != "$(cat .hse-caddyfile-sum 2>/dev/null)" ]; then
    $COMPOSE restart https >/dev/null && printf '%s\n' "$sum" > .hse-caddyfile-sum
  fi
fi

echo "== Waiting for the services"
for _ in $(seq 1 60); do
  starting=$($COMPOSE ps --format '{{.Service}} {{.Status}}' | grep -c 'health: starting' || true)
  [ "$starting" -eq 0 ] && break
  sleep 5
done
sh scripts/status.sh
