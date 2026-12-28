// The frozen request prefix of a session (09 section 4.1): the system string and the tool DEFINITIONS (name, description, schema)
// as the first build-class step produced them. Tool `execute` closures are bound to one step's processor and agent, so they are
// never persisted: every step rebinds them from that step's live tools by id (a frozen tool the current agent may not use gets an
// executor that refuses with the same kind of error a permission deny gives).
import type { LlmTool } from '../llm/types.js';
import type { SessionPrefixRow } from '../store/index.js';
import { parseSystem, sha } from './system.js';

export interface ToolDef {
  id: string;
  description: string;
  jsonSchema: LlmTool['jsonSchema'];
}

export const toolDefs = (tools: readonly LlmTool[]): ToolDef[] =>
  tools.map((tool) => ({ id: tool.id, description: tool.description, jsonSchema: tool.jsonSchema })).sort((a, b) => a.id.localeCompare(b.id));

export function buildRow(input: { sessionID: string; system: string; tools: readonly LlmTool[]; model: string; agent: string; anchor: string; now: number }): SessionPrefixRow {
  const toolsJson = JSON.stringify(toolDefs(input.tools));
  return {
    sessionID: input.sessionID,
    system: input.system,
    systemHash: sha(input.system),
    toolsJson,
    toolsHash: sha(toolsJson),
    envDate: parseSystem(input.system).date,
    model: input.model,
    agent: input.agent,
    anchor: input.anchor,
    created: input.now,
  };
}

/** `row` with the tool definitions of `live` merged in (ids already frozen keep their frozen definition). */
export function withTools(row: SessionPrefixRow, live: readonly LlmTool[]): SessionPrefixRow {
  const defs = new Map((JSON.parse(row.toolsJson) as ToolDef[]).map((d) => [d.id, d]));
  for (const def of toolDefs(live)) if (!defs.has(def.id)) defs.set(def.id, def);
  const toolsJson = JSON.stringify([...defs.values()].sort((a, b) => a.id.localeCompare(b.id)));
  return { ...row, toolsJson, toolsHash: sha(toolsJson) };
}

export const notAvailable = (id: string): string => `The tool ${id} is not available in this mode.`;

/**
 * The tool list of a step under the freeze: the frozen definitions, executors from the live tools. `invalid` always comes from the
 * live step. ponytail: the frozen set is the FIRST build-class agent's, not the union over agents (the union needs the registry, which a
 * hook cannot reach); a later agent's extra tools are not offered, upgrade = pass the pre-permission tool list to the hook.
 */
export function frozenTools(row: SessionPrefixRow, live: readonly LlmTool[]): LlmTool[] {
  const byId = new Map(live.map((tool) => [tool.id, tool]));
  const out: LlmTool[] = (JSON.parse(row.toolsJson) as ToolDef[]).map((def): LlmTool => {
    const execute = byId.get(def.id)?.execute;
    return { ...def, execute: execute ?? (() => Promise.reject(new Error(notAvailable(def.id)))) };
  });
  const invalid = byId.get('invalid');
  if (invalid && !out.some((tool) => tool.id === 'invalid')) out.push(invalid);
  return out;
}
