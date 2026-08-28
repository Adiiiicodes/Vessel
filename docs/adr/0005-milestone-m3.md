# ADR-0005 — Milestone M3: two people in one workspace

**Status:** accepted · **Date:** 2026-08-28

## What M3 was for

M1 ended with a substrate: a workspace that could be created, previewed, slept
and woken. M2 lifted authentication into a Go service of its own without anybody
noticing. Neither of them had a **second person** in it, and neither had a user
interface.

M3's job was both: a realtime hub in Go that a browser can hold a socket to, and
an IDE in front of it — so that two people who open the same workspace see each
other, see each other's locks, watch each other's cursors, share a terminal, and
look at the same running application.

The milestone's characteristic risk is not that a piece fails. It is that **both
halves are individually correct and never meet**. T065–T076 proved the hub's
behaviour against Go clients and a `websocat`-shaped world. T078–T089 proved the
frontend's behaviour against a fake hub in the page, because the real one was not
routed at the edge when they were written. Each of those runs establishes that a
component does the right thing WITH a frame; none of them establishes that the
frame arrives.

So M3 does not exit on a test suite. It exits on **T081**: two Chromium browser
contexts, two accounts, one workspace, one container, and no stub anywhere.

## What two browsers actually did

Every line below is one run of `apps/web/e2e/collab.spec.ts` against
`https://app.vessel.localhost`, with the workspace provisioned over public HTTP
by its `globalSetup` and deleted by its teardown.

```
register A, register B                              201, 201  (public route)
POST /dev/workspaces {ownerUserId: B}               200 in 135.9 s
B: POST /teams · POST /teams/:id/members {A} ·
   POST /teams/:id/workspaces/:wsId                 201, 200, 200
A: GET /projects/:wsId                              200        (team branch)

both browsers: /login → form submit → /dashboard → /project/:wsId
  wss://api.vessel.localhost/ws?token=…             101, then workspace:joined

(i)    A and B each see BOTH avatars, labelled with the hub's handles     pass
(ii)   A opens a file → B's tree shows 🔒 <A's handle>, B's row is
       aria-labelled "…, locked by <A>", B's editor opens READ-ONLY with
       a banner naming A, and A's own row carries no badge               pass
(iii)  A types → the text appears in B's editor            EXPECTED FAILURE
(iii-b) A saves → the text appears in B's editor                         pass
(iv)   A's caret is drawn in B's editor and its ::after content
       carries A's handle; A's selection is painted                      pass
(v)    A runs `echo collab-<rand>` in a pty → the bytes are on B's
       xterm buffer, in a tab B's panel grew for a terminal it
       does not own                                                      pass
(vi)   the workspace's own dev server renders inside B's preview
       pane — the iframe's document contains /_next/static               pass

DELETE /dev/workspaces/:wsId                        200
7 passed, 3 m 32 s wall including the provision
```

Hub log for that window: **zero errors, zero panics.** The API logged two
warnings, one per browser, both `GET /teams/undefined → 400` — the dashboard,
which is broken against the real API in a way this milestone did not fix (see
*What is deferred*).

## Exit criteria

| Criterion | Status |
|---|---|
| Two browsers in one workspace see each other | **met** — presence by handle, in both directions, from `workspace:joined.presence` |
| File locks are visible to the other person, by name | **met** — the tree badge, the row's aria-label, and a read-only editor with a banner |
| A remote caret is drawn, with a name on it | **met** — the decoration and its `::after` label, read out of the computed style rather than the stylesheet |
| **Live file updates** | **NOT MET at keystroke granularity.** The hub answers `file:change` with `not_implemented`; a typed character reaches nobody. It IS met at SAVE granularity: `file:write` reaches the container, `file:written` reaches the room, and the observer re-reads |
| A shared terminal running a dev server | **met** — a pty in the container, output fanned to the room, a non-owner refused write access, and the workspace's dev server serving through the preview lane into the other person's IDE |
| A connected voice call | **NOT MET.** Signalling is relayed and was verified end to end with Go clients (T074); **no real media call has ever been placed**, no TURN server is configured, and headless Chromium has no microphone. What is proven is that offers, answers and ICE candidates reach the right peer |
| The IDE is reachable through the edge, signed in | **met** — but only after this milestone's review found that `/auth/*` had no CORS at all, so nobody had ever signed in (below) |

