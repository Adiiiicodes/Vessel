# The agent stream contract

**Version 1** — shares `CONTRACT_VERSION` with the socket contract, so one bump
moves both and a client cannot be current on one surface and stale on the other.
Source of truth: `packages/contract/src/events/stream.ts`. Go mirror:
`apps/hub/internal/contract/events.go`. Companion: `socket-contract.md`.

This is the **turn** stream: everything the server sends while an agent works.
It is server-sent events over HTTP, not the WebSocket — a turn is a one-way
firehose with a defined end, and SSE gives reconnection and replay semantics for
free that a socket would have to reinvent.

> **"opencode" below means the agent harness.** Since 2026-12-28 that is
> `packages/astra`, which serves the same routes and events this contract maps
> from (`packages/astra/src/server/routes.ts`, `vessel-routes.ts`). The frames
> are unchanged. Statements about opencode's *internals* — its agents' default
> rules, how it zips answers — were verified against opencode and have not been
> re-verified against the new harness.

---

## 1. Byte-level framing

Standard `text/event-stream`. Response headers, exactly as the engine writes
them (`writeSseHeaders` in
`apps/api/src/services/generation/utils/sse-persist.util.ts`):

```
HTTP/1.1 200 OK
Content-Type: text/event-stream
Cache-Control: no-cache
Connection: keep-alive
X-Accel-Buffering: no
```

`X-Accel-Buffering: no` is load-bearing in front of nginx. The headers are
**flushed at t=0** (`flushHeaders()`) rather than left queued until the first
body write, because a route that opens the stream and then blocks on a container
resume puts zero bytes on the socket, and zero bytes is indistinguishable from a
hung origin to anything in the path.

### A frame

```
id: 42
event: tool_call
data: {"engine":"astra","callId":"c7","name":"edit","status":"running"}

```

- `id:` — a **monotonic integer**, per turn, stamped by the writer. Always
  present on a live frame. This is the client's `Last-Event-ID` cursor.
- `event:` — one of the names in §2.
- `data:` — a single line of JSON. Multi-line payloads use repeated `data:`
  lines and the client joins them with `\n` per the SSE spec, but nothing emits
  those today.
- The blank line terminates the frame.

### The heartbeat

```
: keepalive

```

An SSE **comment**, written immediately when the stream opens and every **15
seconds** after (`SSE_HEARTBEAT_INTERVAL_MS`). Two properties matter:

1. It is ignored by `EventSource` and by every parser in this system.
2. **It is never teed to the replay buffer and carries no `id:`.** So it cannot
   consume a sequence number the client is using as a cursor.

15s is chosen against Cloudflare's ~100s origin-idle cutoff and nginx's 300s
`proxy_read_timeout`. Without it, a long silent stretch — a warm-pool claim, a
cold container resume (hydrate + engine boot ≈ 150s), an `npm run build`, a long
reasoning burst — gets the response severed by Cloudflare, which answers the
browser with its own error page. That page carries no CORS headers, so the tab
sees `net::ERR_FAILED` and no progress at all, while the run keeps going
server-side with no way to rejoin it.

### The terminal

```
event: done
data: {"source":"live"}

```

`done` is **always last**, on every path — after `run_complete`, after
`run_error`, after `run_cancelled`, and on replay. It is written from the stream
handler's `finally`, so a replay tail that stops at `done` can never truncate a
success. A client stops reconnecting when it sees it; until then, an ended
connection means reconnect.

`source` distinguishes a live terminal from one **synthesised** by the replay
endpoint for a run whose own `done` was never persisted (a capped or interrupted
turn). Without the synthetic one, a client would retry a stream that can never
grow again.

---

## 2. Events (22)

Payload types: `StreamPayloads` in `packages/contract/src/events/stream.ts`.

