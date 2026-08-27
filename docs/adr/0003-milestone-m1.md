# ADR-0003 — Milestone M1: the workspace substrate

**Status:** accepted · **Date:** 2026-08-27

## What M1 was for

M0 ended with a stack that came up and a test suite that passed, and with an
explicit admission in ADR-0000: *"No generation has run. Not one prompt, not one
container, not one LLM call."* M1's job was to make the substrate real — a
workspace that can be created, previewed, put to sleep and woken — and to
**measure** it rather than argue about it.

## The flow, on a clean stack

Stack torn down with `down -v`, both migrations reapplied from scratch, all
workspace volumes removed, warm pool empty. Build host: 8-core, 16 GB, overlay2.

| Step | Result |
|---|---|
| **1. Create** | **129,980 ms** — claim 654 · stage 897 · boot 128,406 |
| **2. Preview** | **200**, 36,274 bytes, `<title>App</title>` |
| **3. Install a package** | **4,088 ms** — `npm install lodash` succeeds |
| **4. Stop** | **349 ms** — container `Exited (143)`, row `stopped`, container present |
| **5. Wake** | **2,785 ms** |
| **6. Preview during the compile** | `503 preview_dev_server_booting, retryable` — a browser navigation gets the self-refreshing interstitial |
| **7. The page** | **132,389 ms** after the wake, behind the interstitial |

## Where the time goes, and where it does not

```
CREATE 129,980 ms                    WAKE 2,785 ms
  claim              654               restart_container      2
  stage              897               provision_container    2
  deps_reconcile     585               verify_workspace     361
  provision_app_db    83               deps_reconcile       158
  devserver_ready 128,406  ← 99%       provision_app_db      97
                                       boot_preview       1,536
                                       ─────────────────────────
                                       devserver_ready  125,660  ← AFTER the wake returns
```

**A wake is 2.8 seconds because it no longer waits for a compile.** The compile
still takes ~126 s; it now happens behind the preview proxy's interstitial
instead of inside the API call. Create still blocks on it, deliberately — a
generation's whole result is the working preview, and reporting one that is still
compiling would be a lie.

This is the shape of the milestone: **the platform's own work is ~2.7 s on a
wake and ~1.6 s on a create.** Everything else is Next.js.

## Exit criteria

| Criterion | Status |
|---|---|
| A workspace can be created from a template | **met** — 130.0 s |
| Its preview is reachable through the edge | **met** — 200 through Caddy → proxy → container bridge IP |
| The preview is access-controlled | **met** — 401 without a token, 200 with one |
| It sleeps without losing work | **met** — sentinel file, git history, `.next` and installed deps all survive |
| It wakes, and the preview works again | **met** — 2.8 s, page behind the interstitial |
| An idle workspace sleeps on its own | **met** — reaper stopped a backdated workspace on the next 120 s tick |
| An active workspace is not reaped | **met** — heartbeat + proxy traffic feed one throttled clock |
| **Wake in under 30 seconds** | **met — 2.8 s** |
| **A user can install a package** | **met — 4.1 s** |

## The two decisions this milestone forced

The first review of this flow failed those last two criteria: wake was 96.7 s and
`npm install` was impossible. Both were **decisions about what a workspace is**,
not bugs, so both were measured and put to the owner rather than settled in
passing.

### Installing a package: a shim on PATH

A workspace's `node_modules` is a **symlink farm** over the starter template's
baked tree in `/opt/resources` — root-owned, read-only image layer. That is what
lets a workspace boot without a multi-minute install, and it is also unwritable:

```
npm error code EACCES
npm error syscall rename
npm error path /app/node_modules/@jridgewell/sourcemap-codec
118 of 119 entries are symlinks into the template
```

Materializing the farm into a real tree costs **4.3 s and 497 MB**. Cheap in
time, expensive in disk — so the choice was *when* to pay it.

**Decided: pay it on demand.** `/opt/vessel-bin` is first on PATH and holds a
shim for `npm`, `pnpm`, `yarn`, `bun` and `npx`. The shim inspects the
subcommand: an install-like verb materializes the farm first, everything else —
`npm run dev` above all — passes straight through. A workspace that never adds a
dependency never pays, and the second install is free (a sentinel skips the
check).

**On PATH rather than documented**, for the same reason `NEXT_DIST_DIR` is an ENV
in the same Dockerfile: the alternative was an API the agent must be told to use,
and an agent that decides on its own to run `npm install` would still get EACCES.
Putting the fix in the environment means every route to an install works,
including the ones nobody anticipated.

### Waking: return when launched, not when serving

94 s of the old 96.7 s wake was waiting for `next dev` to answer. The proxy
already serves a self-refreshing interstitial for an unreachable upstream and
kicks a heal — exactly the state a just-launched dev server is in.

**Decided: the wake returns once the dev server is launched.** The workspace is
back in 2.8 s; the page arrives when it compiles. The generation path is
unchanged and still blocks.

## Five defects M1 found by running the thing

