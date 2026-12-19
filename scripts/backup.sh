#!/bin/sh
# HSE - BEnd — backups. Safe to run while the stack is running.
#   sh scripts/backup.sh                 daily: database + stored files + .env (checked with checksums),
#                                        a point-in-time backup of the database, then (if set up) an
#                                        encrypted copy off the server with restic.
#   sh scripts/backup.sh --pitr-offsite  every 15 minutes: copies the newest database changes off the
#                                        server, so a lost server loses at most ~15 minutes of data.
# Cron lines: docs/INSTALL.md. Off-site: copy backup.env.example to backup.env and fill it in.
# Every run is recorded in the database; the dashboard's alerts read it.
set -eu
cd "$(dirname "$0")/.."
. ./scripts/lib.sh

MODE=${1:-daily}
KEEP_LOCAL=${KEEP_LOCAL:-7}
ROOT=${BACKUP_DIR:-./backups}
umask 077
mkdir -p "$ROOT"
ROOT_ABS=$(cd "$ROOT" && pwd)

# Records a run for the dashboard (alerts). Never makes the backup fail.
record() { # kind ok offsite message
  $COMPOSE exec -T db psql -U postgres -d "$DB_NAME" -q -v ON_ERROR_STOP=1 \
    -v kind="$1" -v ok="$2" -v off="$3" -v msg="$4" >/dev/null 2>&1 <<'SQL' || true
INSERT INTO hse_platform.backup_runs (kind, ok, offsite, message) VALUES (:'kind', :'ok', :'off', left(:'msg', 2000));
DELETE FROM hse_platform.backup_runs WHERE finished_at < now() - interval '90 days';
SQL
}

restic_image() {
  img=$(sed -n 's/^RESTIC_IMAGE=//p' backup.env | tail -n 1)
  echo "${img:-restic/restic:0.18.1@sha256:39d9072fb5651c80d75c7a811612eb60b4c06b32ffe87c2e9f3c7222e1797e76}"
}
pitr_on() { $COMPOSE exec -T db test -f /var/lib/pgbackrest/.hse-on 2>/dev/null; }

# ------------------------------------------------------------------ every 15 minutes
if [ "$MODE" = "--pitr-offsite" ]; then
  [ -f backup.env ] || exit 0                 # no off-site storage set up
  pitr_on || exit 0                           # no point-in-time backup yet (first daily run turns it on)
  VOL=$(volume_of db /var/lib/pgbackrest)
  [ -n "$VOL" ] || exit 0
  if docker run --rm --env-file backup.env -v "$VOL":/pitr:ro -v "${BE_PREFIX}restic_cache":/root/.cache/restic \
    "$(restic_image)" backup --tag hse-pitr --host hse-stack /pitr >/dev/null 2>"$ROOT/.pitr-offsite.err"; then
    record pitr_offsite true true ""
  else
    record pitr_offsite false false "$(tail -n 3 "$ROOT/.pitr-offsite.err")"
    exit 1
  fi
  exit 0
fi
[ "$MODE" = "daily" ] || die "usage: sh scripts/backup.sh [--pitr-offsite]"

# ------------------------------------------------------------------ daily
STAMP=$(date -u +%Y%m%d-%H%M%S)
DIR="$ROOT/$STAMP"
mkdir -p "$DIR"
DIR_ABS=$(cd "$DIR" && pwd)
STEP="start"
echo "HSE backup $STAMP → $DIR"

cleanup_partial() {
  status=$?
  $COMPOSE unpause seaweedfs >/dev/null 2>&1 || true
  if [ "$status" -ne 0 ]; then
    rm -rf "$DIR"
    record daily false false "failed at: $STEP"
    echo "BACKUP FAILED ($STAMP) at: $STEP — nothing kept from this run" >&2
  fi
}
trap cleanup_partial EXIT

# 0. When the HTTPS certificate expires (production), for the dashboard's alerts.
dom=$(envval API_DOMAIN)
if [ "$(envval HSE_ENV)" = "production" ] && [ -n "$dom" ] && command -v openssl >/dev/null 2>&1; then
  end=$(echo | openssl s_client -connect "$dom:443" -servername "$dom" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2 || true)
  ts=$(date -u -d "$end" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)
  if [ -n "$ts" ]; then
    $COMPOSE exec -T db psql -U postgres -d "$DB_NAME" -q -v dom="$dom" -v ts="$ts" >/dev/null 2>&1 <<'SQL' || true
INSERT INTO hse_platform.checks (name, value) VALUES ('tls_cert', jsonb_build_object('domain', :'dom', 'expires_at', :'ts'))
ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, checked_at = now();
SQL
  fi
fi

