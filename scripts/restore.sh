#!/bin/sh
# HSE - BEnd — restore. REPLACES the current data.
#   sh scripts/restore.sh backups/20261120-031500      a daily backup: database + stored files
#   sh scripts/restore.sh --to "2026-11-20 14:05+03"   the DATABASE as it was at that minute (last 7 days);
#                                                      time without +hh = UTC. Stored files are not changed.
#   … --to "<time>" --from-offsite                     same, from the off-site copy (e.g. on a new server)
# From the off-site copy of a daily backup: see docs/INSTALL.md ("Restore from the off-site copy").
set -eu
cd "$(dirname "$0")/.."
. ./scripts/lib.sh

wait_db() {
  for _ in $(seq 1 150); do
    $COMPOSE exec -T db pg_isready -U postgres -q 2>/dev/null && return 0
    sleep 2
  done
  return 1
}

# ------------------------------------------------------------------ point in time
if [ "${1:-}" = "--to" ]; then
  TARGET=${2:-}
  echo "$TARGET" | grep -Eq '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}(:[0-9]{2})?([+-][0-9]{2}(:?[0-9]{2})?)?$' ||
    die 'usage: sh scripts/restore.sh --to "2026-11-20 14:05+03"   (date, time, and your offset from UTC)'
  case "$TARGET" in
    *+[0-9][0-9] | *-[0-9][0-9]:[0-9][0-9] | *+[0-9][0-9]:[0-9][0-9] | *+[0-9][0-9][0-9][0-9] | *-[0-9][0-9][0-9][0-9]) ;;
    *[0-9][0-9]:[0-9][0-9]-[0-9][0-9]) ;;
    *) TARGET="$TARGET+00" ;;
  esac
  $COMPOSE up --no-start db >/dev/null 2>&1 || true
  VOL=$(volume_of db /var/lib/pgbackrest)
  [ -n "$VOL" ] || die "can't find the point-in-time backup volume"
  if [ "${3:-}" = "--from-offsite" ]; then
    [ -f backup.env ] || die "backup.env is missing (copy it from your password manager)"
    img=$(sed -n 's/^RESTIC_IMAGE=//p' backup.env | tail -n 1)
    echo "Downloading the point-in-time backup from the off-site copy…"
    docker run --rm --env-file backup.env -v "$VOL":/pitr "${img:-restic/restic:0.18.1@sha256:39d9072fb5651c80d75c7a811612eb60b4c06b32ffe87c2e9f3c7222e1797e76}" restore latest --tag hse-pitr --target / >/dev/null
    ok "downloaded"
  fi
  pitr() { $COMPOSE run --rm --no-deps -T -u postgres --entrypoint hse-pitr db "$@"; }
  set -- $(pitr summary 2>/dev/null || echo 0)
  [ "${1:-0}" -gt 0 ] || die "no point-in-time backup found (it starts with the first run of scripts/backup.sh)"
  OLDEST=$2
  if [ -n "$($COMPOSE ps -q db 2>/dev/null)" ]; then   # (TARGET passed the format check above)
    epoch=$($COMPOSE exec -T db psql -U postgres -Atc "select extract(epoch from timestamptz '$TARGET')::bigint" 2>/dev/null || true)
    if [ -n "$epoch" ]; then
      [ "$epoch" -lt "$(date -u +%s)" ] || die "that time is in the future (times without +hh are UTC)"
      [ "$epoch" -ge "$OLDEST" ] || die "that's before the oldest restore point ($(date -u -d "@$OLDEST" '+%Y-%m-%d %H:%M' 2>/dev/null || date -u -r "$OLDEST" '+%Y-%m-%d %H:%M') UTC): use a daily backup instead"
    fi
  fi
  printf '\nThis puts the DATABASE back to how it was at %s.\n' "$TARGET"
  printf 'Everything changed after that is removed. Stored files are not changed.\n'
  printf 'Restore points start at %s UTC.\n' "$(date -u -d "@$2" '+%Y-%m-%d %H:%M' 2>/dev/null || date -u -r "$2" '+%Y-%m-%d %H:%M')"
  printf 'Type "restore" to continue: '
  read -r answer
  [ "$answer" = "restore" ] || die "Cancelled."
  if [ -n "$($COMPOSE ps -q db 2>/dev/null)" ] && [ "${3:-}" != "--from-offsite" ]; then
    echo "Making a safety backup of the current state first…"
    KEEP_LOCAL=1000 sh scripts/backup.sh >/dev/null && ok "safety backup made" || warn "safety backup failed (continuing)"
  fi
  echo "Stopping the services…"
  $COMPOSE stop >/dev/null 2>&1 || true
  echo "Restoring the database to $TARGET…"
  pitr restore "$TARGET" || die "restore failed: the time may be outside the last 7 days, or in the future"
  $COMPOSE up -d db >/dev/null
  wait_db || die "the database didn't start. If the log says the target was not reached, run this again with an earlier time:  docker compose logs db"
  [ "$($COMPOSE exec -T db psql -U postgres -Atc 'select pg_is_in_recovery()')" = "f" ] || die "the database is still recovering: check  docker compose logs db"
  ok "database restored to $TARGET"
  echo "Starting everything…"
  $COMPOSE up -d >/dev/null
  # The database now has a new history: a full backup right away keeps later restores possible.
  echo "Making a fresh full backup…"
  sh scripts/backup.sh >/dev/null && ok "backup made" || warn "backup failed: run  sh scripts/backup.sh  now"
  ok "done"
  exit 0