None was visible in a green test suite. The suite was green throughout.

1. **`/app` had two owners.** Root-owned, mode 1777, sticky, with the agent as a
   different user — and five separate workarounds for the consequences. One owner
   at 0755, all five deleted (T042).
2. **Platform credentials were injected into every workspace container**: a live
   MinIO keypair, the internal shared secret under two names, the platform
   callback URL, a reachable Redis URL, and the Expo and ngrok account tokens.
   None was read by anything in `sandbox/` (T043).
3. **Template staging ran as a user the image no longer had** (`astra`, renamed
   at T040). The first template stage of any workspace would have failed.
4. **Every preview after a resume was served by the API's own 404 handler.**
   `PREVIEW_UPSTREAM_HOST` was `127.0.0.1`, correct when `previewPort` was a
   published host port and wrong since ADR-0001 made it the container-internal
   3000 — which the API also listens on (T046).
5. **Resume restored the workspace volume on top of itself**, 17.4 s to arrive at
   bytes already in place. ADR-0002 removed the dehydrate; the matching hydrate
   was missed (T046).

### And three more, found by implementing the two decisions

6. **A dereferenced `.bin` is a dev server that will not start.** Every shim in
   the template's `.bin` is a *relative* symlink (`next` → `../next/dist/bin/next`).
   Copying it with `cp -aL` produces a real file whose own `require('../dist/…')`
   then resolves from `.bin/` instead of `next/dist/bin/` — `MODULE_NOT_FOUND`,
   requireStack `/app/node_modules/.bin/next`. The de-farm copies packages
   dereferenced and `.bin` **not**.
7. **The agent's session-DB reopen was hiding inside the dev-server wait.** It
   measured 0 ms because it overlapped a 95 s block; with the block gone it was
   **50.3 s of a 53.4 s wake**. It buys a warm session for the *next refine*
   (~54% prompt-cache hit cold vs ~89% warm), and that consumer already gates
   itself on `waitForEngineServices` — so it now completes in the background.
8. **A stale supervisor lock could wedge a workspace's preview permanently.**
   `dev-server.sh` guards against double-starts with a pid file — kept under
   `WORKDIR`, which is the workspace *volume*, so it outlives the container.
   Since T046 a workspace wakes by restarting that container, and `kill -0` on a
   pid from the previous boot is not a liveness check, it is a coin flip on
   number reuse. It came up heads: pid 147 was the agent's `bun`, and every
   supervisor thereafter logged `supervisor 147 already owns /app; exiting`. The
   lock now records pid 1's start time and treats any lock from another boot as
   stale.

## Consequences

**The substrate is real.** A workspace is a container with its files on a named
volume, one owner, no platform secrets, a preview behind a token gate, an idle
timer with two liveness sources, a sleep that keeps its container, a wake in
under three seconds, and a working `npm install`.

**The remaining latency is Next.js**, not the platform, and it is now off the
critical path for a wake. Further work on it is a decision about *what a user
sees while it compiles*, not an optimisation of our own code.

**Carried into M2:** the 274 pre-existing type errors in `apps/api/tests/**`
noted in ADR-0000, still uncovered by `tsc`; `project_containers.container_id`
stores the warm-pool tracking UUID rather than the docker id (resolved by label
at every use, so nothing is broken, but an operator cannot `docker exec` the
stored value); and the disk cost of the de-farm — 497 MB per workspace that
installs anything — is now a real capacity input.

## Implementation

> Superseded 2026-12-28: `sandbox/agent/` is deleted — the agent is `packages/astra`, built into the image by the Dockerfile's `agent-build` stage (`docs/plans/2026-12-28-harness-swap.md`).

| what | where |
|---|---|
| The workspace image | `sandbox/base/Dockerfile` + `entrypoint.sh`, `agent-server.sh`, `dev-server.sh`, `vessel-defarm.sh`, `pkg-shim.sh`, `page-probe.mjs` |
| Six starter templates, 27 agent skills, the vendored agent | `sandbox/templates/`, `sandbox/skills/`, `sandbox/agent/` (see its `VENDOR.md`) |
| Create, claim, stop, wake — the lifecycle this milestone measured | `apps/api/src/services/sandbox/container.service.ts`, `container-launcher.ts`; `apps/api/src/services/run/{provision,boot,stage,resume-boot}.ts` |
| The warm pool (`WARM_POOL_TARGET_SIZE`, one spare here) | `apps/api/src/services/sandbox/`, configured in `infra/compose/docker-compose.yml` |
| The dev-server readiness wait whose budget this hardware forced to 300 s | `apps/api/src/services/run/`, `PREVIEW_READY_TIMEOUT_MS` in `infra/compose/docker-compose.yml` |
| The substrate's own test harness — `POST /dev/workspaces`, stop, resume, delete | `apps/api/src/services/dev/` |
| The internal lifecycle surface other services drive it through | `apps/api/src/services/workspace/routes/workspace-internal.routes.ts` |
