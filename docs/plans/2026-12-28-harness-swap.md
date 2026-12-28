# Plan — swap Vessel's agent harness for an in-house one (2026-12-28)

**Decision (owner):** replace the vendored opencode harness (`sandbox/agent`) with
an in-house harness, `astra`, keep every Vessel workbench feature, build whatever
the swap breaks, stay on OpenRouter.

## What the new harness lacks that Vessel uses

| Vessel feature | opencode route | In the astra harness |
|---|---|---|
| Async thread turns | `POST /session/:id/prompt_async` | missing |
| Turn receipt | `GET /session/:id/message?limit=` | present, no `limit` |
| Permission cards | `GET /permission` | missing (reply exists) |
| Question cards | `GET /question`, `POST /question/:id/reply` | missing (reject exists) |
| Diff review | `GET /session/:id/diff` | missing — no snapshot system |
| Undo / redo | `POST /session/:id/revert`, `/unrevert` | missing |
| File tree, search | `GET /file`, `/file/content`, `/find` (hub) | missing |
| Terminals | `/pty` create/connect/resize/delete + exit events (hub) | missing |
| Model provider | OpenRouter | removed (DeepSeek/Anthropic/OpenAI/Moonshot only) |

## Stages

Each stage ends with its tests green. Nothing later starts on a red stage.

1. **Harness in the repo.** `packages/astra` added (package name
   `@vessel/astra`), its 66 test files passing. The harness's own skills and
   templates replace Vessel's older copies, because the harness's own tests are pinned to them.
2. **OpenRouter provider** in the harness's provider table.
3. **Missing routes, part 1** — async prompt, message `limit`, permission and
   question listing, question reply.
4. **Missing routes, part 2** — snapshots: diff, revert, unrevert.
5. **Missing routes, part 3** — file list/read, search, terminals.
6. **API and hub** — client, sealed config, launcher environment, password
   (`ASTRA_SERVER_PASSWORD`, user `astra`), event mapping checked against what
   `session.ts` consumes.
7. **Sandbox image** — a two-stage Node 24 harness build merged with
   Vessel's rules (single `vessel` uid, empty `/app`, install shims). `sandbox/agent` deleted.
8. **Live verification** — a real container, a scripted fake provider (no model
   spend), one full turn through the API's real client; then terminals, files,
   undo through the hub's real code. Then every suite.

## Deliberately not in this plan

- A stage pipeline, flows and product modules built around the harness. They
  would rewrite code Vessel already split into `services/run`, and they drag in
  product modules Vessel deleted. The harness seam is HTTP-only, so the swap does
  not need them.
- An LLM gateway (provider keys kept out of containers) and container limits.
  Both are worth building next; they do not depend on the harness.
  (Both were built the same day; see Follow-up.)

## Risks

- **Disk.** The build host has ~11 GB free; the image rebuild in stage 7 may need
  other projects' images removed first (owner's call).
- **No working model key.** `OPENROUTER_API_KEY` is rejected, so stage 8 proves the
  loop with a fake provider, not a real model. (Resolved: a working key arrived
  later; see "Real-model turns" below.)
- **Session history.** The new harness has its own SQLite store; existing
  workspaces' opencode sessions do not carry over. Threads start a fresh session.

## Outcome (2026-12-28)

Done through stage 8, with these departures from the plan above:

- **OpenRouter needed no harness code.** The harness takes providers from the sealed config; the API now declares
  OpenRouter through `@ai-sdk/openai-compatible` and names the key's env var.
- **The harness's templates were not adopted.** Vessel's host code (scene catalogue, admin content, egress shim) is tied to
  its own templates' contents. The harness's skills were adopted; the harness cannot parse the old skills' front matter.
- **Terminals use a small Python pty helper**, not a native addon, so the image has nothing to compile.
- **Harness features on by default:** the harness's production set plus `guard.verify` (the agent typechecks and builds
  before it stops). Override with `VESSEL_AGENT_FEATURES`.

