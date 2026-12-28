import { disabledTools, evaluate, merge, type PermissionRuleset } from '../permission/index.js';
import { describeParams, promptSet, promptText, setText, type TextKey } from '../prompts/index.js';
import { applyPatchTool } from './apply-patch.js';
import { createBashTool } from './bash.js';
import type { ToolDeps } from './deps.js';
import { editTool } from './edit.js';
import { createGlobTool } from './glob.js';
import { createGrepTool } from './grep.js';
import { createInvalidTool } from './invalid.js';
import { questionTool } from './question.js';
import { createReadTool, type ReadTool } from './read.js';
import { createSkillTool } from './skill.js';
import { createTaskTool } from './task.js';
import { todoWriteTool } from './todowrite.js';
import { createWebSearchTool } from './websearch.js';
import { writeTool } from './write.js';
import type { ToolContext, ToolDefinition, ToolResult } from './types.js';

/** What the registry needs to know about an agent. */
export interface AgentRef {
  name: string;
  description?: string | undefined;
  mode: 'subagent' | 'primary' | 'all';
  permission: PermissionRuleset;
}

export interface AgentDirectory {
  get(name: string): AgentRef | undefined;
  list(): AgentRef[];
}

export interface RegistryDeps extends Omit<ToolDeps, 'hasAgent'> {
  agents: AgentDirectory;
  /** the websearch tool exists only when this is on (the Exa key is configured) */
  enableWebSearch: boolean;
  /**
   * Phase 3 seam: tools a flagged phase2 builtin provides (`Phase2.providedTools`), already sorted. Added after the builtin set, wrapped
   * with a permission check (permission name = tool id) and an abort check; a clash with a builtin id is ignored (the builtin wins).
   * Unset/empty: the tool set is exactly the builtin one.
   */
  extraTools?: ToolDefinition[];
}

export interface ToolQuery {
  /** the provider-side model id (`gpt-6.1-sol`, `deepseek-v4-pro`, ...) */
  modelId: string;
  agent: AgentRef;
}

/** gpt-* models (not gpt-4, not oss) edit through apply_patch; everyone else through edit + write. */
export function usesApplyPatch(modelId: string): boolean {
  return modelId.includes('gpt-') && !modelId.includes('oss') && !modelId.includes('gpt-4');
}

const TASK_HEADER = 'Available agent types and the tools they have access to:';
const NO_DESCRIPTION = 'This subagent should only be called manually by the user.';

/** Tools defined once at import time, before the prompt set is known: their description is looked up when the registry lists them. */
const STATIC_DESCRIPTION_TOOLS = new Set(['edit', 'write', 'todowrite', 'apply_patch', 'question']);

/** The tool as the model sees it under the active prompt set (the legacy set returns it untouched). */
function forPromptSet(tool: ToolDefinition): ToolDefinition {
  if (promptSet() === 'legacy') return tool;
  return {
    ...tool,
    description: STATIC_DESCRIPTION_TOOLS.has(tool.id) ? promptText(`tools/${tool.id}.txt` as TextKey) : tool.description,
    jsonSchema: describeParams(tool.id, tool.jsonSchema),
  };
}

/** A provided tool as the registry runs it: aborted calls never start, then the standard permission ask (`permission` = tool id, default rules apply). */
function guarded(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    async run(rawArgs, ctx) {
      if (ctx.abort.aborted) throw new Error(TOOL_ABORTED_ERROR);
      await ctx.ask({ permission: tool.id, patterns: ['*'], always: ['*'], metadata: {} });
      return tool.run(rawArgs, ctx);
    },
  };
}

export type ToolOutcome =
  | { status: 'completed'; result: ToolResult }
  | { status: 'error'; error: string; metadata?: { interrupted: true } };

/** The error recorded for tool calls still in flight when a run is aborted. */
export const TOOL_ABORTED_ERROR = 'Tool execution aborted';

export class ToolRegistry {
  private readonly builtin: ToolDefinition[];
  private readonly readTool: ReadTool;
  private readonly taskBase: ToolDefinition;
  private readonly invalidTool: ToolDefinition;

  constructor(private readonly deps: RegistryDeps) {
    const toolDeps: ToolDeps = { ...deps, hasAgent: (name) => deps.agents.get(name) !== undefined };
    this.invalidTool = createInvalidTool(deps.invalidEchoCapChars);
    this.readTool = createReadTool(toolDeps);
    this.taskBase = createTaskTool(toolDeps);
    // registry order; webfetch, lsp and the plan tools exist in the old harness but are never visible
    this.builtin = [
      this.invalidTool,
      questionTool,
      createBashTool(toolDeps),
      this.readTool,
      createGlobTool(toolDeps),
      createGrepTool(toolDeps),
      editTool,
      writeTool,
      this.taskBase,
      todoWriteTool,
      ...(deps.enableWebSearch ? [createWebSearchTool(toolDeps)] : []),
      createSkillTool(toolDeps),
      applyPatchTool,
    ];
    const taken = new Set(this.builtin.map((tool) => tool.id));
    const byId = new Map(this.builtin.map((tool) => [tool.id, tool]));
    for (const tool of deps.extraTools ?? []) {
      if (taken.has(tool.id)) continue;
      tool.attach?.(byId);
      this.builtin.push(guarded(tool));
    }
  }