| Event | Payload | Engine origin |
| ----- | ------- | ------------- |
| `run_start` | `{ runId, workspaceId, engine, agent }` | `pipeline_start` |
| `status` | `{ phase, text }` | `status` |
| `thinking` | `{ engine, text }` | `agent_progress { data: { thinking } }` |
| `log` | `{ engine, text }` | `log` |
| `tool_call` | `{ engine, callId, name, status, input? }` | `tool_call` (non-terminal status) |
| `tool_result` | `{ engine, callId, name, status, durationMs?, error? }` | `tool_call` with `status: completed` |
| `file_write` | `{ engine, path }` | `file_write` / `file_generated` / `file_changed` |
| `file_patch` | `{ engine, path, unifiedDiff, oldContent?, newContent?, additions?, deletions?, change?, truncated?, callId?, source }` | **T099** — built host-side from the write tool's arguments, or from the agent's snapshot diff after a revert (§6.6) |
| `plan_ready` | `{ engine, summary }` | `plan_ready` |
| `cost_update` | `{ engine, tokens, costUsd, final? }` | `cost_update` |
| `question_asked` | `{ questionSetId, phase, deadlineAt, questions }` | `astra_question`, and **T099** the agent's own `question` tool (`phase: 'agent_turn'`) |
| `question_resolved` | `{ questionSetId, source, answers }` | `astra_question_resolved`, and **T099** `question.replied` / `question.rejected` |
| `permission_asked` | `{ permissionId, action, resources, deadlineAt, callId?, path?, command?, url?, diff?, summary?, always? }` | **T098** — opencode's `permission.asked` (§6.4) |
| `permission_resolved` | `{ permissionId, decision, decidedBy, reply? }` | **T098** — opencode's `permission.replied`, or the ask fuse |
| `preview_ready` | `{ target, url, port? }` | `preview { url }` |
| `backend_state` | `{ state, port? }` | `backend_ready` / `backend_restarted` / `backend_unhealthy` |
| `run_complete` | `{ runId, ok, previewUrl, artifactUrl, durationMs, costUsd }` | `pipeline_complete` / `generation_complete` / `analysis_complete` |
| `run_error` | `{ runId, code, message }` | `pipeline_error` / `pipeline_timeout` / `generation_error` / `analysis_error` / `agent_error` |
| `run_cancelled` | `{ runId, reason }` | `pipeline_cancelled` / `generation_cancelled` / `analysis_cancelled` |
| `run_reverted` | `{ runId, files, additions, deletions }` | **T099** — `POST /runs/:id/undo` (§6.7) |
| `run_restored` | `{ runId, files, additions, deletions }` | **T099** — `POST /runs/:id/redo` (§6.7) |
| `done` | `{ source }` | `done` |

### What the engine emits today

Measured by grep over `apps/api/src` on 2026-08-27 — `writeSse(...)` in the
generation, partial-gen and project routes, `onEvent(...)` in
`sandbox/pipeline.service.ts`, and the `mapAstraEvent` arms in
`controller/event-map.ts`:

```
pipeline_start · project · routing · status · log · preview
agent_start · agent_started · agent_progress · agent_step · agent_complete · agent_error
tool_call · file_write · file_generated · file_changed · cost_update · plan_ready
sandbox_ready · backend_ready · backend_restarted · backend_unhealthy
preview_restarted · preview_unverified · triage_complete · checkpoint_created
astra_question · astra_question_resolved
pipeline_complete · pipeline_error · pipeline_timeout · pipeline_cancelled
generation_complete · generation_error · generation_cancelled
analysis_complete · analysis_error · analysis_cancelled
artifacts_ready · artifacts_published · publish_complete · summary · done
```

### The five deliberate differences

**1. `thinking` and `tool_result` are new names for things already streamed
inside another event.** Reasoning arrives as `agent_progress` with the text
buried at `data.thinking`; a finished tool arrives as a *second* `tool_call`
whose `state.status` is `completed`. A client can only tell a start from a
result by remembering the previous frame, which is why the code panel refresh
used to key off a `/Wrote \d+ bytes/ ` regex over log text.

**2. One completion vocabulary.** `pipeline_*`, `generation_*` and `analysis_*`
are three names for the same three outcomes, chosen by which route happened to
be running. They collapse to `run_complete` / `run_error` / `run_cancelled`.
`pipeline_timeout` becomes a `run_error` with `code: 'timeout'` — the engine's
own persistence layer already treats it as one.

**3. `costUsd`, not `cost`.** The engine emits
`{ engine, data: { tokens, cost } }` and its own reader looked for `costUsd`,
top-level or one level down. The comment in `sse-persist.util.ts` records the
result: *"no cost_update entry has ever reached stream_events"*. One name, at
the top level, in the contract.

**4. `callId` on tool events.** The engine has no correlation id — its two
`tool_call` frames are matched by tool name and arrival order, which breaks the
moment two tools run concurrently.

**5. `permission_asked` / `permission_resolved` are emitted now (T098).** They
were reserved names with no producer for exactly one reason: the host answered
opencode's asks itself inside the container
(`controller/permission-responder.ts`), logged `astra_permission_ask` /
`astra_permission_ask_unanswered`, and a refusal reached the caller only as
`AstraRunResult.permissionDenials` after the turn was already over. A thread turn
driven from the IDE now shows the ask and takes the answer; the automatic
responder stays as the fallback for headless runs. **§6 is the whole of it**,
including what changed in the agent's own permission rules as a result.

Events dropped rather than renamed: `project` and `routing` (handoff plumbing for
the old two-page flow), and `summary`, `triage_complete`, `checkpoint_created`,
`artifacts_ready`, `artifacts_published`, `publish_complete` — machine envelopes
the engine's own `buildAssembledContent` already refuses to show a user, because
they carry internal URLs and presigned download links.

### 2.1 Three shapes that were wrong, and are not any more (T103 → T099)

