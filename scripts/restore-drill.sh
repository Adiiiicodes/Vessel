#!/usr/bin/env bash
# THE RESTORE DRILL — proof that the newest dump in object storage is a database.
#
#   bash scripts/restore-drill.sh                       # from the repo root
#   docker compose -f infra/compose/docker-compose.yml run --rm backup restore-drill
#
# A backup that has never been restored is a file, not a backup. This fetches
# the newest dump the backup job wrote, restores it into a SCRATCH database that
# it creates and drops itself, and then proves the restored copy is the same
# database: every base table's row count compared against live, and the newest
# row of four tables compared by id. It prints a pass/fail table and exits
# non-zero on any difference, so it can be a cron job or a CI step without
# anybody having to read it.
#
# IT NEVER TOUCHES `vessel`. The scratch database name is asserted to differ
# from the live one before a single statement runs, the restore only ever names
# the scratch database, and the drop is in an EXIT trap so an interrupted run
# still cleans up. Restoring INTO `vessel` is the real-disaster procedure and it
# lives in docs/runbook-restore.md, where it is deliberately manual.
#
# ONE FILE, TWO PLACES. pg_restore, psql and mc all live in the backup image, so
# the work happens in there; run from the host, this re-executes itself inside
# the `backup` service through `docker compose run`. The marker is
# VESSEL_IN_BACKUP_CONTAINER, set in that service's environment.
set -Eeuo pipefail

# Decimal points, not commas, and byte-ordered sort. Both matter below: the
# timings are printed with awk arithmetic and the table sets are compared with
# `comm`, which requires the same collation on both sides.
export LC_ALL=C

# ── host side: re-enter through the backup service ─────────────────────────
if [ "${VESSEL_IN_BACKUP_CONTAINER:-0}" != "1" ]; then
  repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  compose_file="${repo_root}/infra/compose/docker-compose.yml"
  [ -f "$compose_file" ] || { echo "restore-drill: no compose file at ${compose_file}" >&2; exit 66; }

  # Forward only the drill's own knobs. Nothing here forwards a credential: the
  # service block already carries the ones the job needs.
  forwarded=()
  for v in DRILL_DUMP_OBJECT DRILL_ALLOW_DRIFT DRILL_KEEP DRILL_DB; do
    if [ -n "${!v:-}" ]; then forwarded+=( --env "${v}=${!v}" ); fi
  done

  # `exec` INTO THE RUNNING SERVICE WHEN THERE IS ONE, and `run` a throwaway
  # only when there is not. This is not an optimisation, it is what makes the
  # drill usable on this host: creating a container here took SECONDS at load
  # average 3 and had not finished after four minutes at load average 10, which
  # is a normal afternoon on a laptop that is also the build host. The `backup`
  # service is up anyway — it is holding the nightly schedule — so exec'ing into
  # it costs one process. -T on both, because this is a page of output and a TTY
  # interleaves it.
  cid="$(docker compose -f "$compose_file" ps -q backup 2>/dev/null | head -1)"
  if [ -n "$cid" ] && [ "$(docker inspect -f '{{.State.Running}}' "$cid" 2>/dev/null)" = "true" ]; then
    # exec bypasses ENTRYPOINT, so the verb dispatcher is not in the way and the
    # script is named directly.
    exec docker compose -f "$compose_file" exec -T \
      ${forwarded[@]+"${forwarded[@]}"} backup /opt/vessel/scripts/restore-drill.sh "$@"
  fi
  exec docker compose -f "$compose_file" run --rm -T \
    ${forwarded[@]+"${forwarded[@]}"} backup restore-drill "$@"
fi

# ── container side ─────────────────────────────────────────────────────────
LIVE_DB="${PGDATABASE:-vessel}"
DRILL_DB="${DRILL_DB:-vessel_restore_drill}"
BACKUP_BUCKET="${BACKUP_BUCKET:-vessel-backups}"
BACKUP_PREFIX="${BACKUP_PREFIX:-db}"
MC_ALIAS="${MC_ALIAS:-vessel}"
DRILL_ALLOW_DRIFT="${DRILL_ALLOW_DRIFT:-0}"
DRILL_KEEP="${DRILL_KEEP:-0}"

