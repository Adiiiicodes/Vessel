#!/bin/sh
# agent-server.sh — start Vessel agent (opencode serve) as the always-on in-container
# HTTP service the Controller drives. Replaces anton-server.sh / dax-server.sh.
#
# The warm-pool model: this runs at container boot and stays up; core-services
# drives each generation by POSTing to http://<bridgeIp>:<VESSEL_AGENT_PORT>
# (V1: POST /session + /session/:id/message). Per-request scoping is via the
# ?directory= query, so one server serves every project dir under /app.
#
# Config + creds arrive as CONTAINER ENV injected by container-launcher.ts
# (OPENCODE_CONFIG_CONTENT = the sealed config, OPENROUTER_API_KEY, OPENCODE_DB
# absolute, OPENCODE_DISABLE_* flags). We only pick the port + workspace here.
set -eu

PORT="${VESSEL_AGENT_PORT:-8000}"
WORKDIR="${VESSEL_AGENT_WORKDIR:-/app}"

# setpriv drops us to the `vessel` uid but does NOT reset HOME (it stays /root,
# inherited from the entrypoint), so opencode would try to mkdir its XDG data dir
# under /root and fail EACCES. Pin HOME + the XDG dirs to writable vessel locations,
# and put the session DB at an absolute path inside /app so it rides the volume.
export HOME=/home/vessel
export XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
: "${OPENCODE_DB:=/app/.opencode/opencode.db}"
export OPENCODE_DB
mkdir -p "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" "$(dirname "$OPENCODE_DB")" 2>/dev/null || true
cd "$WORKDIR"

HARNESS="${VESSEL_AGENT_HARNESS_DIR:-/opt/vessel-agent}"
# --print-logs sends the harness's operational logs (per-request handling, session
# activity, tool calls, provider/LLM calls) to STDERR in addition to the on-disk
# log file, so `docker logs -f <container>` shows what a generation is actually
# doing. Level defaults to info; bump to debug via VESSEL_AGENT_LOG_LEVEL without a rebuild.
# yargs validates --log-level against UPPERCASE choices (DEBUG|INFO|WARN|ERROR),
# case-sensitively, so normalize whatever VESSEL_AGENT_LOG_LEVEL holds to upper case.
LOG_LEVEL="$(printf '%s' "${VESSEL_AGENT_LOG_LEVEL:-INFO}" | tr '[:lower:]' '[:upper:]')"
echo "[vessel] vendored harness serve on 0.0.0.0:${PORT} (harness=${HARNESS}, cwd=${WORKDIR}, HOME=${HOME}, DB=${OPENCODE_DB}, log=${LOG_LEVEL})"
# Run the EDITABLE vendored source on Bun (not a prebuilt binary).
exec bun run --cwd "${HARNESS}/packages/opencode" --conditions=browser src/index.ts serve \
  --port "${PORT}" --hostname 0.0.0.0 --print-logs --log-level "${LOG_LEVEL}"
