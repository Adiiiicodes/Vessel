<div align="center">

<img src="apps/web/public/images/vessel-mark.svg" width="84" alt="Vessel logo" />

# Vessel

**Describe an app. Watch an agent build it. Keep working on it together.**

A browser IDE with a coding agent inside every workspace container.

[![Next.js 16](https://img.shields.io/badge/Next.js-16-0b130f?style=flat-square&logo=nextdotjs&logoColor=white)](apps/web)
[![React 19](https://img.shields.io/badge/React-19-0b130f?style=flat-square&logo=react&logoColor=61dafb)](apps/web)
[![Fastify](https://img.shields.io/badge/Fastify-TypeScript-0b130f?style=flat-square&logo=fastify&logoColor=white)](apps/api)
[![Go](https://img.shields.io/badge/Go-auth%20%2B%20realtime-0b130f?style=flat-square&logo=go&logoColor=00add8)](apps/hub)
[![Docker](https://img.shields.io/badge/Docker-sandboxed-0b130f?style=flat-square&logo=docker&logoColor=2496ed)](infra/compose)
[![Agent](https://img.shields.io/badge/agent-DeepSeek%20V4-ff7135?style=flat-square)](packages/astra)

[**Watch the film**](docs/assets/vessel-short.mp4) · [**Full demo**](docs/assets/vessel-demo.mp4) · [Features](#what-it-does) · [Architecture](#architecture) · [Run it locally](#run-it-locally)

<a href="docs/assets/vessel-short.mp4"><img src="docs/assets/vessel-teaser.gif" width="100%" alt="Vessel in motion: the logo, the agent writing a site, the live preview, two teammates and voice chat" /></a>

<sub>A teaser from the 48-second film. Click it to play the film with its music and voiceover.</sub>

</div>

## See it

<a href="docs/assets/vessel-demo.mp4"><img src="docs/assets/vessel-demo-poster.png" width="100%" alt="Play the full 2:45 narrated demo" /></a>

In the full demo, one sentence becomes **Nebula**, a space-tourism launch page
with a starfield, a live countdown and a booking form. A follow-up adds flight
pricing cards, then a teammate joins: his avatar appears, the file he opens
locks, his typing and cursor show up live, and the two of them share a notepad
and talk over voice chat. Everything on screen is the real product on a local
stack, recorded end to end.

## What it does

<table>
<tr>
<td width="33%" valign="top">

**Brief to app**

One plain-English sentence picks one of six starter templates, provisions a
container, and starts an agent turn the moment it's up. Or import a public
GitHub repository.

</td>
<td width="33%" valign="top">

**An agent you can watch**

Plan, tool calls, file writes, patches and cost stream into the panel.
Permission asks, cancel, diff, undo and redo are all in the UI, and the agent
has to pass a typecheck before it may stop.

</td>
<td width="33%" valign="top">

**A workbench, not a chat box**

Monaco with tabs and split groups, explorer, project search, command palette,
source control, and real PTY terminals in the workspace container.

</td>
</tr>
<tr>
<td valign="top">

**Live previews**

Every port a workspace serves gets its own token-gated lane at
`https://<port>-<workspaceId>.live.<domain>`, live while the agent builds.

</td>
<td valign="top">

**Built for teams**

Presence, named cursors, selections, file locks, live document sync, a shared
notepad and WebRTC voice chat, through a Go hub with membership-scoped access.

</td>
<td valign="top">

**Metered and contained**

Credit wallets, a ledger and per-run charges. The model key never enters a
container: calls go through a gateway with a spend cap the wallet can cover.

</td>
</tr>
</table>

<p align="center">
  <img src="docs/assets/workbench.png" width="100%" alt="Two teammates in one workspace: presence avatars, a locked file and a live edit with a named cursor, beside the live preview" />
</p>

## Architecture

The edge is the only thing with a public port. The backend is one deploy unit of
several containers. Workspace containers are in no compose file at all: the API
creates them at runtime, on their own network, through a Docker socket proxy.

```mermaid
flowchart LR
  browser["Browser"] -->|https| edge["Edge<br/>Caddy: TLS, host routing"]

  edge --> web["web<br/>Next.js 16 workbench"]
  edge --> api["api<br/>Fastify, TypeScript"]
  edge --> auth["auth<br/>Go, RS256 issuer"]
  edge --> hub["hub<br/>Go, realtime WebSocket"]

  api --> pg[("Postgres 16")]
  api --> redis[("Redis 7")]
  api --> minio[("MinIO")]
  auth --> pg & redis
  hub --> pg & redis

  api -->|create, exec, logs| proxy["docker-proxy<br/>haproxy allow-list"]
  hub -->|exec| proxy
  proxy --> dockerd["host dockerd"]
  dockerd -.->|spawns| ws

  subgraph sandbox["vessel_sandbox network, no published ports"]
    ws["workspace container<br/>astra agent :8000<br/>dev servers :3000"]
  end

  api -->|turns, previews| ws
  hub -->|files, PTYs| ws

  ws -->|"model calls with a per-container token"| gw["LLM gateway in api<br/>token check, model allow-list,<br/>open-run check"]
  gw -->|provider key| openrouter["OpenRouter"]
```

Three decisions in that picture are deliberate.

- **Sandboxes publish nothing to the host.** The API and hub join
  `vessel_sandbox` and dial container bridge IPs, which removes the
  ~100-workspace ceiling of the old host-port range and makes the
  `<port>-<workspaceId>` preview lane grammar possible.
  ([ADR-0001](docs/adr/0001-no-host-port-publishing.md))
- **The workspace volume is bound at container creation**, not copied in and
  out around a run. `/app` *is* the volume, so work survives a crash and a wake
  costs no copy. ([ADR-0002](docs/adr/0002-volume-at-creation.md))
- **Nothing but `docker-proxy` touches the Docker socket.** The API and the hub
  speak `DOCKER_HOST=tcp://docker-proxy:2375` to an haproxy with an allow-list
  derived from the calls the code makes. The hub is the reason it exists: it
  runs shell commands somebody typed.

### The agent harness

The agent inside a workspace container is `packages/astra`: an in-house harness
on plain Node 24, with a SQLite session store on the workspace volume
(`/app/.astra-engine`) and HTTP Basic auth under a per-workspace password. The
API drives turns through it; the hub reads the file tree and opens terminals
through it. It replaced a vendored opencode tree (`sandbox/agent`, on Bun) on
2026-12-28;
[`docs/plans/2026-12-28-harness-swap.md`](docs/plans/2026-12-28-harness-swap.md)
is the plan, what departed from it, and what was verified live.

## Engineering highlights

- **Sandboxed per-workspace containers with limits.** One container per
  workspace on an isolated network with no published ports, a pids limit, no
  swap past the memory cap, file and open-file ulimits, and log rotation. Each
  workspace's agent has its own password, so one workspace cannot drive
  another's.
- **The provider key never enters a container.** Model calls go to an LLM
  gateway inside the API (`apps/api/src/services/llm-gateway`). The container
  holds a per-container token; the gateway checks it, serves only models on an
  allow-list, refuses any workspace without an open run, and only then attaches
  the provider key.
- **Spend caps bounded by the wallet.** Every turn gets a spend cap no larger
  than what the caller's wallet can pay for (`services/run/turn-budget.ts`).
  Cost comes from a local price table, and the default DeepSeek models are
  pinned to specific OpenRouter upstreams (DeepSeek V4 Pro to SiliconFlow and
  DeepInfra fp8) so that table matches what is actually billed.
- **Verify before stop.** The harness's `guard.verify` gate makes the agent
  check its own work before it may end a turn, and hands any failure back to it
  to fix. Thread turns run the typecheck only (about 45 s) and the API then
  sweeps every page on the live dev server; the full production build stays on
  the generation paths, where it once cost every small edit 3-5 minutes.
- **Turn lease.** A per-workspace lease keeps two thread turns from running in
  the same workspace at once, and a turn that loses its lease stops the way a
  cancel does instead of racing the new one.
- **Go realtime hub.** One WebSocket per client carries PTY terminals, file
  operations, presence, cursors, locks and live document sync. Measured at
  26.5 ms median keystroke round trip (on the previous harness) and 68,165
  frames/second out of two rooms of 100 at 1.36 cores
  ([measurements](docs/measurements.md)).
- **Harness swap behind an HTTP seam.** The in-container agent was replaced
  wholesale (opencode on Bun to astra on Node 24) without changing the
  workbench, because the API and hub only ever speak HTTP to it. Two contract
  tests in `packages/astra/test` drive the API's turn driver and agent client
  against the harness.

## Tech stack

- **Web:** Next.js 16, React 19, Monaco, xterm
- **API:** TypeScript, Fastify, Dockerode, Postgres 16, Redis 7, MinIO
- **Auth and realtime:** Go (RS256 issuer; WebSocket hub with PTYs)
- **Agent:** `packages/astra` on Node 24, models through OpenRouter (default
  DeepSeek V4 Pro, with V4 Flash as the small model)
- **Edge and infra:** Caddy, Docker Compose, an haproxy Docker socket proxy
- **Tests:** Vitest, Playwright, `go test -race` with testcontainers

The reasoning behind each choice is in [The technology split](#the-technology-split-and-why).

## Run it locally

Linux with Docker, ~15 GB free disk, at least 8 GB of memory for Docker (on
4 GB a workspace's first compile can miss its boot budget), and your own
`OPENROUTER_API_KEY`. The
full annotated sequence is in [Full setup](#full-setup) below.

```bash
git clone https://github.com/Adiiiicodes/Vessel.git vessel && cd vessel
cp .env.example .env                  # then set OPENROUTER_API_KEY=sk-or-...
bash scripts/gen-dev-secrets.sh
docker build -t vessel/sandbox-base:dev -f sandbox/base/Dockerfile .
export COMPOSE="docker compose -f infra/compose/docker-compose.yml"
$COMPOSE --profile web up -d --build
$COMPOSE exec api node dist/migrate.js
pnpm doctor                           # optional preflight, needs Node and pnpm
```

Then open <https://app.vessel.localhost/register>, create an account, and
create a workspace from the dashboard.

## Full setup

<details>
<summary>The full annotated setup, command by command</summary>

From a clean clone on a Linux host with Docker. Everything is generated
locally — no account, no shared credential, nothing fetched but images.

**Every command below was run, in this order, from a fresh `git clone` into an
empty directory on the build host.** Where one of them used to be wrong, it is
wrong no longer; the corrections are recorded in `.agent/logs.md` under T117.

```bash
# 0 ── prerequisites
docker --version          # Engine 24+ (built on 29.7)
docker compose version    # Compose v2
openssl version           # the secret generator needs it
df -h /                   # WANT ~15 GB FREE. See "Things that will bite you".
# Node 20.11+ and pnpm 10 are needed ONLY for host-side work — tests, lint,
# the load driver. The stack itself builds and runs entirely in Docker.
# (The agent harness's own suite, packages/astra, needs Node 24.)

# 1 ── clone
git clone https://github.com/Adiiiicodes/Vessel.git vessel
cd vessel

# 2 ── hostnames. Usually there is nothing to do: `.localhost` is reserved by
#      RFC 6761 and systemd-resolved answers every name under it as loopback,
#      wildcards included — which matters, because /etc/hosts has no wildcards
#      and every preview lane is a fresh subdomain.
getent hosts api.vessel.localhost     # prints an address → skip the next command

sudo tee -a /etc/hosts <<'EOF'
127.0.0.1 api.vessel.localhost app.vessel.localhost
EOF

# 3 ── the environment file. The API, authd and hubd all read it, and all three
#      now compile in the SAME JWT_ISSUER (`vessel`), so this file is an
#      OVERRIDE rather than a prerequisite — a stack without it boots and signs
#      in. Copy it anyway: it is where your own keys go.
cp .env.example .env
#      Then, for the agent to do anything, put your own key in it:
#        OPENROUTER_API_KEY=sk-or-...
#      Everything marked [account] in that file is optional and degrades to off.
#      "What you must fill in to go live", below, says which key buys what.

# 4 ── local secrets: an RS256 keypair, two shared secrets, and one generated
#      root credential per datastore. Gitignored; re-running is a no-op.
#      It finishes by printing an ALTER USER for rotating an EXISTING stack —
#      on a fresh clone there is nothing to rotate and nothing to do.
bash scripts/gen-dev-secrets.sh

# 5 ── the workspace image. BUILD IT BEFORE THE STACK: the API keeps one warm
#      container running, and a warm pool that cannot find its image retries in
#      a loop and buries real errors.
#
#      THE CONTEXT IS THE REPOSITORY ROOT — the trailing `.` — and not
#      `sandbox/base`. The Dockerfile copies `packages/astra` (and the
#      workspace manifests its lockfile install needs), `sandbox/skills` and
#      `sandbox/templates` as well as its own directory, and BuildKit reads
#      `sandbox/base/Dockerfile.dockerignore` so that this image can want the
#      opposite of what the API image wants from the same root. With the wrong
#      context it fails on an opaque `"/sandbox/base/pkg-shim.sh": not found`.
#
#      Two stages: `agent-build` compiles the harness with tsc on Node 24, and
#      the image proper copies the result to /opt/vessel-agent. There is no Bun
#      source tree to install any more.
#
#      ~12 minutes and ~9 GB of disk while it runs, most of it build cache —
#      timed on the previous harness's image, not re-timed since.
docker build -t vessel/sandbox-base:dev -f sandbox/base/Dockerfile .
docker builder prune -af          # reclaim before the next build; see below

# 6 ── bring the stack up. `--profile web` opts the Next container in; leave it
#      off if you are only working on the backend. Five images, ~9 minutes cold,
#      and it wants several GB of its own — hence the prune above.
export COMPOSE="docker compose -f infra/compose/docker-compose.yml"
$COMPOSE --profile web up -d --build

# 7 ── the schema. The migrator is bundled into the API image. On an empty
#      database this applies all 13 migrations and prints
#      "All migrations applied successfully".
$COMPOSE exec api node dist/migrate.js

# 8 ── trust the edge's CA, so the browser stops warning. OPTIONAL: `curl -k`
#      and Playwright's `ignoreHTTPSErrors` work without it, and so does
#      NODE_EXTRA_CA_CERTS=/tmp/vessel-root.crt for a Node client. This trusts a
#      CA whose private key sits in a Docker volume on your machine — fine for a
#      development laptop, not for anything shared. There is no script for it in
#      this repository; these three lines are it.
$COMPOSE cp edge:/data/caddy/pki/authorities/local/root.crt /tmp/vessel-root.crt
openssl x509 -in /tmp/vessel-root.crt -noout -subject   # "Caddy Local Authority"
sudo cp /tmp/vessel-root.crt /usr/local/share/ca-certificates/vessel-local.crt
sudo update-ca-certificates

# 9 ── check the front door. Every code below is what a clean clone answers.
curl -sk https://api.vessel.localhost/health/ready
# {"status":"ready","checks":{"database":"ok","redis":"ok"}}
curl -sk -o /dev/null -w '%{http_code}\n' https://api.vessel.localhost/health/live   # 200
curl -sk -o /dev/null -w '%{http_code}\n' https://api.vessel.localhost/health/hub    # 200
curl -sk -o /dev/null -w '%{http_code}\n' https://api.vessel.localhost/projects      # 401 — the
                                                                                      # route guard
                                                                                      # denies by
                                                                                      # default, so
                                                                                      # this proves
                                                                                      # the request
                                                                                      # reached the API
curl -sk -o /dev/null -w '%{http_code}\n' https://api.vessel.localhost/metrics       # 404 by design
curl -sk -o /dev/null -w '%{http_code}\n' https://3000-demo.live.vessel.localhost/   # 503, not 502
curl -sk -o /dev/null -w '%{http_code}\n' https://app.vessel.localhost/login         # 200

# 10 ── the preflight. Reads every schema, checks which keys are present (never
#       their values), probes the ten services, compares migrations on disk to
#       migrations applied, and asks authd what it can actually serve. Exits
#       non-zero only when a REQUIRED key is missing, so it is safe in CI and
#       safe on a machine with no `.env` at all.
pnpm doctor
```

A `502` on the preview lane rather than a `503` is the one answer to act on: it
means the preview proxy never bound, which means `PREVIEW_HOST_SUFFIX` is unset.

Then open **<https://app.vessel.localhost/register>**, create an account, and
make a workspace from a template on the dashboard.

**What to expect the first time.** The sign-in page is compiled on demand by
`next dev`, so the first request to it takes tens of seconds. Creating a
workspace answers `202` in milliseconds and then provisions in the background:
**250–400 seconds**, essentially all of it the starter template's first
`next dev` compile inside the container (measured when containers were capped at half a core; they now get 1.5). That is measured,
not estimated, and it is not something to go looking for in this codebase's
own timings.

</details>

## What you must fill in to go live

<details>
<summary>Which keys unlock which features, and what bites</summary>

Everything in the table below is **off by default and degrades loudly** — none
of it stops the stack from starting. Run **`pnpm doctor`** to see which rows are
already green on *this* machine; it reads the same schemas this table was
written from, reports presence without ever printing a value, and tells you what
each blank key is currently costing you.

The keys go in the repo-root `.env`. `.env.example` lists all 239 of them in
schema order — this is the same set, grouped by the thing you want to work.

| Feature | Env keys | What you get | What happens without it |
|---|---|---|---|
| **The agent** | `OPENROUTER_API_KEY` | Every generation, chat turn, classifier and summary call. The default agent model is DeepSeek V4 Pro (`VESSEL_AGENT_MODEL`), with V4 Flash as the small model. **The product does nothing without this one.** | The run is created, the model call fails, the failure is logged rather than faked. Nothing else is affected. |
| *…or the DeepInfra route* | `DEEPINFRA_ENABLED=true` + `DEEPINFRA_API_KEY` | The same models (DeepSeek V4 Pro and V4 Flash by default) through DeepInfra instead. | Ignored entirely unless `DEEPINFRA_ENABLED` is exactly `true`. |
| **Google sign-in** | `GOOGLE_CLIENT_ID` | The "Continue with Google" button. Only the client id — verifying an ID token uses Google's public keys. | `503 OAUTH_PROVIDER_NOT_CONFIGURED`; `/auth/capabilities` reports `oauth.google=false` so the page can hide the button. Email + password is unaffected. |
| **GitHub sign-in** | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | The "Continue with GitHub" button. Both halves — the code exchange is authenticated with the secret. | `503 OAUTH_PROVIDER_NOT_CONFIGURED`; `oauth.github=false`. |
| **Transactional email** | `RESEND_API_KEY` (+ `RESEND_FROM_EMAIL`) | Verification codes, password-reset links and team invitations actually sent. | authd selects the log-only mailer: the code is **written to the auth container log**. Sign-up still completes — `$COMPOSE logs auth` is where the code is. |
| **GitHub App push** | `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_TOKEN_ENCRYPTION_KEY` (+ `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_SLUG`) | Pushing a workspace to a real repository from the workbench. | Push returns `503 GITHUB_NOT_CONFIGURED` and the workbench disables the Push button. |
| **Figma import** | `FIGMA_CLIENT_ID`, `FIGMA_CLIENT_SECRET` (+ `FIGMA_TOKEN_ENCRYPTION_KEY`, falls back to the GitHub one) | Attaching a Figma frame to a brief and generating from it. | `/figma/connect` returns `503 FIGMA_NOT_CONFIGURED`; a brief with a frame attached generates from the text alone. |
| **Stock photography** | `UNSPLASH_ACCESS_KEY` | Real photography in generated pages. | Layouts render with the template's placeholders. No error is surfaced. |
| **Generated media** | `FAL_API_KEY` | fal.ai image generation and scroll videos. | Both are skipped silently; the build completes without them. |
| **Agent web search** | `EXA_API_KEY` | The agent's `websearch` tool inside a generation. | The tool is not registered at all — the agent can never look anything up, and says nothing about it. |
| **Voice behind NAT** | `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL` | WebRTC voice across networks. | Voice works on one LAN and fails silently behind symmetric NAT — the hub signals, the media never connects, the UI shows no error. |
| **Per-project databases** | `NEON_API_KEY`, `NEON_PROJECT_ID` | A provisioned Postgres for each generated app. | Generated apps get no database of their own. |
| **Mobile tunnel** | `EXPO_TOKEN` (+ `NGROK_AUTHTOKEN`) | A public Expo tunnel for a phone off the LAN. | Mobile previews are LAN-only. |

**What you never have to obtain.** `DATABASE_URL`, `REDIS_URL`, the RS256
keypair (`JWT_PRIVATE_KEY` / `JWT_PUBLIC_KEY`), `INTERNAL_SHARED_SECRET`,
`PREVIEW_TOKEN_SECRET` and the MinIO/Supabase-S3 credentials are **required** —
the processes exit rather than degrade — but every one of them is produced
locally by `bash scripts/gen-dev-secrets.sh` and pointed at the compose
services. No account is involved in any of them. `pnpm doctor` exits non-zero
if one is missing and zero otherwise, which is the whole of its contract.

**One key name, three processes.** `.env` is loaded by the API, authd *and*
hubd, so a key they share is a key that must not disagree. `pnpm doctor` prints
the compiled-in defaults side by side and flags any that differ; the one that
does today is `JWT_ACCESS_EXPIRY` (`7d` on the API, `1h` on both Go services),
and it is deliberate — on the API it is the TTL of a *revocation record*, not a
token lifetime. Compose pins `1h` on auth and hub so the two meanings cannot
collide there. If you set it in `.env`, know that you are setting both.

### Things that will bite you

- **Disk, before anything else.** A clean clone through step 6 took this host
  from **14 GB free to 246 MB** — the workspace image is ~2 GB of content and
  the two builds together leave ~9 GB of build cache behind. (All measured on
  the previous harness's image; the rebuilt one reports 6.85 GB and its build
  has not been re-measured from a clean clone.) Budget **~15 GB**,
  `docker builder prune -af` between the two builds, and keep
  `bash scripts/docker-clean.sh` to hand. Running out mid-build is not a clean
  failure: a workspace whose bundler hits `ENOSPC` then serves a 200 page whose
  chunks all 404.
- **`docker compose down -v` from *any* checkout destroys the whole `vessel`
  project**, its database volume included — the project name is baked into the
  compose file. Use `stop` unless you mean it.
- **A second stack shares this one's networks.** `-p <other>` does work — it
  gets its own containers and its own volumes, and tearing it down with
  `down -v` takes only those. What it does *not* get is its own networks:
  `vessel_backend`, `vessel_sandbox` and `vessel_dockerproxy` carry fixed names
  so the pinned `172.31.0.0/16` subnet keeps matching the iptables rules written
  against it, so the second stack silently joins the first one's. Stop the first
  stack before starting a second, and expect exactly one of them to hold ports
  80 and 443.
- **Ports 80, 443, 3000, 3100 and loopback 5432/6379/9000/9001 must be free.**

</details>

## Status

**This is a development build that has only run on one laptop.** Everything in
[What it does](#what-it-does) is implemented, and most of it has been driven end
to end against a live stack; `.agent/logs.md` records what was measured, when,
and by which task.

- **Model turns are verified.** On 2027-01-01 chat, build and edit turns ran end
  to end on DeepSeek V4 Flash, and a chat turn on DeepSeek V4 Pro through its
  pinned SiliconFlow and DeepInfra upstreams. Without an `OPENROUTER_API_KEY`
  every turn fails loudly and is logged, never faked.
- **The agent harness is newer than the rest.** It was replaced on 2026-12-28.
  Numbers in this file that involve the agent or the workspace image were
  measured on the previous one unless they say otherwise.
- **Figma import, GitHub App push, Resend email, and Google and GitHub sign-in
  are written and unit-tested but unproven** against the providers, because no
  credential for them has existed on the build host. Each answers a clean `503
  …_NOT_CONFIGURED` instead. Apple sign-in is a scaffold.
- **Credit cannot be bought.** A new wallet gets a starter grant
  (`STARTER_GRANT_CREDITS`); payment acceptance was removed rather than left
  half-built. ([ADR-0008](docs/adr/0008-metering-without-payments.md))
- **No TURN server is configured**, so voice fails behind symmetric NAT with no
  error the UI can show.
- **`/status` probes reachability only.** Its `generation`, `source_control`,
  `design_import` and `auth_providers` entries go green whenever the third-party
  host is up, credential or not.


## The technology split, and why

<details>
<summary>Why each part is in the language it is</summary>

| Part | Language | Why this and not the obvious alternative |
|---|---|---|
| `apps/api` | TypeScript · Fastify | **It is the core engine.** 111,969 lines of working sandbox lifecycle, generation pipeline, verification gates and billing, with a 5,000-test suite attached. Its ecosystem — Dockerode, the AWS SDK, the S3 and OpenRouter clients — is where the integrations already are. |
| `apps/auth` | Go | A token issuer wants to be a **small static binary with a tiny attack surface**: 32.4 MB image, 13.6 MB binary, no runtime, no dependency tree to audit. Every other service only *verifies*, so the signing key lives in exactly one process. Interop is proved rather than assumed — the Go token tests shell out to the API's own `jsonwebtoken` to verify what Go signed. |
| `apps/hub` | Go | **Fan-out is the workload, and it is concurrent by nature.** One cursor in a room of a hundred is 99 outbound frames; measured at 68,165 frames/second out of two rooms of 100 at 1.36 cores. Goroutines per connection plus `go test -race` on every package is the cheapest way to be confident about a process that pumps PTY bytes for hundreds of sockets at once. |
| `apps/web` | Next.js 16 · React 19 | The workbench is a **document-oriented app with deep routing and heavy client state**; Monaco and xterm are the two components that decide the product, and both are React-ecosystem-first. Server components keep the shell cheap while the editor, terminal and preview panes stay entirely client-side. |
| `packages/astra` | TypeScript · plain Node 24, in the workspace image | **The agent is ours to change, and it has nothing to compile at run time.** It is the in-house harness from the same lineage as `apps/api`, driven over the HTTP contract the API already spoke, and it replaced a vendored opencode monorepo that ran from source on Bun. It runs on its own Node (24, against the API's 20) because it ships inside the sandbox image, not beside the API. |
| `packages/contract` | TypeScript, mirrored in Go | The realtime protocol exists in **two languages**, and `go build` is perfectly happy when they drift. `pnpm check:contract` compares `packages/contract/src` against `apps/hub/internal/contract` and fails CI when they disagree — at last count **client=44 server=48 stream=22** events in sync. It is a CI gate rather than codegen because generated Go from TypeScript would have been a third artifact to keep honest. |
| `infra/edge` | Caddy | TLS for `*.vessel.localhost` from an internal CA with no ACME, plus hostname routing, in one readable file. |

**Two things live in Go on purpose and one does not.** Authentication and
realtime moved out of TypeScript because both are small, hot and independently
deployable. The generation and workspace lifecycle did **not**, because it is
the part with the most product logic and the least benefit from a rewrite.

</details>

## Tests, and what CI actually runs

<details>
<summary>CI jobs, test counts and the last measured runs</summary>

`.github/workflows/ci.yml` is seven deliberately separate jobs, so a failure names
its own cause:

| job | what it runs |
|---|---|
| `ts-check` | `pnpm check:contract`, `@vessel/api` typecheck, `eslint --max-warnings 0`, and the API suite |
| `agent-check` | on Node 24: `@vessel/astra` typecheck and its suite, including the two contract tests in `packages/astra/test` that drive the API's real turn driver and agent client against the harness |
| `go-check` | a matrix over `apps/auth` and `apps/hub`: `gofmt -l` must be empty, `go vet`, `go build`, and `go test ./... -race -count=1` against **real** Postgres 16 and Redis 7 via testcontainers |
| `db-check` | `pnpm migrate -- --dry-run` (one transaction, rolled back — also the only gate that executes repo-root `scripts/` at all), then applies for real and asserts a second run is idempotent |
| `env-check` | `scripts/gen-env-example.mjs --check` — `.env.example` is generated from the schema and must be current |
| `build` | builds `vessel-api` and `vessel-auth`, `caddy validate` on the Caddyfile, `docker compose config` on the stack |
| `web-e2e` | pull requests and `main` only: brings the **whole deployment** up — edge, web, api, auth, hub, and a real workspace container — and drives it with Chromium. Nothing in `apps/web/e2e` stubs a route or a socket |

Counted in the tree today: **323 API test files**, **70 harness test files**
in `packages/astra` (not in the measured runs below, which predate it), **33 web unit test files**,
**12 Playwright spec files**, **181 Go test functions in `apps/auth`** across 8
packages and **255 in `apps/hub`** across 17. The last full measured runs:

| suite | result | when |
|---|---|---|
| `apps/api` | 317 files / 5,380 tests — 309 pass, 8 environment-gated skips; 5,268 pass, 112 skipped | 2026-08-29 |
| `apps/web` unit | 31 files / 447 tests, 0 failures on Node 20; the 2026-12-28 audit saw 64 of 452 fail on Node 26 (`localStorage` under the zustand persist store) | 2026-08-29 |
| `apps/web` e2e | 45 assertions in 10 spec files, 7.5 min wall including a 195 s workspace provision, `retries: 0` | 2026-08-29 |
| `apps/auth` | 170 test functions green under `-race` (8 m 55 s) | 2026-08-27 |
| `apps/hub` | `go vet` clean, `gofmt -l` empty, `go test ./... -race` green on every package | 2026-08-29 |

The 8 skipped API suites are the older environment-gated integration tests
(real Postgres, Squid/iptables egress, gVisor, a staging URL, ffmpeg). They are
skipped, not deleted, and switching them on is the single highest-value testing
change still available here.

Running them yourself:

```bash
pnpm install --frozen-lockfile
pnpm --filter @vessel/contract build     # check:contract reads dist/
pnpm check:contract
pnpm --filter @vessel/api typecheck && pnpm --filter @vessel/api lint
pnpm --filter @vessel/api test -- --run
pnpm --filter @vessel/astra test         # the agent harness — needs Node 24, and
                                         # NPM_CONFIG_IGNORE_SCRIPTS=false at install
                                         # so better-sqlite3 fetches its binding
pnpm --filter @vessel/web test
cd apps/hub && go test ./... -race       # and the same in apps/auth
pnpm --filter @vessel/web test:e2e       # needs the stack up and the sandbox image built
```

</details>

## Where the documentation is

<details>
<summary>ADRs, protocol specs, runbooks and measurements</summary>

**Decisions** — `docs/adr/`. Each one now ends with an *Implementation* section
naming the files it governs.

| | |
|---|---|
| [ADR-0000](docs/adr/0000-milestone-m0.md) | M0 — a runnable substrate: what was removed, and what deliberately was not |
| [ADR-0001](docs/adr/0001-no-host-port-publishing.md) | sandboxes publish no host ports; previews go by container bridge IP |
| [ADR-0002](docs/adr/0002-volume-at-creation.md) | the workspace volume is bound at container creation |
| [ADR-0003](docs/adr/0003-milestone-m1.md) | M1 — the workspace substrate: create, stop, wake, and where the time goes |
| [ADR-0004](docs/adr/0004-milestone-m2.md) | M2 — authentication moves to Go |
| [ADR-0005](docs/adr/0005-milestone-m3.md) | M3 — two people in one workspace |
| [ADR-0006](docs/adr/0006-milestone-m4.md) | M4 — the workbench, and a suite that drives it |
| [ADR-0007](docs/adr/0007-milestone-m5.md) | M5 — the agent in the workspace |
| [ADR-0008](docs/adr/0008-metering-without-payments.md) | metering without payments: the starter grant |

The ADRs are dated records. Where one describes the agent as vendored opencode
(`sandbox/agent`), read it against
[`docs/plans/2026-12-28-harness-swap.md`](docs/plans/2026-12-28-harness-swap.md),
which is what replaced it.

**Protocols** — `docs/specs/`, normative and written before the code.

| | |
|---|---|
| [auth.md](docs/specs/auth.md) | tokens, sessions, the Redis revocation keys two processes share, and the case table the Go service had to pass |
| [socket-contract.md](docs/specs/socket-contract.md) | the workspace WebSocket: framing, every event, and the ack model that replaced Socket.io's |
| [stream-contract.md](docs/specs/stream-contract.md) | the agent turn's SSE stream: frames, cursors, replay, and what a client owes |
| [workspaces-threads-runs.md](docs/specs/workspaces-threads-runs.md) | the reshape from one-project-one-chat to workspaces with many threads and runs |

**Operating it** — [`docs/runbook.md`](docs/runbook.md) (deploy, roll back,
restore, and the failures this system actually produces),
[`docs/runbook-restore.md`](docs/runbook-restore.md) (backups and the disaster
procedure in full), [`docs/local-hostnames.md`](docs/local-hostnames.md).

**What it cost and what it does** —
[`docs/measurements.md`](docs/measurements.md) is every number this project
measured rather than estimated, in one place;
[`docs/closing-summary.md`](docs/closing-summary.md) is what was built, what was
not, and what the next person should pick up.

**How it was built** — `.agent/context.md` (standing decisions),
`.agent/memory.md` (durable facts, measured baselines, gotchas) and
`.agent/logs.md` (one entry per task, with what broke and what it cost).

</details>

## Layout

<details>
<summary>The repository, folder by folder</summary>

```
apps/api          TypeScript · Fastify — workspaces, runs, previews, billing, the agent driver
apps/auth         Go — registration, login, sessions, OAuth, the RS256 issuer
apps/hub          Go — the workspace WebSocket: files, ptys, cursors, locks, voice signalling
apps/web          Next.js — the workbench, dashboard, usage
packages/contract  the realtime event contract, mirrored in Go and gated in CI
packages/shared    types, errors and schemas shared inside the TypeScript half
packages/astra     the in-container agent harness (Node 24) — sessions, tools, snapshots, files, ptys
sandbox/base       the workspace image: Node 24 toolchain, the built harness, the entrypoints
sandbox/templates  six starter projects  ·  sandbox/skills  27 agent skills
infra/compose      the development stack  ·  infra/edge  the Caddyfile
infra/docker-proxy · squid · iptables · seccomp · apparmor · gvisor   the sandbox's confinement
migrations         13 forward migrations + a rollback directory
scripts            secrets, migrations, backups, the restore drill, docker cleanup, the load driver
```

</details>