Two of the seven are honest failures. Both are named in the test rather than
absent from it: assertion (iii) is a `test.fail()`, so the suite is green while
the claim is untrue and turns **red** the day somebody implements the event.

## The measurements

Medians of ≥10 against the live stack, on the laptop that runs it.

| | |
|---|---|
| **Socket connect → `workspace:joined`** | **10.9 ms median** (15 runs · 8.5 min · 24.6 max) — TCP + TLS + the 101 upgrade + the join round trip. The upgrade alone is 5.7 ms of it |
| **Page load → first tree render** | **1,472 ms median** (12 runs · 1,216 · 2,680) — `page.goto` to the first `[role="treeitem"]`, a fresh page each time so no sample is measuring a warm bundle |
| **Keystroke → remote caret painted** | **37.5 ms median** (12 runs · 23 · 124) — one keystroke in A, to the frame in which B paints the change |
| **Keystroke → remote TEXT painted** | **does not exist.** `file:change` is `not_implemented` |
| **Save → remote text painted** | **751 ms median** (12 runs · 626 · 2,209) — Ctrl+S in A, through a `docker exec` write into the container, the broadcast, B's re-read, to B's paint |
| **Terminal keystroke round trip** | **26.5 ms median** (12 runs · 21 · 38) — a character into xterm, out through the hub to node-pty in the container, back as the shell's echo, read off the emulator's own buffer |
| Workspace provision, three runs | 135.9 s · 161.2 s · 227.2 s — unchanged from M1: `next dev`'s first compile is all of it |
| `vessel-hub:dev` | 71.6 MB, 30 MB of which is the docker CLI the hub shells out to |
| apps/web unit suite | 231 tests in 19 files |

**37.5 ms is the number that says the realtime path is finished.** A human
notices typing lag at roughly 40 ms; a caret crossing two browsers, Caddy, the Go
hub's coalescer and React's paint arrives inside that. So does the terminal round
trip, at 26.5 ms, which additionally crosses the sandbox bridge into node-pty and
back — the same figure T072 measured at the hub (15 ms) plus the browser at both
ends.

**751 ms for a save is not a realtime number and should not be read as one.** It
is a file write through `docker exec` and a second read back, and it is the price
of not having `file:change`. The gap between 37.5 and 751 is the whole of the
deferred work.

## The decisions

**Plain WebSocket JSON frames, not Socket.io.** `{v, event, payload, ts}`, one
version integer, and an unrecognised `v` closes with 1002 without reconnecting.
Socket.io buys reconnection, acknowledgements and a room abstraction; it costs a
protocol only its own client speaks, which would have forced the Go hub to
implement Engine.IO's framing and handshake before it could say anything. The
three things it actually supplied are reimplemented in ~200 lines of
`apps/web/src/lib/socket.ts`: dispatch by event name, the old client's reconnect
numbers (10 attempts, 1 s → 5 s), and lifecycle events delivered through the same
`on()` but never put on the wire. `emit()` deliberately takes exactly two
arguments — there is nowhere to put an acknowledgement callback, because a third
parameter that was silently ignored would look like it worked. The four
acknowledgement sites became listeners for named replies the contract defines.

**One contract package, a Go mirror, and CI that compares them.**
`packages/contract` is the TypeScript source of truth; `apps/hub/internal/contract`
is a hand-written Go mirror; `pnpm check:contract` fails the build when the two
disagree (`contract v1 in sync — client=33 server=37 stream=19`). The
alternative — generating Go from TypeScript — buys less than it looks: the event
names are the part that drifts, the payloads are already checked by each
language's own compiler at every call site, and a generator is a build dependency
in the path of every change to either side.

**Fan-out is bounded at 256 frames per connection, and a peer that fills it is
disconnected** with close 4429. This is not a tuning parameter; it is what makes
one slow client survivable. T071 measured an unthrottled `cursor:update` at
**52,184 frames/second** off one socket — one person dragging a mouse would
evict the room. The bound and the coalescer below it are the same decision seen
from two ends.

**The cursor relay coalesces to one frame per 50 ms per sender per event, leading
edge.** The frame that leaves carries the LATEST position, because a caret is a
point in time and every frame but the last is already wrong when it is written.
Leading edge matters more than the ceiling: a ticker would add 50 ms to the
single deliberate click that needs it least while doing nothing for the burst
that needs it most. Selection has its own budget, keyed by connection and event
and never by path — two kinds of information must not starve each other, and
keying by path would let a client defeat the mechanism by spraying distinct
paths.

