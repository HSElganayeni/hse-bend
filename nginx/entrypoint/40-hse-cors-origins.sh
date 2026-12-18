#!/bin/sh
# HSE - BEnd — builds the CORS allow-list for the gateway from CORS_ALLOWED_ORIGINS.
# Runs at container start (baked into the image). Writes /tmp/hse/cors.conf,
# which nginx.conf includes. Only exact origins are allowed: no "*", no wildcards.
set -euf   # -f: no filename expansion (a "*" in the list must stay a literal)

OUT_DIR=/tmp/hse
OUT="$OUT_DIR/cors.conf"
mkdir -p "$OUT_DIR"
TMP="$OUT.tmp"

log() { echo "HSE CORS: $*" >&2; }

{
  echo '# Generated at start from CORS_ALLOWED_ORIGINS — do not edit.'
  echo 'map $http_origin $hse_cors_origin {'
  echo '  default "";'
} > "$TMP"

count=0
OLD_IFS=$IFS
IFS=','
for raw in ${CORS_ALLOWED_ORIGINS:-}; do
  IFS=$OLD_IFS
  o=$(printf '%s' "$raw" | tr -d ' \t\r\n' | tr 'A-Z' 'a-z')
  o=${o%/}
  [ -z "$o" ] && continue
  # scheme://host[:port] only — letters, digits, dots, dashes. Nothing else can reach the config.
  if printf '%s' "$o" | grep -Eq '^https?://[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$'; then
    echo "  \"$o\" \"$o\";" >> "$TMP"
    count=$((count + 1))
    log "allowed origin $o"
    case "$o" in
      http://localhost*|http://127.0.0.1*) ;;
      http://*) [ "${HSE_ENV:-development}" = "production" ] && log "WARNING: $o is not HTTPS (production)" ;;
    esac
  else
    log "SKIPPED invalid origin '$raw' (use e.g. https://shop.example.com or http://localhost:3000)"
  fi
  IFS=','
done
IFS=$OLD_IFS

echo '}' >> "$TMP"
mv "$TMP" "$OUT"
[ "$count" -eq 0 ] && log "no origins allowed — browser apps on other sites will be blocked (mobile apps are not affected)"
exit 0
