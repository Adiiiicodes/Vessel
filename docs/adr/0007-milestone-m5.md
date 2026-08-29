# ADR-0007 — Milestone M5: the agent in the workspace

**Status:** accepted · **Date:** 2026-08-29

> Superseded in part 2026-12-28: the harness this ADR calls opencode was replaced by `packages/astra`, which snapshots without needing a git repository; the decisions stand, the harness internals described do not — see `docs/plans/2026-12-28-harness-swap.md`.

## What M5 was for

M4 ended with a workbench: tabs over one Monaco model per file, a split view, a
real emulator on a real pty, a preview pane, a palette over a registry, and
forty-five end-to-end assertions driving all of it against one live workspace.
What that workbench had no way to do was the thing this product exists for. A
workspace could only come into existence as the output of a GENERATION — one
blocking `POST /generate/plan/stream`, one prompt, one shot — and the agent
inside it could be spoken to exactly once per HTTP request, by whoever was
holding the socket. There were no threads, no runs, no second turn, no way to
create a workspace from the IDE at all: the dashboard said so, honestly, in a
disabled button reading *"Creating a workspace from a template arrives in M5"*.

M5's job was to make the agent a participant in the workspace rather than the
event that produced it. A data model that can say what a turn IS (`workspaces`,
`threads`, `runs`); a driver that starts a turn and hands back an id instead of a
connection; permissions and questions that reach a PERSON; file changes as
patches, with an undo; a panel that shows all of it and survives a reload; a
create that answers in milliseconds from a template, a brief or somebody's GitHub
repository; source control; and a bill that reflects what the work actually cost.

And then the part this ADR exists for: **the exit criterion, driven end to end by
a browser, with nothing stubbed.**

## The exit criterion

The milestone's exit criterion, verbatim:

> **Exit criteria:** from an empty workspace, a brief produces a running,
> previewed application; the user then edits it by hand in the same workspace and
> asks the agent for a change, approving its writes in a diff view.

`apps/web/e2e/agent-e2e.spec.ts` (T111) is that sentence as six serial tests in
one browser context against the live stack: register → sign in through the login
form → New workspace → From a brief → the workbench interstitial → the first run
streaming into the agent panel → the preview showing the page that run built → a
human typing a line into one of its files and pressing Ctrl+S → a second turn
asked to change something and keep that line → the preview showing the change.

```
✓ 1 the brief is accepted at once and the workbench waits, not the browser   4.4 s
✓ 2 the first run streams into the panel and finishes                        6.4 m
✓ 3 the preview renders the page the brief asked for                         8.7 s
✓ 4 a hand edit reaches the container's disk                                 4.4 s
✓ 5 the agent makes the change, keeps the hand edit, and the preview updates 3.5 m
✓ 6 what the two runs cost, and what the gates said                          0.2 s
6 passed (10.3m)
```

It is NOT part of `pnpm test:e2e`. It spends money — $0.13 for a green run — and
it is gated behind `VESSEL_E2E_AGENT=1` and its own config so two independent
things have to be wrong before somebody's `pnpm test` costs a dollar.

