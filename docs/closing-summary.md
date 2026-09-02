# Closing summary

Vessel is a browser IDE where every project lives in an isolated container, teams
edit and run it together in real time, and an AI agent works inside the same
workspace. This summary covers what the platform is made of, what was rewritten
and built along the way, what was measured, what is still not done, and what to
pick up next.

118 tasks, 178 commits, six milestones, six milestone ADRs. The numbers behind
every claim below are in [`measurements.md`](measurements.md).

> **Since this was written (2026-12-28).** The agent runtime described below —
> opencode 1.18.2, vendored under `sandbox/agent` — has been replaced by
> `packages/astra`, Vessel's in-house harness on Node 24, with the workbench's
> routes (async turns, questions, diff/undo/redo, files, search, terminals)
> built into it. Terminals are now a pty held by that harness, not node-pty. The
> rest of this document is left as the record of the build it summarises; see
> [`plans/2026-12-28-harness-swap.md`](plans/2026-12-28-harness-swap.md).

---

## What Vessel is made of

### The core engine: the API substrate and the agent runtime

The largest part of the platform and the one everything stands on: **610
TypeScript files, 111,969 non-test lines** in `apps/api`, plus **32 MB of sandbox
assets** (the vendored opencode agent at 28 MB, six starter templates, 27 skills,
the base image scripts) and the isolation profiles.

What it provides:

- **Sandbox lifecycle** — the warm pool, the container launcher, volumes, the
  preview proxy, the dev-server supervisor, the readiness probes.
- **The agent runtime** — opencode 1.18.2, vendored rather than installed, with
  its session database living inside the workspace volume.
- **The generation pipeline** and its verification gates — the clean-build gate,
  the motion gates, the 3D scene catalogue, the render probe.
- **Billing and the usage ledger** — wallets, `ledger_transactions`,
  `llm_call_events`, the credit calculator, the plan machinery.
- **Infrastructure profiles** — gVisor, seccomp, AppArmor, the Squid egress
  allowlist, the iptables sandbox rules.

The first four defects were in this layer, identified by code review before M0
began: an unbounded resume recursion that blew the stack, a readiness probe
pointed at a dead endpoint, a preview readiness flag nothing ever wrote, and a
shutdown hook that destroyed every workspace on the host. All four were fixed in
M0, before anything new was built on top of them.

### Collaboration

- **The socket event vocabulary** — the original realtime layer had 30 client and
  33 server event names with no payload types, and the payloads existed only as
  object literals in 2,152 lines of untyped `socket.emit()` calls across seven
  handler files. Every payload in `@vessel/contract` was read off those sites,
  and where the two sides disagreed the contract picks one and
  `docs/specs/socket-contract.md` records which.
- **File locks** — one per user, stolen from a dead holder, named on the wire.
  The original design created its `fileLocks` unique index in two places with
  two different key shapes; the hub has one.
- **Presence, cursors and the shared notepad**, and the coalescing they need.
- **PTY terminals** — how to get an exit code off a stream, and why
  `docker exec` without a tty makes `top` refuse to run.
- **Voice signalling** — a room that is not the workspace room, and an ICE list.
- **Teams and roles**, and the membership-scoped access rule the hub enforces on
  every join.
- **The assist flows** — `ai-suggest`, `ai-explain`, `ai-fix` — now the metered
  assistant endpoints.

### The IDE

**114 files** in `apps/web`: the Next.js app, Monaco with cursor decorations, the
file explorer, the terminal panel, settings and themes, the AI panels, the voice
UI, the dashboard and the design system.

Deliberately removed: the old room-flow Playwright specs (they drive a
`/room/:id` flow and a Socket.io backend that no longer exist), 39 KB of stale
documentation describing an earlier version of the product, and eight
dependencies with zero import sites anywhere in the source.

---

## What was rewritten

Four parts of the original design were re-implemented rather than adapted.