Found by reading this deployment's own `generation_events` rather than by any
test, which is the point: none of the three is a crash. Each renders, and each
renders something untrue.

**`plan_ready` was nested.** Its single producer (`run/turn.ts`) emitted
`{ engine: 'web', data: { summary } }` — the ENGINE lane's envelope, right for
the events that lane invented (`agent_progress` buries its text at
`data.thinking`) and wrong for a CONTRACT name whose payload is declared flat.
A client reading the declared shape found no summary and rendered no plan. It is
flat now, and `engine` is `astra`. Nothing kept the old form: the API never reads
its own `plan_ready` back, and the panel is the only consumer.

**`cost_update` came in both shapes** (48 nested, 14 flat) because both lanes
write into the same durable log. The ENGINE lane's `{ engine, data: { tokens,
cost } }` is unchanged and still correct *for that lane*; the CONTRACT lane has
always been flat. What was missing is a way to tell the settled total from a
step: every frame is a running total published from inside a `step-finish`, so
"the last `cost_update`" is whichever step happened to be last before the stream
went quiet. The driver now writes **one final frame after the turn ends** with
`final: true`, from the same accumulator the spend cap is enforced against.

**`file_write.path` was container-absolute.** opencode reports
`/app/app/layout.tsx` because that is what it opened; the file API, the editor's
tab ids and the agent's own session diff all say `app/layout.tsx`. On the
CONTRACT lane the worktree prefix is stripped (`toWorkspacePath`), so
`file_write`, `file_patch` and a revert's frames agree on what a file is called.
A path genuinely outside the worktree stays absolute — it is not a file in this
workspace and dressing it as one would point an editor at nothing. **The engine
lane is unchanged**: `sse-persist.util.ts`, `generation.routes.ts` and
`sandbox/dev-server-restart.ts` read those paths to do real work.

`controller/contract-shape.test.ts` now parses the payload interfaces out of
this contract's source and validates every frame the API emits against them,
because names were never going to catch this class: the names were right.

### `run_cancelled` is not an error

A cancel — user Stop, closed tab, spend cap, no-progress watchdog — is benign.
The engine's persistence deliberately keeps `pipeline_cancelled` out of its
`ERROR_EVENTS` set, because classifying a closed tab as a failure wrote a
permanent red error chip into the chat history. `run_cancelled` carries a
`reason` (`user` · `disconnect` · `spend_cap` · `no_progress` · `shutdown`) so a
UI can say which, and `spend_cap` and `no_progress` are watchdog stops that a
user did not ask for and should be told about.

---

## 3. Replay and `Last-Event-ID`

Every live frame is teed, byte-for-byte including its `id:` line, into a **Redis
Stream** keyed `md:gen:replay:{projectId}` with a TTL, plus a durable Postgres
tee for history after the TTL lapses
(`generation-replay-buffer.util.ts`, `generation-event-store.ts`).

### What a client sends

Reconnect to the replay endpoint with the standard header:

```
GET /generate/plan/events/:projectId
Last-Event-ID: 42
```

`EventSource` sends this automatically from the last `id:` it saw. Absent or
non-numeric is treated as `0`.

### What it gets back

1. Every buffered frame whose embedded `id:` is **strictly greater than** the
   cursor, written **verbatim** — same bytes, same ids, so live and replayed
   frames are indistinguishable to the client.
2. Then the connection **tails**: it blocks on `XREAD` and forwards new frames as
   they are produced, with the same 15s `: keepalive` underneath.
3. It ends after `done`.

Filtering is on the `id:` embedded in the stored record, not on the Redis stream's
own auto-id — the Redis id only drives the tailing cursor. That is what keeps
live ids and replay ids the same numbers.

### If the buffer is gone

TTL lapsed, or a later turn wiped it. The endpoint falls back to the durable
Postgres log, writes the backlog after the cursor, appends a synthetic
`event: done` / `data: {"source":"persisted"}` if the run never persisted its own,
and ends. There is nothing live to tail, so this path is finite by definition.
With no buffer **and** no durable rows, it is `404`.

### The cross-turn cursor hazard

A browser's `EventSource` keeps its `Last-Event-ID` across reconnects for the
same long-lived connection — which in practice spans **multiple turns** of a
project. The id counter is per-turn, so a turn-2 frame's id can be less than or
equal to a cursor the browser still holds from turn 1; every turn-2 frame then
fails the `> cursor` test and is silently dropped, including `done`, and the
client hangs until the tail times out.

The server-side mitigation is in place: the last id used is persisted in a
sibling key (`md:gen:replay:seq:{projectId}`) that survives the per-turn buffer
reset, and each new turn seeds its counter from it instead of restarting at 1.
**This does not fully close the gap.** The complete fix is client-side — a client
must reset its cursor to `0` when it starts a new turn, and any client written
against this contract is required to.

---

## 4. Versioning

Same rules and the same number as the socket contract; see
`socket-contract.md` §6. Adding an event or an optional field is minor;
removing, renaming, or changing a type is a bump, and both the TypeScript and Go
constants move together or `pnpm check:contract` fails.

---

## 5. The thread / turn / run routes (T097)

Section 3 describes the generation route's stream, which is one HTTP request that
**is** the run. A chat thread cannot work that way — many turns, one live agent
session, a client that comes and goes — so the turn and the watching of it are
separate resources. **This is the surface the agent panel is written against.**

### 5.1 The routes

| Method | Path | Answers |
| --- | --- | --- |
| `POST` | `/workspaces/:workspaceId/threads` | `201 { thread }` |
| `GET` | `/workspaces/:workspaceId/threads` | `200 { items: Thread[] }` |
| `GET` | `/threads/:id` | `200 { thread, messages, activeRun }` |
| `POST` | `/threads/:id/turns` | `202 { runId, threadId, workspaceId, intent, attachments? }` |
| `POST` | `/threads/:id/attachments` | `201 { attachments, visionPrepass }` (multipart) |
| `GET` | `/threads/:id/attachments` | `200 { items }` — the pending set |
| `GET` | `/attachments/:id` | `200` image bytes |
| `DELETE` | `/attachments/:id` | `204` |
| `GET` | `/runs/:id` | `200 { run }` |
| `GET` | `/runs/:id/events` | `200 text/event-stream` |
| `POST` | `/runs/:id/cancel` | `202 { runId, status: 'cancelling', cancelled }` |

All seven are Bearer-authenticated (the route guard is deny-by-default, so they
are gated by existing) and **membership-scoped** via `hasWorkspaceAccess` — the
owner, or a member of the team the workspace is attached to. A caller without
access gets **`404 { error: 'not_found' }`**, never 403: whether a workspace,
thread or run exists is not something they learn.

### 5.1a `activeRun` — how a client rejoins a turn it did not start

`GET /threads/:id` carries the thread's **newest run**, or `null`:

```jsonc
{ "thread": { … }, "messages": [ … ],
  "activeRun": {
    // exactly the shape GET /runs/:id returns under `run` …
    "id": "…", "status": "running", "startedAt": "2026-08-29T09:00:00.000Z",
    "costUsd": "0.041234", "terminationReason": null, "finishedAt": null, …
    // … plus:
    "lastEventId": 42        // highest frame id persisted, or null
  } }
