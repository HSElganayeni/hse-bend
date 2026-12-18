#!/bin/sh
# HSE - BEnd — network isolation check.
# Proves each container can reach only what it needs. Run from the stack folder while
# the stack is up:   sh scripts/check-network.sh
#
# How it works: inside a container, Docker only resolves the names of containers that
# share a network with it, and internal networks have no internet DNS. So "bad address"
# means blocked; anything else (even "connection refused") means reachable.

INTERNET=http://example.com/
pass=0
failed=0

check() { # from  target-url  expected(open|blocked)  label
  from=$1; target=$2; expect=$3; label=$4
  out=$(docker compose exec -T "$from" sh -c "wget -q -T 4 -O /dev/null '$target' 2>&1; echo \"rc=\$?\"" 2>&1)
  if printf '%s' "$out" | grep -qiE 'is not running|no such service|service .* not found|executable file not found'; then
    printf '  ?  %-10s → %-26s skipped (container not running)\n' "$from" "$label"
    return
  fi
  if printf '%s' "$out" | grep -qiE 'bad address|could not resolve|name does not resolve|unknown host|temporary failure in name resolution'; then
    got=blocked
  else
    got=open
  fi
  if [ "$got" = "$expect" ]; then
    pass=$((pass + 1))
    printf '  ✓  %-10s → %-26s %s\n' "$from" "$label" "$got"
  else
    failed=$((failed + 1))
    printf '  ✗  %-10s → %-26s %s (expected %s)\n' "$from" "$label" "$got" "$expect"
  fi
}

echo "Network isolation check ($(basename "$(pwd)"))"
echo "storage:"
check storage   http://seaweedfs:8333/     open    "file store (seaweedfs)"
check storage   http://db:5432/            open    "database"
check storage   http://valkey:6379/        blocked "cache (valkey)"
check storage   "$INTERNET"                blocked "internet"
echo "auth:"
check auth      http://db:5432/            open    "database"
check auth      http://valkey:6379/        open    "cache (valkey)"
check auth      http://seaweedfs:8333/     blocked "file store (seaweedfs)"
check auth      "$INTERNET"                open    "internet (email, Google/Apple)"
echo "dashboard:"
check dashboard http://auth:9999/health    open    "auth"
check dashboard http://db:5432/            open    "database"
check dashboard http://seaweedfs:8888/     blocked "file store (seaweedfs)"
check dashboard http://valkey:6379/        blocked "cache (valkey)"
echo "gateway:"
check gateway   http://auth:9999/health    open    "auth"
check gateway   http://db:5432/            blocked "database"
check gateway   http://seaweedfs:8333/     blocked "file store (seaweedfs)"
check gateway   http://valkey:6379/        blocked "cache (valkey)"
echo "functions:"
check functions http://gateway:8080/health open    "gateway (its only way in)"
check functions "$INTERNET"                open    "internet (payment/email APIs)"
check functions http://auth:9999/health    blocked "auth (direct)"
check functions http://db:5432/            blocked "database"
check functions http://seaweedfs:8333/     blocked "file store (seaweedfs)"
check functions http://valkey:6379/        blocked "cache (valkey)"
check functions http://dashboard:3000/     blocked "dashboard"
check gateway   http://functions:9000/health open  "functions"
check dashboard http://functions:9000/health blocked "functions (direct)"
echo "scheduler:"
check scheduler http://db:5432/            open    "database"
check scheduler http://gateway:8080/health open    "gateway (to call functions)"
check scheduler "$INTERNET"                open    "internet (webhooks / URL jobs)"
check scheduler http://seaweedfs:8333/     blocked "file store (seaweedfs)"
check scheduler http://valkey:6379/        blocked "cache (valkey)"
check scheduler http://functions:9000/health blocked "functions (direct)"
echo "realtime:"
check realtime  http://db:5432/            open    "database"
check realtime  "$INTERNET"                blocked "internet"
check realtime  http://auth:9999/health    blocked "auth"
check realtime  http://seaweedfs:8333/     blocked "file store (seaweedfs)"
check realtime  http://valkey:6379/        blocked "cache (valkey)"
check realtime  http://functions:9000/health blocked "functions"
check gateway   http://realtime:4000/health open   "realtime"
check dashboard http://realtime:4000/health open   "realtime (health)"
check functions http://realtime:4000/health blocked "realtime (direct)"
check scheduler http://realtime:4000/health blocked "realtime (direct)"
echo "messaging:"
check messaging http://db:5432/            open    "database"
check messaging "$INTERNET"                open    "internet (Apple / Google / Meta)"
check messaging http://auth:9999/health    open    "auth (emails)"
check messaging http://gateway:8080/health open    "gateway"
check messaging http://seaweedfs:8333/     blocked "file store (seaweedfs)"
check messaging http://valkey:6379/        blocked "cache (valkey)"
check messaging http://functions:9000/health blocked "functions (direct)"
check messaging http://realtime:4000/health blocked "realtime"
check messaging http://rest:3000/          blocked "rest (direct)"
check gateway   http://messaging:4100/health open  "messaging"
check functions http://messaging:4100/health blocked "messaging (direct)"
check scheduler http://messaging:4100/health blocked "messaging (direct)"
check realtime  http://messaging:4100/health blocked "messaging (direct)"
echo "database:"
check db        http://seaweedfs:8333/     blocked "file store (seaweedfs)"
check db        http://gateway:8080/health blocked "gateway"
check db        "$INTERNET"                blocked "internet"
echo "seaweedfs:"
check seaweedfs http://db:5432/            blocked "database"
check seaweedfs "$INTERNET"                blocked "internet"
echo "valkey:"
check valkey    http://db:5432/            blocked "database"
check valkey    "$INTERNET"                blocked "internet"

echo
if [ "$failed" -eq 0 ]; then
  echo "All $pass checks passed."
else
  echo "$failed of $((pass + failed)) checks FAILED."
  exit 1
fi
