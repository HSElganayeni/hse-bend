#!/bin/sh
# Copies the shared project files (shared/*.ts) into every service that uses them.
# Run after changing anything in shared/; tests/run.sh checks the copies match.
cd "$(dirname "$0")/.." || exit 1
for svc in auth storage realtime scheduler messaging rest dashboard/server; do
  cp shared/envkeys.ts shared/projects.ts "$svc/src/"
done
cp shared/envkeys.ts shared/tokens.ts functions/src/   # functions has no database: keys only
for svc in storage realtime; do cp shared/tokens.ts "$svc/src/"; done   # token checks (ES256 + HS256)
echo "shared files copied"
