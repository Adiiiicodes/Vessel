// Phase 3 seam (21-phase3-design.md decision 2): a builtin module adds flagged tools without editing tools/registry.ts.
//
// A builtin's installer (it gets the `Phase2`) calls `phase2.toolProviders.push(provider)` only when its flag is on. The providers
// run ONCE, when the instance builds its ToolRegistry (session/runtime.ts), so the set is fixed for the instance and every session of
// it: a tool is in the list from step 1 or never (decision 1, the frozen prefix). Flags off means no provider, no extra tool, and a
// tool list byte-identical to before.
import type { SessionOps } from '../session/ops.js';
import type { ToolDefinition } from '../tools/types.js';
import type { Log } from './builtin/index.js';

export interface ToolProviderDeps {
  /** the engine process environment (`ASTRA_BROKER_URL` and friends) */
  env: NodeJS.ProcessEnv;
  /** the instance's persist-then-publish helpers (store and bus), for a tool that records state on the session; absent in hand-built test deps */
  ops?: SessionOps;
}

export type ToolProvider = (deps: ToolProviderDeps) => ToolDefinition[];

/**
 * Every provider's tools, sorted by id so the model-visible order never depends on registration order. A provider that throws is
 * logged and skipped (a flagged module must not take the harness down); the first definition of an id wins.
 */
export function collectProvidedTools(providers: readonly ToolProvider[], deps: ToolProviderDeps, log: Log): ToolDefinition[] {
  const byId = new Map<string, ToolDefinition>();
  for (const provider of providers) {
    let tools: ToolDefinition[];
    try {
      tools = provider(deps);
    } catch (error) {
      log('error', 'tool provider failed', { error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    for (const tool of tools) {
      if (byId.has(tool.id)) log('warn', 'duplicate provided tool ignored', { tool: tool.id });
      else byId.set(tool.id, tool);
    }
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