**And this review re-ran the spine of it once, cheaply, on the code as
committed** (a rebuilt API image carrying this task's three fixes):

```
POST /auth/register                                    201
POST /workspaces {kind:template, template:web-blank}   202 in 74 ms
  status=generating container=null      preview.registered=false
  status=ready      container=running   preview.registered=true  source=container
  provision → ready                                    202 s
POST /threads/:id/turns {intent:'chat'}                202  run f9b5ba4b
  run → succeeded / completed                          33 s
  cost_usd 0.023588 · 3 LLM calls · 5,056 in / 331 out / 48,057 cache reads
GET /threads/:id   the answer is in the thread, as an assistant message
GET /usage/summary?period=day
  {"providerCostUsd":"0.023588","llmCalls":3,"creditsCharged":0,"chargeEvents":0}
api log  run_charge_refused  error_code NOT_ENOUGH_CREDITS
DELETE /workspaces/:id → the workspace is 404 afterwards
```

Everything through the edge with a real Bearer from the public register route. No
env file was read, no token was signed by hand, no psql was run. **The last two
lines are the milestone's one open wound and they are reproduced here on purpose:
the platform did the work, measured what it cost, and could not bill for it.**

## Exit criteria

| Criterion | Status |
|---|---|
| **From an empty workspace** — a workspace exists because somebody asked for one, not because a generation produced one | **met** — `POST /workspaces` takes `kind: template \| brief \| import`, is membership-scoped, rate-limited five an hour per USER, and answers **202** with the row, its thread and a `statusUrl` (T105, T108). All six templates were staged, booted and their previews fetched with a minted token — and refused **401** without one. `POST /dev/workspaces`, the unauthenticated substrate probe the M4 suite used, is now an adapter over the same service rather than a second implementation |
| **a brief produces a running…** | **met** — the brief is routed by keyword (`routeBrief`, sixteen cases, word boundaries because `ios` is inside "studios"), the workspace is created, and the paragraph is handed to `POST /threads/:id/turns` through `fastify.inject` carrying the caller's own Bearer, so the first run goes through the same guard and the same driver as every later turn. T111: `web-blank`, provisioned in **209.3 s**, first run **161.7 s** / `succeeded` / `completed`, 2 files written |
| **…previewed application** | **met, and the last few seconds of it were wrong until this task.** The pane showed the page the brief asked for — `document.title` "Ada — Woodworker", `/_next/static` in the markup, 534 characters of the workspace's own text — but it took one press of Reload, because the frame was mounted the moment READINESS said yes and the preview LANE registers separately. T112 gates the frame on both and the API now reports the lane; the live run above shows the new field going false → true |
| **the user then edits it by hand in the same workspace** | **met** — `Control+End`, a newline, a marker, `Control+s`: **exactly one** `file:write` frame on the socket, `party.downloads` empty, the dirty marker cleared, and `docker exec -u vessel … cat /app/app/page.tsx` agrees. The back door is named and is the only thing in the suite that is not a user's view of the product |
| **and asks the agent for a change** | **met** — 25.4 s later the file carried the new address AND still carried the human's marker line, and the second run's block listed exactly one change row whose `data-path` was `app/page.tsx`. Both runs shared one opencode session, which is what the 88% and 90% cache-read ratios are made of |
| **approving its writes in a diff view** | **met in the panel; NO REAL PATCH HAS EVER BEEN REJECTED.** The review is per PATH, `unifiedDiff` is rendered by a forty-line parser rather than a dependency, Accept touches nothing (the agent already wrote the file), and Reject is the INVERSE EDIT rather than the one-liner the task asked for — see the defects. T104 drove it against three real files in a real container through the real hub: rejecting the middle one wrote **one** file, eleven bytes, and left its neighbours at zero. The patch describing those files was a fake's. T111's live run produced real change rows and rejected none of them |
| A turn is asynchronous, and survives the page | **met** — `POST /threads/:id/turns` answers 202 and starts `runThreadTurn()` without awaiting it; **there is no path from the SSE handler back to the driver at all**, so "closing the consumer must not cancel the run" is the only thing that can happen. A reload replays the run from frame 1 and the turn continues; a closed tab sends no cancel and no beacon, proved from a second tab |
| Permission asks and questions reach a person | **met, live** — an `external_directory` ask answered `once` in **90 ms** and the tool proceeded; answered `reject`, the model was told, did not retry, and said what it could not do. A two-set question flow was answered with a free-typed option (`allowCustom`) in **620 ms** and the turn carried on to write what the user had chosen. The PANEL's permission card is unit- and browser-tested against a scripted stream only: no live turn has ever produced a `permission_asked` for it to draw |
| An undo that puts the files back | **met, including across a stop and a resume** — and it took three separate fixes to become true at all: workspaces are `git init`ed at stage time, the agent's snapshot store was moved onto the project volume, and the in-container agent is restarted so it re-detects the repository. Then: edit → undo → stop → resume → the file is still undone → redo |
| Billing from measured cost | **met for the mechanism, NOT met for a self-serve account.** See below |
| An end-to-end test of the whole thing | **met** — 6/6, **10.3 minutes** wall, `retries: 0`, nothing stubbed. **Not in CI**: this repository has no remote, and a job that costs a dollar belongs on a schedule rather than on a pull request |
| Gate outcomes on a thread turn | **not met, and it is a fact about the design rather than a bug.** `enforceCleanBuild` and the scene baseline belong to the GENERATION pipeline; `thread-turn.ts` never calls them, and a brief's first run is a thread turn. There is no `[verify]` line to scrape and no gate JSON to read. What exists is `status` and `termination_reason`, and the test asserts those |
| Figma design import | **NOT VERIFIED.** The route is written, registered, tested and reachable, and on this deployment it answers `503 FIGMA_NOT_CONFIGURED` — established by asking `FigmaService.isConfigured()`, never by reading an env file. Everything behind that answer has run in unit tests and nowhere else |
| A push to GitHub | **NOT VERIFIED.** Same shape: no GitHub App on this host, so every push ends at `503 GITHUB_NOT_CONFIGURED` and steps 5–7 — resolve the remote, mint the token, write the askpass helper, push, delete it — have never run against a real remote. The scan in front of them HAS run, and blocked a planted key and a dotenv line by file and line |

### The self-serve billing gap — an OPEN PRODUCT DECISION, not a defect to fix quietly

A user who registers through the public route **has no `wallets` row**, and
`WalletService.deductCredits` refuses on the missing row before it looks at
anything else. There is no self-serve way out on this deployment either:
`POST /billing/subscription` with `plan_code: 'free'` would create a wallet with
the plan's monthly credits, and **the `plans` table is empty**, so no plan code
resolves. The three wallets that exist were seeded by hand.

So every run a real account starts is **refused for credit and executed anyway**:

```
warn run_charge_refused    run f9b5ba4b…  provider_cost_usd 0.023588  NOT_ENOUGH_CREDITS
warn compute_charge_unpaid workspace ead444ca…  credits_owed 1        NOT_ENOUGH_CREDITS
```

That is deliberate at the mechanism level and undecided at the product level, and
the two must not be confused. **Billing does not kill containers** — that was
considered and rejected in T110, because a preview dying mid-sentence is a
product decision with a user-visible failure mode and it belongs with the
reaper's policy, not inside a credit deduction. An unpayable interval is logged
and left as a debt. The consequence is that a self-registered account can run an
agent, hold a container, and cost this platform provider money indefinitely.

**The decision the owner has to make, stated as three options rather than
resolved here:**

1. **A starter grant at registration** — bootstrap a wallet with N credits when
   the account is created. Simplest, and it prices the free tier at whatever N
   is × the marked-up cost of a turn.
2. **A free PLAN** — seed `plans`, give every new account a `free` subscription,
   and let the monthly reset do the work. It uses machinery that already exists
   and has never been exercised on this deployment (`plans` and `subscriptions`
   are both empty; every charge in M5 settled against a hand-seeded monthly
   bucket).
3. **Require a subscription before the FIRST run** — refuse the turn instead of
   refusing the charge. Honest, and it makes the product unusable to a visitor
   until they pay.

Nothing in M5 chose between them, and nothing should have: it is a pricing
decision, not an engineering one. What M5 did do is make the number real —
`GET /usage/summary` reports provider cost and credits charged side by side, in
different units, from the two tables that own them, and **never adds them** — so
whichever option is chosen can be priced against measured spend rather than a
guess.

## The measurements

| | |
|---|---|
| **`POST /workspaces`** | **46 ms / 202** (T108), **74 ms** (this review), **179 ms** (T111's browser). It was **142.8 s** and a 201 before T108 — the create no longer makes anybody wait for it |
| **Provision to `ready` + container `running`** | **209.3 s** (T111), **202 s** (this review). In line with M1's 135.9–233.0 s and M4's 176.8–216.4 s. `next dev`'s first compile is all of it; the platform's own work is 0.7–3.0 s |
| **A brief's first run** | **161.7 s**, **$0.099368**, 146 frames, 2 files written. 22,336 in · 4,474 out · 1,090 reasoning · **194,969 cache reads** (88%) |
| **A follow-up turn on the same thread** | **25.4 s**, **$0.033816**, 31 frames, 1 change row, 90% cache reads, same opencode session |
| **A chat turn on a fresh `web-blank`** | **33 s**, **$0.023588**, 3 LLM calls, 48,057 cache reads (this review) |
| **Cancel → `done` on an open stream** | **40 ms** (T097). Three moves, because a cancel has three ways to miss: the in-process abort, the durable `gen:{runId}:cancelled` marker another worker's 3-second poll picks up, and the direct session abort — which is the one that stops the MODEL. Dropping our end of a turn does not stop opencode driving the provider, and that cost web run-4 fourteen minutes and $0.50 after Stop was pressed |
| **Permission reply → `permission_resolved`** | **90 ms** (`once`), **560 ms** (`reject`). Ask → reply is a person's clock: the fuse is **600 s** for a user and 60 s for the automatic responder, and those are two different numbers because they answer two different questions |
| **Question answered → `question_resolved`** | **620 ms**. Turn start → the first `question_asked` was 142.4 s: the model asks when it has read enough to have a question |
| **Import analysis** | **178×** — 70 container executions and **18,557 ms** for a 34-file repository, against **1** execution and **104 ms**, with both analyses agreeing on every field including the ranked `missing` list. The old reader asked for every file in a single unbounded `Promise.all` with both caps at 3,000 |
| **Undo across a stop and a resume** | 2.22 s to undo, the file still undone after `stop` → `resume`, and redo puts it back. Before T108 it answered `200 {"files":[]}` and moved nothing |
| **The six templates, staged → booted → previewed** | `web-blank` **142.8 s** (claim 1.1 / stage 0.7 / boot 140.9) · `web-dashboard` **199.0 s** · `mobile-expo` **226.0 s** · `mobile-backend` **190.8 s** · `web-crud-db` **306.5 s** · `web-experience` **735.7 s**. The last two are CONTENTION — 165 s and 111 s of it is claiming a container from an empty warm pool while another agent provisioned on the same laptop. All six answered **200** with the minted token and **401** without |
| **The credits formula** | `credits = ceil((c + floor(c × 0.30)) / 4)` where `c` is the run's measured provider cost in cents. Live: $0.009086 → 1c → 1 credit; $0.060530 → 6c → 2; $0.170416 → 17c → 6. The calibration anchor is the first real generation: $0.886643 → 89c → **29 credits**, against **2** on the flat basis — a 15× gap, which is why the basis is now a named choice (`BILLING_PRICE_BASIS=measured`) rather than a boolean called `CREDITS_METERED` |
| **The compute meter** | 1 credit per running container per 15-minute interval, keyed `compute:{workspaceId}:{intervalStart}` with a UNIQUE index under it. Proved by the tick that charged NOTHING: four consecutive ticks, the third inside the same interval as the second, `charged 0 replayed 1` |
| **The end-to-end agent suite** | **6 assertions, 10.3 minutes** wall including a 209 s provision and two live model turns, `retries: 0` |
| **apps/api suite** | **317 files / 5,380 tests** — 309 pass, 8 skipped (the standing infrastructure-gated set); 5,268 pass, 112 skipped. T096 measured **291 files / 4,908 tests** when it started, which is the earliest M5 reading |
| **apps/web suite** | **31 files / 447 tests**, 0 failures. Was **279 tests in 23 files** at the end of M4 |
| **apps/hub suite** | `go test ./... -race` green across every package; `internal/vcs` is new and is 24 tests of it |
| **The gates, on the whole tree, at the exit** | `apps/api` typecheck clean · `lint --max-warnings 0` **clean** (it was 5 errors mid-milestone and they were cleared where they arrived) · **317 files / 5,380 tests**. `apps/hub` `go vet` clean, `gofmt -l` empty, `go test ./... -race` green. `apps/web` typecheck clean · **31 files / 447 tests** · `next build` clean · eslint clean on every file this milestone touched, against a **standing 7 errors and 3 warnings** in nine files nothing here has been near — the baseline M4 recorded, unchanged and not added to. `pnpm check:contract` in sync: **client=44 server=48 stream=22** |
| **What M5 spent on models** | **about $3.31**, summed from the per-task figures recorded for each task, plus this review's $0.024. It is a FLOOR: three tasks report a total and the rest report per-run costs. The single largest line is the first real generation at **$0.886643** for 43 m 46 s, and the second is T111's **$0.60** across six attempts of which three reached a model |

**209 seconds is the number this milestone is really about, and it is the reason
half the design looks the way it does.** A create that blocks for three to twelve
minutes is a create any client can lose — a lid closing, a wifi handover, a proxy
timeout — and losing it cancels nothing: T105 built five workspaces whose ids
nobody was ever told. The answer was not to make provisioning faster (it is
`next dev` compiling, and it is not ours), it was to stop anybody waiting on it.
That is the same answer T097 gave for a turn, and it is why `POST /workspaces`
and `POST /threads/:id/turns` both answer 202 with an id and a place to watch.

## The decisions

**`workspaces`, `threads` and `runs` — the whole schema, and not the whole
rename.** `projects` became `workspaces`, `project_messages` became
`thread_messages`, `generation_id` became `run_id` on eight tables, and
`projects`/`project_messages` remain as **compatibility VIEWS** so the Go hub's
four SQL statements kept working without a rebuild — verified by running all four
verbatim against the migrated database. A view over one table is auto-updatable
and base-table defaults fire through it, which was measured rather than assumed.
The rename stopped where the design said: `projectId` → `workspaceId` is 2,484
occurrences across 209 files with zero runtime effect, 31 of them Neon's own API
vocabulary a blind `sed` would corrupt, and it is deferred with `container:{id}`
and every other Redis key that is a cross-language contract.

**The stream is not the run.** `POST /threads/:id/turns` writes the user message,
opens the run `queued`, calls `runThreadTurn()` WITHOUT awaiting it and returns
202; the driver writes frames into `md:gen:replay:{runId}`; `GET /runs/:id/events`
replays and tails that buffer. The writer holds no `reply`, so there is no path
from a consumer back to the driver and "a closed tab is not a cancel" is
structural rather than a rule somebody remembers. Keying the buffer by RUN also
closes the cross-turn cursor hazard the stream contract documents as a client
obligation: each run's `id:` counter starts at 1, so a cursor held from a
previous turn has nothing here to apply to.

**One agent session per thread, decided by the rule the refinement seam already
uses.** `decideRefineSessionReuse` is FAIL-COLD — no id, no recorded
`contextTokens`, or a session the running opencode process does not hold all
resolve to a fresh one. A thread's session is the THREAD's, not the workspace's:
pointing threads at the workspace's `astra_session_*` columns would make every
thread inherit the others' context.

**Humans answer asks, and the default is the one that cannot hang.**
`permissionMode` and `questionMode` default to `'auto'` on `AstraRunSpec`, so
every pre-existing caller behaves exactly as it was verified to and only a caller
that KNOWS there is a screen and a person in front of it opts into waiting. The
route replies to the AGENT, not to the driver; opencode publishes
`permission.replied`, and the driver — the one writer on a run's stream — emits
the resolution. One writer per run stays true, and an answer from another tab, a
TUI or the host's own responder produces exactly the same picture.

**Two permission rules went back to opencode's defaults**, and the deadlock did
not come back, because it was never the rule that fixed it — the responder was.
`*.env` reads ask again, and `external_directory` is opencode's `ask` plus its
own whitelist instead of our blanket `deny`, which had silently been MORE
restrictive than stock.

**Git-initialised workspaces.** `POST /runs/:id/undo` shipped correct and inert
in T099 and answered `200 {"files":[]}` for two independent reasons, both one
line of the vendored harness: opencode will not snapshot a project that is not a
git repository, and its data directory was on the container's ephemeral layer
rather than on the project volume. The stage phase now `git init`s and commits
the staged template in the SAME exec that copies it, `XDG_DATA_HOME` is injected
onto the volume, and the in-container agent is restarted when — and only when —
the repository was actually created, because `project.vcs` is resolved once per
instance and cached.

**The ledger bills, not the run row.** `RunChargeService` prices a run from
`SUM(llm_call_events.cost_usd)` and never from `runs.cost_usd`, because the two
disagree: the thread path writes all four fields and the `/generate/*` path
closes a run through `updateOnTermination`, which has no cost argument. A real
refine that cost $0.031351 sits in `runs` with `cost_usd = 0.000000`. Having read
the ledger, the charge also REPAIRS the row, guarded `AND cost_usd = 0` so two
workers cannot both win. The charge is keyed by run id and probed under the
wallet's `FOR UPDATE` lock, so a redelivery, a second worker or an operator
re-running it by hand replays the original answer.

**A failed or cancelled run is not charged, and its provider cost still exists.**
A cancelled build turn: `$0.033288` of real model calls, **zero** ledger rows.
That gap is the policy, not an accounting error — the user stopped the work, so
they pay nothing, and the two calls we already paid for stay on the books as the
platform's loss, visible in the usage summary as exactly that.

**Source control talks to `docker exec git`, not to the agent's `/vcs`.** Every
other container-facing feature in the hub reaches the workspace agent first; this
one does not, and the reason is the agent's schema rather than a preference. Its
`FileStatus` has three states and no index field, while `git status --porcelain`
reports two letters per path. The live run proves the distinction is real: one
file, staged and then edited again, is `staged: [modified]` AND
`unstaged: [modified]` with two different patches. A merged answer to a split
question is the failure `internal/search` already refuses.

**The scan runs before the credential.** On a deployment with no GitHub App every
push ends at step 4, so a scan sitting after it would be the one thing that must
work and the one thing never exercised. It is also right on a configured
deployment: minting a token for a push a scan is about to block spends an API
call and puts a live credential in this process's memory for nothing.

**One read for an import, and one policy module for the prompt.** The analyser
was correct and its READER was up to three thousand concurrent `docker exec`s;
`readRepoInventory` is a `find`, a `tar`, a base64 and a hand-rolled POSIX tar
reader on this side. And `run/policy.ts` gives the 24,000-character build prompt
one written order (`PROMPT_BLOCK_ORDER`, 25 ids) plus a test that no two injected
blocks contradict each other — with a permanent negative control quoting the
pre-T106 text, because that contradiction is not hypothetical: it shipped, and
the model resolved it by doing a third thing.

## The defects M5 found by running it

Nineteen, and the pattern is the one M4 recorded: none of them was visible in a
green test suite, and the expensive ones were invisible in the source too.

1. **`thread_messages.run_id`'s foreign key was backwards from the write order,
   and it would have failed the first statement of EVERY real generation.** The
   design specified `REFERENCES runs(id)` and never checked it against the
   callers: the user's message is inserted with a fresh generation id at the
   START of a turn and nothing created a `runs` row until `updateOnTermination`
   at the END. Nothing in the 4,830-test suite would have caught it — the
   DB-backed tests skip without a database and a mocked pool cannot see a
   constraint. `insertMessage` now OPENS the run it names, in the same statement,
   with `ON CONFLICT DO NOTHING`.

2. **The `question` tool wedged every turn that used it.** opencode's `plan`
   agent parks a question on a Deferred with no timeout and no default; the API
   implemented neither reply route, so the turn sat `busy` with a tool reported
   `running` — the exact state that SUPPRESSES the no-progress arm — until the
   fifteen-minute tool ceiling reaped it. That is generation 70db5940 in a
   different coat: an unanswered permission ask, 12m06s of silence, $0.65 and no
   app.

3. **The turn said something and nobody kept it.** After three successful turns
   `GET /threads/:id` returned four user messages and no assistant ones, with no
   error anywhere, because `result.text` was empty and the driver only inserts a
   message when there is one. The receipt fetch was the wrong source; the words
   were on the event stream the driver was already reading. They are accumulated
   off `message.part.updated` parts **keyed by part id**, because opencode
   re-emits a part carrying the whole of it so far and appending delivers the
   answer doubled.

4. **`session.idle` is a level, not an edge.** The idle belonging to the PREVIOUS
   turn can arrive milliseconds after this turn's prompt is accepted, so a driver
   that took the first one it saw would end a turn before it started, report
   `completed`, and return an empty answer.

5. **A turn that announces an edit and does not make one is indistinguishable
   from one that did.** A refine emitted its tool call as TEXT inside the
   reasoning channel, in DeepSeek's own markup: zero output tokens, a clean
   finish reason, `succeeded` in 5.7 s, nothing changed. A provider/harness
   parsing failure the driver reported correctly, and a hole in the product that
   the `truncated` mechanism does not catch. **Still not defended against.**

6. **The redaction that leaks.** `secret-scan.ts`'s `redact()` returns the whole
   trimmed line when it is under eighty characters — correct for the operator log
   it was written for, and for `AUTH_SECRET=r8Kq…` it is the secret itself, in a
   409 body that travels over a WebSocket to every client that asked. The scan's
   previews go through `scrubSecrets` instead.

7. **The one-line reject was a data-loss bug.** `file_patch.oldContent` is
   opencode's `oldString` — a FRAGMENT — and `file:write` is a whole-file save,
   so "restore `oldContent`" on a 400-line file whose footer changed writes a
   three-line file and loses the other 397 with no gesture that brings them back.
   Reject is the inverse edit, newest patch first, and it REFUSES rather than
   guesses when the fragment is absent, ambiguous or truncated.

8. **Undo answered 200 and put nothing back**, for two independent reasons and in
   two separate tasks: `/app` was not a git repository, and then the snapshot
   store lived on the container rather than on the volume, so undo worked until a
   workspace was stopped and then silently did not. The panel's contribution was
   to refuse to lie about it — an empty result draws *"The agent had no snapshot
   of this turn"* rather than "undone".

9. **A publicly registered user has no wallet.** See the open decision above.
   T110 fixed the cascade that refused a funded wallet with no subscription; this
   is the row underneath it, and no test that funds its own wallet by hand would
   ever have found it.

10. **Three payload shapes that each rendered something untrue, and none of which
    is a crash.** `plan_ready` was nested inside the engine lane's envelope while
    the contract declares it flat, so a client written to the contract rendered
    no plan at all; `cost_update` arrived in both shapes with no way to tell the
    settled total from a step; and `file_write.path` was container-absolute while
    every other surface in the application says `app/page.tsx`. All three were
    found by counting rows in this deployment's own `generation_events`, and
    `contract-shape.test.ts` now parses the payload interfaces out of the
    contract's SOURCE and validates every frame the API emits.

11. **The cost card showed the last frame, which can be two orders of magnitude
    low.** A stream carries dozens of per-step totals and exactly one run total,
    and which arrives last is ordering luck; the repository's own fixture has a
    step at $0.0079 beside a run total of $1.0422. The card now prefers the frame
    that claims to be final while the turn runs, and re-reads `GET /runs/:id` on
    `done` — labelling which of the two is on screen, because `runs.cost_usd` can
    itself be zero on the legacy path.

12. **The agent panel adopted an in-flight run only on its first mount.**
    `refreshThreads` called `selectThread` only when nothing was selected, and
    `selectThread` was the one place that attaches to a live run — so a panel
    opened while a workspace was still provisioning selected its thread before
    the run existed, and a brief's first run starts 209 seconds later. The turn
    was invisible until a reload. **Fixed in this task**, with a poll and an
    adoption that is re-runnable.

13. **The preview pane could not tell that its frame had loaded the proxy's error
    JSON.** Readiness and lane registration are different events and the second
    can be seconds behind; a cross-origin body is unreadable, so the pane had
    nothing to react to. One attempt watched `{"error":"Preview not
    available"}` for **eight minutes** over a healthy dev server. **Fixed in this
    task**: the API reports whether the proxy would resolve a lane, asked of the
    two sources the proxy itself consults, and the frame needs both yeses.

14. **The pre-push secret scan let an over-cap diff through.** T109 named it in
    its own log: a diff past the 12 MiB read cap was a warning and a push. A scan
    that read a prefix has not scanned the change-set. **Fixed in this task**:
    `409 SECRET_SCAN_TOO_LARGE`, before any credential is minted, carrying
    whatever findings it did see.

15. **`runs.cost_usd` is zero for anything the legacy path closes.** A refine that
    cost $0.031351 has a run row saying `0.000000`; the ledger is right and the
    row was never told. The biller reads the ledger and repairs the row, so no
    money is wrong — but anyone reading that column directly gets the truth for a
    thread turn and a zero for a generation. **Open**, with the `/generate/*`
    rewrap.

16. **`web-experience/.vessel-template` says `web-blank:v1`.** Two readers have
    been asking a `web-experience` workspace which template it is and being told
    `web-blank` for as long as the template has existed. Fixed in `7d0ef34` and
    **not yet in effect**: it needs a sandbox image rebuild that has not happened.

17. **The analyser's reader was three thousand concurrent container executions**
    with no limiter of any kind — 18.5 seconds to read 70 files.

18. **The staged `.gitignore` was clobbered by a `>`.** Every one of the six
    templates ships its own and the stage step copies it in; nothing failed, and
    the only symptom was a `next-env.d.ts` sitting untracked in a live
    workspace's `git status`.

19. **A recipe box routed to `web-blank`, and that is not a near-miss to shrug
    at.** `node_modules` is baked into the image and the sandbox has no internet,
    so a `web-blank` workspace can never acquire Drizzle afterwards: the wrong
    template is unrecoverable from inside the workspace and the user's only route
    out is to delete it and start again.

Two more that are not ours and are recorded because they cost real time.
**`net::ERR_NETWORK_CHANGED`** killed four of six attempts at T111 and three
creates at T105: every container that comes up attaches a veth to a bridge,
Chromium reads an interface appearing as a network change, and fails everything
in flight. This host builds images and boots containers for other work while the
test runs; the browser would not be on the Docker host anywhere else. And the Go
auth service's **login limiter is a livelock** — it increments before it
compares, so a client already over the limit that retries once a second can never
drain the window. It is the same defect as `cd9f091`, fixed there, still present
in the Go service.

**And one finding about the TEST, which is worth the space.** The first version
of the exit spec asked the second turn to change the contact address to
`ada@example.com`. The turn answered, correctly, that the email was already
`ada@example.com` and nothing needed changing — because the first run had
invented exactly that address, it being the obvious placeholder for a woman
called Ada. Two model calls, $0.029, no file writes, and a failure that looked
like a broken panel. The address carries the run's stamp now, and the file is
read and asserted NOT to contain it before the turn is sent. **A test whose
subject is a model has to make sure the work it is asking for is work.**

## What is deferred

**The billing decision above is the only one on this list that blocks a real
user**, and it is first for that reason.

**No gate runs on a thread turn.** The verification gates, the motion gates and
the scene baseline belong to the generation pipeline. A brief's first run is a
thread turn, so a workspace built from a brief has never had its types checked or
its build run by this platform. Reconciling that is the `/generate/*` rewrap.

**`/generate/*` was not rewrapped into a thin thread+run wrapper**, and that is
the "else leave them and note it" branch of T097's task rather than an omission:
`POST /generate/plan/stream` is 1,080 lines of handler carrying the questions
gate, attachment resolution, the balance pre-flight, the safety gate, the credit
deduction and the post-stream summary, none of which a thread turn has. It shares
the driver and therefore got the async prompt for free; what it did not get is
the run-keyed stream, the cost on its run row, or this milestone's charge seam.

**Nothing sweeps for an unbilled run.** The charge is hooked on the route's
fire-and-forget promise, so an API that dies between `runs.finish` and the
deduction leaves a succeeded run unbilled. The idempotency key makes a sweeper
safe to write; there is no sweeper.

**The compute meter charges the workspace OWNER and ignores team membership**, a
run charges the ACTOR, and only the second was argued for. Nothing bills for
storage or for a stopped container's volume.

**The compatibility views are not dropped.** `projects` and `project_messages`
are views and the hub still reads them; dropping them is migration 0008 and needs
every writer on `runs` first. The hub's four statements were meant to be
rewritten in T096 so this could happen later without redoing the work; that is
the one piece of debt the milestone knowingly left.

**The permission CARD has never drawn a live ask.** Four turns were aimed at one
and none produced a single permission frame; with the restored default rules an
in-`/app` edit does not ask, which is correct and leaves the card exercised only
against a scripted stream. **No real `file_patch` has been rejected**, and
**redo has never run outside a fake** — its button appears only after an undo
that moved something, and until T108 no undo moved anything.

**`e2e/agent.spec.ts` still installs its `fetch` shim, and it should NOT be
deleted yet.** What it covers — scripted permission cards, question cards, a
three-file review with a reject — are paths a live run produces only when it
happens to. Moving each onto a real turn is four tasks, one at a time.

**The measurement T112's own prompt asked for was not taken.** It wanted brief →
first file write, brief → preview, refinement latency and the gate catch rate
**over ten runs**. Ten runs of the exit spec is roughly $1.30 and two hours on a
laptop that is also the build host, and the gate catch rate is unanswerable
anyway for the reason above: a thread turn runs no gates. The numbers in the
table are single measured runs and they say so.

**Private repositories, monorepo imports, and a mobile lane.** An import always
claims the `web` lane and `/app` root; a repository whose app is in
`packages/web` is analysed correctly and does not boot, which is reported as a
gap and is not the same as being handled. `database: 'provisioned'` has still
never been seen, because `NEON_API_KEY` is not configured here.

**The sandbox image has not been rebuilt since `7d0ef34`,** so the
`web-experience` template still introduces itself as `web-blank`.

**The end-to-end agent suite has never run anywhere but this laptop**, which is
M4's last deferred item unchanged: this repository has no remote.

## Consequences

**The agent is a participant now, and the claim is driven rather than asserted.**
A person registers, signs in, types a paragraph, waits three minutes, watches a
model build an application into a panel that survives a reload, sees it running
in an iframe, edits one of its files by hand, asks for a change in the same
conversation, and watches the change arrive without losing their own line.
Nothing in that sentence is stubbed, and the whole of it is ten minutes and
thirteen cents.

**The platform can say what a turn cost, and cannot yet charge for it.** That is
the honest one-line summary of M5's billing work, and both halves are real: the
measurement is exact to the sixth decimal and reconciles across three places,
and the account a stranger creates has no wallet to debit. The next person to
touch this should make the product decision first and the code change second —
the code change is small in all three directions.

**Asynchrony is now the house style, and it is structural rather than
remembered.** A create answers 202, a turn answers 202, the stream has no path
back to the driver, and a cursor cannot be inherited across turns because it is
keyed by run. Each of those started as a bug somebody measured — five workspaces
nobody was told about, a run tied to a TCP connection, a client that hung because
its cursor was from the previous turn — and each is now a shape in which the bug
cannot be expressed.

**Carried into M6:** the billing decision; the `/generate/*` rewrap and with it
`runs.cost_usd` and gates on a thread turn; a sweeper for unbilled runs;
migration 0008 and the hub's own SQL; a live Figma import and a real GitHub push
the day this deployment has credentials for either; the announce-only turn; the
four scripted paths in `agent.spec.ts` moved onto real turns; the sandbox image
rebuild; and running the end-to-end suites somewhere that is not this laptop.

## Implementation

| what | where |
|---|---|
| A turn: accepted, driven in the background, streamed to whoever asks | `apps/api/src/services/workspace/routes/thread.routes.ts`, `apps/api/src/services/run/{thread-turn,turn,thread-policy,thread-attachments}.ts` |
| The agent driver, and the event stream it reads | `apps/api/src/services/controller/session.ts`, `stream-map.ts`, `event-map.ts` |
| Who answers an ask, and the fuse behind it | `apps/api/src/services/controller/{permission-responder,question-responder}.ts` |
| Patches built host-side from the tool call | `apps/api/src/services/controller/file-patch.ts` |
| Threads, runs and their repositories | `migrations/0007_workspaces_threads_runs.sql` … `0011_workspace_import_analysis.sql`, `apps/api/src/services/workspace/run.repository.ts`, `docs/specs/workspaces-threads-runs.md` |
| The stream contract, and the client that obeys it | `packages/contract/src/events/stream.ts`, `docs/specs/stream-contract.md`, `apps/web/src/lib/stream-client.ts`, `apps/web/src/lib/agent-api.ts` |
| The panel: attach, adopt a run that started later, revert one file | `apps/web/src/stores/agent.ts`, `apps/web/src/components/agent/` |
| Templates, briefs and repository import | `apps/api/src/services/workspace/`, `apps/api/src/services/run/prepare.ts`, `apps/api/src/services/github/` |
| Source control and the push that refuses to hold a credential | `apps/hub/internal/vcs/`, `apps/api/src/services/scm/pre-push-scan.ts`, `apps/api/src/services/github/installation-token.ts` |
| Design import, staged and never auto-run | `apps/api/src/services/figma/` |
| The billing this milestone measured and could not complete | `apps/api/src/services/billing/run-charge.service.ts`, `wallet.service.ts`, `jobs/compute-meter.job.ts`, `apps/api/src/config/env/billing.ts` |
| The exit run itself | `apps/web/e2e/agent-e2e.spec.ts` + `agent-e2e.config.ts` (`pnpm --filter @vessel/web test:e2e:agent`) |

**Note (2027-01-01):** the "this repository has no remote" statements above are dated. The repository now has a remote (`origin`, github.com/Adiiiicodes/Vessel); whether the CI jobs have run there is not recorded in this ADR.
