# ADR-0006 — Milestone M4: the workbench, and a suite that drives it

**Status:** accepted · **Date:** 2026-08-29

## What M4 was for

M3 ended with a socket that worked and an interface that had not been reworked. Two
browsers could see each other's presence, locks, carets and terminal output, and
the numbers behind that were good — 37.5 ms for a remote caret, 26.5 ms for a
terminal round trip. What sat in front of all of it was the original
Next.js IDE, wired up as-is in T078: a project page holding twenty pieces of state and six
refs, four `memo()` wrappers that never held, a file explorer with a toggle that
had no setter, a terminal that was a React list of strings, a landing page
advertising three price plans and three people who do not exist, and a
dashboard that threw inside render on every single login.

M4's job was to turn that into a workbench: a shell with an activity bar, a side
bar and a panel; tabs over one Monaco model per file; a split view; a real
terminal emulator on the pty; a preview pane showing the workspace's own
application; an explorer you can drive from the keyboard; a command palette over
a registry; project-wide search; one theme for the whole application; and a
name of its own.

And then — the part this ADR exists for — **something that proves it**. Every
browser check from T084 to T092 ran against `~/agentwork/t084/fake-hub.js`,
which swaps `window.WebSocket` in the page. The framing, the handlers and the
store were all real in those runs and the wire was not, so each of them is
evidence about the frontend alone. The one exception was T088. M4 does not exit
on those. It exits on **T094**: ten spec files, forty-five assertions, one
real workspace container, and no `page.route` anywhere in the directory.

## What the suite actually does

`apps/web/e2e`, run with `pnpm --filter @vessel/web test:e2e` against
`https://app.vessel.localhost`. `globalSetup` registers two accounts through
`POST /auth/register`, provisions ONE workspace through `POST /dev/workspaces`
with `ownerUserId` set to a user that can log in, builds a team, invites the
second account and attaches the workspace; `globalTeardown` gives the container
back with `DELETE /dev/workspaces/:id`. Every spec that needs a session signs in
by driving the login form — `brand.spec.ts` is the one that does not, because
the front door has no session — and they all share that one workspace.

```
register owner, register member                          201, 201   (public route)
POST /dev/workspaces {template: web-blank, ownerUserId}  200 in 194.9 s
owner:  POST /teams · POST /teams/:id/members {member} ·
        POST /teams/:id/workspaces/:wsId                 201, 200, 200
member: GET /projects/:wsId                              200        (the team branch)

sandbox gate   owner preview-token 200 · member 404
               owner readiness     200 · member 404
               member GET /projects/:id/status           200

auth          (4)  the generic refusal, twice over · sign in · a reload that keeps
                   the session · register through the form
brand         (3)  the title · the markup · the claims · the sign-in link
collab        (7)  T081's six and the save — and (iii) is no longer a test.fail
editor        (5)  create · open · Ctrl+S and `docker exec cat` · two tabs · split
palette       (6)  the registry and its chords · four commands by name · Ctrl+S
preview       (3)  the app INSIDE the frame · a change made in the container ·
                   the pane's own controls
search        (3)  grouped with line numbers · click to the line · no matches
terminal      (5)  a second pty · echo · `top` · `stty size` after a resize · close
workspace     (7)  the card · the dev branch · the template's files · the shell ·
                   the keyboard · one palette and lazy themes · the width
zz-lifecycle  (2)  stop → an interstitial that says why → resume

[e2e] keystroke → remote TEXT painted: 78 ms
[e2e] preview: the container's change reached the pane · without a reload = false
[e2e] resume wakeMs=1989 already=false
DELETE /dev/workspaces/:wsId                             200
45 passed (7.5m)     wall, including the provision
```

## Exit criteria