**4401 is the close code for an unauthorised socket, not a refused handshake.**
The upgrade succeeds and the connection closes immediately afterwards with a
code the client can branch on. A 401 at handshake time reaches a browser as an
opaque "connection failed", indistinguishable from the network being down; a
close code is a message. T076 proved the code survives Caddy, which is the point
of choosing one.

**Workspace lifecycle goes through the API's internal routes, never through the
hub's own Docker socket.** The hub has the docker CLI (it needs it for
`docker exec` on the filesystem and pty paths) and deliberately does not use it
to start or stop anything: `/internal/workspaces/:id/{status,resume,stop}` on
`api:3000`, authenticated with `x-internal-token`. One process owns the state
machine, the reaper and the billing consequences of waking a container. A hub
that could resume a workspace itself would be a second, undocumented lifecycle.

**Assist streams are metered through the API.** The hub relays the five assist
events and holds no model credential and no ledger; the API's internal assist
routes do the OpenRouter call, the scrubbing and the usage row. The hub is on the
hot path for tens of thousands of frames a second and must not also be the thing
that decides whether a user can afford a token.

## The eleven defects M3 found by running it

None of these was visible in a green test suite. Every one needed either a real
wire or a real browser — and the last six needed **two** browsers.

1. **Five socket listeners were never attached.** Two effects in the editor
   guarded on `editorInstanceRef.current`, which is null until Monaco calls
   `onMount` — after the first render — and depended on `[socket]`. A ref
   changing is not a re-render, so they ran once, bailed, and never ran again.
   No remote edit, cursor, selection or `presence:left` was ever received. Edits
   went out and nothing came back, which is why it looked like a hub problem.

2. **One error frame raised two toasts.** `ServerEvents.Error` was registered
   twice in the project page, and the second registration also re-cleared the
   join timeout.

3. **`code` where the contract says `exitCode`.** `undefined ?? 0` meant every
   command reported success, so the AI Error Detective — whose entire trigger is
   a non-zero status — could not fire. It type-checked because the handler
   declared its own parameter shape with an optional `code`, and a handler that
   asks for less than the contract offers is assignable.

4. **The 401 redirect loop was a cookie.** The api client cleared two
   localStorage keys and left the `vessel-token` cookie the Next middleware
   gates on, and the middleware only checks that the cookie exists: /dashboard
   401s, the client navigates to /, the middleware bounces back to /dashboard.
   The cookie was written and cleared by a private pair of helpers in
   `AuthContext`, which is exactly how the api client came to clear one half of
   a session it did not know had two.

5. *(Superseded 2026-12-28: the agent is now `packages/astra`, whose read endpoint returns exact bytes; the hub still reads by exec and that may be revisited.)*
   **The agent trims file content, so it does not serve reads.** Its read
   endpoint ends in `.trim()`. Measured against a real workspace: `package.json`
   is 972 bytes on disk and 971 through the agent. An editor that reads through
   that and saves what it read deletes a byte from every file it touches,
   silently, and the next `git diff` blames the user. The hub reads through
   `docker exec` instead.

6. **The terminal fallback leaked a shell per terminal.** Closing the host pty
   and SIGKILLing the local docker CLI does not kill the exec — the daemon keeps
   the process running when its client stream goes away. Measured: eight
   terminals closed, the hub reporting `"terminals":0`, and six `bash -l`
   processes still alive in the container. The remote shell now gets a unique
   argv[0] and is killed by name, as the same uid it runs as.

7. **A second unique index made a filename unique PER TEAM.** The old Node socket
   server created its `fileLocks` indexes in two places and both ran at boot; the second one
   meant that once Alice locked `src/index.ts` in project A, nobody on her team
   could lock `src/index.ts` in project B. Every team hits it, because every
   project has a `src/index.ts`.

8. **The secret scrubber redacted only at offset 0.** Three of its four patterns
   have no capture groups, so V8 calls the replacement callback as
   `(match, offset, string)`; a non-zero offset is truthy, the `if (prefix)`
   branch is taken, and the function returns the whole input spliced in twice
   around a `[REDACTED]`. A Bearer token or a PEM key was redacted essentially
   never.

9. **200 renders per 200 terminal frames, and four decorative `memo` wrappers.**
   The page held terminal output in `useState`, so every chunk re-rendered the
   editor; `CodeEditor` was wrapped in `memo` and the memo never held, because
   the page passed it an inline arrow. Measured before and after against the
   real components: **200 → 0**.

