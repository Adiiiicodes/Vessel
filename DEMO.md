# Demo videos

Two cuts, both recorded headless on the local stack against one real workspace
(the agent built the "Nebula" launch page from a one-sentence brief):

- **[`docs/assets/vessel-short.mp4`](docs/assets/vessel-short.mp4)**: the
  48-second film in the style of `docs/style_guide.md`, with music and a
  Sarvam voiceover. Its HyperFrames project lives in `demo-video/short-film/`
  (git-ignored, local only): `SPEC.md` is the shot list, `mix-soundtrack.sh`
  mixes the music under the voice, and `npx hyperframes render` renders it.
- **[`docs/assets/vessel-demo.mp4`](docs/assets/vessel-demo.mp4)**: the full
  2:45 walkthrough with captions and a narration rendered locally by Kokoro.
  It covers every shipped feature: templates, import and briefs, the agent,
  the live preview, editor, search, source control, terminal, follow-ups,
  teams, presence, file locks, live edits, the shared notepad and voice chat.

Rebuild the full demo:

```bash
node scripts/demo/record-take.mjs          # brief build + follow-up, about 10 min
node scripts/demo/record-features.mjs <workspace-id printed by the take>
node scripts/demo/cut-video.mjs            # needs ffmpeg and Kokoro (below)
```

`record-take.mjs` defaults to the Nebula brief and follow-up in the cut;
`BRIEF`, `FOLLOW_UP` and `TITLE` override them. `record-features.mjs` signs in a second
demo account, `sam@vessel.test`, whose password it writes to the git-ignored
`docs/assets/raw-demo/second-account-password.txt`. Narration needs Kokoro in
`~/.cache/kokoro-onnx` (a venv with `kokoro-onnx` plus `kokoro-v1.0.onnx` and
`voices-v1.0.bin`); `scripts/demo/say.py` renders the lines and caches them.

Raw takes, scene marks, narration and clips land in `docs/assets/raw-demo/`
(git-ignored). A take spends one build turn and one follow-up turn, about
$0.15 of OpenRouter credit. Use a brief that routes to the blank template: the
Motion & 3D template's stock `app/page.tsx` is larger than one agent response
can rewrite, so a build there runs out of output before the page lands. The
shot list below is for recording by hand, for example with your own voice.

A 2-3 minute recording of one workspace going from a brief to a running app and
then changing on a follow-up. Record everything at normal speed and cut the
waits in editing; the timings below are for the finished cut.

## Before you record

- **Stack up and healthy.** Follow "Run it locally" in the README, then check
  `curl -sk https://api.vessel.localhost/health/ready` and `pnpm doctor`.
  `OPENROUTER_API_KEY` must be set, or every turn fails.
- **Warm pool of 2.** Compose sets `WARM_POOL_TARGET_SIZE: "2"` in
  `infra/compose/docker-compose.yml`, so the recorded workspace and a retake
  both come from warm containers. Wait until the pool has refilled before you
  start.
- **Warm the web compile.** The compose web container runs `next dev`, which
  compiles each route on first request and can take tens of seconds. Open the
  landing page, `/login`, `/register`, `/dashboard` and one workspace once
  before recording. A production build of `apps/web` avoids this if you have
  one set up.
- **Test account.** Register a throwaway account ahead of time. Without
  `RESEND_API_KEY` the verification code is written to the auth container log
  (`$COMPOSE logs auth`). Check the wallet still has starter-grant credit.
- **Browser.** A clean profile, other tabs closed, notifications off, zoom at
  110-125% so editor text reads on video, window at the recording size. Trust
  the edge CA (README, Full setup) so no certificate warning shows.
- **Docker memory.** Give Docker Desktop at least 8 GB. On 4 GB, the web dev
  server plus one booting workspace fill memory and swap, and the first
  compile can miss the 300 s boot budget (the workspace is then marked failed).
  Stop workspaces you are not recording.
- **Demo account (local only).** `alex@vessel.test`, password in
  `docs/assets/raw-demo/demo-account-password.txt` (git-ignored), display
  name Alex Rivera, created on this machine's database for recordings. It
  exists nowhere else.
- **Raw takes.** `docs/assets/raw-demo/` (git-ignored, local only) holds the
  uncut headless recordings behind the finished cut, made with Playwright on
  2027-01-01. Use them as a reference or cut from them.
- **Rehearse the brief once** on a scratch workspace to confirm it routes to
  the `web-blank` template and builds.

## Scenes

### Landing (0:00-0:10)

Show the landing page, scroll once.

> "Vessel is a browser IDE where an agent builds your app inside its own
> container while you watch."

### Sign in (0:10-0:20)

Sign in with the test account. Cut the typing.

> "Every account gets its own workspaces, metered against a credit wallet."

### Dashboard (0:20-0:30)

Pause on the dashboard and the existing workspaces.

> "From the dashboard you can start from a template, import a GitHub repo, or
> just describe what you want."

### New workspace from a brief (0:30-0:45)

Create a workspace from a brief, for example: *"A pomodoro timer with start,
pause and reset, in a clean, minimal design."* (the one in the finished cut).
It routes to `web-blank`.

> "I'll describe a small app in plain English. Vessel picks a starter
> template and provisions a container for it."

**Cut:** container boot and first dev-server compile, about 2-3 minutes even
from the warm pool. Keep a second of the provisioning state, then jump.

### Agent at work (0:45-1:20)

The agent panel streams the plan, tool calls and file writes. Let a few file
writes land in the explorer.

> "The agent runs in the same container as the editor. It plans, writes
> files, and has to typecheck and build before it is allowed to stop."

> "It never sees the model provider's key. Its calls go through a gateway in
> the API with a per-container token and a spend cap the wallet can cover."

**Cut:** the build turn, about 1-3 minutes. Speed-ramp or jump-cut through the
middle and keep the last tool calls and the finish.

### Preview (1:20-1:35)

Open the preview and click start on the timer.

> "Every port the workspace serves gets its own preview URL, so the app is
> running as soon as the turn ends."

### Editor and terminal (1:35-1:55)

Open the main page component the agent wrote in the editor, scroll a little.
Open a terminal and run `ls` or `cat package.json`.

> "It's a full workbench: Monaco, search, source control, and a terminal in
> the same container the agent used."

### Follow-up change (1:55-2:25)

Send a follow-up in the agent panel, for example: *"Add a short break: when a
focus session ends, start a 5-minute break automatically, and show whether it
is focus or break time."* (the one in the finished cut). Watch it edit the
file.

> "Follow-ups edit the existing project instead of starting over."

**Cut:** the edit turn's wait, as above.

### Preview updates (2:25-2:40)

A break only shows after 25 minutes, so show the change in the code instead:
open the component, search it for `break`, then press Start in the preview.
End on the workbench with the editor and preview both visible.

> "That's Vessel: describe it, watch it get built, then keep working on it
> yourself."

### Optional: collaboration (insert after the editor scene, +15s)

Open the same workspace in a second browser profile signed in as a team
member. Show the second cursor and presence, and type a character in one
window to show it appear in the other.

> "Teammates can join the same workspace and edit live."

## Known waits to cut

| Wait | Typical length |
|---|---|
| Container boot and first dev-server compile | about 2-3 minutes |
| Build turn | about 1-3 minutes |
| Follow-up edit turn | shorter than the build, varies |
| First request to a page under `next dev` | tens of seconds, avoided by warming |
