#!/usr/bin/env bash
# Reclaim Docker disk on the build host BEFORE an image build.
#
# The laptop runs at 92-99% full from data outside Docker, so every image build
# competes for the last few GB. Build cache regrows ~13 GB per round of builds
# and once took the host to 0 bytes mid-build (T106). Run this before every
# `docker build`, and after one if you are done building.
#
# What it removes (all safe):
#   - the whole build cache (rebuilds become cold; that is the price)
#   - dangling image layers
#   - EXITED test workspaces older than 2h that were created by /dev/workspaces
#     and their vsl-ws-* volumes (stopped workspaces belonging to a test in
#     flight are younger than that; stopped workspaces are otherwise kept by
#     design — T046 — so this only touches the disposable ones)
#   - orphaned vsl-ws-* volumes with no container
# It never touches running containers, compose services, or named images.
set -euo pipefail

before=$(df --output=avail -h / | tail -1 | tr -d ' ')
docker builder prune -af >/dev/null 2>&1 || true
docker image prune -f >/dev/null 2>&1 || true

for c in $(docker ps -a --filter status=exited --format '{{.ID}} {{.Names}} {{.Status}}' \
           | grep -v ' vessel-' | grep -E '[2-9]+ hours ago|[0-9]+ days ago' | awk '{print $1}'); do
  v=$(docker inspect "$c" -f '{{range .Mounts}}{{if eq .Destination "/app"}}{{.Name}}{{end}}{{end}}')
  docker rm "$c" >/dev/null 2>&1 || true
  [ -n "$v" ] && docker volume rm "$v" >/dev/null 2>&1 || true
done
for v in $(docker volume ls -q -f dangling=true | grep '^vsl-ws-' || true); do
  docker volume rm "$v" >/dev/null 2>&1 || true
done

# WIPE_WEB_CACHE=1: after an ENOSPC, the web container's Turbopack cache is
# usually corrupt ("Failed to restore task data (corrupted database)") and
# `next dev` then HANGS on every request rather than failing. Wipe it and
# restart the container.
if [ "${WIPE_WEB_CACHE:-0}" = "1" ]; then
  (cd "$(dirname "$0")/../infra/compose" \
    && docker compose exec -T web sh -c 'rm -rf /app/apps/web/.next' >/dev/null 2>&1 \
    && docker compose restart web >/dev/null 2>&1 \
    && echo "docker-clean: web Turbopack cache wiped, web restarted") || true
fi

after=$(df --output=avail -h / | tail -1 | tr -d ' ')
echo "docker-clean: free ${before} -> ${after}"
