# Runbook — operating the Vessel stack

**Scope:** the ten-container development deployment in
`infra/compose/docker-compose.yml`, the workspace containers it spawns, and the
scheduled jobs inside the API. Backups and the disaster restore have a runbook
of their own — [`runbook-restore.md`](runbook-restore.md) — and this file points
at it rather than repeating it.

Every command is run from the repository root. `COMPOSE` is spelled out once:

```bash
export COMPOSE="docker compose -f infra/compose/docker-compose.yml"
```

**Two standing rules on this host, before anything below.**

1. **Take the build lock.** More than one agent or terminal builds here.
   `flock /tmp/vessel-build.lock <command>` around every `docker build` and
   every `compose build`. Two concurrent image builds on a 15 GB laptop is how
   a build ends in ENOSPC and takes a running workspace's dev server with it.
2. **Check disk before you build, and reclaim after.** `df -h /` — the disk
   runs at 92–99% full from data that is not Docker's, and the build cache
   regrows ~13 GB per round of image builds. `bash scripts/docker-clean.sh`
   prunes the build cache, dangling layers, exited test workspaces older than
   two hours and orphaned `vsl-ws-*` volumes. It never touches a running
   container or a named image.

---

## 1. Deploy

### The whole stack

```bash
bash scripts/docker-clean.sh
flock /tmp/vessel-build.lock $COMPOSE --profile web up -d --build
$COMPOSE ps
$COMPOSE exec api node dist/migrate.js        # after any migration lands
curl -sk -o /dev/null -w '%{http_code}\n' https://api.vessel.localhost/health/ready
```

`--profile web` is opt-in: a backend deploy does not need a Next dev server
eating a core. Leave it off and `app.vessel.localhost` answers a deliberate 502
that names the command to start it.

### One service at a time

This is the normal case — the whole stack is rarely what changed.

| service | rebuild | restart only | notes |
|---|---|---|---|
| `api` | `flock /tmp/vessel-build.lock $COMPOSE build api && $COMPOSE up -d api` | `$COMPOSE restart api` | context is the repo root; ~1.7 GB image. `docker image prune -f` afterwards — the old one is dangling |
| `auth` | `flock … $COMPOSE build auth && $COMPOSE up -d auth` | `$COMPOSE restart auth` | context is `apps/auth` only; 32 MB image, seconds to build |
| `hub` | `flock … $COMPOSE build hub && $COMPOSE up -d hub` | `$COMPOSE restart hub` | context is `apps/hub` only. **A restart drops every open editor socket.** Caddy gives live sockets 30 s to drain on a *config* reload; a container restart gives them none |
| `web` | `flock … $COMPOSE --profile web up -d --build web` | `$COMPOSE restart web` | after a **dependency** change add `--force-recreate -V` so the `web_node_modules` volume is renewed; otherwise the image's install is shadowed by a stale volume |
| `edge` | nothing to build — stock Caddy | `$COMPOSE restart edge` | validate first: `docker run --rm -v "$PWD/infra/edge/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2-alpine caddy validate --config /etc/caddy/Caddyfile`. A malformed Caddyfile fails at container start, which is far too late |
| `backup` | rarely | `$COMPOSE restart backup` | `scripts/` is bind-mounted read-only, so a script change needs **no** build — just a restart to re-arm the loop |
| `docker-proxy` | never | `$COMPOSE up -d docker-proxy` | pinned tag; changing it changes the security boundary (§4.8) |
| `postgres` `redis` `minio` | never | `$COMPOSE up -d <svc>` | see §3 before you touch Postgres' credentials |

### The workspace image

```bash
bash scripts/docker-clean.sh
df -h /            # want > 8 GB free
flock /tmp/vessel-build.lock \
  docker build -t vessel/sandbox-base:dev -f sandbox/base/Dockerfile .
docker builder prune -af       # it leaves ~9 GB of cache behind
```

