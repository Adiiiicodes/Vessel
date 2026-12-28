#!/bin/sh
# agent-server.sh — start the Vessel agent (packages/astra, `node dist/main.js
# serve`) as the always-on in-container HTTP service the API and the hub drive.
#
# The warm-pool model: this runs at container boot and stays up; the API drives
# each turn by POSTing to http://<bridgeIp>:<VESSEL_AGENT_PORT>
# (POST /session + /session/:id/prompt_async, then GET /event). Per-request
# scoping is via the ?directory= query; without it the server uses its cwd,
# which the `cd` below makes /app.
#
# Config + creds arrive as CONTAINER ENV injected by container-launcher.ts
# (ASTRA_CONFIG_CONTENT = the sealed config, ASTRA_SERVER_PASSWORD, ASTRA_DB
# absolute, ASTRA_FEATURES, OPENROUTER_API_KEY). We only pick the port +
# workspace here.
set -eu

PORT="${VESSEL_AGENT_PORT:-8000}"
WORKDIR="${VESSEL_AGENT_WORKDIR:-/app}"

# setpriv drops us to the `vessel` uid but does NOT reset HOME (it stays /root,
# inherited from the entrypoint), so anything that resolves a per-user directory
# would try to mkdir under /root and fail EACCES. Pin HOME + the XDG dirs to writable vessel locations,
# and put the session DB at an absolute path inside /app so it rides the volume.
export HOME=/home/vessel
export XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
: "${ASTRA_DB:=/app/.astra-engine/astra.db}"
export ASTRA_DB

mkdir -p "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" "$(dirname "$ASTRA_DB")" 2>/dev/null || true
cd "$WORKDIR"

HARNESS="${VESSEL_AGENT_HARNESS_DIR:-/opt/vessel-agent}"
LOG_LEVEL="$(printf '%s' "${VESSEL_AGENT_LOG_LEVEL:-INFO}" | tr '[:lower:]' '[:upper:]')"

echo "[vessel] agent harness serve on 0.0.0.0:${PORT} (harness=${HARNESS}, cwd=${WORKDIR}, HOME=${HOME}, DB=${ASTRA_DB}, log=${LOG_LEVEL})"

# The harness is plain Node (packages/astra, built in the image's agent-build
# stage). Its password, when the launcher set one, is ASTRA_SERVER_PASSWORD in
# this environment; nothing here needs to pass it.
exec node "${HARNESS}/dist/main.js" serve \
  --port "${PORT}" --hostname 0.0.0.0 --print-logs --log-level "${LOG_LEVEL}"
