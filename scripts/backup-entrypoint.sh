#!/usr/bin/env bash
# Verb dispatcher for the `backup` compose service.
#
# It exists so that the commands in the runbook read like the thing they do —
#
#   docker compose run --rm backup backup-now
#   docker compose run --rm backup restore-drill
#   docker compose run --rm backup lifecycle
#
# — rather than like a path into a bind mount. It lives in scripts/ with the
# rest of the job rather than being baked into the image, so that adding a verb
# is an edit, not a rebuild (see infra/backup/Dockerfile on why nothing is
# COPYed in).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

verb="${1:-schedule}"
if [ "$#" -gt 0 ]; then shift; fi

case "$verb" in
  schedule)      exec "$here/backup-loop.sh" "$@" ;;
  backup-now)    exec "$here/backup-db.sh" "$@" ;;
  restore-drill) exec "$here/restore-drill.sh" "$@" ;;
  lifecycle)     exec "$here/backup-lifecycle.sh" "$@" ;;
  # An escape hatch for a human with a question, and the reason it is explicit
  # rather than a catch-all: a catch-all turns a MISSPELLED verb into a silently
  # successful `exec` of something else, and the failure mode of a backup job
  # that silently did nothing is the whole problem this task exists to fix.
  # `mc` gets its alias set first, so that
  #   docker compose run --rm backup mc ls vessel/vessel-backups/db/
  # works in a THROWAWAY container. mc keeps aliases in $HOME/.mc, which is not
  # a mount, so a fresh container has none and every ad-hoc listing would
  # otherwise answer "Unable to parse the provided url" — a confusing way to
  # find out the bucket is fine. psql, pg_dump and pg_restore need no equivalent:
  # libpq reads the PG* variables the service already sets.
  mc)
    mc --quiet alias set "${MC_ALIAS:-vessel}" \
      "$MINIO_ENDPOINT" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null
    exec mc "$@"
    ;;
  sh|bash|psql|pg_dump|pg_restore) exec "$verb" "$@" ;;
  *)
    printf 'backup-entrypoint: unknown verb %q\n' "$verb" >&2
    printf 'usage: schedule | backup-now | restore-drill | lifecycle | sh\n' >&2
    exit 64
    ;;
esac