**The context is the repository root — the trailing `.`.** The Dockerfile copies
`packages/astra` (the agent harness, compiled in an `agent-build` stage on
Node 24), `sandbox/skills` and `sandbox/templates` as well as its own
directory, and BuildKit reads `sandbox/base/Dockerfile.dockerignore` so this
image and the API image can want opposite things from one root. Given
`sandbox/base` as the context it fails on
`failed to compute cache key: … "/sandbox/base/pkg-shim.sh": not found`.
`.github/workflows/ci.yml`'s `build the sandbox base image` step uses the same
root context.

**Never build this while a workspace is running.** It is the largest build here
(~2 GB of content) and it has taken the host to zero bytes free, at which point
a running workspace's bundler logs `ENOSPC` and starts serving a page whose
chunks 404. Stop the warm spare first:

```bash
docker stop $(docker ps -q --filter label=vessel.runner=true)
```

A workspace already running keeps the image it was created from. New containers
— including the warm pool's next spare — pick the new one up on their own.

### After any deploy

```bash
$COMPOSE ps                                  # every service Up, api/auth/hub/edge healthy
$COMPOSE logs --tail 50 api | grep -i 'error\|fatal' || echo clean
curl -sk -o /dev/null -w '%{http_code}\n' https://api.vessel.localhost/health/ready   # 200
curl -sk -o /dev/null -w '%{http_code}\n' https://api.vessel.localhost/health/hub     # 200
curl -sk -o /dev/null -w '%{http_code}\n' https://api.vessel.localhost/projects       # 401
```

The `401` matters as much as the two `200`s: `route-guard.ts` is deny-by-default,
so it proves the request reached the API rather than the edge's error page.

---

## 2. Roll back

### Code

**`git revert`, never `reset`, never `--amend`, never a force push.** The
history here is the project's record and several agents build on top of it.

```bash
git revert --no-edit <sha>            # or a range: <old>..<new>
flock /tmp/vessel-build.lock $COMPOSE build <service>
$COMPOSE up -d <service>
```

Rolling back the *stack config* alone (compose file, Caddyfile, an env value)
needs no build at all — revert and `$COMPOSE up -d`, which recreates only the
containers whose configuration hash changed.

### The database

**The migration runner is forward-only.** Down migrations exist and are
deliberately not automated: `migrations/rollback/NNNN_*.down.sql`, one per
migration since 0007, applied by hand. The runner's flat `readdir` ignores the
subdirectory, which is what keeps a rollback from being applied by accident.

```bash
# 1. Prove you can get back. THIS FIRST, ALWAYS.
bash scripts/restore-drill.sh                       # ~8 s end to end

# 2. Stop what writes. `stop`, NOT `down` — `down` removes the pinned
#    172.31.0.0/16 sandbox network with it.
$COMPOSE stop api hub auth

# 3. Apply the down migration.
$COMPOSE exec -T postgres psql -v ON_ERROR_STOP=1 -U vessel -d vessel \
  < migrations/rollback/0012_scheduler_jobs.down.sql

# 4. Check, then bring the writers back.
$COMPOSE exec -T postgres psql -U vessel -d vessel \
  -c 'select version from schema_migrations order by version desc limit 5;'
$COMPOSE start api hub auth
```

**`0007_workspaces_threads_runs.down.sql` is the sharp one.** It reverses a
reshape, not a rename — `workspaces` back to `projects`, `thread_messages` back
to `project_messages`, `threads` and `runs` dropped. It round-trips (verified),
and a full-fidelity pre-0007 dump is the safer answer if one is still in the
bucket.

**Rolling code back past a migration is the case to think about, not the
migration itself.** An older API against a newer schema is usually fine — the
`projects`/`project_messages` compatibility views exist for exactly this — but a
*newer* API against an older schema is not, and nothing checks it for you.

### Restore

Losing the database is not a rollback. Go to
[`runbook-restore.md` §4](runbook-restore.md) and follow it as written. The two
things people get wrong there:

- **`$COMPOSE stop api hub auth` — stop, not down.**
- **Prove the dump with the drill *before* dropping the live database**, not
  after. `DRILL_DUMP_OBJECT=db/<DATE>/vessel-<HHMM>.dump bash scripts/restore-drill.sh`.

