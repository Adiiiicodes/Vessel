# Runbook — database backups and restore

**Owner:** whoever is on call. **Scope:** the `vessel` Postgres database and the
two MinIO buckets. **Added by T113**, because before it this deployment had no
backups of any kind: the only copy of every user, workspace, thread, run, wallet
and ledger row was the `pgdata` volume, one `docker volume rm` from gone.

Every command below is run from the repository root and assumes the stack is up.
`COMPOSE` is spelled out once:

```bash
export COMPOSE="docker compose -f infra/compose/docker-compose.yml"
```

---

## 1. What exists

| | |
|---|---|
| **Where dumps go** | `s3://vessel-backups/db/YYYY-MM-DD/vessel-HHMM.dump` in the stack's MinIO — `pg_dump -Fc`, compressed, `--no-owner --no-privileges` |
| **When** | nightly at `BACKUP_AT` (default **03:30 UTC**), by the `backup` compose service |
| **Retention** | the newest **14 dumps**, counted (`BACKUP_KEEP`), pruned at the end of every run; plus a 14-day lifecycle rule on the bucket as a backstop |
| **Scale** | the database is ~14 MB on disk and a `-Fc` dump of it is ~470 KB, so a full 14-dump window is ~7 MB of object storage |
| **What proves they work** | `scripts/restore-drill.sh` — restores the newest dump into a scratch database and compares every base table row for row (38 today; it reads the list from the catalogue, so a new migration is covered with no edit) |
| **What is NOT backed up** | Redis (`redisdata`), the MinIO buckets themselves, and workspace container volumes (`vsl-ws-*`). See §6 |

The pieces:

```
infra/backup/Dockerfile          postgres:16-alpine + mc, non-root, no repo files
infra/compose/docker-compose.yml the `backup` service (schedule, credentials, bucket)
scripts/backup-entrypoint.sh     verb dispatcher: schedule | backup-now | restore-drill | lifecycle
scripts/backup-loop.sh           the nightly schedule, as a sleep loop
scripts/backup-db.sh             one dump + upload + verify + prune
scripts/restore-drill.sh         the drill (this file's §3)
scripts/backup-lifecycle.sh      the object-storage lifecycle rules (§5)
```

---

## 2. Day-to-day

```bash
# Is the schedule armed, and when does it next fire?
$COMPOSE logs --tail 20 backup

# Take one now, on demand. Exits non-zero if it fails.
$COMPOSE run --rm backup backup-now

# What is in the bucket?
$COMPOSE run --rm backup mc ls --recursive vessel/vessel-backups/db/
```

A healthy log line is one line:

```
2026-09-02T03:36:00Z backup ok object=s3://vessel-backups/db/2026-09-02/vessel-0336.dump bytes=479798 duration=0s kept=3 pruned=0
```

A failing one begins `FAILED` and the on-demand form exits non-zero. **A failing
scheduled run does not stop the container** — it logs and sleeps to the next
slot, which is what makes `restart: unless-stopped` safe here rather than a
crash-loop against a database that is already having a bad day.

---

## 3. The drill — run it before you need it

```bash
bash scripts/restore-drill.sh
```

It fetches the newest dump, restores it into `vessel_restore_drill` (created and
dropped by the script — it never touches `vessel`), compares every base table's
row count and the newest id in `users`, `workspaces`, `threads` and `runs`, and
prints a pass/fail table. It exits non-zero on any difference, so it is usable
as a cron job or a CI step.

If the database is being written to while the drill runs, live counts will be
ahead of the dump and the drill will fail — correctly, because it cannot tell
that from a lossy dump. Re-run it as:

```bash
DRILL_ALLOW_DRIFT=1 bash scripts/restore-drill.sh
```

which accepts `live > restored` as drift and still fails on everything else
(fewer rows live than in the dump, a missing table, a differing sample id).

Other knobs: `DRILL_KEEP=1` leaves the scratch database behind to poke at;
`DRILL_DUMP_OBJECT=db/2026-08-14/vessel-0330.dump` drills a specific dump rather
than the newest — which is also how the failure path is tested (point it at a
truncated object and watch it fail).

---

## 4. THE REAL DISASTER — restoring into `vessel`

Use this when the live database is lost or corrupt. It is deliberately manual,
deliberately not a script, and it **destroys the current contents of `vessel`**.
Read §4.0 before typing anything.