Verified live on the rebuilt image (`vessel/sandbox-base:dev`, 6.85 GB, Node 24), from a neighbouring container:
credentials (refused without, refused with another workspace's, accepted with its own); a full build turn through the
API's real driver against a scripted provider; diff, undo and redo on disk; the hub's real terminal backend (shell as
`vessel` in `/app`, resize, exit code); file listing; ripgrep search.

Not verified at the time: a turn against a real model (no working key; since verified, see "Real-model turns"), and the full stack end to end (API launcher -> container ->
hub -> browser).

## Follow-up, same day: what was built around the harness, and the first live stack

After the swap the remaining items were worked through. Each code piece was reviewed by two independent reviewers and
fixed before it was kept.

**Built around the harness, in Vessel's shapes**

- *Execution:* container limits (pids, no swap past the memory cap, file and open-file limits, log rotation); an
  isolation probe that degrades loudly instead of failing every launch; a scrub of secret-named variables for host
  execs; a gateway (`apps/api/src/services/llm-gateway`) so a workspace container holds a per-container token instead
  of the provider key.
- *Turn driver:* a tally of the harness's own verify gate, assistant-only text relay, provider-failure classification
  that ends a turn early on a rejected key or exhausted quota, stricter liveness, and an event stream that reconnects
  with `Last-Event-ID`.
- *Turn policy:* a read-only `answer` agent for chat turns, a workspace primer and a conversation recap on a cold
  session, a per-workspace turn lease, user-facing failure messages, and a spend cap bounded by the caller's wallet.
- *After a turn:* a preview recovery ladder (verify, re-register, restart, clean rebuild; no model turn) and model-free
  page checks. Findings are reported on the run; a repair turn exists behind a constant and is off.
- *Lifecycle:* the reaper refuses to stop a workspace with a live run, container removal is confirmed before a relaunch,
  and execs are bounded.

**Not built:** a stage orchestrator and its 13 flows (they need product modules Vessel deleted); admission
control and the image-aware warm pool (both need a migration).

**Two defects only the live stack showed**

1. The gateway refused every model call (`no_open_run`). Its token is keyed by the launcher's tracking id, and
   `project_containers.container_id` holds Docker's id, so the join never matched. The workspace is now read from the
   container's own `vessel.project_id` label. Each side had been right about its own id; no unit test could see it.
2. The dev-server restart ended in `pkill -9 node`. That was harmless while the agent ran on Bun; the agent is a Node
   process now, so the kill took it too. The sweep now spares the harness's command line.

**Verified on a live stack (2026-12-28)**, ten services, image `vessel/sandbox-base:dev` on Node 24:

- Front door: ready, 200, 200, 401, 404, 503, 200, as a clean install should answer. All 13 migrations applied.
- A workspace provisioned from the warm pool in 145 s and 165 s. The container runs
  `node /opt/vessel-agent/dist/main.js serve` as `vessel`, with the limits above, no published ports, and a gateway
  token where the provider key used to be.
- Browser suite: every test in the default suite passed. 45 on the first run; the other 9 (2 that failed under load
  from a concurrent image build and concurrent turns, and 7 that had not run) passed when their two files were re-run
  alone. 6 are skipped by design (they need a paid model key).
- Two thread turns (chat and build) through API -> agent -> gateway -> OpenRouter. The provider rejected the key in
  `.env`; the turns ended in 6-10 s as `provider_auth` with a clear message and no charge.

**Still not verified then:** a turn a model actually answers (verified 2027-01-01, see below); the terminal environment scrub in a
rebuilt image (the image on disk predates that one harness change).

**Known gaps left open:** a terminal can still read the agent process's environment through `/proc`; the workspace
volume has no disk quota; orphaned `runs` rows are not swept; the one-shot generation route does not take the turn
lease; the web app does not yet render the post-turn results or the new failure messages.

## Real-model turns (2027-01-01)

With a working OpenRouter key, chat, build and edit turns ran end to end on
`deepseek/deepseek-v4-flash`, and a chat turn on `deepseek/deepseek-v4-pro`.
Two fixes came out of the first live runs: every build turn now names the build
agent (`34d3cb5`), and v4-pro is re-pinned to the upstreams that still serve it,
`siliconflow/fp8` then `deepinfra/fp8` with fallbacks off
(`apps/api/src/services/controller/openrouter-provider-prefs.ts`, `34d69d3`).
Its previous pin (DeepSeek first-party, then StreamLake) returned 404 on every
turn. `model-pricing.ts` prices v4-pro at the dearer of the two hosts, so the
local meter never under-counts.
