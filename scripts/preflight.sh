#!/bin/sh
# HSE - BEnd — production checks before deploying on the VPS. Changes nothing.
#   sh scripts/preflight.sh
# ✗ = must fix (deploy stops) · ! = should fix · ✓ = fine
set -u
cd "$(dirname "$0")/.." || exit 1
. ./scripts/lib.sh
bad=0
no() { fail "$*"; bad=1; }

echo "Server"
[ "$(id -u)" -ne 0 ] && ok "not running as root" || warn "running as root: better use a normal user in the docker group"
command -v docker >/dev/null 2>&1 && ok "Docker $(docker version -f '{{.Server.Version}}' 2>/dev/null)" || no "Docker is not installed"
docker compose version >/dev/null 2>&1 && ok "Docker Compose" || no "Docker Compose plugin is missing"
free_gb=$(df -Pk . | awk 'NR==2 {print int($4/1048576)}')
[ "${free_gb:-0}" -ge 5 ] && ok "disk: ${free_gb} GB free" || warn "disk: only ${free_gb} GB free"
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ok "firewall (ufw) is on"
elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state 2>/dev/null | grep -q running; then
  ok "firewall (firewalld) is on"
else
  warn "firewall: none found on this server. Allow only 22, 80, 443 here or in your provider's firewall (docs/INSTALL.md)"
fi

echo "Settings (.env)"
if [ ! -f .env ]; then
  no ".env is missing: run bash scripts/generate-secrets.sh"
else
  perm=$(stat -c %a .env 2>/dev/null || stat -f %Lp .env)
  [ "$perm" = "600" ] && ok ".env is private (600)" || no ".env can be read by others: chmod 600 .env"
  [ "$(envval HSE_ENV)" = "production" ] && ok "HSE_ENV=production" || no "HSE_ENV must be production"
  dom=$(envval API_DOMAIN)
  if printf '%s' "$dom" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'; then
    ok "API_DOMAIN=$dom"
  else
    no "API_DOMAIN is missing or not a domain name (e.g. api.example.com)"
  fi
  [ "$(envval API_EXTERNAL_URL)" = "https://$dom" ] && ok "API_EXTERNAL_URL=https://$dom" || no "API_EXTERNAL_URL must be https://$dom"
  case "$(envval SITE_URL)" in https://*) ok "SITE_URL is https" ;; *) no "SITE_URL must start with https:// (your website / app link)" ;; esac
  printf '%s' "$(envval ACME_EMAIL)" | grep -q '@' && ok "ACME_EMAIL set" || no "ACME_EMAIL missing (Let's Encrypt notices)"
  ddom=$(envval DASHBOARD_DOMAIN)
  if [ -z "$ddom" ]; then
    ok "dashboard: SSH tunnel only (no DASHBOARD_DOMAIN)"
  elif ! printf '%s' "$ddom" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' || [ "$ddom" = "$dom" ]; then
    no "DASHBOARD_DOMAIN must be its own domain name (e.g. dashboard.example.com), not the API's"
  else
    ok "DASHBOARD_DOMAIN=$ddom (the dashboard is on the internet: turn on 2-step sign-in for every admin)"
    ips=$(envval DASHBOARD_ALLOWED_IPS)
    if [ -z "$ips" ]; then
      warn "DASHBOARD_ALLOWED_IPS empty: anyone can reach the dashboard's sign-in page (set your own addresses if they're fixed)"
    elif printf '%s' "$ips" | grep -q ','; then
      no "DASHBOARD_ALLOWED_IPS: separate the addresses with spaces, not commas"
    else
      ok "DASHBOARD_ALLOWED_IPS: only $ips"
    fi
  fi
  case "$(envval PROXY_MODE)" in
    cloudflare-only) warn "PROXY_MODE=cloudflare-only: the API answers ONLY through Cloudflare's proxy (orange cloud); with the grey cloud it stops answering" ;;
    *) ok "works with or without Cloudflare's proxy (orange or grey cloud)" ;;
  esac
  cors=$(envval CORS_ALLOWED_ORIGINS)
  if [ -z "$cors" ]; then
    warn "CORS_ALLOWED_ORIGINS empty: browsers can't call the API (fine for mobile-only)"
  elif printf '%s' "$cors" | tr ',' '\n' | grep -v '^ *https://' | grep -q .; then
    no "CORS_ALLOWED_ORIGINS: use https:// web addresses only (no localhost / http)"
  else
    ok "CORS_ALLOWED_ORIGINS: $cors"
  fi
  weak=""
  for k in POSTGRES_PASSWORD AUTHENTICATOR_PASSWORD AUTH_DB_PASSWORD STORAGE_DB_PASSWORD SCHEDULER_DB_PASSWORD \
    REALTIME_DB_PASSWORD MESSAGING_DB_PASSWORD MESSAGING_SECRETS_KEY INTERNAL_EMAIL_KEY AI_DB_PASSWORD PITR_KEY JWT_SECRET S3_SECRET_KEY VALKEY_PASSWORD; do
    v=$(envval "$k")
    [ "${#v}" -ge 32 ] || weak="$weak $k"
  done
  [ -z "$weak" ] && ok "secrets are long and random" || no "missing or short:$weak (run sh scripts/update-env.sh)"
fi

echo "Configuration"
if $COMPOSE config -q >/dev/null 2>&1; then ok "docker compose files are valid"; else no "docker compose config has errors: $COMPOSE config"; fi

echo "Network"
dom=$(envval API_DOMAIN)
if [ -n "$dom" ]; then
  addrs=$(getent ahosts "$dom" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')
  if [ -z "$addrs" ]; then
    no "$dom does not resolve yet: add the DNS A (and AAAA) record"
  else
    # This server's own addresses, read locally (no outside service is asked).
    mine=$(ip -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | tr '\n' ' ')
    match=""
    for a in $addrs; do printf ' %s ' "$mine" | grep -q " $a " && match=1; done
    if [ -n "$mine" ] && [ -z "$match" ]; then
      warn "$dom points to $addrs, which is not one of this server's addresses ($mine). Fine if Cloudflare's proxy (orange cloud) is on or your host uses NAT; otherwise check the DNS record"
    else
      ok "$dom → $addrs"
    fi
  fi
fi
ddom=$(envval DASHBOARD_DOMAIN)
if [ -n "$ddom" ]; then
  daddrs=$(getent ahosts "$ddom" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')
  [ -n "$daddrs" ] && ok "$ddom → $daddrs" || no "$ddom does not resolve yet: add its DNS A (and AAAA) record, like the API's"
fi
for p in 80 443; do
  if command -v ss >/dev/null 2>&1 && ss -ltnH "sport = :$p" 2>/dev/null | grep -q .; then
    if docker ps --format '{{.Ports}}' 2>/dev/null | grep -q "0.0.0.0:$p->"; then ok "port $p used by the stack"; else no "port $p is taken by another program"; fi
  else
    ok "port $p is free"
  fi
done

echo "Backups"
[ -f backup.env ] && ok "off-site backups set up (backup.env)" || warn "no off-site backups yet: copy backup.env.example to backup.env"
if [ -f backups/.last-success ]; then
  age=$(( ($(date -u +%s) - $(cat backups/.last-success)) / 3600 ))
  [ "$age" -le 26 ] && ok "last backup ${age} h ago" || warn "last backup ${age} h ago (is the daily cron job set?)"
else
  warn "no backup made yet"
fi

echo
[ "$bad" -eq 0 ] && echo "Ready." || echo "Fix the ✗ items first."
exit "$bad"
