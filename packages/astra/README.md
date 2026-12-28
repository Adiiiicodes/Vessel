# @vessel/astra

Astra is the clean-room agent harness (TypeScript, Node 24) that runs inside every workspace container. It came from
core the in-house harness; it replaced Vessel's own vendored
opencode tree on 2026-12-28. `apps/api` drives it over the same V1 HTTP + SSE contract; `apps/hub` uses its file and
terminal routes. Plan and outcome: `docs/plans/2026-12-28-harness-swap.md`.

## What Vessel added

v2's harness was written for unattended generation. The workbench needs more, and it is kept in few files so a
sync with upstream touches `server/routes.ts` in two places only:

| Where | What |
| --- | --- |
| `server/vessel-routes.ts` | `POST /session/:id/prompt_async`, `GET /permission`, `GET /question`, `POST /question/:id/reply`, `GET /session/:id/diff`, `POST /session/:id/revert` and `/unrevert`; `?limit=` on the message listing |
| `server/vessel-workspace-routes.ts` | `GET /file`, `GET /file/content` (exact bytes), `GET /find` (ripgrep, 10 matches), `/pty` create, list, resize, delete and a WebSocket connect, and the `pty.exited` event |
| `snapshot/` | one git tree per turn in a private git dir beside the engine store: what diff, undo and redo read |
| `pty/` | terminals, held by a small Python helper so the image compiles nothing (needs `python3`) |
| `test/` | two contract tests that drive the API's real turn driver and agent client against this harness |

Run-time facts the host relies on: the store is SQLite at `ASTRA_DB` (`/app/.astra-engine/astra.db` in a workspace);
every route, health included, wants HTTP Basic user `astra` with `ASTRA_SERVER_PASSWORD` when that is set; the sealed
config arrives as `ASTRA_CONFIG_CONTENT`; a request is scoped by `?directory=` and falls back to the server's cwd.

## Module map (`src/`)

| Folder | Responsibility |
| --- | --- |
| `server/` | HTTP routes + SSE (Fastify) |
| `events/` | in-process event bus |
| `store/` | SQLite persistence (better-sqlite3) |
| `config/` | sealed config loader |
| `session/` | prompt loop, retry, overflow |
| `llm/` | request builder, providers (AI SDK, versions pinned to the old harness) |
| `tools/` | one file per tool + registry |
| `permission/` | rules + ask/reply |
| `agents/`, `skills/`, `context/`, `ids/` | agent table, skills, compaction, ids |
| `snapshot/`, `pty/` | Vessel additions, see above |

Each folder exposes one `index.ts`; tools never import session internals, providers never import tools.

## Build / run / test

```bash
pnpm -C packages/astra build
node packages/astra/dist/main.js serve --port 4096 --hostname 127.0.0.1 [--print-logs] [--log-level INFO]
pnpm -C packages/astra typecheck && pnpm -C packages/astra lint && pnpm -C packages/astra test
```

Node 24 (`engines: >=24.23.0`), not the API's Node 20. The repo's `.npmrc` turns install scripts off and better-sqlite3
fetches its prebuilt binding in one, so install with `NPM_CONFIG_IGNORE_SCRIPTS=false` (the root `package.json`
allow-lists that one package).

All dependencies are pinned exactly; only the workspace scaffold agent edits `package.json`/`pnpm-lock.yaml`.