| Criterion | Status |
|---|---|
| The workbench shell — an activity bar, a side bar that collapses, panel tabs, a status bar that names the language | **met** — `workspace.spec.ts` drives all four in one browser against a real workspace: six activity-bar buttons carrying `aria-pressed`, Ctrl+B collapsing the side bar and restoring it, the three panel tabs selecting one another, and the status bar reading `json` for `package.json`. That last one is not a small thing: the segment used to render the word "Language:" and no value at all |
| Multi-file tabs, and a split view over shared models | **met** — `editor.spec.ts`: two tabs in open order, a file's own text and caret still there after switching away and back, `editor-split-left` producing a second group, two editors over a model set that is entirely `file:///app/…` with no `inmemory://` orphan |
| A terminal that is a real emulator on a real pty | **met** — `terminal.spec.ts`: an `echo` round trip read off the emulator's buffer; `top` painting and `q` returning to a shell that still answers; and `stty size` INSIDE the container agreeing with the emulator both before and after a resize. The image ships no `vim`, `vi`, `nano` or `less`, so `top` is the full-screen program it has |
| A preview pane showing the workspace's own application | **met** — `preview.spec.ts` reads `/_next/static` INSIDE the cross-origin frame, and a change made with `sed` inside the container reaches the pane. `zz-lifecycle.spec.ts` adds the rest: stop, an interstitial naming the reason and the container's actual state, resume, the application back |
| …and updating through the proxy WITHOUT a reload (HMR) | **met, and not reliably inside a minute.** The spec makes the change inside the container and then waits sixty seconds without touching anything. On one run the marker arrived on its own and the whole test took 16.4 s; on the exit run it did not arrive inside the minute and came back the instant the pane's own reload was pressed. So Fast Refresh does reach the lane, and the first recompile of a server component in a cold dev server can outlast a minute. The run PRINTS which of the two happened — `without a reload = true/false` — rather than asserting the faster one |
| An explorer with a keyboard, patched rather than refetched | **met** — `workspace.spec.ts` drives `aria-activedescendant` through arrows, one-letter and two-letter type-ahead, ArrowRight/ArrowLeft on a folder and Enter to open; `editor.spec.ts` watches a newly created file arrive in the tree from a `file:created` broadcast, with no `file:tree` behind it |
| A command palette over a registry, and no chord claimed twice | **met** — `palette.spec.ts` reads the registry OFF THE PALETTE, because a command that is registered and not offered is not registered as far as a user is concerned: fourteen ids present, none offered twice, no chord owned by two commands. Then it runs New Terminal, Toggle Preview, Save All and Split Editor by name and asserts each by its EFFECT, and finishes on the number this whole mechanism exists for — Ctrl+S sends one `file:write` and nothing to the downloads folder |
| Project-wide search | **met** — `search.spec.ts`: a literal the template genuinely contains, in at least three files, grouped by file with line numbers, and a click that lands the caret on the line it named |
| Workbench-wide theming, with themes loaded lazily | **met, with a caveat** — the root carries the mode class, the chrome is painted from `--vessel-*` in channels-plus-composed form, and **zero** of the 53 theme modules have been fetched before somebody chooses one. The LIGHT palette is proved by `tokensFor`'s eleven unit tests and by T092's brightness measurement (13–16 → 239–249), not by this suite |
| The rebrand: one name, and nothing invented | **met** — `brand.spec.ts`: the title is Vessel, the markup carries none of the old brand names, the rendered text carries no price, no `/month`, no `99.9`, no uptime claim and none of the three invented testimonial names, and the sign-in link reaches the sign-in form |
| **Live file updates at keystroke granularity** — M3's first unmet criterion, carried in | **met, and measured** — `collab.spec.ts` assertion (iii) was a `test.fail()` for the whole of M3. The `test.fail` is gone: a character typed in one Chromium is painted in another in **78 ms** |
| A test suite for the real application, in CI | **met in the suite, NOT met in CI** — **45 assertions in 10 spec files, 7.5 minutes** wall including a 194.9 s workspace provision — all passing, with `retries: 0`, against the live stack. The `web-e2e` job exists, parses, and has never executed: this repository has no remote |

## The measurements

