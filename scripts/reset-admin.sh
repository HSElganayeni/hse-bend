#!/bin/sh
# HSE - BEnd — forgot the dashboard password: removes the dashboard admin accounts and open invite links (only those: your
# data, users and settings stay) and prints a new setup code to create an admin again.
#   sh scripts/reset-admin.sh
set -eu
cd "$(dirname "$0")/.."
. ./scripts/lib.sh
printf 'Remove all dashboard admin accounts and create a new one? Type "reset": '
read -r answer
[ "$answer" = "reset" ] || die "Cancelled."
$COMPOSE exec -T db psql -U postgres -d "$DB_NAME" -v ON_ERROR_STOP=1 -q \
  -c "DELETE FROM hse_dashboard.sessions; DELETE FROM hse_dashboard.admin_links; DELETE FROM hse_dashboard.admins;"
$COMPOSE restart dashboard >/dev/null
sleep 5
echo "Open the dashboard and use this setup code:"
$COMPOSE logs dashboard 2>/dev/null | grep "SETUP CODE" | tail -n 1