### 4.0 Before you start

- **Take a dump of what is there now, even if it looks like garbage.** A corrupt
  database still holds rows a recovery might want, and the restore below drops
  it. If postgres is up at all: `$COMPOSE run --rm backup backup-now`.
- **Decide which dump.** `$COMPOSE run --rm backup mc ls --recursive vessel/vessel-backups/db/`
  and read the key: it is UTC. Everything written after that timestamp is gone.
- **Tell whoever is using it.** Restoring rolls the platform back in time; runs
  that were in flight will have rows the containers no longer match.

### 4.1 Stop everything that writes

`api`, `hub` and `auth` all hold pools against this database, and a `DROP
DATABASE` with a connection open fails. **`stop`, not `down`** — `down` removes
containers and networks and takes the sandbox subnet with it.

```bash
$COMPOSE stop api hub auth
$COMPOSE ps        # postgres, redis, minio, edge stay up
```

Leave `postgres` and `minio` running: the restore needs both.

### 4.2 Fetch and check the dump

```bash
$COMPOSE run --rm -T backup sh -c '
  mc --quiet alias set vessel "$MINIO_ENDPOINT" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" &&
  mc ls --recursive vessel/vessel-backups/db/ | tail -5'
```

Then prove the one you picked is restorable **before** you drop anything —
this is exactly what the drill does, so use the drill:

```bash
DRILL_DUMP_OBJECT=db/<DATE>/vessel-<HHMM>.dump DRILL_ALLOW_DRIFT=1 bash scripts/restore-drill.sh
```

If that does not pass, pick an older dump. Do not proceed on a dump that has not
restored once.

### 4.3 Restore into `vessel`

```bash
$COMPOSE run --rm -T --env DUMP=db/<DATE>/vessel-<HHMM>.dump backup sh -c '
  set -eu
  mc --quiet alias set vessel "$MINIO_ENDPOINT" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY"
  mc --quiet cp "vessel/$BACKUP_BUCKET/$DUMP" /tmp/restore.dump

  # Kill anything still connected, then recreate the database empty. WITH
  # (FORCE) is Postgres 13+ and is the difference between this working and
  # "database is being accessed by other users".
  psql --dbname=postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS vessel WITH (FORCE);"
  psql --dbname=postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE vessel;"

  # --single-transaction: it either all lands or none of it does. There is no
  # state worse to be in than half-restored.
  pg_restore --dbname=vessel --no-owner --no-privileges --single-transaction /tmp/restore.dump
  echo RESTORED
'
```

### 4.4 Check the schema is where the code expects it

The dump carries the schema as of the moment it was taken. If the code has moved
on since, the migrator has work to do — and if it does not, it says so and
changes nothing. Either answer is fine; a *failure* here is not.

```bash
$COMPOSE start api
$COMPOSE exec api node dist/migrate.js
$COMPOSE run --rm -T backup psql -c \
  'select version, applied_at from schema_migrations order by version desc limit 5;'
```

Sanity, in the same breath — these are the four tables the drill samples:

```bash
$COMPOSE run --rm -T backup psql -c \
  'select (select count(*) from users) users,
          (select count(*) from workspaces) workspaces,
          (select count(*) from threads) threads,
          (select count(*) from runs) runs;'
```

### 4.5 Start the rest, and check the front door

```bash
$COMPOSE start hub auth
$COMPOSE ps
curl -sS -o /dev/null -w '%{http_code}\n' -k https://api.vessel.localhost/health/ready
```

### 4.6 Afterwards

- **Redis was not restored and does not match.** Run replay buffers
  (`md:gen:replay:{runId}`), preview targets (`preview:target:{id}`) and warm
  pool state now describe workspaces the database no longer knows about. Runs
  that were in flight at dump time are rows in `runs` with no driver behind
  them; they will sit in `queued`/`running` for ever. Mark them:
  `update runs set status='failed', termination_reason='restored_from_backup'
   where status in ('queued','running');`
- **Container state was not restored either.** `project_containers` rows may
  name containers that no longer exist, and containers may exist that no row
  names. The reaper handles the second; the first surfaces as a workspace that
  will not open and is fixed by provisioning it again.
- **Write down what was lost** — the window between the dump's UTC timestamp and
  the failure — and record it with the incident. It is the number that decides
  whether 03:30 daily is often enough.

---

