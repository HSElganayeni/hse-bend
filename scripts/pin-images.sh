#!/bin/sh
# HSE - BEnd — pins every outside image (Dockerfiles, compose files, scripts) to its exact digest, so a build
# always uses the same bytes that were tested (a tag like node:24-alpine can change under you).
#   sh scripts/pin-images.sh          show what would change
#   sh scripts/pin-images.sh --write  update the files (then rebuild, run the tests, and commit)
# Run it now and then to pick up security fixes in the base images. Needs internet (reads the registries).
set -eu
cd "$(dirname "$0")/.."
WRITE=${1:-}
FILES=$(git ls-files | grep -E '(^|/)Dockerfile$|docker-compose.*\.yml$|^scripts/.*\.sh$' | grep -v '^scripts/pin-images.sh$')
# name:tag (with or without an old @sha256:…) of images that are not our own be_* ones
IMAGES=$(grep -hoE '(FROM|image:|:-) *[a-z0-9./-]+:[A-Za-z0-9._-]+(@sha256:[0-9a-f]{64})?' $FILES \
  | sed -E 's/^(FROM|image:|:-) *//; s/@sha256:.*//' | grep -v '^be_' | sort -u)
for img in $IMAGES; do
  d=$(docker buildx imagetools inspect "$img" --format '{{json .Manifest.Digest}}' | tr -d '"')
  case "$d" in sha256:*) ;; *) echo "  ! $img: could not read its digest"; continue ;; esac
  echo "  $img@$d"
  [ "$WRITE" = "--write" ] || continue
  esc=$(printf '%s' "$img" | sed 's/[./]/\\&/g')
  for f in $FILES; do
    sed -i.bak -E "s#${esc}(@sha256:[0-9a-f]{64})?#${img}@${d}#g" "$f" && rm -f "$f.bak"
  done
done
[ "$WRITE" = "--write" ] && echo "Files updated: rebuild (docker compose up -d --build) and run sh tests/run.sh." || echo "Nothing changed (add --write to update the files)."