log() { printf '%s drill %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"; }
die() { log "FAILED $*"; exit 1; }

# THE GUARD, first, before anything can run. Every destructive statement below
# names $DRILL_DB; this is what makes $DRILL_DB not be the live database.
[ -n "$DRILL_DB" ] || die "DRILL_DB is empty"
[ "$DRILL_DB" != "$LIVE_DB" ] || die "DRILL_DB and the live database are both ${LIVE_DB}"
[ "$DRILL_DB" != "postgres" ] || die "DRILL_DB must not be the maintenance database"
case "$DRILL_DB" in
  *[!a-z0-9_]*) die "DRILL_DB ${DRILL_DB} is not a plain lower-case identifier" ;;
esac

: "${PGHOST:?PGHOST is required}"
: "${MINIO_ENDPOINT:?MINIO_ENDPOINT is required}"
: "${MINIO_ACCESS_KEY:?MINIO_ACCESS_KEY is required}"
: "${MINIO_SECRET_KEY:?MINIO_SECRET_KEY is required}"

psql_live()  { psql --dbname="$LIVE_DB"  -v ON_ERROR_STOP=1 --no-psqlrc "$@"; }
psql_drill() { psql --dbname="$DRILL_DB" -v ON_ERROR_STOP=1 --no-psqlrc "$@"; }
# createdb/dropdb would connect to `postgres` anyway; naming it is cheaper than
# remembering that. client_min_messages=warning because `DROP DATABASE IF
# EXISTS` on a first run prints a NOTICE about the database it did not find,
# above a report whose whole job is to be read at a glance.
psql_admin() {
  PGOPTIONS='-c client_min_messages=warning' \
    psql --dbname=postgres -v ON_ERROR_STOP=1 --no-psqlrc "$@"
}

