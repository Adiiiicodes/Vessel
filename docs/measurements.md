# Measurements

Every number this project produced, with the method that produced it, the sample
size, and where it was first written down. Nothing here was re-run for this
document; it is a collection, not a new measurement pass. Where two tasks
measured the same thing and disagreed, both rows are present and the
disagreement is stated rather than averaged away.

> **Read this first (2026-12-28).** The in-container agent was opencode 1.18.2
> when every number here was taken. It has since been replaced by
> `packages/astra` on a rebuilt Node 24 image
> ([plan](plans/2026-12-28-harness-swap.md)). Nothing below was re-measured, so
> every row that passes through the agent or the workspace image — §1 image
> builds and sizes, §3, the terminal and file rows in §4, §6.4 — is a
> measurement of the previous harness.

## How to read this

- **Method** says what was actually timed. A number whose method is a wall clock
  around a whole flow is not comparable to one taken from a server counter, and
  the column exists so that is never in doubt.
- **n** is the number of samples behind the number. `n=1` means it happened
  once. It is marked **one-shot** where the value is a single observation of a
  thing that takes minutes and was never repeated.
- **estimate** marks a number that was derived, summed or extrapolated rather
  than timed. There are few of them and they are all in the billing and totals
  sections.
- **Every timing in this document was taken on one laptop** — 8 cores, 15.8 GB
  RAM, 12 GB swap, a 233 GB disk that spent most of the project above 90% full —
  which was also somebody's daily machine and was in use during the load test.
  T116 quantified that caveat: baseline `load1` with nothing of the project's
  running ranged 1.8–5.7 and ~8 GB of the 15.8 GB was foreign resident memory
  before the stack was counted. **Every latency here is therefore pessimistic
  and every ceiling is a floor.**
- Sources are the task records (cited by task id) and the milestone ADRs in
  `docs/adr/`.

---

## 1. Cold start and builds

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| Cold bring-up, clean clone → 5 services healthy | **28 s** | `docker compose up` on a fresh `git clone` with no cached state, timed to all healthchecks green | 1 (one-shot) | ADR-0000 §Exit criteria |
| Baseline migration | **31 tables** | `0001_baseline.sql` applied to an empty database, table count read back | 1 | ADR-0000 §Exit criteria |
| `pnpm install`, fresh resolve | **16 s** — 680 packages, 565 added, 116 downloaded, 449 reused from a warm store | wall clock around `pnpm install` | 1 | T007 |
| `pnpm install`, from the pinned lockfile | **3.1 s** | wall clock around the reinstall once the existing lock was adopted | 1 | T008 |
| API typecheck | **11 s**, clean | `pnpm --filter @vessel/api typecheck` | 1 | T008 |
| Lockfile drift caused by a fresh resolve | **322 packages** | version diff of the generated lock against the pinned lock | n/a — static diff | T008 |
| API source | **610 TypeScript files, 111,969 non-test LOC**; 110 test files; 10 files into `packages/shared` | `find` + LOC count over `apps/api` | n/a — static count | T004 |
| Sandbox assets | **32 MB** — agent 28 MB, templates 3.1 MB, skills 748 KB, base 84 KB | `du -sh` per directory | n/a — static | T005 |
| Agent runtime pin | **opencode 1.18.2 (MIT)**, 6 templates, 27 skills — replaced 2026-12-28 by `packages/astra` | version read from the vendored manifest; `ls` | n/a — static | T005 |
| IDE frontend | **114 files** | `find` over `apps/web` | n/a — static | T078 |
| `apps/web` cold `next build` | compile **32.9 / 39.6 / 39.6 s**, wall **49.5 / 58.4 / 58.4 s** (Next 16.1.6, Turbopack, 7 workers) | three cold builds, `.next` removed between them | n=3 | T078 |
| `apps/web` build output | **31 MB** `.next`, **7.0 MB** `.next/static` | `du` | n/a — static | T078 |
| `vessel-api:dev` image | **928 MB** (336 MB of it `ffprobe-static`) | `docker images` | n/a — static | ADR-0000, T059 |
| `vessel-auth:dev` image | **32.4 MB**; the Go binary inside is 13.6 MB | `docker images`; `ls` inside the image | n/a — static | ADR-0004, T058 |
| `vessel-hub:dev` image | **71.6 MB**, 30 MB of which is the docker CLI it shells out to | `docker images` | n/a — static | T076 |
| Sandbox base image | **1.77 GB** — `docker image inspect .Size`. `docker images` reports **8.14 GB**, which is the manifest-list total including attestations, not the image | `docker image inspect` | n/a — static | T044 |
| Sandbox image rebuild, no source change | **2 s**, fully cached | `docker build` wall clock | 1 | T044 |
| Backup image, added to the host | **+30 MB** over `postgres:16-alpine` | `docker images` after build | n/a — static | T113 |
| TypeScript auth deleted at M2 | **3,083 LOC** — 16 source files, 5 test files; commit net diff 36 files, +645 / −3,228 | `git diff --stat` and a per-file LOC count | n/a — static | ADR-0004, T059 |

---

## 2. Workspace lifecycle

### 2.1 The volume decision (ADR-0002)

Five runs each, `vessel-api:dev` used as a size stand-in for a populated image
path. The first run of this benchmark was **wrong and internally consistent** —
every `docker create` in it had failed with stderr suppressed, producing
plausible numbers that would have supported a confident wrong conclusion. The
rewrite fails loudly on a create error before timing anything. Only the rewrite's
numbers are below.

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| A — create + start, no volume | **330 ms** | `docker create` + `docker start`, wall | 5 | ADR-0002 §Measurements, T038 |
| B — create + start, volume at `/app` where the image has 448 MB | **17,710 ms** | same | 5 | ADR-0002, T038 |
| C — recreate-on-claim, same populated path | **11,938 ms** | same | 5 | ADR-0002, T038 |
| D — start only, container pre-created | **362 ms** | `docker start`, wall | 5 | ADR-0002, T038 |
| E — start only, volume already bound | **231 ms** | same | 5 | ADR-0002, T038 |
| F — create + start, volume at an EMPTY image path | **224 ms** | same as A | 5 | ADR-0002, T038 |
| G — recreate-on-claim, empty-path volume | **1,041 ms** | `docker rm -f` + create + start | 5 | ADR-0002, T038 |
| H — create + start, volume already populated | **225 ms** | same as A | 5 | ADR-0002, T038 |
| Seeding cost of an empty named volume from an image path | **~40 ms per MB** on this hardware | derived from B vs F (**estimate**) | n/a | ADR-0002, T038 |

The 17.7 s is not the cost of binding a volume — it is Docker seeding an empty
named volume from whatever the image has at that path. `/app` must be empty in
the sandbox image, and a regression there is silent: it shows up only as claims
getting slower.

