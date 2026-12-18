#!/bin/sh
# HSE - BEnd — add settings that newer versions need to an existing .env (never changes existing values).
# Run from the stack folder after `git pull`, before `docker compose up`:   sh scripts/update-env.sh
cd "$(dirname "$0")/.." || exit 1
[ -f .env ] || { echo "No .env here — run scripts/generate-secrets.sh first."; exit 1; }
umask 077
# If the file doesn't end with a new line, add one first (otherwise the next setting would be
# glued onto the last line and lost).
[ -s .env ] && [ "$(tail -c 1 .env | od -An -c | tr -d ' ')" != '\n' ] && printf '\n' >> .env
added=0
add() { # NAME VALUE
  if ! grep -q "^$1=" .env; then
    printf '%s=%s\n' "$1" "$2" >> .env
    echo "added $1"
    added=$((added + 1))
  fi
}
add SCHEDULER_DB_PASSWORD "$(openssl rand -hex 32)"
add REALTIME_DB_PASSWORD "$(openssl rand -hex 32)"
add MESSAGING_DB_PASSWORD "$(openssl rand -hex 32)"
add MESSAGING_SECRETS_KEY "$(openssl rand -hex 32)"
add INTERNAL_EMAIL_KEY "$(openssl rand -hex 32)"
add AI_DB_PASSWORD "$(openssl rand -hex 32)"
add PITR_KEY "$(openssl rand -hex 32)"
# Names of containers, volumes and networks start with BE_PREFIX. If another stack on this machine
# already uses BE_, this one gets its own (BE_<folder>_) so the two never share anything.
if ! grep -q '^BE_PREFIX=' .env; then
  p=BE_
  if command -v docker >/dev/null 2>&1 && docker volume inspect BE_db_data >/dev/null 2>&1 \
    && ! docker ps -a --filter name=^/BE_db$ --format '{{.Label "com.docker.compose.project.working_dir"}}' | grep -qx "$(pwd)"; then
    p="BE_$(basename "$(pwd)" | tr -c 'A-Za-z0-9_\n' '_' | tr -d '\n')_"
  fi
  add BE_PREFIX "$p"
fi
[ "$added" -eq 0 ] && echo ".env is up to date"
exit 0