work="$(mktemp -d -t vessel-drill-XXXXXX)"
# The drop is in the EXIT trap and not at the end of the happy path, so a drill
# that is interrupted, or that fails on a bad dump, still leaves the server the
# way it found it. DRILL_KEEP=1 keeps the scratch database for a human who wants
# to go and look at what came back.
cleanup() {
  if [ "$DRILL_KEEP" != "1" ]; then
    psql_admin -q -c "DROP DATABASE IF EXISTS \"${DRILL_DB}\" WITH (FORCE);" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

# bash 5's microsecond clock, so a restore that takes 4 seconds is reported as
# 4.812 and not as "4" or "5".
now_s() { printf '%s' "${EPOCHREALTIME/,/.}"; }
elapsed() { awk -v a="$1" -v b="$2" 'BEGIN { printf "%.3f", b - a }'; }

drill_started="$(now_s)"

mc --quiet alias set "$MC_ALIAS" "$MINIO_ENDPOINT" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null \
  || die "could not reach MinIO at ${MINIO_ENDPOINT}"

# ── 1. which dump ──────────────────────────────────────────────────────────
# The newest, by key. Keys are db/YYYY-MM-DD/vessel-HHMM.dump in UTC, so
# lexicographic order IS chronological order and no timestamp has to be parsed
# or trusted. DRILL_DUMP_OBJECT overrides it — that is how the failure mode gets
# tested, by pointing this at a dump that is deliberately broken.
if [ -n "${DRILL_DUMP_OBJECT:-}" ]; then
  object="$DRILL_DUMP_OBJECT"
  log "using DRILL_DUMP_OBJECT=${object}"
else
  newest="$(mc --quiet ls --recursive "${MC_ALIAS}/${BACKUP_BUCKET}/${BACKUP_PREFIX}/" 2>/dev/null \
            | awk 'NF { print $NF }' | sort | tail -1 || true)"
  [ -n "$newest" ] || die "no dump found under s3://${BACKUP_BUCKET}/${BACKUP_PREFIX}/ — has the backup job ever run?"
  object="${BACKUP_PREFIX}/${newest}"
fi
source_url="${MC_ALIAS}/${BACKUP_BUCKET}/${object}"

dump="${work}/restore.dump"
mc --quiet cp "$source_url" "$dump" >/dev/null 2>&1 \
  || die "could not download s3://${BACKUP_BUCKET}/${object}"
dump_bytes="$(stat -c %s "$dump")"

# ── 2. the scratch database ────────────────────────────────────────────────
psql_admin -q -c "DROP DATABASE IF EXISTS \"${DRILL_DB}\" WITH (FORCE);" >/dev/null
psql_admin -q -c "CREATE DATABASE \"${DRILL_DB}\";" >/dev/null

# ── 3. restore ─────────────────────────────────────────────────────────────
# --single-transaction so a bad dump leaves NOTHING behind: the alternative is a
# half-restored database whose row counts differ for a reason that has nothing
# to do with the backup, and a drill that reports 34 of 37 tables when the real
# answer is "this dump is broken". It also implies --exit-on-error, so the first
# bad statement is the last one.
restore_log="${work}/pg_restore.log"
restore_started="$(now_s)"
restore_rc=0
pg_restore \
  --dbname="$DRILL_DB" \
  --no-owner \
  --no-privileges \
  --single-transaction \
  "$dump" > "$restore_log" 2>&1 || restore_rc=$?
restore_secs="$(elapsed "$restore_started" "$(now_s)")"

printf '\n'
printf '── restore drill ──────────────────────────────────────────────────────\n'
printf '%-14s s3://%s/%s\n' 'dump'       "$BACKUP_BUCKET" "$object"
printf '%-14s %s bytes\n'   'size'       "$dump_bytes"
printf '%-14s %s (on %s)\n' 'scratch db' "$DRILL_DB" "$PGHOST"
printf '%-14s %s s\n'       'restore'    "$restore_secs"
printf '\n'

if [ "$restore_rc" -ne 0 ]; then
  printf 'pg_restore exited %s. Last lines:\n\n' "$restore_rc"
  tail -20 "$restore_log" | sed 's/^/    /'
  printf '\n'
  die "RESTORE FAILED — s3://${BACKUP_BUCKET}/${object} is not restorable"
fi

# ── 4. the same tables? ────────────────────────────────────────────────────
# BASE TABLE only, which excludes `projects` and `project_messages` — those are
# compatibility VIEWS over workspaces/thread_messages (ADR-0007) and counting
# them would be counting the same rows twice.
tables_sql="select table_name from information_schema.tables
             where table_schema = 'public' and table_type = 'BASE TABLE'
             order by 1"
psql_live  -At -c "$tables_sql" | sort > "${work}/tables.live"
psql_drill -At -c "$tables_sql" | sort > "${work}/tables.drill"
comm -23 "${work}/tables.live"  "${work}/tables.drill" > "${work}/tables.missing"
comm -13 "${work}/tables.live"  "${work}/tables.drill" > "${work}/tables.extra"
comm -12 "${work}/tables.live"  "${work}/tables.drill" > "${work}/tables.common"

n_live="$(wc -l < "${work}/tables.live"  | tr -d ' ')"
n_missing="$(wc -l < "${work}/tables.missing" | tr -d ' ')"
n_extra="$(wc -l < "${work}/tables.extra"   | tr -d ' ')"
n_common="$(wc -l < "${work}/tables.common"  | tr -d ' ')"

[ "$n_common" -gt 0 ] || die "the restored database has no tables in common with ${LIVE_DB}"

# ── 5. row counts, both sides, one query each ──────────────────────────────
counts_sql="$(awk '{
  if (NR > 1) printf " union all ";
  printf "select %c%s%c::text as t, count(*)::bigint as n from public.\"%s\"", 39, $1, 39, $1;
} END { printf " order by 1" }' "${work}/tables.common")"

# Sorted by KEY, on both sides, so the two files are in the same order however
# the planner felt like returning them and a diff of them is readable.
psql_live  -At -F '|' -c "$counts_sql" | sort -t '|' -k1,1 > "${work}/counts.live"
psql_drill -At -F '|' -c "$counts_sql" | sort -t '|' -k1,1 > "${work}/counts.drill"

printf '%-34s %10s %10s  %s\n' 'TABLE' 'LIVE' 'RESTORED' 'VERDICT'
printf -- '---------------------------------------------------------------------\n'

n_ok=0
n_drift=0
n_bad=0
# One awk over both files rather than `join | awk`: BUSYBOX HAS NO `join`, and
# this image is alpine. It read the two sorted files perfectly happily and then
# died on `join: command not found` — after printing the table header, which is
# the most misleading place it could have stopped.
awk -F '|' -v drift="$DRILL_ALLOW_DRIFT" -v sumfile="${work}/counts.summary" '
      NR == FNR { live[$1] = $2 + 0; next }
      {
        t = $1; rest = $2 + 0;
        if (!(t in live)) { printf "%-34s %10s %10d  %s\n", t, "ABSENT", rest, "NOT IN LIVE"; bad++; next }
        l = live[t];
        if (l == rest)                     { v = "ok";       ok++ }
        else if (drift == "1" && l > rest) { v = "drift +" (l - rest); drifted++ }
        else                               { v = "MISMATCH"; bad++ }
        printf "%-34s %10d %10d  %s\n", t, l, rest, v;
      }
      END { printf "%d|%d|%d\n", ok + 0, drifted + 0, bad + 0 > sumfile }
    ' "${work}/counts.live" "${work}/counts.drill"

