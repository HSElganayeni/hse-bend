#!/bin/sh
# HSE - BEnd — move an existing install to the BE_ names (containers, volumes, networks, images).
# Run ONCE in the stack folder after `git pull` + `sh scripts/update-env.sh`:
#   sh scripts/rename-to-be.sh              stop, copy the data to the new volumes, start again
#   sh scripts/rename-to-be.sh --no-start   same, but don't start (used by deploy.sh)
#
# Safe by design: data is COPIED, never moved or deleted. The old volumes stay until you remove
# them yourself (the command is printed at the end). Running it again does nothing.
set -eu
cd "$(dirname "$0")/.."
. ./scripts/lib.sh
START=1
[ "${1:-}" = "--no-start" ] && START=0

PREFIX=$(envval BE_PREFIX)
PREFIX=${PREFIX:-BE_}
printf '%s' "$PREFIX" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9_.-]*$' || die "BE_PREFIX in .env may use only letters, numbers, _ . - (got \"$PREFIX\")"
OLD=$(envval COMPOSE_PROJECT_NAME)
OLD=${OLD:-hse-stack}

# Volumes of the old naming (<project>_<name>) and their new names.
KEYS="db-data pitr-repo storage-data functions-code function-logs caddy-data caddy-config"
todo=""
for k in $KEYS; do
  old="${OLD}_${k}"
  new="${PREFIX}$(printf '%s' "$k" | tr - _)"
  docker volume inspect "$old" >/dev/null 2>&1 || continue
  grep -qx "$old" .be-moved 2>/dev/null && continue   # copied by an earlier run
  if docker volume inspect "$new" >/dev/null 2>&1; then
    die "Volume $new already exists, so $old can't be copied to it. Either another stack on this machine uses BE_PREFIX=$PREFIX (give this one its own: set BE_PREFIX=BE_test_ in .env, for example), or an earlier run stopped half-way (then remove the new copy: docker volume rm $new). Nothing was changed."
  fi
  todo="$todo $k"
done
if [ -z "$todo" ]; then
  echo "Nothing to move: this install already uses the ${PREFIX} names."
  exit 0
fi

# Another stack on this machine may already use these container names.
for c in $(docker ps -a --format '{{.Names}}' | grep "^${PREFIX}db$" || true); do
  dir=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$c" 2>/dev/null || true)
  [ "$dir" = "$(pwd)" ] || die "Another stack on this machine already uses ${PREFIX}db ($dir). Give this one its own names: add BE_PREFIX=BE_test_ (for example) to .env, then run this again."
done

# Make sure the new setup can start BEFORE anything is stopped.
$COMPOSE config -q || die "The settings in .env are not complete (see above). Nothing was stopped or changed. Run: sh scripts/update-env.sh"

echo "== Moving \"$OLD\" to the ${PREFIX} names"
echo "   Data is copied; the old volumes are kept until you remove them."

echo "== Stopping the old containers (data is in the volumes, not in the containers)"
ids=$(docker ps -aq --filter "label=com.docker.compose.project=$OLD")
if [ -n "$ids" ]; then
  # shellcheck disable=SC2086
  docker stop -t 30 $ids >/dev/null
  # shellcheck disable=SC2086
  docker rm $ids >/dev/null
fi
ok "stopped"

# Image used for copying: the database image, which is already on this machine.
IMG=""
for i in be_db:17 hse-db:17; do docker image inspect "$i" >/dev/null 2>&1 && IMG=$i && break; done
[ -n "$IMG" ] || IMG=alpine:3

PROJ=$(envval COMPOSE_PROJECT_NAME)
PROJ=${PROJ:-be}
echo "== Copying the data"
for k in $todo; do
  old="${OLD}_${k}"
  new="${PREFIX}$(printf '%s' "$k" | tr - _)"
  docker volume create --label "com.docker.compose.project=$PROJ" --label "com.docker.compose.volume=$k" "$new" >/dev/null
  docker run --rm --network none --user 0 --entrypoint sh -v "$old":/from:ro -v "$new":/to "$IMG" -c 'cp -a /from/. /to/'
  a=$(docker run --rm --network none --user 0 --entrypoint sh -v "$old":/v:ro "$IMG" -c 'find /v | wc -l; du -sk /v | cut -f1' | tr '\n' ' ')
  b=$(docker run --rm --network none --user 0 --entrypoint sh -v "$new":/v:ro "$IMG" -c 'find /v | wc -l; du -sk /v | cut -f1' | tr '\n' ' ')
  set -- $a
  fa=$1
  set -- $b
  [ "$fa" = "$1" ] || die "Copy of $old looks incomplete ($fa files → $1). Nothing was deleted; the old volume is still there. Stopping."
  echo "$old" >> .be-moved
  ok "$old → $new ($1 files)"
done

echo "== Removing the old networks (they hold no data)"
for n in $(docker network ls -q --filter "label=com.docker.compose.project=$OLD"); do docker network rm "$n" >/dev/null 2>&1 || true; done
ok "done"

if [ "$START" -eq 1 ]; then
  echo "== Building and starting with the new names"
  $COMPOSE up -d --build --remove-orphans
fi

echo
echo "All moved. When you have checked everything works (sign in, open a table, open a file),"
echo "you can delete the old copies with:"
printf '  docker volume rm'
for k in $todo; do printf ' %s' "${OLD}_${k}"; done
echo
echo "  docker image rm hse-db:17 hse-gateway:1.28 hse-auth:0.1 hse-dashboard:0.1 hse-storage:0.1 hse-functions:0.1 hse-scheduler:0.1 hse-realtime:0.1 hse-messaging:0.1 hse-tests:0.1"
