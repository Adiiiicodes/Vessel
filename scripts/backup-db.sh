#!/usr/bin/env bash
# One backup of the `vessel` database into object storage, plus the prune that
# keeps the window from growing without bound.
#
#   docker compose -f infra/compose/docker-compose.yml run --rm backup backup-now
#
# Runs inside the `backup` service's image (infra/backup/Dockerfile), which is
# where pg_dump and mc both are; the nightly schedule is scripts/backup-loop.sh
# calling this file. Before T113 this deployment had NO backups: the only copy
# of every user, workspace, thread, run, wallet and ledger row was the `pgdata`
# volume, one `docker volume rm` away from gone.
#
# THE OUTPUT IS ONE LINE, on purpose. A backup job nobody reads is a backup job
# nobody notices has been failing for a month, so the successful case prints
# exactly one line carrying the four facts an operator would otherwise have to
# go and look up — object path, bytes, seconds, how many dumps are now kept —
# and the failing case prints one line beginning `FAILED` and exits non-zero.
# -E so the ERR trap below is inherited by functions and subshells; without
# it a failure inside a function exits silently, which is the one thing a backup
# job must never do.
set -Eeuo pipefail

BACKUP_BUCKET="${BACKUP_BUCKET:-vessel-backups}"
BACKUP_PREFIX="${BACKUP_PREFIX:-db}"
BACKUP_KEEP="${BACKUP_KEEP:-14}"
MC_ALIAS="${MC_ALIAS:-vessel}"

# UTC, always, and read from `date -u` rather than from TZ. A dump named in
# local time repeats an hour once a year — and the second dump of a repeated
# 01:30 overwrites the first, at the same key, silently. It also skips an hour
# in spring, which a schedule that fires at 02:30 local would notice by not
# firing at all.
now_utc() { date -u '+%Y-%m-%dT%H:%M:%SZ'; }
log() { printf '%s backup %s\n' "$(now_utc)" "$*"; }
die() { log "FAILED $*"; exit 1; }

# `set -e` alone reports a failure by exiting silently, which in a container log
# is indistinguishable from a clean run. The trap turns every non-zero exit into
# a line that says so, and re-raises the original status.
on_err() {
  local rc=$?
  log "FAILED rc=${rc} at line ${BASH_LINENO[0]} (${BASH_COMMAND})"
  exit "$rc"
}
trap on_err ERR

command -v pg_dump >/dev/null 2>&1 || die "pg_dump is not on PATH"
command -v mc >/dev/null 2>&1 || die "mc is not on PATH"

: "${PGHOST:?PGHOST is required}"
: "${PGDATABASE:?PGDATABASE is required}"
: "${MINIO_ENDPOINT:?MINIO_ENDPOINT is required}"
: "${MINIO_ACCESS_KEY:?MINIO_ACCESS_KEY is required}"
: "${MINIO_SECRET_KEY:?MINIO_SECRET_KEY is required}"

# The credentials arrive as environment variables from the compose service, the
# same way the api service receives them. Nothing here reads a file, and the
# alias is written to this container's own $HOME/.mc, which is not a mount.
mc --quiet alias set "$MC_ALIAS" "$MINIO_ENDPOINT" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null \
  || die "could not reach MinIO at ${MINIO_ENDPOINT}"

# -p is --ignore-existing, so this is the idempotent create: first run makes the
# bucket, every run after it is a no-op. The bucket is NOT vessel-artifacts —
# backups live apart so that a lifecycle rule written for build output can never
# reach them, and so that widening artifact access is not widening access to a
# dump of every password hash in the system.
mc --quiet mb -p "$MC_ALIAS/$BACKUP_BUCKET" >/dev/null

started="$(date -u +%s)"
day="$(date -u '+%Y-%m-%d')"
hhmm="$(date -u '+%H%M')"
key="${BACKUP_PREFIX}/${day}/vessel-${hhmm}.dump"
target="${MC_ALIAS}/${BACKUP_BUCKET}/${key}"

# busybox mktemp wants the X's at the END of the template, so no .dump suffix
# here — postgres:16-alpine is alpine, and `-t vessel-XXXXXX.dump` answers
# "Invalid argument" rather than making a file.
tmp="$(mktemp "${TMPDIR:-/tmp}/vessel-backup-XXXXXX")"
cleanup() { rm -f "$tmp"; }
trap 'cleanup' EXIT

