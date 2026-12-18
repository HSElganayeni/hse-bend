# Shared helpers for the operations scripts (sourced, not run). Expects to be in the stack folder.
# shellcheck shell=sh

# Value of KEY in .env (last one wins, surrounding quotes removed).
envval() {
  [ -f .env ] || return 0
  sed -n "s/^$1=//p" .env | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

if [ "$(envval HSE_ENV)" = "production" ]; then
  COMPOSE="docker compose -f docker-compose.yml -f docker-compose.prod.yml"
else
  COMPOSE="docker compose"
fi
DB_NAME=$(envval POSTGRES_DB)
DB_NAME=${DB_NAME:-hse}
BE_PREFIX=$(envval BE_PREFIX)
BE_PREFIX=${BE_PREFIX:-BE_}

ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
fail() { printf '  \033[31m✗\033[0m %s\n' "$*"; }
die() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

# Name of the Docker volume mounted at PATH in SERVICE's container (running or stopped).
volume_of() {
  cid=$($COMPOSE ps -aq "$1" 2>/dev/null | head -n 1)
  [ -n "$cid" ] || return 0
  docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$2\"}}{{.Name}}{{end}}{{end}}" "$cid"
}