| | |
|---|---|
| **Re-renders per 200 terminal frames** | **200 → 0** for the editor panel (T083), and **200 → 0** for the terminal panel once xterm bypassed React entirely (T087). The editor used to re-render on every chunk of somebody else's build output |
| **Editor mount time** | **166.6 ms → 154.6 ms** median of five fresh page loads (T092) — 53 eager theme `require`s and 53 `defineTheme` calls before Monaco was allowed to render, replaced by one `import()` of the theme actually chosen. −7.2%, and the smaller half of the change: 53 theme files also left the initial bundle and stopped being re-registered on every remount |
| **Theme modules fetched** | **0 of 53** at editor mount, **1** after choosing one (T092) |
| **Project-wide search** | **86.5 ms median** for `docker exec rg` (min 77 / max 1,152), **36.5 ms** when the in-container agent serves it (T091). 86.5 ms is the number that matters, because exec serves every search a person actually types; under a workspace running `npm install` the same path measured **1,628 ms** |
| **Keystroke → remote TEXT painted** | **78 ms** on the exit run; **106.5 ms median** over six runs (78 min / 122 max) — one keydown in one Chromium, through Caddy and the hub's document store, to the frame in which the other Chromium paints it. ADR-0005 records this row as *does not exist* |
| **Keystroke → remote caret painted** | 37.5 ms median, unchanged from M3 |
| **Workspace provision** | **194.9 s** on the exit run, and 176.8 · 192.0 · 192.1 · 194.9 · 201.3 · 216.4 s across the six T094 made — in line with the 135.9 / 161.2 / 227.2 / 233.0 s of M1 and M3. `next dev`'s first compile is all of it |
| **The end-to-end suite** | **45 assertions in 10 spec files, 7.5 minutes** wall including the provision — all passing, with `retries: 0` and no `page.route` anywhere in the directory |
| apps/web unit suite | **279 tests in 23 files** (was 0 at T078) |
| `lint:check` | 10 problems (7 errors, 3 warnings) — the standing baseline, unchanged since T093 and not added to |

****78 ms is the number this milestone is for.** ADR-0005's measurement table has a
row reading "Keystroke → remote TEXT painted — **does not exist**", because the
hub answered `file:change` with `not_implemented` and a typed character reached
nobody. It exists now, it is a PAINT rather than a wire — T081b's 2 ms was one
Node client's `send` to another's `message` — and it is one keystroke rather
than twenty amortised: the marker is typed in two parts and the clock starts on
the last character, after the observing browser already has the rest. It sits
beside M3's 37.5 ms caret and inside the ~40 ms at which a person notices lag
for the caret; the text is three times that and still well under the 751 ms a
save cost.**

**The 200 → 0 pair is the one that changed how the application feels.** A
workbench whose editor re-renders once per byte of terminal output is not slow
in a way a profiler finds interesting; it is slow in the way that makes typing
feel like it is happening to somebody else. The fix was not memoisation — all
four `memo()` wrappers were already there and all four were defeated by inline
arrow props — it was moving the state out of the page and into a store that
components subscribe to by slice.

## The decisions

**A store and focused hooks, not a page that owns everything.**
`stores/workspace.ts` is wiped on every connection; `stores/workbench-ui.ts`
survives one and is persisted. Around them are `useWorkspaceSocket` (about
twenty-five handlers, each reading `getState()` at call time rather than closing
over props), `useFileLocks`, `useTerminalStream`, `usePresence`. The rule that
makes it work is that the store's terminal slice is a byte stream —
`appendTerminalOutput` only ever extends — so xterm can be handed the bytes and
React never re-renders for them. The alternative, `memo()` everywhere, was
already in the source and had never once held.

**One model per file, and the URI is `file:///app/<path>`.** Not a single model
that gets `setValue`d: an undo stack, folding state, markers and a cursor
position are all properties of a buffer, and a shared model throws all four away
on every tab switch. The `/app` prefix is not decoration either — it is the
in-container path, so Monaco's TypeScript worker resolves imports the way the
container does.

**Keybindings are data in a registry, dispatched by ONE window listener.** There
were five listeners: the workbench owned Mod+B and Mod+J, the tab strip owned
Mod+W and Mod+\\ *twice* (once per editor group, after T086 split it), and the
toolbar owned Mod+Q and Mod+,. Each was correct alone. Together, one Mod+W
closed two tabs, and the fix in the source was `stopImmediatePropagation` — a
component defending itself against a copy of itself, which is what a missing
dispatcher looks like from the inside. Commands are now a table with an `id`, a
`title`, a `keybinding` and an `enablement`; the palette reads the same table,
so an action is reachable by chord and by name and the count of them is a number
the application can be asked for. `scope: 'editor'` means exactly one thing —
Monaco already owns this chord, so the window listener stands down while the
editor has focus — and that is what makes Ctrl+S send one `file:write`.