  ids(): string[] {
    return this.builtin.map((tool) => tool.id);
  }

  all(): ToolDefinition[] {
    return [...this.builtin];
  }

  /** Per-instance state (read dedupe) is dropped, as on `/global/dispose`. */
  reset(): void {
    this.readTool.reset();
  }

  private describeTask(agent: AgentRef): string {
    const items = this.deps.agents
      .list()
      .filter((item) => item.mode !== 'primary')
      .filter((item) => evaluate('task', item.name, agent.permission).action !== 'deny')
      .sort((a, b) => a.name.localeCompare(b.name));
    const none = setText('tools/task-no-description.txt', NO_DESCRIPTION);
    const lines = items.map((item) => `- ${item.name}: ${item.description ?? none}`).join('\n');
    return [setText('tools/task-agents.txt', TASK_HEADER), lines].join('\n');
  }

  /**
   * Tools offered for a model and agent, in registry order, before permission-based hiding (that is
   * `modelTools`). `invalid` is included: it is only a repair target.
   */
  tools(query: ToolQuery): ToolDefinition[] {
    const patch = usesApplyPatch(query.modelId);
    return this.builtin
      .filter((tool) => {
        if (tool.id === 'apply_patch') return patch;
        if (tool.id === 'edit' || tool.id === 'write' || tool.id === 'multiedit' || tool.id === 'write_files') return !patch;
        return true;
      })
      .map(forPromptSet)
      .map((tool) =>
        tool.id === 'task'
          ? { ...tool, description: [tool.description, this.describeTask(query.agent)].filter(Boolean).join('\n') }
          : tool,
      );
  }

  /** The internal repair target; see `modelTools`. */
  get invalid(): ToolDefinition {
    return this.invalidTool;
  }

  /**
   * The tools actually sent to the model: `tools()` minus those whose permission is denied for every pattern
   * (agent rules + session rules), `invalid` removed, sorted by name.
   *
   * Contract for the session layer: these ids are the provider-visible (`activeTools`) set, but the executable
   * tools map must be `modelTools()` PLUS `registry.invalid`. A tool call whose arguments fail to parse (for
   * example JSON cut off by `finish_reason: length`) is rewritten to `invalid` and executed like any other call.
   */
  modelTools(query: ToolQuery & { sessionPermission?: PermissionRuleset }): ToolDefinition[] {
    const candidates = this.tools(query);
    const hidden = disabledTools(
      candidates.map((tool) => tool.id),
      merge(query.agent.permission, query.sessionPermission ?? []),
    );
    return candidates
      .filter((tool) => tool.id !== 'invalid' && !hidden.has(tool.id))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Runs one call with the generic wrapper: arguments are validated, then the output is head-truncated to 2000
   * lines / 50 KB (full text saved to the tool-output dir) unless the tool already decided about truncation by
   * setting `metadata.truncated` (read, glob, grep, bash do). Thrown errors propagate with the model-visible text.
   */
  async execute(tool: ToolDefinition, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
    const result = await tool.run(rawArgs, ctx);
    if (result.metadata['truncated'] !== undefined) return result;
    const agent = this.deps.agents.get(ctx.agent);
    const canRunTasks = agent !== undefined && evaluate('task', '*', agent.permission).action !== 'deny';
    const truncated = await this.deps.truncator.output(result.output, {}, canRunTasks);
    return {
      ...result,
      output: truncated.content,
      metadata: {
        ...result.metadata,
        truncated: truncated.truncated,
        ...(truncated.truncated && { outputPath: truncated.outputPath }),
      },
    };
  }

  /** `execute` with errors folded into the outcome the session layer stores on the tool part. */
  async run(tool: ToolDefinition, rawArgs: unknown, ctx: ToolContext): Promise<ToolOutcome> {
    try {
      return { status: 'completed', result: await this.execute(tool, rawArgs, ctx) };
    } catch (error) {
      if (ctx.abort.aborted) return { status: 'error', error: TOOL_ABORTED_ERROR, metadata: { interrupted: true } };
      return { status: 'error', error: error instanceof Error ? error.message : String(error) };
    }
  }
}