---

## 3. Backups, retention and the scheduled jobs

### Backups

| | |
|---|---|
| **What** | `pg_dump -Fc --no-owner --no-privileges` of the `vessel` database |
| **When** | nightly at `BACKUP_AT`, default **03:30 UTC**, by the `backup` service — a sleep loop, not cron, so `$COMPOSE logs backup` actually shows the schedule and one line per run |
| **Where** | `s3://vessel-backups/db/YYYY-MM-DD/vessel-HHMM.dump` in the stack's own MinIO |
| **Retention** | the newest **14 dumps, counted** — not 14 days aged. A laptop closed for three weeks would have nothing inside an age window |
| **Size** | ~470 KB per dump against ~14 MB on disk |
| **On demand** | `$COMPOSE run --rm backup backup-now` (exits non-zero on failure) |
| **Proof** | `bash scripts/restore-drill.sh` — restores the newest dump into a scratch database, compares every base table's row count plus sample ids, ~8 s. **Run it after any migration.** |

**The biggest remaining hole: the backups are not off-site.** `vessel-backups`
lives in the same MinIO, on the same disk, in the same `miniodata` volume as
what it is meant to outlive. It survives `docker volume rm pgdata`, a bad
migration and a `DROP TABLE`. It does not survive this laptop's disk. Redis and
workspace volumes are not backed up at all — the first because everything in it
is derivable or re-establishable, the second by design.

**Object-storage lifecycle** (`$COMPOSE run --rm backup lifecycle`, idempotent —
it imports a whole document per bucket):

| bucket | prefix | expiry |
|---|---|---|
| `vessel-backups` | `db/` | 14 days |
| `vessel-artifacts` | `figma/` | 90 days |
| `vessel-artifacts` | `attachments/` | 365 days |

Generated zips have **no** rule and cannot get one until they are re-keyed under
`artifacts/`: S3 lifecycle filters cannot negate a prefix, so a bucket-wide rule
would delete thread attachments too. And **always read rules back with
`mc ilm rule ls`** — `AbortIncompleteMultipartUpload` imports "successfully"
through `mc` and is silently dropped.

### The scheduled jobs

Every tick in `apps/api/src/plugins/scheduler.ts` runs under `withLeaderLock`
(`apps/api/src/utils/leader-lock.ts`). **Do not add a `setInterval` to that
plugin without it.** Eight jobs:

| job | what it does |
|---|---|
| monthly PAYG | closes the pay-as-you-go period |
| subscription expiry | expires lapsed subscriptions |
| abandoned checkout | reaps checkouts nobody finished |
| projects janitor | flips a workspace wedged in `generating` for over 60 minutes to `failed` |
| attachment janitor | deletes orphaned uploads |
| container reaper | stops workspaces nobody has heartbeated |
| compute meter | charges `COMPUTE_CREDITS_PER_INTERVAL` per running container per `COMPUTE_METER_INTERVAL_MINUTES` (default 1 / 15) |
| retention sweep | hourly; §below |

It is **two** mechanisms and both are needed: a `pg_try_advisory_lock` for
mutual exclusion, and a claim row in `scheduler_jobs` (migration 0012) for
once-per-interval across instances whose timers are staggered. The lock alone
would have let three instances through — every skip observed in the live proof
was `reason:"not_due"`, never `reason:"locked_elsewhere"`.

**Retention deletes from four tables and never from the financial two.**

| table | rule |
|---|---|
| `generation_events` | older than `EVENTS_RETENTION_DAYS` (14) **and** whose run is not queued/running — age alone would delete the front of a run somebody is still streaming |
| `sessions` | `expires_at < now()`, no grace |
| `workspace_sessions` | unheartbeaten for 24 h |
| `file_locks` | expired more than `EXPIRED_LOCK_GRACE_HOURS` (1) ago — the hub sweeps and broadcasts `file:unlocked` every 60 s, and a silent delete inside that window leaves clients rendering a lock nobody holds |