```

This is what makes a thread rejoinable. The run id otherwise exists only in the
reply to `POST /threads/:id/turns`, so the tab that started a turn is the only
thing that can watch it — a second tab, or the same tab after a reload, sees a
conversation with no way to discover it is still being written to.

- **Switch on `status`.** `queued` or `running` ⇒ open `GET /runs/:id/events`.
  Anything else ⇒ the last turn is over; the messages already hold its answer.
- It is the newest run, **not only a live one**, on purpose: "the last turn
  finished" and "I missed the start of a turn" are different states and a client
  has to be able to tell them apart.
- **`lastEventId` is advisory, not a cursor.** It says whether there is anything
  to replay. A client that has lost its frames must replay from the START — send
  **no** `Last-Event-ID` header at all — because the frames it is missing are the
  ones *before* that number. An absent header always means "everything", on both
  the live and the durable path.

### 5.2 `POST /threads/:id/turns`

```jsonc
// request
{
  "prompt": "add a footer with the year",   // required, 1..100000 chars
  "intent": "build",                        // optional: build | chat | refine
  "attachments": ["…uuid…"]                 // optional, ≤20 ids (see §5.5)
}

// 202
{ "runId": "…uuid…", "threadId": "…uuid…", "workspaceId": "…uuid…", "intent": "build",
  // present ONLY when the turn carries images
  "attachments": { "count": 1, "ids": ["…uuid…"], "visionPrepass": "pending" } }
