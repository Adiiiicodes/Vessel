# ADR-0000 — Milestone M0: a runnable substrate

**Status:** accepted · **Date:** 2026-08-27

## Context

Before M0, Vessel's Fastify/TypeScript backend (`engine`) still served an
earlier product idea, not the product this is: hosted payments for generated
apps, App Store publishing, Vercel deployment, a hosted admin CMS, paid app
maintenance — plus the remains of three deleted engine services still
referenced throughout.

M0's question was not "what should we build". It was **"is there a working
system under here, and can we prove it"**.

## Decision

Remove everything outside v1's scope, fix the defects that made the substrate
unreliable, and containerise what is left — then prove it by running it.

Explicitly **not** done in M0: any new feature, any generation. The core loop
cannot run until the sandbox image exists (M1, T040–T044).

## What was removed

| module | reason |
|---|---|
| Anton / Dax / IC engine clients | the services were deleted earlier; the clients only failed |
| Kafka plugin and event contracts | no broker, no consumers |
| Lab surface + `x-lab-token` | an authentication bypass |
| App payments, store publishing, Vercel, app maintenance | not v1 product scope |
| Hosted admin CMS | the *scaffold* survives; the hosted panel does not |
| 20 placeholder stubs, 4 unregistered service directories | dead |

`apps/api`: **721 → 577 TypeScript files, 194,271 → 169,553 lines** — 292 files
changed, +3,009 / **−27,531** across 32 commits.

## What was kept, and why the distinction matters

The most repeated mistake available here was deleting by prefix. Twice the task
list said to remove something live:

- **Platform billing survives.** T015 removed payments *by generated apps*. The
  platform's own credits, wallets and gateways are core. The task list named six
  live billing tables for deletion — `billing_event_retries`,
  `gateway_supported_countries`, `dodo_products`, `payment_webhook_events`,
  `user_payment_preferences`, `billing_dead_letter_events`. Dropping them would
  have broken subscriptions at runtime with nothing in the test suite to catch
  it. Every table was checked against actual code references before removal.
- **`project_containers.username` and `.host`** were called dead; three INSERT
  sites write both on every provision.
- **The APK build service** was called gone; it is live, and its four env keys
  were missing from the schema entirely.

## Defects fixed

All four confirmed defects from the pre-M0 defect review, plus two found while
fixing them:

1. **Unbounded resume recursion.** `clearDeadContainerRef` wrote
   `container_id = NULL` into a `NOT NULL` column, the error was swallowed, and
   the caller re-entered the same branch until the stack blew. The write now
   reports whether it worked, and re-entry is bounded. *A second unbounded
   recursion one branch away (`mark_failed_then_retry`) was found and bounded by
   the same guard.*
2. **Readiness probed a dead endpoint.** Now probes the agent's
   `/config`. Two helpers were removed with it, one of which was not merely
   unused but **built on the model ADR-0001 replaces**.
3. **Preview readiness never written.** The 503 body a user sees said
   `state: "unknown"` for every web preview, because the only writer was the
   retired mobile callback. The key, payload and TTL are now one module.
4. **Shutdown destroyed every workspace.** The docker plugin's
   `onClose` force-removed every container host-wide on any worker exit.
5. **Found while fixing (2): cancelling never stopped the agent.** Cancel was
   entirely local — flip a row, drop the SSE. Dropping an SSE stream does not
   abort an opencode session, so **the model kept running and kept spending
   after Stop**. Cancel now sends a real abort.
6. **Found while running (T027): the API could not reach the Docker socket.**
   Non-root container, `root:docker 0660` socket.

## Schema

60 earlier migrations — three-digit prefixes, two duplicate numbers, a gap at
025 — squashed to **`0001_baseline.sql`**. Generated, not hand-written: the
originals were applied in order to a scratch Postgres 16, the removed modules
dropped, and the result `pg_dump`ed, so it cannot disagree with what those
migrations actually produce. **49 tables → 30.** The runner now validates
`NNNN_name.sql` and rejects duplicate numbers before touching the database.

## Architecture

Three containerised parts, as specified:

```
PART 1  vessel-edge (Caddy)   TLS + host routing
PART 2  vessel-api + postgres + redis + minio
PART 3  vessel-web            (dev only; production on Vercel)
RUNTIME project sandboxes     spawned by the API, in no compose file
```

The sandbox network is pinned to **172.31.0.0/16** so the iptables egress rules
match something. It is not 172.30 — that belongs to the separate Microdolphin
deployment, and the previous defaults would have attached Vessel's containers
to *its* network and force-removed *its* containers.

## Exit criteria — measured, not asserted

From a clean `git clone`, with no cached state:

| | |
|---|---|
| **cold bring-up, all 5 services healthy** | **28 s** |
| secrets or `.env` in the clone | **none** — generated locally by `openssl` |
| migration | `0001_baseline.sql` applied → **31 tables** |
| `GET /health/ready` through the edge | `{"status":"ready","checks":{"database":"ok","redis":"ok"}}` |
| `/health/live` `/metrics` `/billing/plans` `/status` | **200** |
| `/projects` without a token | **401** |
| **error/fatal lines in any service log** | **0** |
| typecheck · lint · tests | clean · clean · **4,518 passing** |
| `vessel-api:dev` | 928 MB (336 MB of it `ffprobe-static`) |

## Consequences

**What this milestone does not prove.** No generation has run. Not one prompt,
not one container, not one LLM call. The `/status` components named
`generation`, `source_control`, `design_import` and `auth_providers` are
**reachability probes** — they go green whenever the third-party host is up,
with or without a usable credential. They must not be read as evidence any
integration works.

The first real end-to-end test becomes possible at **T044**, once
`vessel/sandbox-base` is built and a warm container can run the agent. That, not
a green test suite, is the honest bar for "it works".

**Known debt carried into M1:** 274 pre-existing type errors in
`apps/api/tests/**` (not covered by `tsc`); 20 modules still reading
`process.env` directly, enumerated in `.eslintrc.json` rather than hidden;
`ffprobe-static` at 36% of the image; `microdolphin` branding still in
`WARM_POOL_IMAGE`, `CORS_ORIGINS` and the sandbox image name.

## Implementation

Where this milestone's decisions live in the tree.

| what | where |
|---|---|
| The core engine, after the removals | `apps/api/src/` — 26 service directories under `apps/api/src/services/` |
| The squashed schema | `migrations/0001_baseline.sql`; the runner that validates `NNNN_name.sql` and rejects duplicate numbers is `scripts/migrate.ts` |
| Validated configuration | `apps/api/src/config/env/` — the only place the lint rule permits a `process.env` read; the legacy readers are enumerated in `apps/api/.eslintrc.json` |
| Deny-by-default routing | `apps/api/src/plugins/route-guard.ts` |
| Health and the reachability probes this ADR warns about | `apps/api/src/plugins/health.ts`, `apps/api/src/services/status/` |
| The three containerised parts | `infra/compose/docker-compose.yml` (`name: vessel`), `infra/edge/Caddyfile`, `apps/api/Dockerfile`, `apps/web/Dockerfile.dev` |
| The sandbox network pinned to 172.31.0.0/16 | `infra/compose/docker-compose.yml` → `networks.sandbox`; the rules written against it are `infra/iptables/apply-sandbox-rules.sh` |
| Asset paths resolved in one place, as this ADR's debt note asks | `apps/api/src/test-helpers/paths.ts` |
| The local secrets that replaced every committed credential | `scripts/gen-dev-secrets.sh` → `infra/compose/env/` (gitignored) |