`usage_events` and `ledger_transactions` are **never** pruned, and that is a
decision. `usage_events.idempotency_key` is the idempotency store for money —
deleting an old row re-arms the charge, and the compute meter's key is a pure
function of the clock, so the key space comes round again by construction. The
job counts rows older than `LEDGER_RETENTION_DAYS` (180) and logs the number.

---

## 4. Failures this system actually produces

Each one below has been seen on this deployment. The **signature** is what you
will find; the **fix** is what to do.

### 4.1 Every page answers 502 after hanging for a minute — the web container's Turbopack cache is corrupt

**Signature.** `$COMPOSE logs web` fills with Rust panics out of
`turbo-tasks-backend` — `inner_of_uppers_lost_follower is not able to remove
follower TaskId …`. Requests to `app.vessel.localhost` hang and then 502 at the
edge rather than failing. It follows an `ENOSPC`, and it has also happened three
times on its own.

**Fix.**

```bash
WIPE_WEB_CACHE=1 bash scripts/docker-clean.sh
```

That empties `/app/.next-web` **inside** the container and restarts it. Two
things about the path that were learned the hard way and are now in the script:
the cache moved out of the bind mount, so the old `apps/web/.next` holds nothing
and wiping it reports success while changing nothing; and `/app/.next-web` is
itself a mount point, so the *directory* cannot be removed — only its contents.

### 4.2 `docker images` is empty and the build "did not happen" — the wrong daemon

**Signature.** The Docker Desktop GUI, or a CLI session started after Desktop
launched, shows none of this project's images or containers.

**Cause.** There are two contexts on this host. `default` →
`unix:///var/run/docker.sock` is the system daemon and holds **everything** in
this project. `desktop-linux` → `~/.docker/desktop/docker.sock` is Docker
Desktop's own daemon with a **separate, empty image store**, and Desktop flips
the CLI context to it on start.

**Fix.** `docker context use default`. Desktop's GUI reads its own daemon
regardless, so the CLI is the source of truth here — `docker --context default
ps` settles any argument.

### 4.3 `net::ERR_NETWORK_CHANGED` in the browser seconds after a workspace is created

**Signature.** A navigation or fetch dies within seconds of a create — most
often the RSC fetch behind `router.push('/project/<id>')`, sometimes the
`POST /workspaces` itself. Four of six attempts saw it in one measured session.

**Cause.** **A host fact, not a product one.** Every container that comes up
attaches a veth to the host, and Chromium reads that as a network change and
cancels in-flight requests.

**Fix.** Retry — both halves. Retry the navigation, and retry the submit only
after reading `GET /workspaces`, so that a second click cannot boot a second
container. There is nothing to fix in the platform.

### 4.4 Internal 429s — the API rate-limiting its own hub (`rl:` keys)

**Signature.** `429`s in the API log for
`POST /internal/workspaces/:id/heartbeat` with `user-agent: Go-http-client/1.1`,
while no client reports being throttled. Counted under load: 0 at 50 sockets,
4 at 100, 54 at 150, **104 at 200**.

**Cause.** `plugins/rate-limit.ts` counts every request into `rl:<ip>` at 100
per 60 s. The hub is one container with one IP and heartbeats once per socket
join and then per connection on a timer, so every user opening a workspace spent
a unit of a budget meant to bound an anonymous attacker. A refused heartbeat is
what keeps a workspace out of the reaper's hands — so the busiest workspaces
were the ones that stopped being renewed.

**Fixed** in `plugins/rate-limit-bypass.ts`: `/internal/` joins `/health` in the
bypass list (every route under it authenticates with `x-internal-token` and a
`timingSafeEqual`). Re-run at 200 sockets: **0**. If you see it again, look for
a *new* internal caller that is not under that prefix.

**Related, and not a defect:** the same `rl:{ip}:{path}` key shape is a contract
between the TypeScript limiter and the Go auth service's. A client that trips
the login limit bans itself for the window; `docker exec vessel-redis-1 redis-cli
--scan --pattern 'rl:*'` shows who, and deleting the key lifts it.