```

It returns **before any work has happened**. In order, it: checks access, writes
the user's message, opens the `runs` row as `queued` in the same statement, and
starts the turn without awaiting it. An unknown `intent` is a `400` from the
schema — it is never guessed at.

`intent` chooses the watchdog arms and the agent:

| intent | agent | no-progress arm | no-write arm | ledger `stage` |
| --- | --- | --- | --- | --- |
| `build` | default (`build`) | armed | **armed** | `astra_build` |
| `refine` | default (`build`) | armed | **armed** | `astra_refine` |
| `chat` | `plan` (read-only) | armed | **off** | `astra_chat` |

A `chat` turn runs as opencode's read-only `plan` agent, so it *cannot* write —
which is why turning the no-write arm off for it is safe rather than a hole.

### 5.2a Attachments on a turn (T107)

`attachments` is a list of ids from `POST /threads/:id/attachments`. Three rules,
and the third is the one a client has to know about:

1. **The ids are resolved against the THREAD**, not the caller. A teammate can
   send an image somebody else on the team attached to the same conversation.
   An id from another thread answers
   `404 {"error":{"code":"ATTACHMENT_NOT_FOUND"}}` and no run is started.
2. **`attachments: []` means "send nothing"** and is not the same as omitting the
   field.
3. **Omitting the field adopts the thread's PENDING uploads** — everything
   `POST /threads/:id/attachments` has taken that no turn has consumed. That is
   what `GET /threads/:id/attachments` lists and what `DELETE /attachments/:id`
   removes, so what a composer draws is what the next turn carries.

Before the agent is prompted, each image is staged into the workspace at
`/app/.attachments/<id>.<ext>`, described by the vision model, and the paths +
descriptions are injected ahead of the user's words — on a warm session too,
unlike the preamble, because the block describes THIS message.

`visionPrepass` in the 202 is the DEPLOYMENT's answer, known before any work:

| value | meaning |
| --- | --- |
| `pending` | a vision key and model are configured; the pre-pass will run |
| `skipped` | neither is configured — the files are still staged, and the agent is told in the prompt to open them itself |

The OUTCOME lands on `runs.summary.visionPrepass` (`ok` / `partial` / `failed` /
`skipped`) alongside `attachmentPaths`, because it cannot be known before the
202. Each pre-pass call is metered into `llm_call_events` against the run under
`stage = 'vision_prepass'`, with a negative `call_index` (the engine owns 0..N).

### 5.5 `POST /threads/:id/attachments`

`multipart/form-data`, one or more image parts. Caps are the platform's, shared
with `POST /generate/attachments`: **PNG / JPEG / WebP / GIF**, **10 MB** each,
**5 per upload**, and a per-user pending-upload quota. Each refusal carries its
own code — `ATTACHMENT_INVALID_TYPE` (415), `ATTACHMENT_TOO_LARGE` (413),
`ATTACHMENT_TOO_MANY` (400), `ATTACHMENT_QUOTA_EXCEEDED` (429) — and **nothing is
stored when a batch is rejected**.

```jsonc
// 201
{ "attachments": [{ "id": "…uuid…", "contentType": "image/png", "bytes": 68,
                    "url": "/attachments/…uuid…" }],
  "visionPrepass": "available" }      // or "unavailable"
```

`GET /attachments/:id` streams the bytes through the Bearer-authenticated route
rather than handing out a presigned URL (on the MinIO backend that URL points at
an address a browser cannot reach). Access is **owner OR workspace member**; a
non-member gets `404`, never `403`. `DELETE /attachments/:id` is owner-only and
works only while the upload is still pending — an attachment a turn has been
given is part of that run's record.

### 5.6 `POST /workspaces/:id/import/figma` (T107)

Membership-scoped. Takes `{ url }` (a `figma.com/design|file|proto|board/<key>?node-id=<id>`
frame link), ingests the design and stages it into the running workspace —
`/app/.figma/figma-context.json`, `/app/.figma/DESIGN.md`, the reference render
and the exported assets — then leaves the design brief for the **next turn of
that workspace**, which claims it exactly once.

It does **not** start a run: the user has not said what they want built yet.

```jsonc
// 200
{ "imported": true, "fileKey": "…", "nodeId": "12:345", "pages": 2, "sections": 9,
  "designDoc": "/app/.figma/DESIGN.md", "contextFile": "/app/.figma/figma-context.json",
  "brief": "queued_for_next_turn" }