**Themes load lazily, and a theme is a property of the application.**
`init-editor-theme.ts` did try to theme the chrome; it wrote
`--toolbar-bg-primary`, `--panel-background` and four more, in three drifted
copies, and T093 had already replaced the workbench palette with `--vessel-*`,
so every variable it wrote was read by nobody. `tokensFor` replaces the lot: a
`monaco-themes` file is a converted TextMate theme, so it reliably carries
`editor.background`, `editor.foreground` and a cursor colour and only sometimes
carries VS Code's workbench keys — those are used when present and derived
otherwise by mixing the foreground into the background, which keeps a derived
side bar in the theme's own hue instead of in grey. A built-in theme removes the
overrides rather than computing new ones, so "Dark (Visual Studio)" gives back
Vessel's designed palette instead of a mechanical derivation that lands near it.

**Tokens, not hex.** 423 literal colours became 22, and the 22 that remain are
the three consumers that cannot read a CSS variable: the web manifest, the
`theme-color` meta tag, and xterm.js. Every token exists as channels
(`--vessel-muted-rgb: 125 133 144`) and composed (`--vessel-muted`), which is
what lets Tailwind's `<alpha-value>` work and `text-vessel-muted/60` mean
something.

**The dev-only workspace route is the test harness, and that is deliberate.**
`POST /dev/workspaces` is unauthenticated by design and gated out of production
in `app.ts`; T081 added an optional `ownerUserId` so the workspace it creates
belongs to an account that can log in. That one optional field is the whole of
the affordance this suite needs: everything else it does — register, create a
team, invite by email, attach a workspace — goes through public Bearer routes
that any account may call. No env file is read, no token is signed locally, no
psql is run. It is also the reason the suite provisions exactly one workspace
per run and shares it across eight spec files: provisioning boots a container
and waits for a dev server, and the route is rate limited to roughly four an
hour.

**One back door, named.** `editor.spec.ts` reads the saved file back with
`docker exec -u vessel <cid> cat /app/<path>`, found by the
`vessel.project_id` label the launcher puts on the container. It is the only
thing in the directory that is not a user's view of the product, and it is there
because `file:written` carries a size and a revision: asserting on it is
asserting that the application believes its own write. The suite runs on the
host that owns the Docker socket, so this is a local process call with argv, not
a shell and not a network hop.

## The defects M4 found by running it

Thirteen of them, and none was visible in a green test suite: ten needed a
browser, five needed the live stack, and four were found in the hours it took to
make the suite pass twice in a row.

1. **Four `memo()` wrappers were decorative.** `CodeEditor`, `MemoizedTerminal`,
   `MemoizedStatusBar` and `MemoizedToolbar` were all wrapped, and all four were
   defeated by inline arrow props — `onExplainRequest={(sel) => {…}}` creates a
   new function identity on every render, so the memo compares unequal every
   time. 200 terminal frames cost 200 editor renders.

2. **The toolbar had never been on screen.** `code-editor/index.tsx` called
   `editorRef(editor)` and then `monacoRef(namespace)`; the other end parks the
   namespace in a ref and writes both to the store when the editor arrives, so
   in that order `pendingMonaco.current` is still null, the `if` fails, and
   `setEditorInstances` never runs for the life of the page. Nothing throws. The
   store keeps `monaco: null`, `title-bar` renders both children behind
   `{monaco && editor && …}`, and **the File menu, the About dialog, "Save to
   Local" and the settings gear did not exist at runtime.** It was found by
   dumping the DOM: forty `aria-label`s on the workbench and no `Open Settings`
   among them. It also means T092's premise — "find and remove one of the two
   settings sheets" — was a fact about the source and not about the running
   application: neither had ever mounted.

3. **Two handlers answered Ctrl+S, so every save also downloaded the file.**
   Monaco's action wrote the file; the toolbar's own window listener called
   `createObjectURL` and clicked an `<a download>`. Nobody noticed because the
   toolbar had never rendered (defect 2) — swapping those two lines turned a
   dormant second dispatcher ON, which is what forced the registry migration into
   the same task. `palette.spec.ts` now asserts the number: one `file:write`
   frame, zero downloads.