# -Fc (custom) rather than plain SQL: it is compressed, it is what pg_restore
# reads selectively (-t, -n, --list), and it is the only format the drill's
# per-table verification can lean on without parsing SQL text.
#
# --no-owner/--no-privileges because the restore target may not have the `vessel`
# role — the drill's scratch database is created by whoever ran the drill, and a
# disaster restore may be onto a freshly initialised cluster. Ownership here
# carries no information: one role owns everything.
pg_dump \
  --format=custom \
  --compress=9 \
  --no-owner \
  --no-privileges \
  --file="$tmp" \
  || die "pg_dump of ${PGDATABASE} at ${PGHOST} failed"

bytes="$(stat -c %s "$tmp")"
[ "$bytes" -gt 0 ] || die "pg_dump wrote an empty file"

mc --quiet put "$tmp" "$target" >/dev/null || die "upload to ${target} failed"

# READ IT BACK. An upload that was not confirmed is not a backup: mc reports
# success on a short write often enough that the size is worth one more round
# trip, and this is the only place the object's real size is ever observed.
remote_bytes="$(mc --json stat "$target" 2>/dev/null | sed -n 's/.*"size":\([0-9]*\).*/\1/p' | head -1)"
[ -n "$remote_bytes" ] || die "uploaded object ${key} could not be stat'd back"
[ "$remote_bytes" = "$bytes" ] \
  || die "uploaded object ${key} is ${remote_bytes} bytes, dump was ${bytes}"

# ── retention ──────────────────────────────────────────────────────────────
# FOURTEEN DUMPS, COUNTED — not fourteen days, aged. `mc rm --older-than 14d` is
# the shorter spelling and it has a failure mode this deployment would actually
# hit: a laptop closed for three weeks comes back with every dump older than the
# window, and an age-based prune deletes ALL of them — leaving zero copies at
# exactly the moment somebody is looking for one. Counting can only ever leave
# you with the newest fourteen, whatever the clock says.
#
# Keys sort chronologically because they are dated: db/YYYY-MM-DD/vessel-HHMM.
kept=0
pruned=0
skipped=0
all_keys="$(mc --quiet ls --recursive "${MC_ALIAS}/${BACKUP_BUCKET}/${BACKUP_PREFIX}/" 2>/dev/null \
            | awk 'NF { print $NF }' | sort || true)"

if [ -n "$all_keys" ]; then
  total="$(printf '%s\n' "$all_keys" | wc -l | tr -d ' ')"
  drop=$(( total - BACKUP_KEEP ))
  if [ "$drop" -lt 0 ]; then drop=0; fi
  kept=$(( total - drop ))

  if [ "$drop" -gt 0 ]; then
    while IFS= read -r rel; do
      [ -z "$rel" ] && continue
      full="${BACKUP_PREFIX}/${rel}"
      # Only ever delete something this script could have written. Anything else
      # in the bucket — a dump somebody put there by hand before a migration, a
      # key under another prefix — is left alone and counted, because a prune
      # that deletes what it does not recognise is a prune that deletes the one
      # copy somebody was keeping on purpose.
      if [[ "$full" =~ ^${BACKUP_PREFIX}/[0-9]{4}-[0-9]{2}-[0-9]{2}/vessel-[0-9]{4}\.dump$ ]]; then
        # A prune that fails is a warning, not a failure: the dump is already
        # uploaded and confirmed, and refusing to report a good backup because
        # an old one would not delete is the wrong way round.
        if mc --quiet rm "${MC_ALIAS}/${BACKUP_BUCKET}/${full}" >/dev/null 2>&1; then
          pruned=$(( pruned + 1 ))
        else
          log "warn could not prune ${full}"
          kept=$(( kept + 1 ))
        fi
      else
        skipped=$(( skipped + 1 ))
        kept=$(( kept + 1 ))
      fi
    done < <(printf '%s\n' "$all_keys" | head -n "$drop")
  fi
fi

duration=$(( $(date -u +%s) - started ))

extra=""
if [ "$skipped" -gt 0 ]; then extra=" unrecognised=${skipped}"; fi
log "ok object=s3://${BACKUP_BUCKET}/${key} bytes=${bytes} duration=${duration}s kept=${kept} pruned=${pruned}${extra}"