IFS='|' read -r n_ok n_drift n_bad < "${work}/counts.summary"

while IFS= read -r t; do
  [ -n "$t" ] && printf '%-34s %10s %10s  %s\n' "$t" '-' 'ABSENT' 'MISSING FROM RESTORE'
done < "${work}/tables.missing"
while IFS= read -r t; do
  [ -n "$t" ] && printf '%-34s %10s %10s  %s\n' "$t" 'ABSENT' '-' 'NOT IN LIVE'
done < "${work}/tables.extra"

printf -- '---------------------------------------------------------------------\n'
printf '%s base tables in %s · %s equal · %s drifting · %s differing · %s missing · %s extra\n\n' \
  "$n_live" "$LIVE_DB" "$n_ok" "$n_drift" "$n_bad" "$n_missing" "$n_extra"

# ── 6. sample rows ─────────────────────────────────────────────────────────
# Counts agreeing is necessary and not sufficient: two databases with the same
# number of rows can still hold different rows. The newest id of each of the
# four tables the product is actually about is the cheap version of "and they
# are the SAME rows" — the newest row is the one most likely to have been
# written after a dump was taken, so it is also the sharpest test of whether
# this dump is as recent as it claims.
printf '%-22s %-40s %-40s %s\n' 'SAMPLE' 'LIVE' 'RESTORED' 'VERDICT'
printf -- '---------------------------------------------------------------------------------------------------------\n'

sample_bad=0
check_sample() {
  local label="$1" query="$2" a b verdict
  a="$(psql_live  -At -c "$query" || true)"
  b="$(psql_drill -At -c "$query" || true)"
  if [ "$a" = "$b" ]; then
    verdict='ok'
  else
    verdict='MISMATCH'
    sample_bad=$(( sample_bad + 1 ))
  fi
  printf '%-22s %-40s %-40s %s\n' "$label" "${a:-(none)}" "${b:-(none)}" "$verdict"
}

check_sample 'users newest'      "select id::text from users      order by created_at desc nulls last, id desc limit 1"
check_sample 'workspaces newest' "select id::text from workspaces order by created_at desc nulls last, id desc limit 1"
check_sample 'threads newest'    "select id::text from threads    order by created_at desc nulls last, id desc limit 1"
check_sample 'runs newest'       "select id::text from runs       order by started_at desc nulls last, id desc limit 1"

printf '\n'

# ── 7. verdict ─────────────────────────────────────────────────────────────
drill_secs="$(elapsed "$drill_started" "$(now_s)")"
failures=$(( n_bad + n_missing + n_extra + sample_bad ))

if [ "$failures" -eq 0 ]; then
  if [ "${n_drift:-0}" -gt 0 ]; then
    printf 'PASS (with drift) — %s tables restored; %s have grown in %s since the dump was taken.\n' \
      "$n_common" "$n_drift" "$LIVE_DB"
  else
    printf 'PASS — s3://%s/%s restores to a database identical to %s.\n' \
      "$BACKUP_BUCKET" "$object" "$LIVE_DB"
  fi
  printf 'restore %ss · drill %ss · scratch database %s dropped.\n\n' "$restore_secs" "$drill_secs" "$DRILL_DB"
  exit 0
fi

printf 'FAIL — %s check(s) differ between %s and the restore of s3://%s/%s.\n' \
  "$failures" "$LIVE_DB" "$BACKUP_BUCKET" "$object"
printf '  %s table(s) with a different row count\n' "$n_bad"
printf '  %s table(s) missing from the restore, %s not in live\n' "$n_missing" "$n_extra"
printf '  %s sample row(s) differing\n' "$sample_bad"
printf 'restore %ss · drill %ss.\n' "$restore_secs" "$drill_secs"
printf '\nIf this database is being written to while the drill runs, re-run with\n'
printf 'DRILL_ALLOW_DRIFT=1, which accepts live > restored and still fails on\n'
printf 'anything else. If it fails there too, the dump is bad.\n\n'
exit 1
