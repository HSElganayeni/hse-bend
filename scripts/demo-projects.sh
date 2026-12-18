#!/bin/sh
# HSE - BEnd — make two demo projects to try the dashboard (dev/test instances only).
#   sh scripts/demo-projects.sh
# Demo Shop (+ dev) and Demo Notes (+ dev, staging): tables, rules, users, files, functions, jobs,
# webhooks, realtime. Safe to run again (filled environments are left as they are).
cd "$(dirname "$0")/.." || exit 1
if grep -q '^HSE_ENV=production' .env 2>/dev/null; then
  echo "Refusing to make demo projects on a production stack (HSE_ENV=production)."
  exit 2
fi
docker compose --profile tests run --rm --build --entrypoint node tests demo.mjs