### 2.2 Create, stop, wake — and the platform-vs-compile split

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| CREATE, M1 exit review | **104,713 ms** (boot 103,804 of it) | full flow on a genuinely clean stack — `down -v`, migrations reapplied, all `vsl-ws-*` volumes removed, warm pool empty | 1 (one-shot) | T048, ADR-0003 |
| STOP, M1 exit review | **298 ms** — container Exited and RETAINED | API call to container state change | 1 | T048, ADR-0003 |
| WAKE, M1 exit review | **96,660 ms** | resume call to a serving dev server | 1 | T048, ADR-0003 |
| Platform-only work on a wake | **931 ms** | sum of the resume path's own phase timings, excluding `devserver_ready` | 1 | T048, ADR-0003 |
| `next dev` alone, warm 40 MB `.next` | **55,900 ms** to first 200 | `docker exec` + poll for a 200 on the container's bridge IP | 1 | T044/T046, ADR-0003 |
| Claim from an empty warm pool (cold-start fallback) | **264 ms** | phase timing inside the create | 1 | T048 |
| CREATE, after the two M1 decisions | **129,980 ms** — claim 654 · stage 897 · boot 128,406 | same flow, re-measured | 1 (one-shot) | T048b |
| STOP, after | **349 ms** | as above | 1 | T048b |
| WAKE, after | **2,785 ms** — restart_container 2 · provision_container 2 · verify_workspace 361 · deps_reconcile 158 · provision_app_db 97 · boot_preview 1,536 | per-phase timings inside the resume path; `devserver_ready 125,660` is logged AFTER `resume_complete` | 1 (one-shot) | T048b |
| Page visible after a wake | **132,389 ms**, behind the proxy's self-refreshing interstitial | browser navigation to painted page | 1 | T048 |
| `npm install` in a workspace | **4,088 ms** (de-farm ~3 s + npm ~1 s), first time only | wall clock inside the container | 1 | T048b |
| De-farm cost | **4.3 s, +497 MB** per workspace that installs anything | timed and `du`-measured replacement of the symlink farm with a real tree | 1 | T048, ADR-0003 |
| Idle sandbox container | **527.7 MiB** | `docker stats` | 1 | T043, cited in T116 |
| Platform work in a create | **0.7–3.0 s** (claim + stage) on an uncontended pool | phase timings across six template creates | 6 | T105, ADR-0007 |

**Wake went 96,660 ms → 2,785 ms and nothing got faster.** The compile still
takes ~126 s; it moved off the critical path behind an interstitial. A create
still blocks on it deliberately, because a generation's whole result is a working
preview. Do not go hunting for the remaining two minutes in this codebase — it is
`next dev`'s first compile, and a future measurement showing create or wake
improving by under a second has improved nothing a user will notice.

### 2.3 Provision, per template and over time

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| `web-blank` | **142.8 s** (claim 1.1 / stage 0.7 / boot 140.9) | `POST /workspaces` → status `ready` and container `running`, per-phase timings from the API's own log | 1 each | T105, ADR-0007 |
| `web-dashboard` | **199.0 s** (0.9 / 0.9 / 196.6) | as above | 1 | T105 |
| `mobile-expo` | **226.0 s** (0.9 / 0.9 / 224.1) | as above | 1 | T105 |
| `mobile-backend` | **190.8 s** (111.4 / 1.9 / 70.7) — 111 s of it is CONTENTION for a container from an empty warm pool | as above | 1 | T105 |
| `web-crud-db` | **306.5 s** (50.5 / 3.0 / 251.8) | as above | 1 | T105 |
| `web-experience` | **735.7 s** (165.1 / 2.3 / 566.6) — 165 s of it is contention | as above | 1 | T105 |
| Preview served, per template | all six **200** with a minted token, **401** without. web 36.3 / 44.1 / 18.8 / 71.9 KB `text/html`; `mobile-expo` 26.2 KB Expo web `text/html`; `mobile-backend` 38 B `application/json` | `curl` through the preview proxy, with and without the token | 1 each | T105 |
| Provision, M1/M3 runs | 135.9 · 161.2 · 227.2 · 233.0 s | wall clock per provision | 4 | T081, ADR-0003/0005 |
| Provision, M4 runs | 176.8 · 192.0 · 192.1 · 194.9 · 201.3 · 216.4 s | wall clock per provision in the e2e suite | 6 | T094, ADR-0006 |
| Provision, M5 | **209.3 s** (T111 exit run), **202 s** (T112 review) | wall clock | 2 | ADR-0007 |
| Provision, M6 load test | **254–400 s**; `devserver_ready` is ~all of it | wall clock over 8 creates after the timeout fix | 8 | T116 |
| `POST /workspaces` → 202 | **46 ms** (T108) · **74 ms** (T112) · **179 ms** (T111, from a browser) · **11–148 ms** (T116) | time to the 202 response only; provisioning continues in the background | 1 / 1 / 1 / 8 | ADR-0007, T116 |
| The same call before T108 | **142.8 s and a 201** — the create made the caller wait for the whole provision | as above | 1 | ADR-0007 |
| Workspace container under socket load | **~944 MiB**; 0.5 CPU (`CONTAINER_CPU_QUOTA=50000`), 4 GiB cgroup ceiling | `docker stats` at a measured load step | 1 per step | T116 |
| Transient cost of ONE create | **~1.5 GB** on top of what the workspace settles at; host available went 7797→6261, 5488→~4400, 7683→6395 MB | `free -m` before and after three creates | 3 | T116 |

---

## 3. The agent

