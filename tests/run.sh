#!/bin/sh
# HSE - BEnd — run all tests against this stack (dev/test instances only).
#   sh tests/run.sh                 all suites
#   sh tests/run.sh auth storage    only some (auth, data, storage, functions, automations, realtime, ...)
# Test data uses the "hse-test" prefix and is removed at the end.
cd "$(dirname "$0")/.." || exit 1

if grep -q '^HSE_ENV=production' .env 2>/dev/null; then
  echo "Refusing to run tests on a production stack (HSE_ENV=production)."
  exit 2
fi

START=$(date -u +%Y-%m-%dT%H:%M:%SZ)

docker compose --profile tests run --rm --build tests "$@"
RC=$?

# Gateway log checks: done here, after all tests, from the complete log
# (a websocket is only logged when it closes, so checking during the run was racy).
sleep 2
mkdir -p tests/.out
docker compose logs --no-color --no-log-prefix --since "$START" gateway > tests/.out/gateway.log 2>&1
LOG=tests/.out/gateway.log
ANON_TAIL=$(grep '^ANON_KEY=' .env 2>/dev/null | cut -d= -f2- | tr -d '"' | tail -c 21)

suite() { [ $# -eq 0 ] && return 0; for s in "$@"; do [ "$s" = "$SUITE" ] && return 0; done; return 1; }
PASS=0; FAIL=0
check() { # check <description> <command...>
  d=$1; shift
  if "$@"; then echo "  ✓ $d"; PASS=$((PASS + 1)); else echo "  ✗ $d"; FAIL=$((FAIL + 1)); fi
}

echo
echo "Logs"
check "no query strings or API keys in the log" sh -c "! grep -q 'apikey=' '$LOG'"
if [ -n "$ANON_TAIL" ]; then check "the API key itself never appears" sh -c "! grep -qF '$ANON_TAIL' '$LOG'"; fi
SUITE=auth
if suite "$@"; then
  check "requests are logged" grep -q '/auth/v1/verify' "$LOG"
  check "secret tokens are not" sh -c "! grep -q 'HSETESTSECRET' '$LOG'"
fi
SUITE=realtime
if suite "$@"; then
  check "websocket connections are logged" grep -q '/realtime/v1/websocket' "$LOG"
fi
docker compose logs --no-color --since "$START" auth storage functions dashboard > tests/.out/services.log 2>&1
check "health checks are not logged (less noise)" sh -c "! grep -qE '\"url\":\"/health(z)?\"' tests/.out/services.log"
echo
echo "Shared code"
SAME=1
for f in auth storage realtime scheduler messaging rest dashboard/server; do
  for x in envkeys projects; do cmp -s "shared/$x.ts" "$f/src/$x.ts" || SAME=0; done
done
cmp -s shared/envkeys.ts functions/src/envkeys.ts || SAME=0
for f in storage realtime functions; do cmp -s shared/tokens.ts "$f/src/tokens.ts" || SAME=0; done
check "every service has the same copy of shared/ (sh scripts/sync-shared.sh)" test "$SAME" = 1
echo
echo "Point-in-time backup"
check "pgBackRest is in the database image" sh -c "docker compose exec -T db pgbackrest version >/dev/null 2>&1"
check "its encryption key is set (PITR_KEY)" sh -c "docker compose exec -T db sh -c 'test -n \"\$PGBACKREST_REPO1_CIPHER_PASS\"'"
check "the backup folder belongs to the database" sh -c "docker compose exec -T db sh -c 'test \"\$(stat -c %U /var/lib/pgbackrest)\" = postgres'"

echo
echo "HTTPS proxy (deploy/Caddyfile, docs/INSTALL.md)"
caddy_adapt() { # PROXY_MODE file → the config Caddy would run, in that file
  docker run --rm -v "$PWD/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" -e API_DOMAIN=api.example.com -e ACME_EMAIL=a@example.com \
    -e PROXY_MODE="$1" caddy:2.11-alpine caddy adapt --config /etc/caddy/Caddyfile > "$2" 2>/dev/null
}
CT=$(mktemp -d)
caddy_adapt '' "$CT/auto"; caddy_adapt cloudfalre "$CT/typo"; caddy_adapt cloudflare-only "$CT/lock"
check "valid with PROXY_MODE unset, misspelled, or cloudflare-only" sh -c "grep -q '\"routes\"' '$CT/auto' && grep -q '\"routes\"' '$CT/typo' && grep -q '\"routes\"' '$CT/lock'"
check "CF-Connecting-IP believed only from Cloudflare's addresses" sh -c "grep -q 'client_ip_headers\":\[\"CF-Connecting-IP' '$CT/auto' && grep -q '173.245.48.0/20' '$CT/auto'"
check "the lock applies only to the exact value cloudflare-only" grep -qF "{env.PROXY_MODE} == 'cloudflare-only'" "$CT/auto"
check "the visitor address sent on is Caddy's own reading" grep -q 'client_ip}' "$CT/auto"
caddy_dash() { # DASHBOARD_DOMAIN file → the config Caddy would run with it (as docker-compose.prod.yml passes it)
  docker run --rm -v "$PWD/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" -e API_DOMAIN=api.example.com -e ACME_EMAIL=a@example.com \
    -e DASHBOARD_DOMAIN="$1" -e DASHBOARD_SITE="${1:-dashboard-off.localhost}" -e DASHBOARD_ALLOWED_IPS="${2:-0.0.0.0/0 ::/0}" \
    caddy:2.11-alpine caddy adapt --config /etc/caddy/Caddyfile > "$3" 2>/dev/null
}
caddy_dash '' '' "$CT/doff"; caddy_dash dashboard.example.com '' "$CT/don"; caddy_dash dashboard.example.com '203.0.113.7 198.51.100.0/24' "$CT/dips"
check "valid with the dashboard address off, on, and with an IP list" sh -c "grep -q '\"routes\"' '$CT/doff' && grep -q '\"routes\"' '$CT/don' && grep -q '\"routes\"' '$CT/dips'"
check "off: only a placeholder site, which refuses every request" sh -c "grep -q 'dashboard-off.localhost' '$CT/doff' && ! grep -q 'dashboard.example.com' '$CT/doff' && grep -qF \"{env.DASHBOARD_DOMAIN} == ''\" '$CT/doff'"
check "on: the dashboard gets its own site, sent to the dashboard" sh -c "grep -q 'dashboard.example.com' '$CT/don' && grep -q 'dashboard:3000' '$CT/don'"
check "IP list: other addresses are refused" sh -c "grep -q '203.0.113.7' '$CT/dips' && grep -q '198.51.100.0/24' '$CT/dips'"
PROD=$(API_DOMAIN=api.example.com ACME_EMAIL=a@example.com DASHBOARD_DOMAIN=dashboard.example.com docker compose -f docker-compose.yml -f docker-compose.prod.yml config 2>/dev/null)
check "production: the dashboard trusts addresses only from Caddy's network" sh -c "printf '%s' \"\$1\" | grep -q 'DASHBOARD_TRUSTED_PROXY: 172.31.250.0/24'" _ "$PROD"
check "without production: the dashboard trusts no forwarded address" sh -c "! docker compose exec -T dashboard env | grep -q DASHBOARD_TRUSTED_PROXY"
check "the dashboard shows the product logo and uses it as the tab icon" sh -c "docker compose exec -T dashboard sh -c 'grep -q \"<svg\" public/logo.svg && grep -q \"rel=.icon. type=.image/svg+xml. href=./logo.svg\" public/index.html'"
check "the sign-in screen shows the product logo and name" sh -c "docker compose exec -T dashboard sh -c 'grep -lq logo-img public/assets/*.js && grep -lq product-name public/assets/*.js'"
rm -rf "$CT"
if [ "$FAIL" -gt 0 ]; then echo "✗ $PASS passed, $FAIL failed"; RC=1; else echo "✓ $PASS passed"; fi

echo
sh scripts/check-network.sh || RC=1
exit $RC
