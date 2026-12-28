#!/bin/sh
# entrypoint.sh — supervisor for the warm Vessel agent container (run under tini).
# Starts the agent harness (agent-server.sh, dropped to the unprivileged `vessel` user) and keeps the
# container warm. gVisor + cap-drop + Squid egress allowlist are the isolation
# boundary (this uid drop is defense-in-depth). If the server dies, restart it so
# the pool slot stays live.
#
# Supervise with `wait`, NOT a `kill -0` poll. The old poll fired a false
# "exited" almost immediately (a race in how the setpriv→server.sh→bun exec
# chain settled — the harness ran on Bun then), so it spawned a SECOND serve while the first was still healthy
# and bound to the port — the duplicate then died with EADDRINUSE ("ServeError")
# on a tight 5s loop, spamming logs and burning CPU forever. `wait "$PID"` blocks
# until that exact child truly exits, so a healthy server is never restarted and
# only one serve ever runs at a time.
set -eu

while true; do
  # setpriv preserves the injected ASTRA_*/OPENROUTER_* env onto the dropped uid.
  setpriv --reuid=vessel --regid=vessel --init-groups /vessel-agent/bin/agent-server.sh &
  VESSEL_AGENT_PID=$!
  echo "[entrypoint] vessel pid=$VESSEL_AGENT_PID"

  # Block until THIS server exits. Guard the status so `set -e` doesn't abort us
  # on a non-zero exit (that is exactly when we want to restart).
  if wait "$VESSEL_AGENT_PID"; then
    code=0
  else
    code=$?
  fi

  echo "[entrypoint] vessel (pid=$VESSEL_AGENT_PID) exited code=$code — restarting in 2s"
  sleep 2
done
