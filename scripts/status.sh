#!/bin/sh
# HSE - BEnd — quick health report.  sh scripts/status.sh
set -u
cd "$(dirname "$0")/.." || exit 1
. ./scripts/lib.sh
bad=0

echo "Services"
$COMPOSE ps --format '{{.Service}}|{{.Status}}' 2>/dev/null | sort | while IFS='|' read -r svc st; do
  case "$st" in
    *unhealthy* | *Restarting* | *Exited*) fail "$svc — $st" ;;
    *) ok "$svc — $st" ;;
  esac
done
$COMPOSE ps --format '{{.Status}}' 2>/dev/null | grep -Eq 'unhealthy|Restarting' && bad=1

dom=$(envval API_DOMAIN)
if [ "$(envval HSE_ENV)" = "production" ] && [ -n "$dom" ]; then
  echo "Public address"
  code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "https://$dom/health" || true)
  [ "$code" = "200" ] && ok "https://$dom answers" || { fail "https://$dom/health → $code"; bad=1; }
  end=$(echo | openssl s_client -connect "$dom:443" -servername "$dom" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
  [ -n "$end" ] && ok "certificate valid until $end (renews by itself)"
fi

echo "Backups"
if [ -f backups/.last-success ]; then
  age=$(( ($(date -u +%s) - $(cat backups/.last-success)) / 3600 ))
  [ "$age" -le 26 ] && ok "last backup ${age} h ago" || { warn "last backup ${age} h ago"; }
else
  warn "no backup yet"
fi
echo "Disk"
df -Ph . | awk 'NR==2 {print "  " $4 " free of " $2}'
exit "$bad"