### 4.5 A create fails at ~200 s with "Dev server did not become ready"

**Signature.** `workspace_create_provision_failed`, `Dev server did not become
ready on port 3000 within 180000ms`, workspace marked `failed`, container and
volume destroyed — and the next create on the same host succeeds.

**Cause.** A sandbox container is capped at **half a core**
(`CONTAINER_CPU_QUOTA=50000`), so a `web-blank` first compile is
`✓ Compiled / in 153.5s` and writes nothing to its log for the whole duration.
`waitForDevServerReady` only extends its budget when the bundler log *moved* in
the last ~7.5 s, which one `○ Compiling …` line does not do.

**Fixed** by pinning `PREVIEW_READY_TIMEOUT_MS: "300000"` in the compose file
(the default is 180 s and sits inside the measured range). If provisions start
failing again, read the container's `/app/.dev.log` before touching anything
else — the number in it is the answer.

### 4.6 The preview pane shows raw JSON: `{"error":"Preview not available","reason":"not_registered"}`

**Signature.** The pane mounts, and the iframe holds that JSON instead of the
app. The dev server behind it is healthy. One measured run sat like this for
eight minutes.

**Cause.** The pane mounted the frame as soon as *status* said ready; the
preview **lane** registers separately and can lag. The frame's content is
cross-origin, so the pane cannot see what it loaded.

**Fix now:** press `preview-reload`. **Fixed structurally** in T112 —
`GET /workspaces/:id/status` carries `preview: {registered, source, lanes}` and
the pane waits for both yeses. A `502` on a preview host means something else
entirely: the proxy never bound, which means `PREVIEW_HOST_SUFFIX` is unset.

### 4.7 Sign-in works and every subsequent request is 401

**Signature.** `POST /auth/login` returns tokens; every Bearer call to the API
answers 401.

**Cause.** Issuer mismatch. authd SIGNS the issuer; the API and the hub both
PIN it when they verify, and nothing fails at boot — the first symptom is a 401
on every request after a successful sign-in. Historically this was a default
disagreement (the API compiled in `microdolphin`, both Go services `vessel`);
all three now default to `vessel`, so the remaining way to produce it is a
`JWT_ISSUER` set for some services and not others, or changed under a running
authd while old tokens are still in browsers.

**Fix.** `pnpm doctor` — its CROSS-SERVICE DEFAULTS table is exactly this check,
and it names any shared key whose compiled-in defaults differ. Then set
`JWT_ISSUER` explicitly in the repo-root `.env` (compose hands that one file to
all three) and `$COMPOSE up -d auth hub api`. Tokens minted under the old issuer
stay invalid; sign in again.

### 4.8 A Docker call starts answering 403

**Signature.** A container create, exec, image or volume operation fails with
403 and nothing in the API changed to explain it.

**Cause.** `docker-proxy` is an haproxy with an allow-list derived from the
calls the code actually makes: CONTAINERS, EXEC, IMAGES, BUILD, VOLUMES,
NETWORKS, POST, PING, VERSION. Everything else — INFO and EVENTS included — is
an explicit `0`. A new Docker call outside that set is refused.

**Fix.** `$COMPOSE logs docker-proxy` names the exact path. Widen the list only
with the same justification the existing entries carry, in the compose file's
own comment block. And when bumping the proxy's pinned tag, re-apply the three
timeout lines in `infra/docker-proxy/haproxy.cfg.template` — upstream's `10m`
cuts hijacked `docker exec -i -t` terminals and the log-tailer stream, both of
which are supposed to outlive ten minutes.

### 4.9 The whole stack is Exited after a laptop resume or a Docker upgrade

**Signature.** `$COMPOSE ps` shows everything Exited; the app is simply gone.
Indistinguishable from never having been built.

**Fix.** `$COMPOSE --profile web start`. Every service carries
`restart: unless-stopped` precisely for this, but a deliberate `compose stop`
is honoured — so if somebody stopped it, it stays stopped.

### 4.10 Every client authenticates and then loses its socket at exactly 4429