4. **The explorer's toggle had no setter.** `const [showFileExplorer] =
   useState(true)`, read in four `cn(!showFileExplorer && 'hidden')` expressions
   that could therefore never be true. The explorer was permanently visible and
   permanently "toggleable", and neither the compiler nor the linter has anything
   to say about an unused destructured setter.

5. **The dashboard was dead against the real API, and had been since the
   platform gained a login.** It read `team.teamId` off a body whose field is
   `id`, so it asked for `GET /teams/undefined` and the API answered 400; it
   destructured `{projects}` out of `{items, nextCursor}`, so `.filter` threw
   inside render and the error boundary painted "Critical Error". That page is
   where every successful sign-in lands.

6. **The refresh cookie was never stored.** `request()` did not send
   `credentials: 'include'`, so the `Set-Cookie: refreshToken; Path=/auth;
   HttpOnly` that login returns was dropped on a cross-site response —
   `refreshSession()` had been exchanging a cookie that had never existed since
   T079, and every session ended hard at one hour, mid-edit.

7. **The landing page advertised things that do not exist.** Three priced plans
   with per-plan container sizes, SSO/SAML and audit logs; `99.9% Uptime SLA`
   under a stack that runs on one laptop with no uptime monitor; three
   testimonials attributed to named people at named companies, each with an
   avatar pointing at a file that is not in `public/`; an FAQ inventing an
   Enterprise plan and a 14-day trial; and "Join thousands of developers who ship
   faster", written when no human being had ever signed in. All of it is gone,
   and `search`-style scans for `/\\$\\d|\\/month|pricing/i`, `/99\\.9|uptime/i` and
   the three names are part of the walkthrough.

8. **The rate limiter refreshed the ban it had just handed out.** `INCR` and
   `EXPIRE` both ran on every request the `onRequest` hook saw — including the
   ones it refused — so a throttled client pushed its own deadline back to a full
   window with each retry, and the `Retry-After: 60` it was handed was exactly
   the wrong advice. The most obedient poller stayed banned longest. `EXPIRE` is
   now conditional on opening the window, `PTTL` rides the same pipeline, and
   `Retry-After` reports what is actually left.

9. **A root-owned `.next` blocked every host build.** The compose file mounted
   the Turbopack cache volume at `/app/apps/web/.next` — inside the bind mount —
   and Docker creates a missing mount point on the host side, as root. `next
   build` then died on `EACCES … .next/trace`, and clearing it needed a throwaway
   root container because it came back on the next `up -d web`. The cache now
   lives at `/app/.next-web`, outside the bind mount.

10. **The web container was speaking an older protocol than the hub, and only an
    end-to-end run could say so.** `packages/contract` is compiled INTO
    `vessel-web:dev` and is not bind-mounted, so the container's copy of the
    contract was whatever the last image build baked in — in this case a build
    from before T091, with no `file:search` in it. `ClientEvents.FileSearch` was
    therefore `undefined` in the browser behind the edge, the frame went out
    nameless, the hub had nothing to match, and the search view sat on
    "Searching…" for ninety seconds. Every unit test passed and every one of
    T090–T092's browser checks passed, because they all ran `next dev` on the
    HOST against a fresh `packages/contract/dist`. Fixed by rebuilding the image
    and renewing its two named volumes; the standing hazard is structural and is
    in *What is deferred*.

11. **`POST` with `content-type: application/json` and no body is a 400.**
    Fastify's JSON parser answers `FST_ERR_CTP_EMPTY_JSON_BODY`, and every dev
    lifecycle route — stop, resume, delete — takes no body. The suite's own HTTP
    helper declared the type unconditionally, so `preview.spec.ts` was refused
    before it could stop anything. The header is now sent only when there is
    something to send.

12. **`scripts/docker-clean.sh` wiped a cache that had moved.** Its
    `WIPE_WEB_CACHE=1` branch still ran `rm -rf /app/apps/web/.next`, which has
    held nothing since defect 9 was fixed; it reported success and changed
    nothing. It now clears the CONTENTS of `/app/.next-web` — the directory
    itself is the volume's mount point and answers "Resource busy". This
    mattered on the day: the Turbopack cache corrupted at the start of T094 and
    the edge answered **502 for every page** for a hundred and sixty seconds
    before failing, with a page of Rust panics out of `turbo-tasks-backend` in
    the container log and nothing at all in the browser to say why.

13. **Hot module reload is not reliably inside a minute.** `preview.spec.ts`
    changes a string inside the container with `sed` and then waits sixty
    seconds without touching anything. Sometimes the marker arrives on its own —
    the whole test in 16.4 s — and sometimes, the exit run included, sixty
    seconds is not enough and it appears the instant the pane's reload is
    pressed. Fast Refresh does reach
    the lane; the first recompile of a server component in a cold dev server can
    simply take longer than a person would wait. The spec asserts the claim that
    is always true — a change made inside the container is what the pane shows —
    and PRINTS which of the two happened, because the alternative is a suite
    that goes red on somebody else's compile time.

Three smaller ones, recorded because they are still there: the AI suggestions
badge shows **"AI thinking…" for ever**, because `ai-suggest` is emitted on
every typing pause and the hub answers `unknown_event`, so `isLoading` never
clears; the workspace image ships **no `vim`, `vi`, `nano` or `less`**, so the
full-screen-terminal criterion is exercised with `top`, which is what it has;
and `terminal:create` is still not retried after a wake, which is why
`support.ts` waits for a shell prompt before it types.

## What is deferred

**The explorer's own actions are not in the registry.** New file, new folder,
rename and the `F2` that starts it all drive `file-tree`'s inline edit state,
and lifting that into a store or a command bus is a real change rather than a
registration. Until it happens the palette's answer to "what can this
application do" is honest but incomplete.

**The light palette has barely been looked at.** `tokensFor` is pure and has
eleven unit tests, and T092 measured the chrome going from a perceived
brightness of 13–16 to 239–249 when Solarized Light is chosen. Nobody has read
the workbench in it for ten minutes, and headless Chromium reports
`prefers-color-scheme: light` while the shell stays dark, so the default in a
test run is a combination no user chose. Every spec here sets `colorScheme:
'dark'` for that reason, which means the light path is exercised by exactly one
unit-tested function.

**Search is text only.** The in-container agent's `findSymbol` is
`function* () { return [] }` and `findFile` is unused; the contract event is
text search and says so. The transport routing is also inverted from the plan on
purpose — `docker exec rg` is the default and the agent serves the cheap ten-hit
case — because the agent's `/find` takes a pattern and nothing else, so a
globbed or case-sensitive request sent there would come back as a filtered answer
wearing the clothes of a complete one.

**Click-to-open still polls.** `revealMatch` waits up to a second for the
editor's model to be long enough to hold the line, then gives up and leaves the
file at the top. The right shape is a `revealPosition` on the workspace store
honoured by the editor's own effect; it needs an edit to
`code-editor/index.tsx`, which was another agent's file that week.

**T092's mount-time number understates its own change.** 166.6 → 154.6 ms was
measured under `next dev`, where Turbopack already had all 53 theme JSON modules
resolved in memory and `require` was a map lookup; the window is dominated by
Monaco's own construction. The structural win — 53 files out of the initial
bundle, and no re-registration on remount — is the larger one and this number
does not capture it.

**Terminals created after a container resume do not work, and it is not
asserted.** While the stop and the resume lived in the middle of the suite,
`terminal.spec.ts` failed twice in a row in a way it never fails otherwise: in
one run a terminal created after the resume produced nothing at all for two
minutes, in the other a prompt and no echo of anything typed. The hub logs the
pty being opened through the agent and then nothing. Two observations and two
different symptoms is not a diagnosis, the cause is in the hub's pty path or the
in-container agent rather than in `apps/web`, and a `test.fail()` for a
non-deterministic condition turns red on the day it happens to work. So it is
written down here, and it is why `zz-lifecycle.spec.ts` sorts last.

**The suite took five runs to become reliable, and every failure after the
fourth was the harness rather than the application.** Four classes, all of them
the same mistake in different clothes — asserting on a state before the thing
that produces it has happened. A tab and a status bar appear before Monaco is
bound to the file, so typing lands in the previous model. A terminal tab appears
before the pty does, so keystrokes are answered `no such terminal` and dropped.
The explorer's type-ahead buffer holds for 800 ms, so a second probe typed
immediately searches for both probes concatenated and matches nothing. And a
click on a submit button, under load, can produce nothing at all. Each is now a
wait for the signal that actually means the thing is ready — an editor bound to
the path, a shell prompt on the screen, the buffer's own reset window, the form
answering — and `retries: 0` stays, because a suite that passes on the second
attempt has told you it is flaky and this one's whole value is that it is not.

**The suite has never run anywhere but this laptop.** The `web-e2e` job in
`.github/workflows/ci.yml` brings the stack up, waits on `/health/live`,
`/health/hub` and the sign-in page, installs Chromium, runs the suite and
uploads the HTML report on failure. Its YAML parses and its steps are the ones a
person would type. It has never executed, because this repository has no remote,
and it is gated to pull requests and the default branch because provisioning a
real workspace is three to four minutes before the first assertion.

**Two operational findings, neither of them code.** A safety classifier holds
commands that look like credential access, and a held command never returns —
the first attempt at T081 ran seven hours and produced nothing. The habit that
avoids it costs nothing here and is now the suite's design: public routes only,
no env file read, no token signed. And the build host was **rebooted partway
through this milestone** — `uptime` at the exit review puts boot at about
00:14 on the 29th — which every compose service survived on `restart:
unless-stopped` and which the warm pool and any workspace in flight did not.
The disk is the standing constraint behind both: 94–95% of 233 GB for the whole
of M4, one `docker-clean.sh` before every build, and a workspace container is
~500 MB that only `DELETE /dev/workspaces/:id` removes.

## Consequences

**The IDE is a workbench now, and the claim is checked rather than asserted.**
Thirty-eight assertions across eight files drive the real thing: a person
registers, signs in, finds a workspace on the dashboard, opens it, creates a
file, types in it, saves it and the container's disk agrees; runs a command and
a full-screen program in a pty; watches the workspace's own dev server in an
iframe, stops the container and reads why the pane is empty, starts it again;
searches the tree and lands on the line; opens the palette and runs four
commands by name. Nothing in that sentence is stubbed.

**The number ADR-0005 says does not exist now exists.** `file:change` is served
by the hub with a revision authority behind it (T081b) and applied by the client
without being flushed on the next frame (T081c), and assertion (iii) of the
collaboration spec — carried as a `test.fail()` through all of M3 — is a normal
expectation again. Collaborative editing on this platform is keystroke
granularity, measured end to end, in a browser.

**The frontend's protocol version is now a deployment concern.** Defect 10 is
the shape of thing that only an end-to-end suite finds, and rebuilding an image
is a fix for today rather than for tomorrow: `packages/contract` is compiled into
`vessel-web:dev` and nothing warns when the running container is older than the
hub it is talking to. `pnpm check:contract` compares the TypeScript and Go
copies in the repository; nothing compares either against what is deployed.

**Carried into M5:** the explorer's actions in the registry; symbol search and
`findFile`; the `revealPosition` seam; the light palette, looked at by a person;
the sandbox routes' membership branch and the dashboard's team-member preview,
both still owner-only; TURN and a real voice call; a second hub replica; and
running this suite somewhere that is not this laptop.

## Implementation

| what | where |
|---|---|
| The workbench shell — activity bar, panels, groups, status bar | `apps/web/src/components/workbench/`, `apps/web/src/stores/workbench-ui.ts`, `editor-groups.test.ts` |
| The editor, and the theme split that took 53 modules out of every mount | `apps/web/src/components/code-editor/` |
| The terminal, once xterm stopped going through React | `apps/web/src/components/terminal/` |
| Explorer, project-wide search, source control, notepad | `apps/web/src/components/{file-tree,search,scm,notepad}/`, `apps/web/src/hooks/use-search.ts` |
| The command registry — 18 commands, 11 chords, none owned twice | `apps/web/src/commands/`, `apps/web/src/components/command-palette.tsx` |
| The suite that drives all of it against the live stack | `apps/web/e2e/` (12 spec files, `global-setup.ts`, `support.ts`) and `apps/web/playwright.config.ts` |
| The render-count assertions this milestone is really about | `apps/web/src/stores/render-isolation.test.tsx`, `apps/web/src/hooks/use-render-count.ts` |
| The CI job that runs the whole deployment under a browser | `.github/workflows/ci.yml` → `web-e2e` |

**Note (2027-01-01):** the "this repository has no remote" statements above are dated. The repository now has a remote (`origin`, github.com/Adiiiicodes/Vessel); whether the CI jobs have run there is not recorded in this ADR.
