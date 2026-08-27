# ADR-0002 — The workspace volume is bound at container creation

**Status:** accepted · **Date:** 2026-08-27

## Context

A workspace's files are the only thing about it that must survive. Everything
else — the container, its process tree, its ports — is disposable.

The original design treated the volume as a place to *copy files to and from*
rather than the place they live. A container was created with no volume;
`hydrateWorkspace` then shuttled the project's files **into** `/app` at the start
of a run, and `dehydrateWorkspace` shuttled them back **out** at the end. That
has three consequences:

1. **A crash between hydrate and dehydrate loses the work.** The files exist only
   in a container's writable layer for the whole run — which is exactly the
   window in which a generation is producing them.
2. **Every wake pays a full copy**, in both directions, of a tree that includes
   `node_modules`.
3. **Two paths can race on one volume.** `container.service.ts` already documents
   an incident where two dehydrates hit the same volume within six seconds with
   no mutual exclusion.

## Measurements

Taken on the build host (8-core, 16 GB, overlay2) with `vessel-api:dev` as a
size-representative stand-in, 5 runs each. **Times are `docker create` +
`docker start`, not application readiness.**

| | ms |
|---|---|
| A create+start, **no** volume | 330 |
| B create+start, volume bound at `/app` (image has 448 MB there) | **17,710** |
| C recreate-on-claim, same | 11,938 |
| D start only, container pre-created | 362 |
| E start only, volume already bound | 231 |
| **F create+start, volume bound at an EMPTY path** | **224** |
| **G recreate-on-claim, empty-path volume** | **1,041** |
| **H create+start, volume already populated** | **225** |

The 17.7 s in B is **not the cost of binding a volume**. It is Docker seeding an
empty named volume from the image's contents at that path — 448 MB of
`node_modules` in the stand-in. Bind the same volume where the image has nothing
(F) and it costs **224 ms**, indistinguishable from no volume at all. Bind an
already-populated volume (H) and it is **225 ms**: no re-seed, ever.

## Decision

**Bind the workspace volume at container creation.** A container that is running
a workspace has that workspace's volume at `/app` from its first instruction.

- Volume name: **`vsl-ws-<workspaceId>`**, labelled `vessel.workspace_id` and
  `vessel.kind=workspace`.
- **Warm containers are created without one** (they do not yet belong to a
  workspace) and are **recreated at claim** with the volume bound.
- `hydrateWorkspace` / `dehydrateWorkspace` stop being part of the generation
  path and become an explicit **backup/restore API**.

**Recreate-on-claim costs ~1.0 s** (G): 224 ms to create and start, plus ~800 ms
to `docker rm -f` the warm container it replaces. Against a workspace wake budget
of 30 seconds that is affordable, and it buys the property that matters — the
files are on a volume for every second the container exists.

### The alternative, and why not

Keeping a pool of pre-bound containers is faster on paper (E: 231 ms) but cannot
work: the volume is per-*workspace*, and a warm container does not know which
workspace will claim it. Pre-binding would mean a pool per workspace, which is
not a pool.

## Consequences

**A hard constraint on the sandbox image: `/app` must be EMPTY in the image.**
This is the single most important thing the measurements say. Any content baked
at `/app` is copied into the volume on first claim, at roughly 40 ms per MB on
this hardware — the 448 MB stand-in cost 17.7 s. Starter templates must be staged
**after** the volume is bound, never baked at the mount point. **T041–T043 must
hold this line**, and a regression is silent: it shows up only as claims getting
slower.

**Gained:** work survives a crash; no copy-in/copy-out on wake; the dehydrate
race has no path in normal operation.

**Cost:** a claim is ~1.0 s slower than starting a pre-created container. Warm
containers become cheaper (no volume) but shorter-lived (destroyed on claim), so
the pool refills more often — at 224 ms per build, that is not a concern.

**Retained:** hydrate/dehydrate keep working and keep their tests. They move from
"how a workspace runs" to "how a workspace is backed up", which is what their
staging-and-sentinel-swap machinery was always better suited to.

**Addendum (T106b, 2026-08-28): one call site outlived the decision, and it cost
every generated preview.** T039 removed `dehydrateWorkspace` from three paths and
T046 removed `hydrateWorkspace` from resume, but `finalizeGeneration`'s call —
the last act of every successful generation — was missed, and a second one
survived in `cancelEnginePipeline`'s grace-then-escalate backstop. On a container
whose `/app` IS the volume, that copy is a **self-copy**: the helper binds the
same volume at `/vol`, stages a tree that deliberately excludes `.next` (correct
for a backup, fatal for a live workspace), then moves every top-level entry of
`/vol` into `/vol/.old`, promotes the staged entries and deletes `.old`. So
`.next/static` was deleted out from under the `next dev` server whose preview the
pipeline had just declared ready. `next dev` re-created `.next` seconds later but
never re-emitted the chunks it believed were already on disk, so the page kept
answering `GET /` with 200 while `main-app.js`, `app-pages-internals.js` and
`app/page.js` 404'd for the rest of that server's life — no hydration, no 3D, and
every host-side probe reporting the preview healthy. Both call sites are gone;
`/app` needs no persisting because it is the durable store already. So that the
next missed one fails loudly instead of silently, **`dehydrateWorkspace` now
refuses to run against a container whose `/app` mount IS `vsl-ws-<id>`** — it
inspects the mount table and throws rather than copying the volume onto itself.
The primitive is unchanged for its legitimate use: a container whose `/app` is
something else.

## Implementation

| what | where |
|---|---|
| The volume bound at create, and warm containers recreated at claim | `apps/api/src/services/sandbox/container-launcher.ts`, `container.service.ts` |
| `vsl-ws-<workspaceId>`, its labels, and its lifecycle | `apps/api/src/services/sandbox/volume.service.ts` |
| Templates staged **after** the volume is bound — never baked at `/app` | `apps/api/src/services/run/stage.ts` |
| The hard constraint this ADR names: `/app` must be empty in the image | `sandbox/base/Dockerfile` |
| `dehydrateWorkspace` demoted to backup-only, and now refusing to self-copy | `apps/api/src/services/sandbox/container.service.ts` (`isLiveWorkspaceVolumeMount`) |
| The reaper that stops a workspace without destroying its volume | `apps/api/src/plugins/scheduler.ts` |
| Orphaned-volume cleanup, because `DELETE /dev/workspaces/:id` leaves them | `scripts/docker-clean.sh` |
