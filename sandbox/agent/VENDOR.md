# Vendored agent runtime

This directory is a vendored copy of an upstream coding-agent server. It is the program
that runs **inside every workspace container** (as `vessel-agent`) and that the API drives
over HTTP and SSE.

## Pin

| | |
|---|---|
| Upstream | `anomalyco/opencode` |
| Package | `opencode` |
| **Version** | **1.18.2** |
| Licence | MIT |
| Upstream base commit | `c69abee0c73253aebae65e87e4e1b9bfa8c38021` (branch `dev`) |
| Package manager | bun 1.3.14 |

## Fork delta

The vendored tree is stock upstream with exactly two deliberate changes:

1. **TUI command entry points removed** from `packages/opencode/src/index.ts`
   (`RunCommand`, `TuiThreadCommand`, `AttachCommand`). This harness only ever runs
   `serve`; the interactive terminal UI packages are not vendored at all.
2. **The opentui preload removed** from `packages/opencode/bunfig.toml` so `serve` boots
   headless.

There are **no behavioural patches**. Every guardrail — spend caps, liveness watchdogs,
permission policy, prompt safety, secret scanning, model pricing and provider routing —
lives host-side in `apps/api`, deliberately, so this tree can be re-pointed at a newer
upstream without reimplementing safety.

Packages dropped at vendoring: `tui`, `app`, `desktop`, `console`, `storybook`, `stats`.

## Upgrading — read before you do

> **An unpinned upgrade can destroy user data.** A newer release runs a reset migration
> against the agent's SQLite session database. That database lives at
> `/app/.vessel-agent/agent.db` **inside the workspace volume**, so it is the user's
> conversation history, not a cache. Any version bump must be accompanied by an explicit
> migration plan and a backup of the volume, and must be exercised on a scratch workspace
> first.

Also verify after any bump:
- the `serve` entry point still accepts `--port` and `--hostname`
- per-request instance routing by directory query parameter still works
- the sealed configuration schema still accepts the singular `limit` key (the plural
  spelling is silently ignored and disables automatic context compaction)
- the event stream still emits step-finish parts carrying token counts, which is what the
  usage ledger is built on