### 3.1 Boot, runs and turns

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| Agent boot → `GET /config` 200 | **6,600 ms** (6,594 / 6,627 / 6,616) | `docker run` to first 200, probed from `vessel-api-1` on both networks, abort at 3 s and retry every 1 s | 3 | T044 |
| The same boot, measured wrongly first | **303,722 / 303,671 / 303,742 ms** — three values within 71 ms of each other, which is a fixed timeout, not a slow boot. A second connection to the same process answered in **527 ms** while the first was still held | one request held open with a 400 s timeout | 3 | T044 |
| Warm-pool path to a ready agent | **23.1 s** — the 6.6 s boot plus container create and per-iteration `getContainerEndpoints` | pool timing | 1 | T044 |
| First real generation, end to end | **2,625,773 ms — 43 m 46 s**; 976 SSE frame ids; 29 `llm_call_events` rows; **$0.886643** (the run's own final frame said $0.884894 over 26 calls / 2,015,267 tokens) | `POST /generate/plan/stream` through the edge, wall clock to `event: done`; cost summed from the ledger | 1 (one-shot) | logs §First real generation |
| — its `devserver_ready` | **171,780 ms**, 155.8 s of it `next dev`'s first compile | phase timing | 1 | logs §First real generation |
| A brief's first run | **161.7 s**, **$0.099368**, 146 frames, 2 files written; 22,336 in · 4,474 out · 1,090 reasoning · **194,969 cache reads (88%)** | the M5 exit run, wall clock and ledger | 1 (one-shot) | T111, ADR-0007 |
| A follow-up turn on the same thread | **25.4 s**, **$0.033816**, 31 frames, 1 file, 90% cache reads, same opencode session | as above | 1 (one-shot) | T111, ADR-0007 |
| A chat turn on a fresh `web-blank` | **33 s**, **$0.023588**, 3 LLM calls, 48,057 cache reads | M5 exit review, wall clock and ledger | 1 (one-shot) | T112, ADR-0007 |
| The M5 exit run, whole suite | **10.3 minutes** wall, **6/6 green**, `retries: 0`, including a 209 s provision and two live model turns | `pnpm test:e2e:agent` against the live stack | 1 | T111, ADR-0007 |

### 3.2 Interaction latencies

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| Cancel → `done` on an open stream | **40 ms** | cancel request to the `done` frame on the SSE stream | 1 | T097, ADR-0007 |
| Permission reply → `permission_resolved` | **90 ms** (`once`), **560 ms** (`reject`) | reply POST to the resolved frame on the socket | 1 each | T104, ADR-0007 |
| Permission fuse | 600 s for a user, 60 s for the automatic responder | configuration, not a measurement | n/a | T104, ADR-0007 |
| Question answered → `question_resolved` | **620 ms** | answer POST to the resolved frame | 1 | T104, ADR-0007 |
| Turn start → first `question_asked` | **142.4 s** — the model asks when it has read enough to have a question | wall clock inside one live turn | 1 (one-shot) | T104, ADR-0007 |
| Undo across a stop and a resume | **2.22 s** to undo; the file still undone after `stop` → `resume`; redo puts it back | wall clock on the undo call, then a full stop/resume cycle and a `docker exec cat` | 1 (one-shot) | T108, ADR-0007 |
| Import analysis, before | **70 container executions, 18,557 ms** for a 34-file repository | instrumented run of the old reader | 1 | T108, ADR-0007 |
| Import analysis, after | **1 execution, 104 ms** — **178×**, both analyses agreeing on every field including the ranked `missing` list | same repository, same assertions | 1 | T108, ADR-0007 |
| Vision pre-pass | 1 call, 1,452 tokens, **$0.000537** (`google/gemini-2.5-flash`), metered under its own `vision_prepass` stage | one live turn with an image attachment; ledger read back | 1 (one-shot) | T107 |
| — and the gap it exposes | run ledger **$0.097760** vs `runs.cost_usd` **0.097225** — the difference is exactly the pre-pass (0.097223, plus rate-table rounding across twelve calls) | ledger sum vs the run row | 1 | T107 |

### 3.3 The gates — demonstrated detections, not a rate

**There is no measured gate catch rate and this document will not invent one.**
T112 recorded the question as unanswerable for a thread turn: no gate runs on a
thread turn at all (ADR-0007 §What is deferred). What exists is three deliberate
breakages that the gates caught, each n=1, each against a real container.

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| Gate catch rate | **not measured — no rate exists** | — | — | ADR-0007, §7 below |
| `web-blank` at `/app`, healthy | `clean: true`, stagesRun `[typecheck, build, route]`, durations **48,304 / 298,989 / 6,005 ms** | real gates driven through `docker exec -u vessel` against a live `POST /dev/workspaces` container | 1 | T101 |
| Vite + TS project, healthy | `clean: true`, typecheck **45,887 ms**, build **30,695 ms** | as above, after `npm install` (11 packages, 56 s) in the same container | 1 | T101 |
| **Detection — a deliberate type error** (`const total: number = 'forty-two';`) | `clean: false`, one finding, `src/main.ts(1,7): error TS2322`, typecheck **42,500 ms**, build never ran | the same project with one line changed | 1 | T101 |
| Detection — a missing `typecheck` script | `status: "skipped"` with `skippedReason: "no typecheck script"`, `typecheck` absent from `stagesRun`. Before the change the same workspace reported `clean: true, findings: []` — indistinguishable from a project whose types were checked | the same project with the script deleted | 1 | T101 |
| Render probe, healthy page | canvas variance **502.18**, `uniform: false` → `clean: true, verified: true`, 12 requests all 200 | `page-probe.mjs` + Chromium in the sandbox image, against the real generated page | 1 | T106 |
| **Detection — a blanked 3D canvas** | canvas variance **0**, `uniform: true` → `clean: false`, one finding: *"renders as a single flat colour — likely a blank/black void"*. Every other signal — 12 requests 200, no console errors, `hasVisibleText: true`, `contextCreated: true` — still said the build was fine | the same page with `<AuroraWavesContents/>` removed inside the container | 1 | T106 |
| Probe wall time | **275,576 ms** for a one-step probe of the real page (`HARD_TIMEOUT_MS` had been 45 s) | wall clock | 1 | T106 |
| Probe blind spot — void with hero copy over it | variance **497.86**, `uniform: false` — **NOT reported.** The probe samples luminance variance over the canvas's bounding rect, and the headline sits inside it | same page, copy left in place | 1 | T106 |
| Probe blind spot — transparent canvas, copy removed | variance **629.9** — still not reported | same page | 1 | T106 |
| **Detection — a planted credential on push** | **409 SECRET_DETECTED**, naming both files and both lines (`private_key` at `zz-t109-leak.ts:5`, `env_assignment` at `zz-t109.env:3`, the value redacted). Removing them answered **503 GITHUB_NOT_CONFIGURED** again | a deliberate fake key and a dotenv line `git add -f`'d past the template's own `.gitignore`, then pushed | 1 | T109 |

---

## 4. Realtime

Medians of the stated n against the live stack, through the edge, on the laptop
that runs it.

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| Socket connect → `workspace:joined` | **10.9 ms median** (min 8.5 / max 24.6); the 101 upgrade alone is **5.7 ms** | `new WebSocket` to the `workspace:joined` frame — TCP + TLS + upgrade + join round trip | 15 | T082, ADR-0005 |
| Page load → first tree render | **1,472 ms median** (1,216 / 2,680) | `page.goto` to the first `[role="treeitem"]`, a fresh page each sample so none measures a warm bundle | 12 | T082, ADR-0005 |
| Keystroke → remote CARET painted | **37.5 ms median** (23 / 124) | one keystroke in browser A to the frame in which browser B paints the change; two real Chromiums through Caddy and the hub's coalescer | 12 | T082, ADR-0005 |
| Keystroke → remote TEXT, at M3 | **did not exist** — the hub answered `file:change` with `not_implemented` | — | — | T082, ADR-0005 |
| Keystroke → remote TEXT, on the WIRE | **2 ms median** (min 1 / max 5) | one Node client's `send` to another Node client's `message`, through the edge. **This is a wire number and must not be read as a user-visible one** — no browser, no React, no paint | 20 | T081b |
| Keystroke → remote TEXT PAINTED | **78 ms** on the exit run; **106.5 ms median** over six runs (78 / 122) | one keydown in one Chromium to the frame the other Chromium paints it in, through Caddy and the hub's document store. The marker is typed in two parts and the clock starts on the last character | 6 | T094, ADR-0006 |
| Save → remote TEXT painted | **751 ms median** (626 / 2,209) | Ctrl+S in A → a `docker exec` write into the container → the broadcast → B's re-read → B's paint | 12 | T082, ADR-0005 |
| Terminal keystroke round trip | **26.5 ms median** (21 / 38) | a character into xterm, out through the hub to node-pty in the container, back as the shell's echo, read off the emulator's own buffer | 12 | T082, ADR-0005 |
| The same round trip at the hub | **15 ms** | measured at the hub rather than in the browser | — | T072, cited in ADR-0005 |
| Project-wide search, `docker exec rg` | **86.5 ms median** (77 / 1,152) | the path a person's search actually takes | ≥10 | T091, ADR-0006 |
| Project-wide search, in-container agent | **36.5 ms** | the alternative path | ≥10 | T091, ADR-0006 |
| Project-wide search, under `npm install` | **1,628 ms** | the same `docker exec` path against a busy container | — | T091, ADR-0006 |
| Editor mount time | **166.6 → 154.6 ms median** (−7.2%) | five FRESH page loads before and after; the structural half — 53 theme files out of the bundle and out of every remount — is not in this number | 5 each | T092, ADR-0006 |
| Theme modules fetched | **0 of 53** at editor mount, **1** after choosing one | network panel count | 1 | T092, ADR-0006 |
| Re-renders per 200 terminal frames | **200 → 0** for the editor panel, and **200 → 0** for the terminal panel once xterm bypassed React | instrumented render counter over 200 frames of terminal output | 1 each | T083 / T087, ADR-0006 |
| Command registry | **18 commands, 11 chords, no chord owned by two of them** | read off the live palette, not the source | 1 | T094, ADR-0006 |

### Throttle and coalescer behaviour

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| Hub coalescer window | **50 ms, per SENDER** | design constant, `internal/collab` | n/a | T071, T116 |
| What that does under load | **nothing** — a sender emitting a cursor every 200–500 ms is already below the window, so no frame was ever coalesced in the load test. The coalescer protects against a dragged mouse, not against a hundred people in one file | observed across 11 load steps | 11 | T116 |
| Where the throttle shows through | cursor **p95 ≈ 41 ms in every quiet step** — that is the 50 ms window, not queueing | client-to-client cursor RTT | 11 steps | T116 |
| `file:change` debounce | **750 ms** — a keystroke reached the peer's buffer in 2 ms but no `file:write` followed for 1,687 ms | one live two-client session | 1 | T081b |
| Slow-consumer send buffer | **256 frames** (`HUB_SEND_BUFFER`) = **0.9 s of slack** at ~285 frames/second per connection in a 75–100 peer room | derived from the measured inbound rate (**estimate**) | n/a | T116 |

---

## 5. Billing

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| The credits formula | `credits = ceil((c + floor(c × 0.30)) / 4)` where `c` is the run's measured provider cost in cents, from `SUM(llm_call_events.cost_usd)` — **never** from `runs.cost_usd` | `credit-calculator.util.ts`; verified against live charges below | n/a | T110, ADR-0007 |
| Charge 1 — a chat turn | $0.009086 → 1c → `1 + 0 = 1` → `⌈1/4⌉` = **1 credit** | live turn on workspace `fcd2af34`, `runs` and `ledger_transactions` read back and reconciled by hand | 1 | T110, ADR-0007 |
| Charge 2 — a build turn | $0.060530 → 6c → `6 + 1 = 7` → `⌈7/4⌉` = **2 credits** | as above | 1 | T110, ADR-0007 |
| Charge 3 — a larger build turn | $0.170416 → 17c → `17 + 5 = 22` → `⌈22/4⌉` = **6 credits** | as above | 1 | T110, ADR-0007 |
| The floor case | $0.018094 → 2c → **1 credit** — two different costs round to the same credit, because a credit is 4 cents of marked-up cost and the smallest charge is 1 | as above | 1 | T110 |
| Calibration anchor | the first real generation, $0.886643 → 89c → **29 credits** measured, against **2** on the flat basis — a **~15× gap**, which is why the basis is now a named choice (`BILLING_PRICE_BASIS=measured`) rather than a boolean called `CREDITS_METERED` | formula applied to the ledger figure; pinned by a test | 1 | T110, ADR-0007 |
| Compute meter | **1 credit per running container per 15-minute interval**, keyed `compute:{workspaceId}:{intervalStart}` with a UNIQUE index under it (migration 0009) | design + live | n/a | T110, ADR-0007 |
| — proved by the tick that charged nothing | four consecutive ticks with the interval set to 2 minutes; the third fell inside the same interval as the second and logged `charged 0 replayed 1` | live, with `COMPUTE_METER_INTERVAL_MINUTES=2` | 4 ticks | T110, ADR-0007 |
| **Cost accuracy — panel vs ledger** | the card's `data-usd="0.007544"` = `SUM(llm_call_events.cost_usd)` **0.007544** = `runs.cost_usd` **0.007544**. Equal **to the sixth decimal place** | one live turn; the card's own attribute compared against two database reads | 1 (one-shot; one `llm_call_events` row, so this turn cannot distinguish "read the ledger" from "read the stream and got lucky" — `data-source="ledger"` is the panel saying which route it used) | T103 |
| Cost accuracy — against a fake that disagrees | ledger `0.041234` while the stream narrates `0.0041` then `0.0123`; the card is asserted to show **$0.0412**, carry `data-usd="0.041234"` unrounded, and contain neither of the stream's numbers | browser assertion in `e2e/agent.spec.ts` | 1 | T103 |
| Why it mattered | a real run streamed a step at **`cost: 0.0079`** while its run total was **`llmUsd: 1.0422` over 61 calls** — a panel showing the last frame is two orders of magnitude out | observed on one live run | 1 | T103 |
| **Caveat — `runs.cost_usd` on the legacy path** | a refine that cost **$0.031351** has `cost_usd = 0.000000` in `runs`, because `ProjectsRepository.updateOnTermination` (the `/generate/*` and refine paths) takes no cost argument. The biller never reads that column; anything else that does gets a zero | ledger vs run row on one real refine | 1 | T110, T103, ADR-0007 defect 15 |
| Caveat — `runs.cost_usd` excludes the vision pre-pass | 0.097225 in the row vs 0.097760 in the ledger | see §3.2 | 1 | T107 |
| **The open self-serve gap** | a publicly registered user has **no `wallets` row**, and the `plans` table is empty so no plan code resolves. Every run a real account starts is refused for credit and executed anyway | T111's exit run: **creditsCharged 0 over 0 charge events** against **$0.133184** of provider cost, `NOT_ENOUGH_CREDITS`; T112 the same | 2 runs | ADR-0007 §The self-serve billing gap |
| M5 model spend | **~$3.31** (**estimate** — a FLOOR, summed from per-task figures in the task records; three tasks report a total and the rest report per-run costs) | summation | n/a | T112, ADR-0007 |

### The ledger, totalled at project close

Read-only queries against the live deployment on 2026-09-02.

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| Total LLM spend recorded | **$3.381384** over **273 calls**, `2026-08-27 20:43:33Z` → `2026-08-29 11:30:09Z` | `SELECT count(*), sum(cost_usd), min(created_at), max(created_at) FROM llm_call_events` | full table | T118 (this document) |
| Runs on record | **35** | `SELECT count(*) FROM runs` | full table | T118 |
| Credits charged | **111** over **19 debit rows** — `generation_charge` 101 over 9 rows, `compute_charge` 10 over 10 rows | `SELECT transaction_type, direction, count(*), sum(amount_credits) FROM ledger_transactions GROUP BY 1,2` | full table | T118 |
| Usage events | `full_web_app` 3 rows / 87 credits · `thread_turn` 6 / 14 · `compute_minutes` 10 / 10 | `SELECT action_type, count(*), sum(credits_charged) FROM usage_events GROUP BY 1` | full table | T118 |

The ledger's $3.381384 is what **this deployment's database** holds. It is close
to, but not the same as, ADR-0007's ~$3.31 estimate for M5: the ADR summed the
figures reported in log entries and called itself a floor, and the database
window (Aug 27 → Aug 29) covers the same period. Model spend from any task that
did not route through this API — and anything spent before the ledger was
reachable — is in neither number.

---

## 6. Operations

### 6.1 Backup and restore

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| Nightly dump | **466 KiB**, ~1 s, custom format, at `db/2026-09-02/vessel-0320.dump` | `pg_dump` from the `backup` container, uploaded to MinIO and **read back out of the bucket** rather than assumed | 1 | T113 |
| Restore drill | **5.709 s**, dump 478,942 bytes, restored into a scratch database `vessel_restore_drill` | `pg_restore` wall clock, then a row-count comparison of every base table against the live database | 1 (one-shot) | T113 |
| Tables verified equal | **38 base tables**, all `ok` — including `generation_events` 2,897, `sessions` 509, `llm_call_events` 273, `runs` 35, `threads` 87, `team_members` 50, `ledger_transactions` 19 | per-table `count(*)` on both sides | 38 tables | T113 |
| Negative control | the same drill pointed at a deliberately truncated dump was watched to **fail** | as above | 1 | T113 |
| Bucket lifecycle rules | **3**, read back from MinIO rather than assumed | `mc ilm ls` | 3 | T113 |
| Schedule | nightly at **03:30 UTC**, keeping **14 dumps**; observed firing at a slot three minutes in the future rather than inferred from the sleep line | live observation | 1 | T113 |

### 6.2 Leader election and retention

Three API instances on a rebuilt image, with synthetic old rows planted by psql.

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| Container reaper ticks | **3 attempts across 3 instances → 3 runs, never 2** | merged `scheduler_job_ran` / `scheduler_job_skipped_not_leader` lines across all three instances, cross-checked against the `scheduler_jobs` table | 3 ticks | T114 |
| Retention ticks | **6 attempts across api-2 and api-3 → 2 runs** | as above | 6 | T114 |
| Every skip's reason | **`not_due`, never `locked_elsewhere`** — the instances' ticks landed ~500 ms apart, so the advisory lock was free every time and the row claim is the only thing that stopped the duplicate. A lock-only implementation would have let all three through and looked correct doing it | log field on every skip | all skips | T114 |
| Takeover after `docker kill` | leader killed **03:35:23** (SIGKILL, no `onClose`, no unlock); api-3 took the next retention tick at **03:37:05**. No interval missed, nothing reset by hand | live | 1 | T114 |
| Job durations under the lock | reaper 8–11 ms · retention 50–63 ms · projects janitor 22 ms · abandoned checkout 28 ms · compute meter 15 ms | `scheduler_jobs.duration_ms` | 1–4 each | T114 |
| Retention — `generation_events` | **4 deleted, 2 kept.** The kept pair is the point: a 40-day-old row on a run that is still `running` survived, and so did a 1-day-old terminal row. An age-only prune would have taken the first | fixtures planted by psql, matched on their `record` payload, counted before and after one tick | 1 tick | T114 |
| Retention — `sessions` | **2 expired deleted, 1 live kept** | as above | 1 | T114 |
| Retention — `workspace_sessions` | **1 stale (48 h) deleted, 1 fresh (1 h) kept** | as above | 1 | T114 |
| Retention — `file_locks` | **1 deleted (expired 5 h ago), 2 kept** — one inside `EXPIRED_LOCK_GRACE_HOURS`, one still live. Required `docker compose stop hub` first, because the hub had already swept both | as above, with the hub down | 1 | T114 |
| Never pruned | `usage_events` 19 → 19, `ledger_transactions` 19 → 19 | counted across the same tick | 1 | T114 |
| Retention tick duration | **50 ms**, `capped: []` | job log | 1 | T114 |
| Horizons | `EVENTS_RETENTION_DAYS` 14 · sessions: expired, no grace · `WORKSPACE_SESSION_RETENTION_HOURS` 24 · `EXPIRED_LOCK_GRACE_HOURS` 1 | configuration | n/a | T114 |
| New tests | **22** — `leader-lock.test.ts` 12, `retention.job.test.ts` 10 | `vitest` | — | T114 |

### 6.3 Hardening checks (T115)

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| Docker socket — allowed | **5 endpoints 200** through `docker-proxy`: `_ping`, `containers/json`, `volumes`, `networks`, `version` | `docker compose exec api node -e 'fetch(...)'` against the proxy | 5 | T115 |
| Docker socket — forbidden | **9 endpoints 403**, each quoted. INFO and EVENTS are explicitly `0` although the image leaves them on | as above | 9 | T115 |
| The stronger check | the proxy's **whole access log audited** after a full workspace lifecycle (create → preview → stop → resume → preview → delete): **no 403 the platform itself caused** | log audit | 1 full lifecycle | T115 |
| `/metrics` | restricted at the edge; served as a **404** to anyone who can reach it | request through the edge | 1 | T115 |
| Default credentials | **none left**. The old Postgres password was observed being **refused**, and a real `pg_dump` + upload run against the rotated credentials | live rotation, then a live backup | 1 | T115 |
| Redis eviction | policy made explicit — it will never evict, and now says so | config read back | 1 | T115 |
| Regression suite | api **5,286 tests**, `tsc` and `eslint` clean | `vitest run` | 1 | T115 |
| The proxy under load | never above **0.2% CPU / 10 MiB**, never queued | `docker stats` at every load step | 11 steps | T116 |

### 6.4 The load ceiling (T116)

Five ramp runs against the live stack through the edge; **1,000 concurrent WSS
connections opened in total**, 11 measured steps, every latency taken end to end
in a client rather than from a server counter. All p50 / p95 / p99 in
milliseconds. "room" is sockets ÷ workspaces, and it is the variable that
matters, because cursor fan-out is quadratic in it.

**How each number is taken.** connect: `new WebSocket(...)` → `workspace:joined`
on that socket. cursor RTT: a sender stamps `Date.now()` into `position.line`, a
peer receives the relayed `cursor:update` and subtracts (cross-process, same wall
clock, sampled at 5% into an unbiased reservoir). `file:read`: the frame leaves →
`file:content` for that path arrives, one in flight per connection. terminal
echo: `echo <marker>\r` leaves → the first `terminal:output` containing the
marker. notepad: the sender stamps `Date.now()` into the content, a peer receives
the broadcast — deliberately one-way, because the hub excludes the sender.

The driver runs on the same eight cores, so every table carries its own event-loop
lag: **a step with a high p99 AND a high loop lag is a measurement, not a
finding.**

#### Phase A — sockets, over two running workspaces

| step | sockets | ws | ~room | joined | connect | cursor RTT | `file:read` | term echo | notepad | frames/s in | driver lag | evict | mem avail | load1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A/50 | 50 | 2 | 25 | 50/50 | 127 / 164 / 187 | 5 / 47 / 73 | 5 / 6796 / 7943 | 16 / 1927 / 1986 | 8 / 30 / 59 | 5,393 | 243 | 0 | 4715 | 7.29 |
| A/100 | 100 | 2 | 50 | 100/100 | 107 / 144 / 158 | 11 / 111 / 521 | 16 / 9614 / 12529 | 30 / 5821 / 6079 | 17 / 86 / 140 | 21,737 | 738 | 0 | 3968 | **20.09** |
| A/150 | 150 | 2 | 75 | 150/150 | 199 / 496 / 767 | 13 / 189 / 440 | 23 / 4887 / 6073 | 43 / 259 / 398 | 24 / 167 / 407 | 37,040 | 728 | **31** | 4113 | **24.17** |
| A/200 | 200 | 2 | 100 | — | **REFUSED by the rail: load1 20.92 > 20** | | | | | | | | | |

A/200 was refused, so it was measured separately in a run that started fresh —
same two workspaces, same 100 per room. The two are not identical: the fresh
run's host had not just spent three minutes at `load1` 24.

| step | sockets | ws | ~room | joined | connect | cursor RTT | `file:read` | term echo | notepad | frames/s in | driver lag | evict | mem avail | load1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 200s, before the API fix | 200 | 2 | 100 | 200/200 | 189 / 377 / 502 | 12 / 210 / 689 | 17 / 3157 / 5979 | 39 / 140 / 219 | 22 / 153 / 231 | 68,165 | 644 | 30 | 3707 | 14.82 |
| 200s, after the API fix | 200 | 2 | 100 | 200/200 | 126 / 363 / 413 | 9 / 176 / 473 | 10 / 2760 / 4512 | 20 / 129 / 312 | 18 / 95 / 205 | 54,356 | 680 | 55 | 4240 | 19.48 |

#### Phase B — running workspaces, with fifty sockets spread over them

| step | sockets | ws | ~room | joined | connect | cursor RTT | `file:read` | term echo | notepad | frames/s in | driver lag | mem avail | load1 | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| B/2ws | 50 | 2 | 25 | 50/50 | 69 / 84 / 93 | 4 / 41 / 51 | 5 / 6155 / 6345 | 89 / 542 / 576 | 4 / 32 / 64 | 5,511 | 67 | 4868 | 5.73 | `file:read` p99 6.3 s |
| B/4ws | 50 | 4 | 13 | 50/50 | 69 / 76 / 78 | 3 / 41 / 49 | 4 / 2477 / 2659 | 13 / 149 / 201 | 8 / 20 / 26 | 2,651 | 57 | 3242 | 5.65 | **healthy** |
| B/4ws (repeat) | 50 | 4 | 13 | 50/50 | 81 / 110 / 114 | 3 / 41 / 51 | 3 / 2655 / 3143 | 10 / 141 / 145 | 5 / 20 / 32 | 2,617 | 48 | 3287 | 3.38 | **healthy** |
| B/4ws (repeat) | 50 | 4 | 13 | 50/50 | 96 / 131 / 138 | 3 / 40 / 48 | 3 / 3223 / 3974 | 12 / 93 / 157 | 3 / 29 / 36 | 2,653 | 86 | 3083 | 10.52 | **healthy** |
| B/4ws + `file:open` | 50 | 4 | 13 | 50/50 | 70 / 88 / 93 | 3 / 40 / 49 | 3 / **2108** / **2536** | 10 / 121 / 168 | 8 / 22 / 28 | 2,556 | 99 | 2964 | 9.16 | **healthy** |
| B/6ws | — | 6 | — | — | **REFUSED: 2932 MB available, needs the 2500 MB rail + 1800 MB to compile** | | | | | | | | | |

**Adding workspaces made the socket load cheaper, and that is the whole shape of
the result.** 2 → 4 workspaces halved the room and quartered the fan-out. The two
axes pull in opposite directions and the ceiling is where they cross; on this
host they cross at four.

#### `file:read` scales with readers per workspace, not with sockets

| concurrent readers on one workspace | `file:read` p95 |
| --- | --- |
| 13 | 2,477–3,223 ms |
| 25 | 4,647–6,796 ms |
| 50 | 9,614–21,638 ms |

Cause: `HUB_FS_READ_SOURCE` defaults to `auto`, which for CONTENT means
`docker exec`, not the agent — deliberately, because the agent's `/file/content`
ended in `text.value.trim()` and returned `package.json` one byte short (the
previous harness; the current one returns exact bytes and the default has not
been revisited). So every
read is one process spawned inside a container capped at half a core.

#### Per-service at each ceiling

| service | at B/4ws + `file:open` (CPU / mem) | at 200 sockets in two rooms (CPU / mem) |
| --- | --- | --- |
| vessel-hub-1 | 52.1% / 60 MiB | **135.8%** / 49 MiB |
| vessel-edge-1 | 44.8% / 32 MiB | **127.5%** / 47 MiB |
| vessel-api-1 | 0.0% / 70 MiB | 0.0% / 113 MiB |
| vessel-postgres-1 | 0.1% / 57 MiB | 0.0% / 43 MiB |
| vessel-redis-1 | 6.7% / 7 MiB | 5.4% / 7 MiB |
| vessel-docker-proxy-1 | 0.1% / 9 MiB | 0.0% / 10 MiB |
| vessel-minio-1 | 0.0% / 73 MiB | — |
| vessel-web-1 | 0.0% / 23 MiB | — |
| vessel-auth-1 | 0.0% / 12 MiB | — |
| workspace containers | 11.6% / **4,721 MiB** (5, incl. the warm spare) | 8.6% / **2,849 MiB** (3) |

#### The headline numbers

| Metric | Number | Method | n | Recorded |
| --- | --- | --- | --- | --- |
| **Ceiling, workspace axis** | **4 running workspaces + 50 sockets**, memory-bound — not memory at rest, memory during the NEXT create | ramp until a pre-flight rail refused the step | 1 ramp | T116 |
| **Ceiling, socket axis** | **200 concurrent WSS through the edge, all joined, connect p99 413 ms**; slow-consumer eviction (close 4429) starts at **~75 peers per ROOM** | ramp | 1 ramp | T116 |
| Sockets that never joined | **0 of 1,000**, every step, every run | driver counter | 1,000 | T116 |
| Fan-out the hub sustained | **68,165 frames/second** out of two rooms of 100, at **hub 1.36 cores / 49 MiB + edge 1.28 cores / 47 MiB** | driver's inbound frame counter + `docker stats` | 1 step | T116 |
| Platform at idle, 11 containers | **~830 MiB total** — api 112 · minio 118 · web 47 · postgres 36 · edge 13 · auth 8 · docker-proxy 5 · redis 4 · hub 6 | `docker stats` | 1 | T116 |
| Hub access check on every join | `Index Scan using workspaces_pkey` + `Bitmap Index Scan on team_members_user_id_idx`, **0.367 ms, 4 shared buffers hit** — no missing index | `EXPLAIN (ANALYZE)` | 1 | T116 |
| Evictions | 31 at A/150 · 30 at 200 sockets · 55 on the re-run; the hub logged 599 `evicting slow consumer` lines in the last window | hub log | 3 steps | T116 |
| The API rate-limiting its own hub | api429 **0 / 4 / 54 / 104** at 50 / 100 / 150 / 200 sockets → **0** after `/internal/` joined the bypass list, on the identical re-run | log scan, before and after | 2 runs of the same step | T116 |
| `PREVIEW_READY_TIMEOUT_MS` | 180 s was a coin toss and both faces were observed within ten minutes. Inside the container: `✓ Ready in 28.5s`, then **`✓ Compiled / in 153.5s (1348 modules)`** with nothing written to the log for those 153 s; one create failed at 180 s and the next succeeded at `devserver_ready 278,414 ms`. Raised to 300 s | `/app/.dev.log` read inside the container | 2 creates, then 8 clean | T116 |
| What did NOT break | no 5xx anywhere in any step in any run; no panic; no `file:read` error and no read that never came back | log scan per step | 11 steps | T116 |
| Cleanup audit | 11 workspaces created, 11 deleted; 0 `load-%` project rows; 79 `projects` rows (79 at the start); 0 `vsl-ws-*` volumes; 10/10 compose services up | psql + `docker` after the run | 1 | T116 |

---

## 7. Test counts per suite, over time

### apps/api

| When | Files | Tests | Duration | Method | Recorded |
| --- | --- | --- | --- | --- | --- |
| T008, the baseline before any deletion | 304 (296 pass / 8 skipped) | 5,146 (5,047 pass / 99 skipped) | 33 s | `pnpm --filter @vessel/api test -- --run` | T008 |
| M0 exit | — | 4,518 passing | — | same | ADR-0000 |
| T038 | 269 | 4,530 passing | — | same | T038 |
| T044 | — | 4,532 pass / 99 skipped | — | same | T044 |
| T048b | — | 4,536 pass / 99 skipped | — | same | T048b |
| T059, before the auth deletion | 281 (273 / 8) | 4,666 (4,567 / 99) | 97 s | same | ADR-0004 |
| T059, after the auth deletion | 278 (270 / 8) | 4,597 (4,498 / 99) | 127 s | same | ADR-0004 |
| T096, the earliest M5 reading | 291 | 4,908 | — | same | ADR-0007 |
| T112, the M5 exit | 317 (309 / 8) | 5,380 (5,268 / 112 skipped) | — | same | ADR-0007 |
| T114 | 311 | 5,282 (+22 new) | — | same | T114 |
| T115 | — | 5,286 | — | same | T115 |
| T118, static | 320 `*.test.ts` files | not counted — no suite was run for this document | — | `find apps/api/src apps/api/tests -name '*.test.ts' \| wc -l` | T118 |

**The T112 → T114 file count goes 317 → 311 and that is not explained
anywhere.** Both readings are quoted as their tasks recorded them. The static
file count at close is 320, which is above both. Treat the ~5,300 test figure as
sound and the file figure as approximate.

The **8 skipped files / 99–112 skipped tests** are constant across the whole
project: they are the API's environment-gated integration suites — real
Postgres via `TEST_DATABASE_URL`, Squid/iptables egress, gVisor, the staging
smoke test, ffmpeg. **They have never run.** ADR-0003 and T008 both note that
switching them on is the single highest-value testing change available, because
three shipped production defects trace precisely to their absence.

### apps/web

| When | Unit tests | Method | Recorded |
| --- | --- | --- | --- |
| T078 | **0** — the old room-flow Playwright specs were deliberately dropped | — | T078 |
| T081 | 231 tests in 19 files | `vitest run` | T081, ADR-0005 |
| T092 / M4 exit | 279 tests in 23 files | same | T092, ADR-0006 |
| T112 / M5 exit | **447 tests in 31 files**, 0 failures | same | ADR-0007 |
| T118, static | 31 unit test files + 12 e2e spec files | `find` | T118 |

| End-to-end | Assertions | Wall | Recorded |
| --- | --- | --- | --- |
| T081, collaboration | 7 | 3 m 32 s including a 135.9 s provision | T081, ADR-0005 |
| T094, the workbench suite | 45 in 10 spec files | 7.5 m including a 194.9 s provision, `retries: 0`, no `page.route` anywhere | T094, ADR-0006 |
| T111, the agent suite | 6 | 10.3 m including a 209 s provision and two live model turns, `retries: 0` | T111, ADR-0007 |

### apps/auth and apps/hub (Go)

| When | Number | Method | Recorded |
| --- | --- | --- | --- |
| T061, auth | **170 test functions**, 9 packages, `go test ./...` **41.1 s** | `go test ./...` | ADR-0004 |
| T061, auth under `-race` | green, **8 m 55 s** (`httpapi` alone is 531 s of it) | `go test ./... -race` | ADR-0004 |
| T112, hub | `go vet` clean, `gofmt -l` empty, `go test ./... -race` green across every package; `internal/vcs` is 24 tests of it | as above | ADR-0007 |
| T118, static | auth **181** `func Test` declarations; hub **255** `func Test` declarations across 24 `_test.go` files | `grep -rhoE '^func Test[A-Za-z0-9_]+' --include=*_test.go \| wc -l` | T118 |

The static Go counts are declaration counts, not `go test` run counts — table-driven
subtests mean the number of assertions is higher and the number of top-level test
binaries is lower. They are here because no suite was run for this document.

### The contract

| When | Number | Method | Recorded |
| --- | --- | --- | --- |
| T062, what it replaced | 30 client + 33 server event names with no payload types, and 2,152 lines of untyped `socket.emit()` literals across seven socket handler files | source read | T062 |
| T112, the M5 exit | `pnpm check:contract` in sync — **client=44, server=48, stream=22** | the CI sync check | ADR-0007 |

---

## 8. Not measured

Named here so nothing on the list is mistaken for done. Each item is either
something no number exists for, or something whose number was never taken.

**Gate catch rate.** No measured rate exists. T112 recorded the question as
unanswerable for a thread turn — **no gate runs on a thread turn at all**
(ADR-0007 §What is deferred). §3.3 above gives what does exist: three
demonstrated detections of three deliberately introduced faults, each n=1. That
is not a rate and must not be quoted as one.

**Voice and media.** No TURN server is configured and **no real media call has
ever been placed** (ADR-0005). The signalling room, the ICE list and the refusal
path are implemented and unit-tested; the media is not.

**A second hub replica.** `internal/hub` was written with a cross-replica seam
and **the second replica has never been run** (ADR-0005). Everything measured in
§4 and §6.4 is one hub process on one host.

**Pay-as-you-go and the billing schedule.** The monthly PAYG cron, the
subscription-expiry sweep and the attachment janitor were **never observed
live** — their intervals (60 / 60 / 30 min) are longer than T114's proof window.
They take the identical `leaderTick` wrapper as the five that were observed.
Nothing sweeps for an unbilled run (ADR-0007).

**Production cookies.** `Secure` / `SameSite=None` on the refresh cookie is
**unit-tested only** (ADR-0004). No browser has ever received one over a real
third-party context.

**OAuth, Apple sign-in and email.** `GOOGLE_CLIENT_ID` / `GITHUB_CLIENT_ID` are
unset and **no OAuth sign-in has ever happened**; Apple sign-in exists in neither
service; `RESEND_API_KEY` is empty, so **Resend has never been called**
(ADR-0004).

**A real GitHub push.** T109's push path is verified up to the point where it
needs a GitHub App — the **push to a real repository is unverified** and says so
in its own entry. Private repositories, monorepo imports and a mobile import lane
are all untried (ADR-0007).

**Retention against a real backlog.** T114's pruning numbers are all fixtures.
The dev database's 2,897 `generation_events` rows are inside the 14-day horizon
and none of its 509 sessions had expired, so the batch loop and
`retention_batch_cap_reached` are **unit-tested only**.

**Six workspaces.** The ramp refused to start the fifth create at 2,932 MB
available. Whether six would have held at fifty sockets is **unknown**, and the
honest reason is that finding out required risking the machine (T116).

**`file:read` under load, fixed.** The measurement is in §6.4; the fix is not
written. Bounding the hub's concurrent per-workspace exec calls is the obvious
next move and was out of scope (T116).

**Terminal echo at 100 sockets in two rooms** is 5,821 ms at p95 and **no cause
was established**. It recovers to 149 ms at four workspaces, which points at the
same `docker exec` path as `file:read` — pointing is not proving (T116).

**The `file:open` comparison is one step, not a series.** It shows the buffer
path is faster and not fast enough; it does not say where the remaining seconds
are (T116).

**The permission CARD has never drawn a live ask**, and **redo has never run
outside a fake** (ADR-0007). Both mechanisms are exercised; those two surfaces
are not.

**The vision critique was never exercised live.** `runVisionCritique` is a paid
OpenRouter call and was driven only through the probe (T106).

**Repeat runs of the M5 exit criterion.** T112's own prompt asked for brief →
preview over **ten runs**; ten runs is roughly $1.30 and two hours on this
laptop, and it was not taken (ADR-0007).

**Anything outside this laptop.** The end-to-end suites — collaboration, the
workbench, the agent — **have never run anywhere but this machine**. The `web-e2e`
CI job does not run them (ADR-0006, ADR-0007).

**The eight environment-gated API suites** (real Postgres, Squid/iptables egress,
gVisor, staging smoke, ffmpeg) have never run, in any milestone. See §7.

**Deferred, smaller, and unmeasured:** the explorer's own actions are not in the
command registry; the light palette has barely been looked at; search is text
only (`findSymbol` unused); click-to-open still polls; terminals created after a
container resume do not work; hot module reload is **not reliably inside a
minute**; `terminal:cwd` is in the contract and the hub never sends it; the
compatibility views `projects` and `project_messages` are not dropped; the
compute meter charges the workspace owner and ignores team membership;
`/generate/*` was never rewrapped as a thin thread+run wrapper (ADR-0005,
ADR-0006, ADR-0007).

---

## 9. Project totals

| Metric | Number | Method | Recorded |
| --- | --- | --- | --- |
| Tasks in the plan | **118** — T001 through T118 | the task plan | T118 |
| Distinct entries in the execution log | **127** task ids (T000–T116 as of this entry, plus 12 inserted sub-tasks: T003a, T015a, T017a, T048b, T053b, T073a, T075a, T075b, T081b, T081c, T093a, T106b) and **4** unnumbered entries — *First real generation*, two *3D scene* policy entries, and *Billing — the post-generation deduction* | count of distinct task headings in the execution log | T118 |
| Commits | **178** at `abecda8`, the last commit before this documentation set landed. The count is quoted at a named ref deliberately: it moves every time this file is corrected | `git rev-list --count abecda8` | T118 |
| Milestone ADRs | 6 milestone records (ADR-0000, 0003, 0004, 0005, 0006, 0007) plus 2 decision records (ADR-0001, 0002) | `ls docs/adr` | T118 |
| Numbered defects recorded in the ADRs | **64** — M0 6 · M1 8 · M2 7 · M3 11 · M4 13 · M5 19 | `grep -cE '^[0-9]+\. \*\*'` over each ADR's defect section | T118 |
| — of which found by running this system | **60**, conservatively. M0's list of six includes **four** (#1, #2, #3, #5) that were identified by code review before M0 began rather than by running; the other two of its six were found by running (cancel never stopped the agent; the API could not reach the Docker socket). Every defect in M1–M5 was found by running or by implementing, and each ADR says so in its section title | as above, minus those four | T118 |
| Total LLM spend on record | **$3.381384** over 273 calls | `SELECT sum(cost_usd) FROM llm_call_events` | T118 |
| Credits charged | 111 over 19 debit rows | `ledger_transactions` | T118 |
| apps/api tests | ~5,300 (5,380 at the M5 exit; 5,286 at T115) | last recorded suite runs | T112 / T115 |
| apps/web tests | 447 unit in 31 files, plus 45 + 6 e2e assertions | last recorded suite runs | ADR-0007, ADR-0006 |
| apps/hub tests | `go test ./... -race` green across every package; 255 `func Test` declarations in 24 files | ADR-0007 + static count | ADR-0007, T118 |
| apps/auth tests | 170 test functions in 9 packages, 41.1 s (8 m 55 s under `-race`); 181 `func Test` declarations | ADR-0004 + static count | ADR-0004, T118 |

The closing narrative — what Vessel is, what was built, what was measured and
what is left — is in [`closing-summary.md`](closing-summary.md).