10. **The assist stream's abort listener was on the wrong object.**
    `request.raw.on('close', …)` — an `http.IncomingMessage`, whose `'close'`
    has meant "the request has been completed" since Node 16, emitted on a
    nextTick that drains before the handler's first `await` resolves. So it
    never fired, not once, and a superseded model call ran to completion and
    billed for it.

11. **`/auth/*` had no CORS, so nobody had ever signed in.** Found by T081, and
    it is the defect this milestone should be most embarrassed about. `apps/auth`
    has no CORS layer at all; its router answers the browser's preflight
    `405 METHOD_NOT_ALLOWED` with no `Access-Control-Allow-Origin`, while the API
    one `handle` block away answers the same preflight 204 with the full set. The
    app is on `app.vessel.localhost` and auth on `api.vessel.localhost`, so every
    call from the login form is cross-origin **by construction of the edge's own
    routing**, and the browser refused all of them with "Failed to fetch" — no
    request on the wire, no line in any server log. T079 saw half of it and read
    it as deployment noise, because its check stubbed `/auth/me` and never sent a
    preflighted POST.

    Fixed at the edge for now, with SET header ops so the Go layer that should
    own it can be added and the Caddy block deleted in one commit.

T081 also found, and fixed, five more that only two browsers can see: the login
response's token is at `tokens.accessToken` and the client read `data.token`
(so every login stored the string `"undefined"` in the cookie the middleware
gates on, and looked like it had worked); `user.username` was never populated,
because authd sends `handle`; the workspace page's pre-flight destructured
`{ project }` out of a body that is the project row flat, and retried three times
into "Failed to load the workspace"; both browsers asked the hub for a terminal
called `main`, and the hub keys ptys by `(workspaceId, terminalId)`, so whichever
person finished loading second lost their terminal to a `conflict`; and
`file:written` carries a revision and no content, so somebody else's save left
your editor rendering text that no longer existed on disk.

**And one defect that was not in the code at all.** The first attempt at T081 ran
for seven hours and produced nothing: a safety classifier held commands that
looked like credential access, and a held command never returns. The work was
redone under a rule that no file which might hold a secret is read and no token
is ever signed locally — which turned out to cost nothing, because
`POST /auth/register`, `POST /teams`, `POST /teams/:id/members` and
`POST /teams/:id/workspaces/:wsId` are all public Bearer routes and the only
development affordance needed was one optional field on `POST /dev/workspaces`.
Recorded here because "the tooling stalled" is a real project cost and the
mitigation is a habit, not a patch.

## What is deferred

**`file:change` is not implemented.** The event has no case in the hub's
dispatch, so a typed character reaches nobody. This is the largest single gap in
M3 and it is not a relay: it needs a revision authority (the hub's revisions are
file mtimes, and an unsaved edit does not touch a file), a lock check, and sender
exclusion — the client's `file:changed` handler has no "was this mine" guard, so
a hub that echoed to the room would make the author's own editor apply every
keystroke twice. Until it lands, collaborative editing on this platform is
save-granularity: 751 ms, and only when somebody presses Ctrl+S.

**The second hub replica has never been run.** `internal/hub` was written with a
cross-replica seam and the room fan-out is local to a process. One replica has
been measured; two have not, and the seam is therefore a design, not a result.

**No TURN server is configured and no real media call has ever been placed.**
Voice signalling — join, leave, offer, answer, ICE, mute, the participant
roster — is relayed and was verified end to end with Go clients (T074). Headless
Chromium has no microphone, so the browser check logs
`NotSupportedError: Not supported` and stops there. Two people on the same LAN
would probably connect on host candidates alone; anybody behind a symmetric NAT
would not, and nothing here has tested either.

**`terminal:cwd` is in the contract and the hub never sends it.** Neither
transport reports a `cd`, and the honest ways to know are polling
`/proc/<pid>/cwd` in the container or parsing the shell's OSC 7 out of the output
stream. Both are real work; guessing is worse than silence.

**The preview pane's two sandbox routes are owner-only.**
`GET /sandbox/preview-token/:id` and `GET /sandbox/:id/readiness` gate on
`project_containers.user_id` with no membership branch, while
`GET /projects/:id/status` — which the same pane polls — went membership-scoped
in T077. Measured in every run of the collaboration suite: 200 for the owner, 404
for a teammate. A team member's preview pane can read the container's status and
cannot mint the token that would let it show anything. The fix is
`hasWorkspaceAccess`, which already exists and is already used by five other call
sites.