**Auth, in Go.** The TypeScript auth in the API was captured as a behaviour
specification (`docs/specs/auth.md`) and then rebuilt as `vessel-auth` — a 32.4 MB
image around a 13.6 MB binary, with registration, login, refresh with CAS
rotation and a replay grace, logout and logout-all with cross-service revocation,
OTP verification, password reset, and Google/GitHub sign-in. Then the TypeScript
version was deleted: **3,083 lines, 16 source files and 5 test files**, a commit
of +645 / −3,228. A login through the edge is 297 ms and in-network is 348 ms —
which is not a measurement of the edge, it is two samples of a cost-12 bcrypt on
a laptop. There is no routing cost to find.

**Realtime, in Go, and off Socket.io.** The original realtime layer ran
Socket.io, which supplied the event name, room fan-out and per-call ack callbacks
for free. `vessel-hub` is Go and `coder/websocket`, so the frame carries all
three itself — which is why there is a versioned contract at all. The hub owns
workspace rooms with bounded fan-out, presence and heartbeats, file locks,
cursors and typing, the shared notepad, the workspace filesystem (read and
write), terminals over node-pty, the document store that makes `file:change`
real, and the `vcs:*` operations. It trusts nothing in a payload: the earlier
handlers took the `userId` the client sent, and the hub takes it from the
authenticated socket.

**The pipeline, into explicit phases.** The generation path was a single
procedure with hydrate, dehydrate, staging and verification tangled together.
T100 decomposed it into named phases; T038 removed hydrate from the hot path
entirely, because with the volume bound before the container starts the prior
run's code is *already* at `/app` and restoring a snapshot over it is not merely
redundant, it is wrong.

**The data model.** `projects` and `project_messages` became **workspaces,
threads and runs** (migration 0007) — a workspace exists because somebody asked
for one, not because a generation produced one. The original 31-table schema was
squashed into one baseline migration (ADR-0002) and grew from there;
compatibility views keep the old names resolvable and are, deliberately, not yet
dropped.

---

## What was built new

- **`@vessel/contract` and its CI sync check.** One TypeScript definition of every
  socket and stream event, mirrored into Go, with `pnpm check:contract` failing the
  build when the two drift. At the M5 exit: client=44, server=48, stream=22, in
  sync.
- **The workbench.** A real IDE shell: a state store components subscribe to by
  slice (which is what took editor re-renders from 200 per 200 terminal frames to
  0), editor tabs with one Monaco model per file, editor groups over shared
  models, xterm on the PTY stream bypassing React entirely, an in-IDE preview
  pane, a keyboard-driven explorer, project-wide search, and a command registry
  of 18 commands and 11 chords with no collisions.
- **The agent panel.** A turn that survives the page: an asynchronous driver, a
  thread that remembers its opencode session, a plan card, a live cost card that
  reads the *ledger* rather than the last stream frame, a per-path diff review,
  file-write pulses that put the caret back where it was, permission asks,
  questions the agent can ask and the user can answer, cancellation that actually
  stops the model, and undo/redo across a stop and a resume.
- **Stack detection and pluggable gates.** A pure detector that turns a file
  snapshot into a verification recipe, and gates with three outcomes instead of
  one boolean — so a project whose types were never checked no longer reports
  byte-for-byte what a project with clean types reports.
- **Billing metering that bills.** Before T110 a thread turn cost the user
  nothing and a running container cost nothing either. Now the price basis is a
  named choice (`BILLING_PRICE_BASIS=measured`), a run is charged from the
  measured provider cost by an explicit formula, a running container is charged
  per interval on an idempotency key, and `GET /usage/summary` reports provider
  cost and credits charged **side by side and never added together**, because they
  are different units answering different questions.
- **Workspace creation as a product surface.** `POST /workspaces` takes
  `kind: template | brief | import`, answers 202 in tens of milliseconds and
  provisions in the background; a brief is a workspace with a turn already
  running; an import clones somebody else's repository and can be undone.
- **Source control with a pre-push secret scan** that refuses to hold a
  credential, and an askpass helper so no credential is ever written to disk.
- **Operations.** Database backups with a verified restore procedure and a drill
  that is watched to fail against a truncated dump; leader election so one
  instance runs the schedule; retention on four tables that had only ever grown;
  hardening — the Docker socket behind an allow-listed proxy, `/metrics` behind a
  404, no default credentials anywhere, an explicit Redis eviction policy.
