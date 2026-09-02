#!/usr/bin/env bash
# Object-storage lifecycle rules for the two buckets this deployment writes to.
#
#   docker compose -f infra/compose/docker-compose.yml run --rm backup lifecycle
#
# IDEMPOTENT BY CONSTRUCTION: it imports a whole lifecycle document per bucket
# rather than adding rules one at a time. `mc ilm rule add` invents a random id
# on every call, so running it twice leaves two identical rules and running it
# ten times leaves ten; `mc ilm rule import` REPLACES the configuration, so this
# file is the single statement of what the rules are and re-running it is a
# no-op. Rule ids are written by hand for the same reason — a rule you cannot
# name in a bug report is a rule nobody will ever remove.
#
# ── WHAT IS AND IS NOT EXPRESSIBLE HERE, which is the interesting part ──────
#
# The task this implements asked for "artifacts expire after 90 days" against an
# artifacts bucket and an attachments bucket. THERE IS ONLY ONE BUCKET. Reading
# apps/api/src/services/sandbox/storage.service.ts: `uploadZipBufferToSupabase`
# and `uploadAssetBuffer` both route through `artifactBucket`, so
# `vessel-artifacts` holds three unrelated kinds of object under three key
# shapes:
#
#   <userId>/<projectId>/<generationId>.zip   generated-app build output
#   figma/<userId>/<projectId>/...            re-hosted Figma assets
#   attachments/<userId>/<uuid>.<ext>         images a person put in a thread
#
# S3 lifecycle filters match a PREFIX and have no negation, and when two rules
# match one object the SHORTER expiry wins. So a bucket-wide 90-day rule — the
# literal reading of the request — would also delete every thread attachment at
# 90 days, and `GET /attachments/:id/content` would start 500ing on any thread
# older than a quarter. That is a silent data loss dressed as housekeeping, so
# it is not installed.
#
# What IS installed is every rule that can be written without that side effect,
# and the zip rule is left out and named rather than approximated:
#
#   THE MISSING RULE, and the one-line change that unblocks it. Generated zips
#   have no distinguishable prefix — their first path segment is a user id — so
#   there is no filter that selects them. Re-key them under `artifacts/` in
#   `uploadZipBufferToSupabase` (plus the matching read paths, which all go
#   through the same `zipKey` the row stores) and this becomes expressible:
#
#     {"ID":"vessel-artifacts-zips-expire-90d","Status":"Enabled",
#      "Filter":{"Prefix":"artifacts/"},"Expiration":{"Days":90}}
#
#   That change is in apps/**, which T113 does not own. It is recorded in
#   .agent/memory.md as the follow-up.
#
# ── THE SECOND MISSING RULE: aborting incomplete multipart uploads ─────────
#
# `AbortIncompleteMultipartUpload` CANNOT BE SET THROUGH mc in this release
# (RELEASE.2025-08-13T08-35-41Z), and it fails in the more annoying of the two
# possible ways. Measured, on this deployment:
#
#   * a rule carrying only that action is REFUSED — "The XML you provided was
#     not well-formed or did not validate against our published schema" — which
#     is the server rejecting a rule with no action in it;
#   * a rule carrying it ALONGSIDE an Expiration imports "successfully" and the
#     very next `mc ilm rule export` shows only the Expiration. mc's JSON reader
#     drops the clause on the floor and reports success.
#   * `mc ilm rule add` has no flag for it at all (--expire-days,
#     --transition-days, --noncurrent-*, and nothing else).
#
# So a 7-day abort rule cannot be written here, and a rule that appears to have
# been accepted while doing nothing would be worse than not writing it. IT DOES
# NOT NEED TO BE: MinIO sweeps stale multipart uploads server-side and this
# deployment is already stricter than the 7 days that were asked for —
#
#   $ mc admin config get <alias> api
#     ... stale_uploads_expiry=24h  stale_uploads_cleanup_interval=6h ...
#
# — so an upload nobody finished is gone within 24-30 hours, bucket-wide, with
# no rule to maintain. If it ever has to be a bucket rule (a real S3 backend,
# say, which has no such sweeper), it is one PutBucketLifecycleConfiguration
# call and the body is:
#
#   {"ID":"vessel-abort-mpu-7d","Status":"Enabled","Filter":{"Prefix":""},
#    "AbortIncompleteMultipartUpload":{"DaysAfterInitiation":7}}
set -Eeuo pipefail