**The dashboard is dead against the real API.** `GET /teams` answers
`{teams:[{id,…}]}` and the page reads `team.teamId`; `GET /projects` answers
`{items,nextCursor}` and the page expects `{projects:[…]}`. It throws inside
`DashboardPage`, the error boundary paints "Critical Error", and every login
lands there. The workspace page — the thing M3 is about — is reached by URL and
is unaffected.

**The refresh cookie is never stored.** `request()` does not send
`credentials: 'include'`, so the `Set-Cookie: refreshToken; Path=/auth; HttpOnly`
that login returns is dropped by the browser on a cross-site response, and
`refreshSession()` can never succeed. Every session ends hard at one hour.

**Disk pressure on the build host is now a first-class constraint.** The laptop
that runs this stack sat between 96% and 98% of a 233 GB disk for the whole of
T081. It cost real time: Turbopack's persistent cache in the `web_next` volume
corrupted and the edge answered 502 for every page until the container was
restarted (`Failed to restore task data (corrupted database or bug) … Unable to
open static sorted file 00000348.sst`), and every image build had to be preceded
by `scripts/docker-clean.sh`. A workspace container is ~500 MB and the only thing
that removes one is `DELETE /dev/workspaces/:id`; a test suite that provisions
one must delete it, which is why the collaboration suite has a `globalTeardown`
and not a comment.

Two smaller ones, recorded because they will be re-discovered otherwise: the
`web` container's `node_modules` is a NAMED volume that shadows the image's, so
it survived every rebuild since T080 and was still missing `@xterm/*` — the
containerised frontend could not compile the workbench at all, and nobody noticed
because T083–T089 all ran `next dev` on the host. And `-V`
(`--renew-anon-volumes`) does not renew a named volume, which is what T080's
compose comment says to use.

## Consequences

**The realtime path is finished and measured.** A caret crosses two browsers in
37.5 ms and a terminal keystroke round-trips through a container in 26.5 ms —
both inside the ~40 ms at which a person notices lag, with the coalescer and the
256-frame bound standing between one enthusiastic mouse and the rest of the
room. Nothing in M4 needs to make the socket faster.

**The IDE is real, and it is real for two people at once.** Presence, locks,
cursors, selections, a shared pty, a shared notepad and the workspace's own
application in an iframe — all of it through one edge, one socket contract and
one authenticated session.

**Text is the hole, and it is a specific, named, single hole.** Everything the
socket carries between two people works. The one payload it does not carry is the
one the product is named for. `file:change` is the first thing M4 should do, and
the collaboration suite already contains the failing assertion that will tell it
when it is done.

**Carried into M4:** `file:change`; a second hub replica and the cross-replica
seam it would exercise; TURN and a real media call; the sandbox routes'
membership branch; the dashboard's shape reconciliation; `credentials: 'include'`
on the api client; and moving the `/auth/*` CORS from the edge into the service
that should have had it.

## Implementation

| what | where |
|---|---|
| The hub | `apps/hub/` — `cmd/hubd`, `internal/{ws,hub,bus,collab,doc,fs,pty,locks,search,voice,vcs,store,heartbeat,auth,contract}` |
| The protocol, written before the code | `docs/specs/socket-contract.md` |
| The contract in two languages, and the gate that keeps them equal | `packages/contract/src/events/socket.ts`, `apps/hub/internal/contract/events.go`, `scripts/check-contract-sync.ts` (`pnpm check:contract`) |
| The tables the hub owns | `migrations/0004_hub_sessions.sql`, `migrations/0005_hub_locks.sql`, `migrations/0006_workspace_notes.sql` |
| Access decided the same way on both sides | `CanAccessWorkspace` in `apps/hub/internal/store/pg/store.go`, mirroring the API's workspace access predicate |
| The browser end | `apps/web/src/hooks/use-workspace-socket.ts`, `use-presence.ts`, `use-file-locks.ts`, `use-terminal-stream.ts`, `use-voice-chat.ts`; `apps/web/src/stores/workspace.ts` |
| The edge route, and why it configures no upgrade directive | `infra/edge/Caddyfile` → `handle /ws*` |
| Voice signalling, and the TURN server that is still not configured | `apps/hub/internal/voice/`, `apps/web/src/components/voice-chat/` |
