#!/bin/sh
# Per-generation dev-server supervisor — restart-on-crash with capped backoff.
#
# The generated app's dev server (Next/Vite/Expo-web/static) does NOT exist at
# container boot, so it can't join entrypoint.sh's always-on supervisor list
# (Anton/Dax/IC). Instead core-services' pipeline.service.ts launches THIS script
# (nohup, backgrounded) AFTER code generation; the script self-supervises the
# real server command in a restart loop, so a crashed dev server comes back with
# no docker-exec from the host. gVisor-safe: pure POSIX sh — a poll loop, the
# launch, and sleep; no ptrace/inotify/exotic syscalls.
#
# Usage: dev-server.sh <workdir> <logfile> <cmdfile>
#   <cmdfile> holds the RAW server command (e.g. `npm run dev`). It is read from a
#   FILE, never passed as an argv, on purpose: core-services' missing-dep heal does
#   `pkill -f 'npm run dev'`. If the command were in this script's argv, that pkill
#   would also kill the supervisor. Reading it from a file keeps the supervisor's
#   argv free of the matchable string, so pkill hits only the real server process
#   and the supervisor restarts it cleanly (picking up freshly-installed deps).
set -u

WORKDIR="${1:?workdir required}"
LOGF="${2:?logfile required}"
CMDFILE="${3:?cmdfile required}"

# Single-instance guard. core-services may (re)launch this on resume or after a
# heal; a second supervisor would race the first to bind :3000.
#
# The lock is a DIRECTORY, and `mkdir` is the whole guard: it is atomic and fails
# if the directory exists, so exactly one of N simultaneous supervisors wins.
# The previous `[ -f pidfile ]` … `echo $$ > pidfile` was a test-then-act race —
# two supervisors launched in the same instant both saw no live owner and both
# proceeded, which is precisely the double-start the guard exists to prevent.
# The pid still gets written, INSIDE the lock dir, so a stale lock left by a
# SIGKILLed supervisor (trap can't run) is reclaimable rather than permanent.
#
# Kept under WORKDIR and prefixed `.dev-server.` so the existing `.dev-server.*`
# exclusions in files.service.ts and the export zip keep it out of user output.
LOCKDIR="${WORKDIR}/.dev-server.sup.lock"
LOCKPID="${LOCKDIR}/pid"
LOCKBOOT="${LOCKDIR}/boot"

# A PID IS ONLY MEANINGFUL WITHIN ONE CONTAINER BOOT, AND THIS LOCK OUTLIVES ONE.
#
# The lock lives under WORKDIR, which is the workspace VOLUME — it survives the
# container. Since T046 a workspace SLEEPS by stopping its container and wakes by
# starting the same one, so a lock written before the sleep is still sitting there
# on the wake, naming a pid from a namespace that no longer exists.
#
# `kill -0` on that pid is not a liveness check across that boundary; it is a
# coin flip on whether the number has been reused. It was: after a wake, pid 147
# was the agent's bun process, `kill -0 147` succeeded, and every supervisor from
# then on logged "supervisor 147 already owns /app; exiting" and quit. The dev
# server never started again for the life of the workspace.
#
# So the lock records WHICH BOOT wrote it. Field 22 of /proc/1/stat is pid 1's
# start time, and pid 1 is created afresh by every `docker start` — a lock whose
# boot token differs from the current one is stale by definition, whatever its
# pid appears to be doing. An ABSENT token is treated as stale too: it means a
# lock from an image that predates this fix, and the safe direction is to reclaim
# (a wrongly-reclaimed lock costs a double-start the port guard catches; a
# wrongly-honoured one costs the preview permanently).
boot_id() {
    _s="$(cat /proc/1/stat 2>/dev/null)" || { echo 0; return 0; }
    # Strip through the comm field's closing paren — it can contain spaces —
    # leaving starttime as the 20th remaining field.
    echo "${_s##*) }" | awk '{print $20}'
}

claim_lock() {
    mkdir "$LOCKDIR" 2>/dev/null && return 0
    # Existed. Live owner FROM THIS BOOT ⇒ we lose; anything else ⇒ reclaim.
    oldpid="$(cat "$LOCKPID" 2>/dev/null || echo)"
    oldboot="$(cat "$LOCKBOOT" 2>/dev/null || echo)"
    if [ -n "$oldpid" ] && [ -n "$oldboot" ] && [ "$oldboot" = "$(boot_id)" ] \
       && kill -0 "$oldpid" 2>/dev/null; then
        return 1
    fi
    rm -rf "$LOCKDIR" 2>/dev/null || true
    mkdir "$LOCKDIR" 2>/dev/null && return 0
    return 1
}