**Signature.** WebSocket close code **4429**, `evicting slow consumer` in the
hub's log, at 150+ sockets spread over one or two rooms.

**Cause.** `HUB_SEND_BUFFER` is 256 frames. At 75–100 peers in one room a
connection receives ~285 frames/second, so the buffer is 0.9 s of slack, and any
client that stalls longer is dropped. **This is T066's design working, not a
defect** — the alternative is an unbounded queue. Raise `HUB_SEND_BUFFER` to
trade memory for tolerance, or split the room.

### 4.11 The database refuses every client after a credential rotation

**Signature.** `password authentication failed for user "vessel"` from api, auth
and hub at once, immediately after `gen-dev-secrets.sh --force-datastore`.

**Cause.** **`POSTGRES_PASSWORD` is read at initdb and never again.** On any
`pgdata` volume that already exists, writing a new password changes nothing on
the server and everything on the clients.

**Fix.** The generator prints the `ALTER USER` that reconciles them, and it must
arrive on **stdin** — `psql -c` does not substitute psql variables and answers
`syntax error at or near ":"`. MinIO is different: it reads its root credentials
on every boot, so rotating it is `up -d minio` plus a restart of its clients.

### 4.12 Disk

**Signature.** Anything, at any layer. The one that costs the most time is a
running workspace logging `ENOSPC … [webpack.cache.PackFileCacheStrategy]` and
then serving a 200 page whose client chunks all 404 — every host-side health
check says the workspace is fine, because `GET /` answers 200.

**Fix.** `bash scripts/docker-clean.sh`, then restart the workspace so its
bundler rebuilds. Prevention is the discipline at the top of this file: check
`df -h /` before every build, never build the sandbox image with a workspace
running, `docker image prune -f` after every API rebuild.

---

## 5. Capacity — the ceilings, and the rails that keep you under them

Measured on this host (8 cores, 15.8 GB, and somebody's daily desktop), so every
latency is pessimistic and every ceiling is a floor.

| | |
|---|---|
| **Workspace ceiling** | **4 running workspaces + 50 sockets**, and it is memory |
| **Socket ceiling** | **200 concurrent WSS through the edge** all join and stay up (connect p99 413 ms); eviction begins at ~**75 peers per room** |
| Sockets that never joined | 0 of 1,000, every step, every run |
| A workspace container | ~944 MiB under load, 0.5 CPU, 4 GiB cgroup ceiling |
| **A create, transiently** | **~1.5 GB on top** of that — this is what the ceiling is made of, not the settled cost |
| The platform itself, idle | ~830 MiB across nine containers |
| Hub + edge at 54k frames/s | 1.36 + 1.28 cores, 49 + 47 MiB |
| `POST /workspaces` → 202 | 11–148 ms; provisioning then takes 254–400 s |

**The two axes pull opposite ways.** Cursor fan-out is quadratic in *room* size,
not socket count: one cursor among a hundred peers is 99 outbound frames, and
two rooms of a hundred produced 54,000–68,000 frames/second. Spreading the same
fifty sockets from two workspaces over four quartered the fan-out and took
`file:read` p95 from 6,155 ms to 2,477 ms. The ceiling is where the two cross,
and on this host that is four.

**The rails**, checked before and after every load step — copy them for any
capacity work:

- memory available ≥ **2500 MB**, and a provision additionally needs **1800 MB
  on top** of that
- `load1` ≤ **20**
- disk free ≥ **4 GB**
- after the step: connect p99 ≤ 2 s, no 5xx, no panic, no slow-consumer
  eviction, no socket that failed to join

**Known slow path, unfixed and named so it is not rediscovered.** `file:read` is
one `docker exec` per read into a container capped at half a core
(`HUB_FS_READ_SOURCE=auto` chooses exec over the agent — a default set when
the previous agent's `/file/content` trimmed and returned `package.json` a byte
short; the current harness returns exact bytes, so the default can be
revisited, and has not been). It
scales per *workspace*: p95 2,477 ms at 13 concurrent readers, 6,796 ms at 25,
21,638 ms at 50. Sending `file:open` first — which a real workbench does — makes
the hub answer from its own document buffer and moves p95 to 2,108 ms. It helps
and it is not enough. Bounding the hub's concurrent per-workspace calls is the
written-down fix, and it is not written.

**Other hard limits worth knowing before you plan around them:**

- **`CREATE_LIMIT_MAX` is 5 workspaces per user per hour and is a hardcoded
  constant** in `workspace.service.ts`. There is nothing to raise — spread
  creates across accounts.
- **Access tokens live one hour** on this deployment, not the seven days
  `docs/specs/auth.md` gives as a default. Anything running longer must re-login.
- **The warm pool keeps one spare container running at all times**, so
  `docker ps` shows N+1 sandbox containers and `docker stats` attributes ~500 MiB
  to a workspace nobody created.

---

## 6. Preflight — what this deployment can serve

```bash
pnpm doctor              # environment + the running stack
pnpm doctor --no-stack   # environment only; never touches Docker
pnpm doctor --quiet      # the tables without the per-feature prose
```

Run it after any change to `.env`, after a rotation, and as the last step of a
deploy. It reports, in one pass:

- **REQUIRED keys** — the ones whose absence makes a process `os.Exit(1)` or
  fail `parseEnv()`, with which of the three services reads each and which file
  supplies it. **This is the only thing that decides the exit code:** non-zero
  when one is missing, zero otherwise. A missing feature key is never an error.
- **FEATURES** — one row per thing somebody would name (the agent, Google and
  GitHub sign-in, email, GitHub App push, Figma, storage, database, Redis,
  previews, voice, media), and for each not-ready row, one line on what the user
  will observe until it is filled: `Push returns 503 GITHUB_NOT_CONFIGURED;
  everything else is unaffected`, and so on.
- **CROSS-SERVICE DEFAULTS** — every key read by more than one process whose
  compiled-in defaults differ. This is §4.7's failure mode as a standing check.
- **The running stack** — the ten services and their health, migrations applied
  against migration files on disk, and authd's `/auth/capabilities` (booleans
  only) when the running image serves it. An older image answers 404 there and
  the doctor says so and falls back to the environment report; it never fails
  because the stack is down.