ARTIFACT_BUCKET="${MINIO_BUCKET:-vessel-artifacts}"
BACKUP_BUCKET="${BACKUP_BUCKET:-vessel-backups}"
MC_ALIAS="${MC_ALIAS:-vessel}"

log() { printf '%s lifecycle %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"; }

: "${MINIO_ENDPOINT:?MINIO_ENDPOINT is required}"
: "${MINIO_ACCESS_KEY:?MINIO_ACCESS_KEY is required}"
: "${MINIO_SECRET_KEY:?MINIO_SECRET_KEY is required}"

mc --quiet alias set "$MC_ALIAS" "$MINIO_ENDPOINT" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null
mc --quiet mb -p "$MC_ALIAS/$BACKUP_BUCKET" >/dev/null
mc --quiet mb -p "$MC_ALIAS/$ARTIFACT_BUCKET" >/dev/null

tmp="$(mktemp -d -t vessel-ilm-XXXXXX)"
trap 'rm -rf "$tmp"' EXIT

# ── vessel-backups ─────────────────────────────────────────────────────────
# BELT AND BRACES, and the braces are scripts/backup-db.sh's count-based prune.
# The two disagree in exactly one situation and it is worth writing down: if the
# job stops running, the prune stops running with it and this rule keeps
# deleting, so fourteen days after the last successful dump the bucket is empty.
# That is the correct behaviour for a retention policy and the WRONG discovery
# to make during a restore, which is why the real defence is an alert on the
# backup job's age rather than a longer number here. Widen it by editing the
# Days below if this deployment ever runs without one.
cat > "$tmp/backups.json" <<'JSON'
{
  "Rules": [
    {
      "ID": "vessel-backups-db-expire-14d",
      "Status": "Enabled",
      "Filter": { "Prefix": "db/" },
      "Expiration": { "Days": 14 }
    }
  ]
}
JSON

# ── vessel-artifacts ───────────────────────────────────────────────────────
# figma/ at 90 days: these are COPIES. The ingestion path re-hosts them because
# Figma's own S3 URLs expire in 14-30 days, so a 90-day copy already outlives
# its source by two months and anything still referencing one has a workspace
# that can re-ingest.
#
# attachments/ at 365 days rather than 90: this is thread history. A person
# pasted the image into a conversation and the transcript is durable, so the
# image should be too; a year is a retention window somebody chose, where 90
# days would be a number this file picked up by accident.
#
# Incomplete multipart uploads are covered by MinIO's own 24-hour sweeper
# rather than by a rule here — see the header.
cat > "$tmp/artifacts.json" <<'JSON'
{
  "Rules": [
    {
      "ID": "vessel-artifacts-figma-expire-90d",
      "Status": "Enabled",
      "Filter": { "Prefix": "figma/" },
      "Expiration": { "Days": 90 }
    },
    {
      "ID": "vessel-artifacts-attachments-expire-365d",
      "Status": "Enabled",
      "Filter": { "Prefix": "attachments/" },
      "Expiration": { "Days": 365 }
    }
  ]
}
JSON

apply() {
  local bucket="$1" doc="$2"
  log "importing ${bucket}"
  mc ilm rule import "${MC_ALIAS}/${bucket}" < "$doc"
}

apply "$BACKUP_BUCKET" "$tmp/backups.json"
apply "$ARTIFACT_BUCKET" "$tmp/artifacts.json"

# READ BACK WHAT MINIO ACTUALLY ACCEPTED, rather than what was sent — and this
# is not ceremony. An `mc ilm rule import` that answers "imported successfully"
# can still have silently dropped a clause on the way to XML (that is exactly
# how the missing abort rule above was found). A rule the server rewrote or
# discarded is a rule that is not doing what this file says it does.
echo
log "accepted on ${BACKUP_BUCKET}:"
mc ilm rule ls "${MC_ALIAS}/${BACKUP_BUCKET}"
echo
log "accepted on ${ARTIFACT_BUCKET}:"
mc ilm rule ls "${MC_ALIAS}/${ARTIFACT_BUCKET}"