## 5. Object-storage lifecycle

Applied by `scripts/backup-lifecycle.sh`, which imports a whole lifecycle
document per bucket rather than adding rules one at a time — so re-running it is
a no-op instead of leaving duplicates:

```bash
$COMPOSE run --rm backup lifecycle          # apply, then print what MinIO accepted
```

What MinIO accepted, read back with `mc ilm rule ls`:

| Bucket | Rule id | Prefix | Expiry | Why |
|---|---|---|---|---|
| `vessel-backups` | `vessel-backups-db-expire-14d` | `db/` | **14 days** | belt and braces beside the count-based prune |
| `vessel-artifacts` | `vessel-artifacts-figma-expire-90d` | `figma/` | **90 days** | re-hosted copies; Figma's own URLs expire in 14–30 days, so the copy already outlives its source |
| `vessel-artifacts` | `vessel-artifacts-attachments-expire-365d` | `attachments/` | **365 days** | thread history — a person put this image in a conversation and the transcript is durable |

Incomplete multipart uploads are handled by MinIO itself, not by a rule:
`mc admin config get <alias> api` reports `stale_uploads_expiry=24h` and
`stale_uploads_cleanup_interval=6h`, so an unfinished upload is gone within a
day. See below for why there is no rule.

**Three things about this table that are not obvious.**

**There is no separate attachments bucket.** `vessel-artifacts` holds three
unrelated kinds of object under three key shapes — `<userId>/<projectId>/<genId>.zip`,
`figma/…`, `attachments/…` — because `uploadZipBufferToSupabase` and
`uploadAssetBuffer` both route through the same `artifactBucket`.

**So "generated zips expire after 90 days" is not installed, and could not be.**
S3 lifecycle filters match a prefix and cannot negate; when two rules match one
object the shorter expiry wins. A bucket-wide 90-day rule would therefore delete
every thread attachment at 90 days too, and `GET /attachments/:id/content` would
start failing on any thread older than a quarter — silent data loss dressed as
housekeeping. The unblocking change is to re-key zips under `artifacts/` in
`StorageService`, after which the rule is one more entry in
`scripts/backup-lifecycle.sh`. It is written out in full in that file's header.

**`AbortIncompleteMultipartUpload` cannot be set through `mc` at all**, so the
7-day abort rule that would normally sit beside these is absent. Measured on
`RELEASE.2025-08-13T08-35-41Z`: a rule carrying only that action is refused
("The XML you provided was not well-formed or did not validate against our
published schema" — the server rejecting a rule with no action, because mc
dropped the only one); a rule carrying it *alongside* an `Expiration` imports
"successfully" and the very next `mc ilm rule export` shows the clause gone; and
`mc ilm rule add` has no flag for it. A rule that looks accepted while doing
nothing is worse than no rule. **This is why `backup-lifecycle.sh` prints
`mc ilm rule ls` after every import — never trust the import's own success
message.** Against a real S3 backend, which has no stale-upload sweeper, this
becomes one `PutBucketLifecycleConfiguration` call and the body is in the
script's header.

**And the backups rule has a sharp edge worth knowing before it cuts.** If the
backup job stops running, the prune stops with it but the 14-day lifecycle rule
does not: fourteen days after the last successful dump the bucket is empty. That
is correct behaviour for a retention policy and the wrong thing to discover
during a restore. The defence is an alert on the age of the newest object in
`vessel-backups`, not a longer number.

---

## 6. What is still not backed up

Named so it is not mistaken for covered:

- **Redis.** `appendonly yes` gives it durability across a restart, and nothing
  copies `redisdata` anywhere. Everything in it is either derivable (replay
  buffers, container caches) or a session somebody can re-establish by signing
  in, which is why it is acceptable — not because it is safe.
- **The MinIO buckets.** `vessel-backups` lives in the same MinIO, on the same
  disk, in the same `miniodata` volume as the artifacts it is meant to outlive.
  **A dump in the same failure domain as the database is not off-site.** It
  survives `docker volume rm pgdata`, a bad migration and a `DROP TABLE`; it
  does not survive this laptop's disk. Copying `vessel-backups` to real S3 (or
  to `~` on a different machine) is a follow-up and is recorded as one.
- **Workspace container volumes** (`vsl-ws-*`). By design — a workspace's files
  are a git repository inside the container and the platform's position is that
  anything worth keeping is pushed.