if ! claim_lock; then
    echo "[dev-server] supervisor $(cat "$LOCKPID" 2>/dev/null) already owns $WORKDIR; exiting" >> "$LOGF" 2>&1
    exit 0
fi
echo $$ > "$LOCKPID" 2>/dev/null || true
boot_id > "$LOCKBOOT" 2>/dev/null || true

child=''
# On a graceful stop, take the server down WITH us. A supervisor that exits and
# leaves its dev server running orphans a process still holding the preview port,
# and the next supervisor then EADDRINUSE-loops against a server nobody owns.
# (Only reachable on TERM/INT — a `pkill -9` on this script cannot be trapped,
# which is why the host sends TERM first.)
cleanup() {
    if [ -n "$child" ]; then
        kill -TERM "$child" 2>/dev/null || true
        sleep 1
        kill -9 "$child" 2>/dev/null || true
    fi
    rm -rf "$LOCKDIR" 2>/dev/null || true
    exit 0
}
trap cleanup INT TERM

cd "$WORKDIR" 2>/dev/null || {
    echo "[dev-server] cd $WORKDIR failed; aborting supervisor" >> "$LOGF" 2>&1
    rm -rf "$LOCKDIR" 2>/dev/null || true
    exit 1
}

# Report the cgroup memory ceiling alongside an OOM kill. rc=137 on its own reads
# as "mystery crash"; "rc=137 … cgroup limit 4096 MiB, peak 4095 MiB" names the
# cause and the number to change. cgroup v2 paths first, v1 as the fallback; any
# read may fail (gVisor / restricted mounts) and then we simply say nothing.
mem_ceiling_note() {
    lim=''; peak=''
    for f in /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes; do
        [ -z "$lim" ] && lim="$(cat "$f" 2>/dev/null || echo)"
    done
    for f in /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory/memory.max_usage_in_bytes; do
        [ -z "$peak" ] && peak="$(cat "$f" 2>/dev/null || echo)"
    done
    case "$lim" in ''|max|*[!0-9]*) return 0 ;; esac
    note=" cgroup limit $((lim / 1048576)) MiB"
    case "$peak" in ''|*[!0-9]*) ;; *) note="$note, peak $((peak / 1048576)) MiB" ;; esac
    echo "$note"
}

backoff=1
while true; do
    CMD="$(cat "$CMDFILE" 2>/dev/null || echo)"
    if [ -z "$CMD" ]; then
        echo "[dev-server] empty command file $CMDFILE; retrying in 2s" >> "$LOGF" 2>&1
        sleep 2
        continue
    fi
    echo "[dev-server] starting: $CMD" >> "$LOGF" 2>&1
    start_ts="$(date +%s 2>/dev/null || echo 0)"
    # Backgrounded + `wait` rather than run in the foreground, so `cleanup` knows
    # which pid to take down with it. `wait` still blocks here until it exits
    # (crash, OOM, or a heal-triggered pkill), then we restart it.
    sh -c "$CMD" >> "$LOGF" 2>&1 &
    child=$!
    wait "$child"
    rc=$?
    child=''
    end_ts="$(date +%s 2>/dev/null || echo 0)"
    ran="$((end_ts - start_ts))"

    # 137 = SIGKILL, and in a memory-capped container that is the OOM killer
    # essentially every time. It is NOT a transient crash: the next run allocates
    # the same way and dies the same way, so the "ran a long time ⇒ healthy ⇒
    # reset the backoff" rule is exactly wrong for it. A next dev that OOMs at 64s
    # would otherwise restart 1s later, forever, with the preview dead for a slice
    # of every cycle and nothing in the log naming the cause.
    #
    # So an OOM always ESCALATES the backoff regardless of uptime, and says so.
    if [ "$rc" -eq 137 ]; then
        echo "[dev-server] rc=137 = SIGKILL — out-of-memory kill is the usual cause.$(mem_ceiling_note)" >> "$LOGF" 2>&1
        backoff=$(( backoff * 2 ))
        [ "$backoff" -gt 30 ] && backoff=30
    elif [ "$ran" -ge 30 ]; then
        # Reset backoff after a healthy run; otherwise grow it (1→2→…→30s max)
        # so a hard-failing command (port clash, broken build) doesn't hot-loop.
        backoff=1
    else
        backoff=$(( backoff * 2 ))
        [ "$backoff" -gt 30 ] && backoff=30
    fi
    echo "[dev-server] exited rc=$rc after ${ran}s — restarting in ${backoff}s" >> "$LOGF" 2>&1
    sleep "$backoff"
done
