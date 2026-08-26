# Vessel

A browser IDE where every project lives in an isolated container, teams edit and run it
together in real time, and an AI agent works inside the same workspace — planning,
writing, verifying and previewing code alongside you.

**Status: under construction.**

## Architecture

```
Internet → PART 1  vessel-edge (Caddy)  TLS + host/path routing
             ├─ /auth/*            → vessel-auth  (Go)      :4000
             ├─ /ws                → vessel-hub   (Go)      :4100
             ├─ /*                 → vessel-api   (TS)      :3000
             └─ *.live.<domain>    → preview proxy (in api) :3100

PART 2  vessel-backend — one deploy unit, several containers:
        vessel-api (TS/Fastify) · vessel-auth (Go) · vessel-hub (Go)
        + postgres · redis · minio · squid · net-init

PART 3  vessel-web (Next.js) — containerised for development; production on Vercel

RUNTIME  project containers from vessel/sandbox-base, spawned by vessel-api on the
         vessel_sandbox network. Each runs vessel-agent plus the project's dev servers.
```

| Part | Language | Why |
|---|---|---|
| `vessel-api` | TypeScript / Fastify | sandbox lifecycle, agent orchestration, verification gates, billing |
| `vessel-auth` | Go | self-contained token issuer; everything else only verifies |
| `vessel-hub` | Go | thousands of concurrent WebSockets, PTY byte pumping |
| `vessel-web` | Next.js / TypeScript | the workbench |

## Documentation

- `.agent/context.md` — architecture, standing decisions, execution protocol
- `.agent/prompts.txt` — the build task list
- `.agent/logs.md` — what has been built and verified so far
- `docs/adr/` — architecture decision records

## Quick start

Not yet — see `.agent/logs.md` for current progress.
