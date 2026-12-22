#!/usr/bin/env bash
# Theme Studio start script for macOS and Linux.
# Finds a UniconOS epkg SDK image in Docker, checks that epkg runs, and starts the studio on top of it.
# Without an SDK image the studio still starts, but it cannot build packages.
#   ./start.sh           check and start
#   ./start.sh --check   only check
set -u
cd "$(dirname "$0")" || exit 1

command -v docker >/dev/null 2>&1 || { echo "Docker is not installed. Get it from https://docs.docker.com/get-docker/"; exit 1; }

# Docker can accept a command and never answer. Runs a command for at most $limit seconds; returns 124 if it had to be stopped.
limit=30
limited() {
  "$@" </dev/null 2>/dev/null &
  local pid=$! end=$((SECONDS + limit))
  while kill -0 "$pid" 2>/dev/null; do
    [ "$SECONDS" -ge "$end" ] && { kill -9 "$pid"; wait "$pid"; return 124; } 2>/dev/null
    sleep 0.2
  done
  wait "$pid"
}
stalled() {
  echo "Docker is running but did not answer within $limit seconds. Restart Docker and run ./start.sh again. Nothing was changed."
  exit 1
}

limited docker info >/dev/null
case $? in
  0) ;;
  124) stalled ;;
  *) echo "Docker is installed but not running. Start Docker and try again."; exit 1 ;;
esac

# Prints the epkg version if epkg runs in the image, otherwise fails (124: Docker did not answer).
epkg_version() {
  local out
  out="$(limited docker run --rm --pull never --network none --platform linux/amd64 "$1" epkg --epkgversion)"
  [ $? -eq 124 ] && return 124
  printf '%s\n' "$out" | head -n 1 | grep -i epkg
}

# Local images that may hold epkg: official SDK names first (newest tag first), then renamed or custom ones.
candidates() {
  {
    docker images --format '{{.Repository}}:{{.Tag}}' | grep 'sdk-epkg:' | awk -F: '{print $NF "\t" $0}' | sort -rV | cut -f2
    docker images --format '{{.Repository}}:{{.Tag}}' | grep -i 'epkg'
    docker images --filter 'label=org.opencontainers.image.title=epkg Build Environment' --format '{{.Repository}}:{{.Tag}}'
  } | grep -v -e '^uniconos-theme-studio:' -e '^elux-theme-studio:' -e '<none>' | awk '!seen[$0]++'
}

# EPKG_IMAGE from the environment, then from .env, then whatever is found.
wanted="${EPKG_IMAGE:-}"
[ -z "$wanted" ] && [ -f .env ] && wanted="$(sed -n 's/^EPKG_IMAGE=//p' .env | tail -n 1 | tr -d '\r')"

image="" version=""
if [ -n "$wanted" ]; then
  echo "Checking epkg in $wanted ..."
  version="$(epkg_version "$wanted")"
  case $? in
    0) image="$wanted" ;;
    124) stalled ;;
    *) echo "epkg does not run in $wanted, looking for another image." ;;
  esac
fi
if [ -z "$image" ]; then
  while IFS= read -r c; do
    echo "Checking epkg in $c ..."
    version="$(epkg_version "$c")"
    case $? in
      0) image="$c"; break ;;
      124) stalled ;;
    esac
  done < <(candidates)
fi

if [ -z "$image" ] && ! docker info >/dev/null 2>&1; then
  echo "Docker stopped answering. Restart it and try again. Nothing was changed."; exit 1
fi
if [ -n "$image" ]; then
  echo "epkg SDK:    $image ($version)"
else
  echo "epkg SDK:    not found. You can design and preview, but not build packages."
  echo "             See \"Install the epkg SDK\" in README.md, then run ./start.sh again."
fi

# The alias is for using epkg by hand. The studio does not need it.
if "${SHELL:-/bin/sh}" -ic 'alias epkg || command -v epkg' >/dev/null 2>&1 </dev/null; then
  echo "epkg alias:  found"
else
  echo "epkg alias:  not found (optional, see README.md)"
fi

[ "${1:-}" = "--check" ] && { [ -n "$image" ]; exit; }

# Remember the image, so that a plain "docker compose up -d --build" uses it too.
touch .env
{ grep -v '^EPKG_IMAGE=' .env; [ -n "$image" ] && echo "EPKG_IMAGE=$image"; } > .env.tmp
mv .env.tmp .env
unset EPKG_IMAGE

docker compose up -d --build || exit 1
port="${STUDIO_PORT:-$(sed -n 's/^STUDIO_PORT=//p' .env | tail -n 1)}"
url="http://localhost:${port:-8484}"
# Reading the projects also proves that Docker can read the data folder.
if command -v curl >/dev/null 2>&1; then
  ok=""
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fs -m 5 -o /dev/null "$url/api/projects"; then ok=1; break; fi
    sleep 1
  done
  [ -n "$ok" ] || { echo "The studio was started but can't read its data folder. Restart Docker and run ./start.sh again."; exit 1; }
fi
echo "Theme Studio is running on $url"
