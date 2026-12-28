# @microdolphin/astra

Astra is our clean-room agent harness (TypeScript, Node 20) that replaces the former vendored harness fork.
core-services drives it over the same V1 HTTP + SSE contract. Plan: `docs/astra-rebuild/00-PLAN.md`.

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

Each folder exposes one `index.ts`; tools never import session internals, providers never import tools.

## Build / run / test

```bash
pnpm -C packages/astra build
node packages/astra/dist/main.js serve --port 4096 --hostname 127.0.0.1 [--print-logs] [--log-level INFO]
pnpm -C packages/astra typecheck && pnpm -C packages/astra lint && pnpm -C packages/astra test
```

All dependencies are pinned exactly; only the workspace scaffold agent edits `package.json`/`pnpm-lock.yaml`.
