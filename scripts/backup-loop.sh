#!/usr/bin/env bash
# The nightly schedule, as a sleep loop. This is the `backup` service's default
# command (infra/backup/Dockerfile CMD), so `docker compose up -d backup` arms
# it and `docker compose logs backup` is where it reports.
#
# WHY A LOOP AND NOT CRON — this is the choice infra/compose/docker-compose.yml
# points at, and it is made here rather than there because it is a property of
# this file. Alpine's crond writes job output to syslog, and a one-process
# container has no syslog, so `docker compose logs backup` would be EMPTY
# whether the job ran, failed, or was never scheduled. That is the exact failure
# this task exists to remove: the platform had no backups and nothing said so.
# A loop prints the next run time when it arms and one line per run, so the
# schedule is observable from outside the container by the command an operator
# already knows.
#
# WHY `restart: unless-stopped` IS SAFE WITH IT. A dump that fails does not exit
# this process — it is logged and the loop sleeps to the next slot — so there is
# no crash for the restart policy to amplify into a hot loop against a database
# that is already having a bad day. The process exits only when Docker stops it.
# The on-demand path is deliberately the opposite: `backup-now` runs
# scripts/backup-db.sh directly and exits non-zero, because a human at a
# terminal (or a CI step) needs the status code.
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

BACKUP_AT="${BACKUP_AT:-03:30}"
BACKUP_RUN_ON_START="${BACKUP_RUN_ON_START:-false}"

log() { printf '%s backup-scheduler %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"; }

# HH:MM, validated, because a typo here is a job that never runs and says
# nothing about why.
if [[ ! "$BACKUP_AT" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]]; then
  log "FAILED BACKUP_AT=${BACKUP_AT} is not HH:MM in 24-hour UTC"
  exit 64
fi
# ${x#0} rather than 10#$x: in arithmetic context bash reads a leading zero as
# octal, so "08" and "09" are errors — twice a day, for two hours, forever.
at_h="${BACKUP_AT%%:*}"; at_h="${at_h#0}"; at_h="${at_h:-0}"
at_m="${BACKUP_AT##*:}"; at_m="${at_m#0}"; at_m="${at_m:-0}"
at_secs=$(( at_h * 3600 + at_m * 60 ))

# THE TIMEZONE-SAFE PART, and it is one line: the Unix epoch is counted from
# UTC midnight, so `now % 86400` IS seconds since midnight UTC without asking
# the C library, reading TZ, or caring what the host thinks the local offset is.
# There is no hour that happens twice and none that is skipped, so the loop
# fires exactly once a day in March and October like every other month.
seconds_until_next() {
  local now secs_today delta
  now="$(date -u +%s)"
  secs_today=$(( now % 86400 ))
  delta=$(( at_secs - secs_today ))
  if [ "$delta" -le 0 ]; then delta=$(( delta + 86400 )); fi
  printf '%s' "$delta"
}

run_once() {
  # NOT under `set -e`: a failing backup must not take the scheduler with it.
  # The container staying up through a bad night is what makes the restart
  # policy above harmless, and the next slot is a retry that costs nothing.
  local rc=0
  set +e
  "$here/backup-db.sh"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    log "run FAILED rc=${rc} — container stays up, retrying at the next ${BACKUP_AT} UTC slot"
  fi
  return 0
}

log "armed: nightly at ${BACKUP_AT} UTC, keeping ${BACKUP_KEEP:-14} dumps in ${BACKUP_BUCKET:-vessel-backups}"

if [ "$BACKUP_RUN_ON_START" = "true" ]; then
  log "BACKUP_RUN_ON_START=true — taking one now before entering the schedule"
  run_once
fi

while :; do
  delta="$(seconds_until_next)"
  log "next run at ${BACKUP_AT} UTC, in $(( delta / 3600 ))h $(( (delta % 3600) / 60 ))m (sleeping ${delta}s)"
  sleep "$delta"
  run_once
  # One second past the slot, so a run that finished inside the same second
  # cannot compute a zero delta and fire twice.
  sleep 1
done