fi

SRC=${1:-}
[ -n "$SRC" ] && [ -d "$SRC" ] || die "usage: sh scripts/restore.sh backups/<date-time>"
SRC_ABS=$(cd "$SRC" && pwd)
for f in db.dump storage.tar.gz env.backup SHA256SUMS; do [ -f "$SRC/$f" ] || die "$SRC/$f is missing"; done
(cd "$SRC" && sha256sum -c --quiet SHA256SUMS) || die "checksums don't match: this backup is damaged"
ok "backup checked"

# Encrypted settings (keys, SMTP, functions secrets) need the JWT_SECRET they were made with.
if [ "$(sed -n 's/^JWT_SECRET=//p' "$SRC/env.backup" | tail -n 1)" != "$(envval JWT_SECRET)" ]; then
  warn "this backup was made with a different JWT_SECRET. Saved keys and passwords won't open unless you"
  warn "first copy its settings back:  cp $SRC/env.backup .env   (then run this again)"
fi

printf '\nThis REPLACES the database and all stored files with the backup from %s.\n' "$(basename "$SRC")"
printf 'Type "restore" to continue: '
read -r answer
[ "$answer" = "restore" ] || die "Cancelled."

# Safety copy of what's there now (skipped if the stack isn't running).
if [ -n "$($COMPOSE ps -q db 2>/dev/null)" ]; then
  echo "Making a safety backup of the current state first…"
  KEEP_LOCAL=1000 sh scripts/backup.sh >/dev/null && ok "safety backup made" || warn "safety backup failed (continuing)"
fi

echo "Stopping the services…"
$COMPOSE stop >/dev/null 2>&1 || true
$COMPOSE up -d db >/dev/null
wait_db || die "the database didn't start"

echo "Restoring the database…"
$COMPOSE exec -T db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"$DB_NAME\" WITH (FORCE)"
$COMPOSE exec -T db pg_restore -U postgres -d postgres --create --exit-on-error < "$SRC/db.dump"
# The project environments' databases (backups made before projects existed have none).
for f in "$SRC"/db-hse_p_*.dump; do
  [ -f "$f" ] || continue
  pdb=$(basename "$f" .dump | sed 's/^db-//')
  $COMPOSE exec -T db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS \"$pdb\" WITH (FORCE)"
  $COMPOSE exec -T db pg_restore -U postgres -d postgres --create --exit-on-error < "$f"
  ok "project database $pdb restored"
done

echo "Restoring the files…"
$COMPOSE up --no-start seaweedfs >/dev/null 2>&1 || true
VOL=$(volume_of seaweedfs /data)
[ -n "$VOL" ] || die "can't find the storage volume"
docker run --rm --network none -v "$VOL":/data -v "$SRC_ABS":/backup:ro --entrypoint sh be_db:17 \
  -c 'find /data -mindepth 1 -delete && tar -xzf /backup/storage.tar.gz -C /data'
ok "files restored"

echo "Starting everything…"
$COMPOSE up -d >/dev/null
ok "done. Check: sh scripts/status.sh"