```

| status | code | meaning |
| --- | --- | --- |
| 503 | `FIGMA_NOT_CONFIGURED` | this deployment has no Figma OAuth app. Everything else keeps working; the service is not unhealthy. |
| 422 | `FIGMA_NOT_CONNECTED` | configured, but this user has not authorised it — `GET /figma/connect` |
| 400 | `FIGMA_INVALID_URL` | not a figma.com frame link (the parser's own message says which part is wrong) |
| 429 | `FIGMA_RATE_LIMITED` | Figma's own limit |
| 409 | `WORKSPACE_NOT_RUNNING` | no container to stage into |

`GET /workspaces/:id/import/figma` answers `{ configured, connected, pendingBrief,
designDoc }` so a client can tell "this deployment has no Figma app" from "you
have not connected yours" **without** attempting an import.

### 5.3 `GET /runs/:id/events`

Standard `text/event-stream`, same framing, same `: keepalive` at 15s, same
`Last-Event-ID` semantics as §1 and §3. Three differences from the generation
stream, all of them consequences of the stream being **keyed by run**:

0. **No `Last-Event-ID` means everything.** An absent or non-numeric header is a
   cursor of `0`, and the whole run replays. That holds on the durable path too,
   so a client whose in-memory frames are gone simply reconnects without a
   header. Never synthesise a cursor from `activeRun.lastEventId`.
1. **It is a reader.** It starts nothing. **Closing it does not cancel the run** —
   there is no path from this handler back to the driver. The only way to stop a
   turn is `POST /runs/:id/cancel`. Reconnect freely.
2. **The cross-turn cursor hazard of §3 does not exist here.** Each run has its
   own buffer and its own `id:` counter from 1, so a `Last-Event-ID` held from a
   previous turn cannot be applied to this one. A client still *should* reset its
   cursor per run, but forgetting to no longer silently empties the stream.
3. **A finished run stays replayable.** When the Redis buffer has expired the
   endpoint serves the durable log (`generation_events`, filtered by `run_id`),
   appends a synthetic `event: done` / `data: {"source":"persisted"}` if the run
   never wrote its own, and ends. With neither, it is `404 { error: 'no_events' }`.

**Events a thread turn emits**, in the order they can appear:

```
run_start   { runId, workspaceId, engine: "astra", agent }
status      { phase: "waking" | "working", text }
thinking    { engine, text }                         ← model reasoning
log         { engine, text }                         ← assistant prose
tool_call   { engine, callId, name, status, input? } ← pending | running
tool_result { engine, callId, name, status, durationMs?, error? }
file_write  { engine, path }
cost_update { engine, tokens: {input,output,reasoning,cacheRead,cacheWrite}, costUsd }
run_complete  { runId, ok, previewUrl, artifactUrl, durationMs, costUsd }
run_error     { runId, code, message }
run_cancelled { runId, reason }
done          { source: "live" | "persisted" }
```

Notes a client has to know:

- **`tool_call` and `tool_result` are paired by `callId`**, not by name and
  arrival order. Two tools can be in flight at once.
- **`cost_update` is cumulative**, not incremental — the running total, which is
  also the number the spend cap is enforced against. A client that misses a frame
  is correct again after the next one.
- **`tool_call.input` is summarised**: at most 8 scalar keys, string values
  truncated to 300 characters. A `write` call's input is the whole file; it is not
  on this wire. Read the file through the workspace file API.
- **`previewUrl` is always `null`** on a thread turn. The turn edits a workspace
  whose preview is already live; its URL comes from the workspace status endpoint.
- **`run_cancelled` is not an error.** `reason` is `user` for a Stop and
  `spend_cap` for the budget watchdog. Every *other* watchdog arm — wall clock,
  tool ceiling, no-progress, no-write — arrives as `run_error` with
  `code: 'timeout'`.
- **`done` is always last and appears exactly once**, on every path.

### 5.4 `GET /runs/:id`

The same outcome without a stream, for a client that would rather poll:

```jsonc
{ "run": {
  "id": "…", "threadId": "…", "workspaceId": "…",
  "status": "queued" | "running" | "succeeded" | "succeeded_with_warnings" | "failed" | "cancelled",
  "terminationReason": "completed" | "aborted_by_user" | "failed_engine" | "failed_pipeline" | "timed_out" | "unanswered_permission" | null,
  "intent": { "kind": "build", "source": "thread_turn" },
  "costUsd": "0.041234",      // a DECIMAL STRING — do not parseFloat it for display maths
  "creditsCharged": 0,
  "tokens": { … },
  "startedAt": "2026-08-29T09:00:00.000Z",
  "finishedAt": "2026-08-29T09:04:00.000Z" | null,
  "error": { "message": "…" } | null
} }
```

`succeeded_with_warnings` means the turn ended cleanly and did **not** finish: its
last tool call was cut off by the model's output cap with its continuations spent,
so the work it announced is not on disk. Show it as incomplete, not as success.

`terminationReason` gained a ninth value in T098 — `unanswered_permission`
(migration `0008`), for a run whose permission ask or agent question reached a
person and ran out its fuse. It is deliberately **not** `timed_out`; see §6.3.

### 5.5 `POST /runs/:id/cancel`

`202` while the run is `queued` or `running`; `200` with the run's real status and
`cancelled: false` when it has already ended (pressing Stop twice is not an
error). It aborts the driver in-process, writes the durable cancel marker the
registry polls (so a cancel landing on another worker still lands), and aborts the
opencode session upstream so the provider stops billing. It does **not** touch
container state, so a preview the user is looking at keeps serving.

---

## 6. Human in the loop (T098 / T099)

Until T098 the host answered opencode's permission asks **inside the container**
and declined its questions, because nothing else could: `Permission.ask` and the
`question` tool both park the tool call on a Deferred that only an HTTP reply
settles, and in a headless generation an `ask` is not a prompt — it is an
unbounded wait. Generation 70db5940 measured it: an unanswered `.env.local` read,
12m06s of total silence, a run ended only by its container being deleted, $0.65
spent, no app.

A thread turn from the IDE has a person in front of it, so the ask goes to them.

### 6.1 Who answers, and how a caller chooses

| caller | permissions | questions |
| --- | --- | --- |
| `POST /threads/:id/turns` (the IDE) | **the user** | **the user** |
| the same, with `headless: true` | the host | the host (declines) |
| `POST /generate/*`, `POST /workspaces/:id/prompt` | the host | the host (declines) |

The driver option is `permissionMode` / `questionMode`, and both **default to
`'auto'`** — the host-answering behaviour every pre-existing call site was
verified with. Only a caller that knows there is a screen opts into waiting. A
caller that forgets gets the mode that cannot hang.

### 6.2 The agent's default ask rules are back

`controller/opencode-config.ts` used to seal two rules whose only purpose was to
stop a reachable `ask` becoming a deadlock. Both are gone:

- `read: { '*.env': 'allow', '*.env.*': 'allow' }` — opencode's own default asks
  before reading any dotenv file (it mirrors GitHub's `Node.gitignore`). A user
  watching an agent open the file that holds their database URL should be the one
  who says yes.
- `external_directory: { '*': 'deny', '/opt/resources/*': 'allow' }` — opencode's
  default here is **`ask`**, plus a whitelist of its own covering its tmp
  directory and every configured skill and reference directory. Our `deny` was
  therefore *more* restrictive than stock and silently disabled that whitelist.

What stays, and why each is about the sandbox rather than about taste:
`edit: 'allow'` and `bash: 'allow'` (the agent's whole job is to edit `/app` and
run commands in a container built for it and thrown away afterwards — a dialog
per edit is not human-in-the-loop, it is a broken product, and anything outside
the worktree hits `external_directory`, which now asks), and `webfetch: 'deny'`
(the one real boundary: the container's egress allowlist is the wall, and a user
approving `webfetch` would not make the network reachable).

The headless net is unchanged: `permission-responder.ts` still answers `read` and
`doom_loop` with `once` and rejects everything else, in milliseconds. The rule and
the responder used to say the same thing twice; now only the responder says it,
in the one place that knows whether anyone is listening.

### 6.3 Timeouts

| | env | default |
| --- | --- | --- |
| headless ask fuse | `VESSEL_AGENT_PERMISSION_ASK_TIMEOUT_MS` | 60 s |
| user ask fuse | `VESSEL_AGENT_USER_PERMISSION_ASK_TIMEOUT_MS` | 600 s |

The headless number is clamped to `VESSEL_AGENT_NO_PROGRESS_TIMEOUT_MS`, because a
wait nobody will end is a stall by definition. **The user number is not**: when the
ask is on somebody's screen the wait is the feature, and three minutes loses that
race routinely. It is still a fuse — a turn holds a container, an open run row and
a live agent session — and when it blows the run ends with
`termination_reason: 'unanswered_permission'` (migration `0008`), *not* `timed_out`.
That split exists because a person not answering is an ordinary outcome and a model
that stopped emitting is a defect, and one bucket cannot hold both. Every open
dialog is closed on the way out with a `permission_resolved` /
`question_resolved` carrying `timeout`, so a client's modal does not outlive the
turn it belongs to.

### 6.4 `POST /runs/:id/permissions/:permissionId`

```jsonc
// request
{ "reply": "once" | "always" | "reject" }
// 202
{ "runId": "…", "permissionId": "per_…", "reply": "once" }
```

`409 run_not_active` once the turn has ended (opencode fails every outstanding ask
when a session finalises, so there is nothing left to answer). `404
permission_not_pending` when the id is not one the agent is actually parked on —
membership proves the *run* is the caller's and says nothing about the permission
id they named. `404` for a non-member, as everywhere else.

`always` is accepted here and is **never** sent by the automatic responder: it
pushes an approval into the session's ruleset that outlives the tool call, which is
a choice a machine has no basis for and a user does. `permission_asked` carries the
`always` patterns for that reason — answering "always" on
`{ patterns: ['app/.env.local'], always: ['*'] }` approves every read for the
session, and a user cannot consent to that without being shown it.

**The route replies to the agent, not to the driver.** There is deliberately no
path from an HTTP handler back into a running turn — T097 built the seam that way
so a closed tab could not cancel a run — and none is needed: opencode publishes
`permission.replied`, the driver reads it off the stream it is already on, and
**the driver** emits `permission_resolved`. One writer per run stays true, and a
reply sent from a TUI or a plugin produces the same frames as one sent from here.

### 6.5 `POST /runs/:id/questions/:questionId`

```jsonc
// any of these three
{ "answer": "Name and email" }
{ "answers": [{ "questionId": "0", "optionIds": ["Name and email"] }] }
{ "answers": [["Name and email"]] }
// 202
{ "runId": "…", "questionId": "que_…", "answers": [["Name and email"], []] }
```

opencode's reply route takes `{ answers: string[][] }` — one entry per question
**in order**, each entry the selected option **labels**. Its options have no ids at
all, which is why `QuestionOption.id` on this contract *is* the label and
`Question.id` is the question's index: a client echoes what it was given, the route
forwards it verbatim, and a free-typed answer is just an id the ask did not offer.
Nothing has to hold an id→label table between the ask and the answer.

The array is **padded to the question count**, because opencode zips it
positionally: an entry that is not there is not "unanswered", it is an answer
landing against the wrong question. A body that answers nothing gets `400`
(`POST /runs/:id/cancel` is how a user escapes a question they do not want).

`question_asked` marks a recommended option where it can. That is a heuristic and
has to be: opencode's schema has no flag for it, and its tool prompt tells the
model to put the recommendation first and append `"(Recommended)"`. Both signals
are read, the marker wins, and **nothing auto-selects it** — a default that answers
itself is the behaviour this replaces.

> The defect this fixes: the earlier code enabled the `question` tool
> (opencode's `build` and `plan` agents both overlay `question: 'allow'` onto a base
> default of `deny`) and nothing on the host answered it, so a turn that asked a
> question ran to the 15-minute tool ceiling every time — the tool call is reported
> `running`, which is exactly the state that suppresses the no-progress arm.

### 6.6 File changes as patches

`file_write` **did not change shape.** The patch fields went into their own
`file_patch` event beside it, so a client that never learns `file_patch` exists
sees exactly the stream it saw before.

```jsonc
event: file_write
data: { "engine": "astra", "path": "/app/app/layout.tsx" }

event: file_patch
data: { "engine": "astra", "path": "/app/app/layout.tsx",
        "unifiedDiff": "--- a/…\n+++ b/…\n@@ -1,1 +1,1 @@\n-…\n+…",
        "oldContent": "…", "newContent": "…",
        "additions": 1, "deletions": 1, "change": "modified",
        "callId": "call_ad02…", "source": "tool" }
```

During a turn the patch is built **host-side from the tool call's own arguments** —
an `edit` carries `{ filePath, oldString, newString }`, which is a before, an after
and a path in the same event `file_write` is derived from. No I/O, and it cannot
disagree with the `file_write` beside it. `write` gives only the after and is
reported as a creation; a `patch`/`multiedit` call is deliberately **not**
reconstructed (its arguments are edits against content the host never saw, and a
wrong patch is worse than none) — those files still get their `file_write`.

Both sides are bounded (`MAX_PATCH_CHARS`, 24 KB) and set `truncated: true` when cut.
That ceiling is the reason this is a separate event at all: `tool_call` truncates
every input at 300 characters per key because the `write` tool's input is the whole
file, and a `generation_events` row truncates at 64 KB — so an unbounded patch would
arrive corrupted rather than large.

`source: 'revert'` marks the ones that come from the agent's own snapshot diff
after an undo, where there is no tool call to read arguments off.

### 6.7 `POST /runs/:id/undo` · `POST /runs/:id/redo`

```jsonc
// 200
{ "runId": "…", "direction": "undo",
  "files": ["app/layout.tsx"], "additions": 1, "deletions": 1,
  "patches": [ { …a file_patch payload… } ] }
```

The agent owns the history. `POST /session/:id/revert { messageID }` snapshots the
worktree as it is now — so redo has something to restore — then rewrites the files
from the snapshots it kept per message; `unrevert` puts them back. The host does
not touch a file.

**Which message.** `runs.summary.agentMessageId` — the id of the *user* message
this run sent, captured off `message.updated` by the driver and written when the run
closed. A thread's session is shared by every turn in it, so a run cannot be
identified by its session, and reverting the newest message would undo whichever
turn happened to be last. A run from before T099 has no such id and answers
`409 run_not_revertable` rather than guessing.

`409 run_session_gone` is the other half of that: the run *did* record a message id,
but the agent answered the revert itself with `404` — the session, and the snapshots
behind it, are no longer in the agent's store (the harness was swapped, or the
container was recreated without its volume). It is final for that run, so a client
should retire the undo/redo control rather than retry. Only the agent's `404` maps
to it: an agent that could not be reached is `409 agent_unavailable` (retryable), and
any other refusal stays `502 agent_refused` with the agent's `status`, so one `500`
from a briefly locked store is never reported as lost history.

`409 run_still_active` while the turn is running (opencode refuses to revert a busy
session, and is right to — rewriting files underneath a turn races its own writes);
`409 agent_session_busy` if the agent refuses anyway.

`run_reverted` / `run_restored` and a `file_write` + `file_patch` per file are
appended to **the run's own stream**, continuing its id space
(`openRunStreamAppender`). The turn is over, so nothing else is stamping ids —
which is the one case where a second writer on a run is legitimate.

> A client that already consumed this run's `done` has stopped reconnecting and
> will not see those frames. That is correct behaviour on its part, and it is why
> the HTTP response carries the whole result. The stream frames are for the durable
> record and for a second tab replaying the run from a cursor.