# 1. Database: one consistent snapshot (custom format, compressed).
STEP="database dump"
$COMPOSE exec -T db pg_dump -U postgres -d "$DB_NAME" -Fc -Z 6 > "$DIR/db.dump"
[ -s "$DIR/db.dump" ] || die "database dump is empty"
ok "database ($(du -h "$DIR/db.dump" | cut -f1))"
# Each project environment has its own database (docs/TECHNICAL.md): one dump each.
STEP="project databases"
for pdb in $($COMPOSE exec -T db psql -U postgres -d postgres -Atq -c "SELECT datname FROM pg_database WHERE datname LIKE 'hse\_p\_%' ORDER BY 1"); do
  $COMPOSE exec -T db pg_dump -U postgres -d "$pdb" -Fc -Z 6 > "$DIR/db-$pdb.dump"
  [ -s "$DIR/db-$pdb.dump" ] || die "the dump of $pdb is empty"
  ok "project database $pdb ($(du -h "$DIR/db-$pdb.dump" | cut -f1))"
done

# 2. Stored files (SeaweedFS). Paused for the copy so files and database match (usually seconds).
STEP="stored files"
VOL=$(volume_of seaweedfs /data)
[ -n "$VOL" ] || die "the file store (seaweedfs) is not running"
$COMPOSE pause seaweedfs >/dev/null
docker run --rm --network none -v "$VOL":/data:ro -v "$DIR_ABS":/backup --entrypoint tar be_db:17 \
  -czf /backup/storage.tar.gz -C /data .
$COMPOSE unpause seaweedfs >/dev/null
ok "files ($(du -h "$DIR/storage.tar.gz" | cut -f1))"

# 3. Settings and secrets (needed to read encrypted settings after a restore).
STEP="settings"
cp .env "$DIR/env.backup"
git rev-parse HEAD > "$DIR/version.txt" 2>/dev/null || true
(cd "$DIR" && sha256sum db*.dump storage.tar.gz env.backup > SHA256SUMS)
ok "settings + checksums"

# 4. Point-in-time backup of the database (pgBackRest, encrypted with PITR_KEY). The first run turns
#    it on; from then on every change is kept, so the database can go back to any minute of 7 days.
STEP="point-in-time backup"
PITR_VOL=""
if $COMPOSE exec -T -u postgres db hse-pitr backup > "$ROOT/.pitr.log" 2>&1; then
  set -- $($COMPOSE exec -T -u postgres db hse-pitr summary 2>/dev/null || echo 0)
  if [ "${1:-0}" -gt 0 ]; then
    oldest=$(date -u -d "@$2" '+%Y-%m-%d %H:%M UTC' 2>/dev/null || date -u -r "$2" '+%Y-%m-%d %H:%M UTC' 2>/dev/null || echo "?")
    ok "point-in-time backup (can go back to $oldest)"
    record pitr true false "restore points from $oldest"
  else
    ok "point-in-time backup"
    record pitr true false ""
  fi
  PITR_VOL=$(volume_of db /var/lib/pgbackrest)
else
  warn "point-in-time backup failed (the daily backup is still fine): $(tail -n 2 "$ROOT/.pitr.log" | tr '\n' ' ')"
  record pitr false false "$(tail -n 5 "$ROOT/.pitr.log")"
fi

# 5. Off-site copy (encrypted by restic) when backup.env exists.
OFFSITE=false
if [ -f backup.env ]; then
  STEP="off-site copy"
  restic() {
    docker run --rm --env-file backup.env -v "$ROOT_ABS":/backups:ro ${PITR_VOL:+-v "$PITR_VOL":/pitr:ro} \
      -v "${BE_PREFIX}restic_cache":/root/.cache/restic "$(restic_image)" "$@"
  }
  restic snapshots >/dev/null 2>&1 || restic init >/dev/null
  restic backup --tag hse --host hse-stack "/backups/$STAMP" >/dev/null
  restic forget --tag hse --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune >/dev/null
  if [ -n "$PITR_VOL" ]; then
    restic backup --tag hse-pitr --host hse-stack /pitr >/dev/null
    restic forget --tag hse-pitr --keep-last 4 --keep-daily 8 --prune >/dev/null
  fi
  OFFSITE=true
  ok "copied off the server (restic)"
else
  warn "no off-site copy: create backup.env (see backup.env.example). A backup on the same server is lost with the server."
fi

# 6. Keep the newest KEEP_LOCAL local backups.
STEP="cleanup"
# shellcheck disable=SC2012
ls -1d "$ROOT"/[0-9]*-[0-9]* 2>/dev/null | sort -r | tail -n +"$((KEEP_LOCAL + 1))" | while read -r old; do rm -rf "$old"; done
date -u +%s > "$ROOT/.last-success"
record daily true "$OFFSITE" "$(du -sh "$DIR" | cut -f1)"
echo "backup ok $STAMP ($(du -sh "$DIR" | cut -f1))"
