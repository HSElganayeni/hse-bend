#!/bin/sh
# HSE - BEnd — when the gateway sits behind the HTTPS proxy (Caddy, production), trust the client
# address it passes on, but ONLY from that proxy's network. Without it every visitor would share the
# proxy's address (one rate limit for everybody). Writes /tmp/hse/realip.conf (empty = trust nobody).
set -euf

OUT_DIR=/tmp/hse
mkdir -p "$OUT_DIR"
OUT="$OUT_DIR/realip.conf"
cidr=$(printf '%s' "${TRUSTED_PROXY_CIDR:-}" | tr -d ' \t\r\n')

# No HTTPS proxy in front (no Caddy): requests from this server itself (e.g. cloudflared, a
# Cloudflare Tunnel, docs/INSTALL.md) come from the Docker network's gateway, because the port is only
# published on 127.0.0.1. Only from there is the visitor's address taken from CF-Connecting-IP;
# without that header, or from anywhere else, the address is the connection's own.
if [ -z "$cidr" ]; then
  gw=$(ip route 2>/dev/null | awk '/^default/ {print $3; exit}')
  if printf '%s' "$gw" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$'; then
    cat > "$OUT" <<CONF
# Generated at start (no HTTPS proxy: Cloudflare Tunnel support) — do not edit.
set_real_ip_from $gw;
real_ip_header   CF-Connecting-IP;
real_ip_recursive off;
CONF
    echo "HSE REAL-IP: no HTTPS proxy; CF-Connecting-IP is believed only from this server ($gw)" >&2
    exit 0
  fi
  echo "HSE REAL-IP: network gateway unknown; not trusting any header" >&2
fi

if [ -z "$cidr" ]; then
  echo '# No trusted proxy (TRUSTED_PROXY_CIDR empty): client addresses are taken as they arrive.' > "$OUT"
  exit 0
fi
# IPv4 CIDR only, e.g. 172.31.250.0/24 — never "0.0.0.0/0" (that would let anyone fake their address).
if ! printf '%s' "$cidr" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}/(8|9|[12][0-9]|3[0-2])$' || [ "${cidr%/*}" = "0.0.0.0" ]; then
  echo "HSE REAL-IP: ignoring invalid TRUSTED_PROXY_CIDR '$cidr'" >&2
  echo '# invalid TRUSTED_PROXY_CIDR ignored' > "$OUT"
  exit 0
fi
cat > "$OUT" <<CONF
# Generated at start from TRUSTED_PROXY_CIDR — do not edit.
set_real_ip_from $cidr;
real_ip_header   X-Forwarded-For;
real_ip_recursive off;
CONF
echo "HSE REAL-IP: trusting client addresses from $cidr" >&2