> [!important] IT NEVER READS A CREDENTIAL VALUE.
> The doctor answers one question per key — present and non-empty, yes or no —
> and keeps a boolean. Nothing downstream of that has a value to print. Paste
> its output into a ticket without reading it twice.

The reference for *every* key, in schema order, is `.env.example`; it is
generated by `node scripts/gen-env-example.mjs` from all three schemas (the
TypeBox slices, `apps/auth/internal/config/config.go` and
`apps/hub/internal/config/config.go`) and `--check` fails CI when it is stale.
The doctor is the other half: `.env.example` says what exists, `pnpm doctor`
says what works.

---

## 7. Where to look

```bash
$COMPOSE logs -f api                 # the platform's own story; JSON lines
$COMPOSE logs --tail 200 hub         # sockets, joins, evictions, docker exec
$COMPOSE logs --tail 200 edge        # every request that reached the front door
$COMPOSE logs docker-proxy           # the fastest diagnosis of a 403
$COMPOSE logs --tail 20 backup       # the schedule, and one line per dump

docker exec vessel-postgres-1 psql -U vessel -d vessel -c '…'   # no `postgres` role exists
docker exec vessel-redis-1 redis-cli --scan --pattern 'rl:*'

docker compose exec api curl -s 127.0.0.1:3000/metrics | head   # NOT reachable from the edge:
                                                                # /metrics is 404 at Caddy by design
docker ps --filter label=vessel.runner=true                     # workspace + warm containers
docker logs <workspace-container> --tail 100
docker exec -u vessel <workspace-container> cat /app/.dev.log   # why a provision was slow
```

Two things that are **not** where you would look for them. `/metrics` answers
404 through the edge on purpose — the endpoint is untouched and still serves from
inside the compose network, which is where a scrape belongs. And a workspace's
own dev-server log lives at `/app/.dev.log` inside its container, not in any
compose log.