- **The load test.** A driver that goes through public routes only, measures its
  own event loop so a saturated client cannot report the platform as slow, and
  ramps until a pre-flight rail refuses the next step.

---

## What was measured

Everything above was reported as a number where a number was possible.
[`measurements.md`](measurements.md) has them, one section per area, every row
carrying its method, its sample size and where it was first recorded:

- **Cold start and builds** — §1
- **Workspace lifecycle**, including the volume benchmark that decided ADR-0002
  and the platform-versus-compile split that explains every create and wake
  number in the project — §2
- **The agent** — boot, runs, turns, and the interaction latencies; and the
  gates' demonstrated detections, which are **not** a catch rate — §3
- **Realtime** — connect, cursor, keystroke on the wire and on the screen,
  terminal round trip, search, and what the coalescer actually does under load —
  §4
- **Billing** — the formula, the three live charges that check it, the
  panel-versus-ledger accuracy result, the `runs.cost_usd` caveats, and the open
  self-serve gap — §5
- **Operations** — backup and restore, leader election, retention, the hardening
  checks, and the full load-test percentile tables — §6
- **Test counts per suite over time** — §7
- **What was never measured**, named so it is not mistaken for done — §8

### The totals

| | |
| --- | --- |
| Tasks | **118** (T001–T118); 127 distinct task ids in the execution log, including 12 inserted sub-tasks |
| Commits | **178** at `abecda8`, the last commit before this documentation set landed (`git rev-list --count abecda8`) |
| Tests | **apps/api** ~5,300 (5,380 at the M5 exit, 5,286 at T115) · **apps/web** 447 unit in 31 files plus 45 + 6 end-to-end assertions · **apps/hub** `go test ./... -race` green across every package (255 `func Test` declarations in 24 files) · **apps/auth** 170 test functions in 9 packages |
| Total LLM spend | **$3.381384** over 273 calls, from `llm_call_events` |
| Credits charged | 111 over 19 debit rows |
| Defects recorded in the milestone ADRs | **64** — M0 6 · M1 8 · M2 7 · M3 11 · M4 13 · M5 19 |
| — found by running this system | **60**, conservatively: four of M0's six (#1, #2, #3, #5) were identified by code review before M0 began rather than found by running |

---

## What is not done

The full list, with the evidence for each, is §8 of
[`measurements.md`](measurements.md). The items that matter most:

- **Self-serve billing.** A publicly registered user has no `wallets` row and the
  `plans` table is empty, so every run a real account starts is refused for
  credit and executed anyway (ADR-0007 §The self-serve billing gap).
- **The eight environment-gated API suites** — real Postgres, Squid/iptables
  egress, gVisor, the staging smoke test, ffmpeg — have never run, in any
  milestone.
- **Anything outside one laptop.** Every timing, and every end-to-end suite, ran
  on a single shared development machine.
- **Live paths that were never exercised:** a real GitHub push, a real media call
  (no TURN server is configured), production cookies in a real browser, OAuth and
  email providers, a second hub replica, the permission card drawing a live ask,
  and the vision critique.
- **The compatibility views** over the old `projects` names are still in place.

---

## What to pick up next

**Sixty defects were found by running the thing, and the test suite was green
throughout.** That sentence is the honest summary of this project's method and
its result. The suite went from 5,146 tests to roughly 5,300 and never once
caught any of the five defects M1 found, the eleven M3 found, or the nineteen M5
found — because those defects lived in the seams between a container, a proxy, a
socket and a model, and a unit test does not go there.

The two things that did catch them were the milestone exit reviews, which drove
the whole flow on a genuinely clean stack and wrote down what happened, and the
gates, which are the only automated thing in the codebase that can see a page
that compiles, serves 200 and renders nothing. **The eight environment-gated
integration suites have still never run**, in any milestone, and three shipped
production defects trace precisely to their absence. Switching them on remains
the single highest-value testing change available. After that, closing the
self-serve billing gap is the change that makes Vessel usable by an account
nobody set up by hand.
