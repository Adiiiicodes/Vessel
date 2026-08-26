#!/usr/bin/env bash
# MicroDolphin — install gVisor (runsc) as a Docker runtime.
#
# Phase B8. Reference: decisions doc §01 (runtime-isolation-decision).
# Target: Ubuntu LTS (22.04 / 24.04). Run as root or via sudo.
#
# What this does:
#   1. Adds the gVisor APT repo + GPG key (Google-published).
#   2. Installs the `runsc` binary.
#   3. Patches /etc/docker/daemon.json to register `runsc` as a named Docker runtime.
#   4. Restarts the docker daemon so the new runtime is picked up.
#
# After this script, CoreService containers launched with
# `--runtime=runsc` (the CoreService default — see env.ts GVISOR_RUNTIME_NAME)
# run inside gVisor's userspace kernel. Without this script, `docker create`
# fails loud — which is the intended behaviour on production hosts.
#
# Re-running is safe (apt-get install is idempotent; jq merge is idempotent).

set -euo pipefail

log() { printf '\033[1;36m[gvisor]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[gvisor]\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || fail "must run as root (try: sudo $0)"

command -v apt-get >/dev/null || fail "apt-get not found — this script targets Ubuntu LTS"
command -v docker  >/dev/null || fail "docker not installed — install Docker Engine first"

# ── 1. Repo + key ──────────────────────────────────────────────────────────
KEYRING=/usr/share/keyrings/gvisor-archive-keyring.gpg
SOURCES_LIST=/etc/apt/sources.list.d/gvisor.list

if [[ ! -f "$KEYRING" ]]; then
  log "fetching gVisor signing key"
  curl -fsSL https://gvisor.dev/archive.key \
    | gpg --dearmor -o "$KEYRING"
fi

if [[ ! -f "$SOURCES_LIST" ]]; then
  log "writing $SOURCES_LIST"
  echo "deb [arch=$(dpkg --print-architecture) signed-by=${KEYRING}] https://storage.googleapis.com/gvisor/releases release main" \
    > "$SOURCES_LIST"
fi

# ── 2. Install runsc ───────────────────────────────────────────────────────
log "apt-get update"
apt-get update -qq
log "installing runsc"
apt-get install -y -qq runsc

# ── 3. Register runtime with docker ────────────────────────────────────────
DAEMON_JSON=/etc/docker/daemon.json
mkdir -p "$(dirname "$DAEMON_JSON")"
[[ -f "$DAEMON_JSON" ]] || echo '{}' > "$DAEMON_JSON"

if ! command -v jq >/dev/null; then
  log "installing jq (needed to merge daemon.json safely)"
  apt-get install -y -qq jq
fi

RUNSC_PATH="$(command -v runsc)"
log "registering runsc at $RUNSC_PATH in $DAEMON_JSON"

# Merge in-place: preserve any operator config (data-root, log-driver, etc.)
# while adding/updating runtimes.runsc. jq's `*` merges objects recursively.
tmp="$(mktemp)"
jq --arg path "$RUNSC_PATH" \
  '. * { runtimes: { runsc: { path: $path } } }' \
  "$DAEMON_JSON" > "$tmp"
mv "$tmp" "$DAEMON_JSON"

# ── 4. Reload docker ───────────────────────────────────────────────────────
log "reloading docker daemon"
systemctl restart docker

# ── 5. Smoke test ──────────────────────────────────────────────────────────
log "smoke test: docker run --runtime=runsc hello-world"
if docker run --rm --runtime=runsc hello-world >/dev/null 2>&1; then
  log "✓ gVisor runtime registered and operational"
else
  fail "smoke test failed — check journalctl -u docker for runsc errors"
fi
