import path from 'node:path';
import {
  fromConfig,
  merge,
  type PermissionAction,
  type PermissionConfig,
  type PermissionRuleset,
} from '../permission/index.js';
import { promptText, setText } from '../prompts/index.js';

export type AgentMode = 'subagent' | 'primary' | 'all';

export interface AgentInfo {
  name: string;
  description?: string | undefined;
  mode: AgentMode;
  native?: boolean | undefined;
  hidden?: boolean | undefined;
  topP?: number | undefined;
  temperature?: number | undefined;
  color?: string | undefined;
  /** flat rules, evaluated last-match-wins */
  permission: PermissionRuleset;
  /** pinned model; absent means "the model of the calling message" */
  model?: { providerID: string; modelID: string } | undefined;
  variant?: string | undefined;
  prompt?: string | undefined;
  options: Record<string, unknown>;
  steps?: number | undefined;
}

/** One entry of the sealed config's `agent` block, as written (tolerates the deprecated `tools` / `maxSteps`). */
export interface RawAgentConfig {
  name?: string;
  model?: string;
  variant?: string;
  temperature?: number;
  top_p?: number;
  prompt?: string;
  tools?: Record<string, boolean>;
  disable?: boolean;
  description?: string;
  mode?: AgentMode;
  hidden?: boolean;
  options?: Record<string, unknown>;
  color?: string;
  steps?: number;
  maxSteps?: number;
  permission?: PermissionConfig | PermissionAction;
  [extra: string]: unknown;
}

export interface AgentConfigSource {
  agent?: Record<string, RawAgentConfig> | undefined;
  /** the top-level `permission` block (merged after every agent's native rules) */
  permission?: PermissionConfig | PermissionAction | undefined;
  default_agent?: string | undefined;
}

export interface AgentPaths {
  /** `<data>/plans` lives below this */
  dataDir: string;
  tmpDir: string;
  /** directory holding truncated tool output; always readable */
  toolOutputDir: string;
  worktree: string;
  /** project-relative plan directory the plan agent may write to */
  planDir?: string;
}

export interface BuildAgentsInput {
  config: AgentConfigSource;
  paths: AgentPaths;
  /** directories that hold discovered skills (SkillCatalog#dirs); skill discovery runs first */
  skillDirs: string[];
  referenceDirs?: string[];
}

const KNOWN_KEYS = new Set([
  'name', 'model', 'variant', 'prompt', 'description', 'temperature', 'top_p', 'mode', 'hidden', 'color', 'steps',
  'maxSteps', 'options', 'permission', 'disable', 'tools',
]);

/** `provider/model/with/slashes` -> provider and model id (everything after the first slash). */
export function parseModel(model: string): { providerID: string; modelID: string } {
  const [providerID = '', ...rest] = model.split('/');
  return { providerID, modelID: rest.join('/') };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeDeep(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const current = out[key];
    out[key] = isPlainObject(current) && isPlainObject(value) ? mergeDeep(current, value) : value;
  }
  return out;
}

/**
 * Config-level normalisation of one agent: the deprecated `tools` map becomes permission entries (edit/write/patch
 * map to `edit`), explicit `permission` entries override those, `maxSteps` becomes `steps`, unknown keys move
 * into `options`.
 */
export function normalizeAgentConfig(raw: RawAgentConfig): {
  permission: PermissionConfig;
  options: Record<string, unknown>;
  steps?: number;
} {
  const options: Record<string, unknown> = { ...raw.options };
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_KEYS.has(key)) options[key] = value;
  }
  const permission: PermissionConfig = {};
  for (const [tool, enabled] of Object.entries(raw.tools ?? {})) {
    const action: PermissionAction = enabled ? 'allow' : 'deny';
    if (tool === 'write' || tool === 'edit' || tool === 'patch') permission['edit'] = action;
    else permission[tool] = action;
  }
  const own = raw.permission;
  Object.assign(permission, typeof own === 'string' ? { '*': own } : own);
  const steps = raw.steps ?? raw.maxSteps;
  return { permission, options, ...(steps !== undefined ? { steps } : {}) };
}

/**
 * The agent table: seven native agents plus whatever the sealed config defines or overrides (48 in our
 * deployment). Per-agent rules are assembled as
 *
 *   defaults ++ native rules ++ top-level config permission ++ config agent permission ++ tool-output allow
 *
 * and evaluated last-match-wins, which has consequences that are relied upon: the host's top-level
 * `edit: allow` comes after the plan agent's `edit: deny` (so plan is not read-only at the rule layer), and its
 * `external_directory "*": deny` overrides the default tmp/skill allows (only the tool-output dir stays open).
 */
export class AgentTable {
  private readonly agents = new Map<string, AgentInfo>();

  constructor(private readonly input: BuildAgentsInput) {
    const { paths } = input;
    const truncateGlob = path.join(paths.toolOutputDir, '*');
    const whitelisted = [
      truncateGlob,
      path.join(paths.tmpDir, '*'),
      ...input.skillDirs.map((dir) => path.join(dir, '*')),
      ...(input.referenceDirs ?? []).map((dir) => path.join(dir, '*')),
    ];
    const readonlyExternal: Record<string, PermissionAction> = {
      '*': 'ask',
      ...Object.fromEntries(whitelisted.map((dir) => [dir, 'allow' as const])),
    };

    const defaults = fromConfig({
      '*': 'allow',
      doom_loop: 'ask',
      external_directory: {
        '*': 'ask',
        ...Object.fromEntries(whitelisted.map((dir) => [dir, 'allow' as const])),
      },
      question: 'deny',
      plan_enter: 'deny',
      plan_exit: 'deny',
      // mirrors the Node.gitignore pattern for .env files
      read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask', '*.env.example': 'allow' },
    });
    const user = fromConfig(input.config.permission ?? {});
    const planDir = paths.planDir ?? path.join('.astra', 'plans');
    const denyAll = fromConfig({ '*': 'deny' });

    const natives: AgentInfo[] = [
      {
        name: 'build',
        description: 'The default agent. Executes tools based on configured permissions.',
        options: {},
        permission: merge(defaults, fromConfig({ question: 'allow', plan_enter: 'allow' }), user),
        mode: 'primary',
        native: true,
      },
      {
        name: 'plan',
        description: 'Plan mode. Disallows all edit tools.',
        options: {},
        permission: merge(
          defaults,
          fromConfig({
            question: 'allow',
            plan_exit: 'allow',
            task: { general: 'deny' },
            external_directory: { [path.join(paths.dataDir, 'plans', '*')]: 'allow' },
            edit: {
              '*': 'deny',
              [path.join(planDir, '*.md')]: 'allow',
              [path.relative(paths.worktree, path.join(paths.dataDir, 'plans', '*.md'))]: 'allow',
            },
          }),
          user,
        ),
        mode: 'primary',
        native: true,
      },
      {
        name: 'general',
        description:
          setText('agents/general.description.txt', 'General-purpose agent for researching complex questions and executing multi-step tasks. Use this agent to execute multiple units of work in parallel.'),
        permission: merge(defaults, fromConfig({ todowrite: 'deny' }), user),
        options: {},
        mode: 'subagent',
        native: true,
      },
      {
        name: 'explore',
        permission: merge(
          defaults,
          fromConfig({
            '*': 'deny',
            grep: 'allow',
            glob: 'allow',
            list: 'allow',
            bash: 'allow',
            webfetch: 'allow',
            websearch: 'allow',
            read: 'allow',
            external_directory: readonlyExternal,
          }),
          user,
        ),
        description:
          setText('agents/explore.description.txt', 'Fast agent specialized for exploring codebases. Use this when you need to quickly find files by patterns (eg. "src/components/**/*.tsx"), search code for keywords (eg. "API endpoints"), or answer questions about the codebase (eg. "how do API endpoints work?"). When calling this agent, specify the desired thoroughness level: "quick" for basic searches, "medium" for moderate exploration, or "very thorough" for comprehensive analysis across multiple locations and naming conventions.'),
        prompt: promptText('agents/explore.txt'),
        options: {},
        mode: 'subagent',
        native: true,
      },
      {
        name: 'compaction',
        mode: 'primary',
        native: true,
        hidden: true,
        prompt: promptText('agents/compaction.txt'),
        permission: merge(defaults, denyAll, user),
        options: {},
      },
      {
        name: 'title',
        mode: 'primary',
        options: {},
        native: true,
        hidden: true,
        temperature: 0.5,
        permission: merge(defaults, denyAll, user),
        prompt: promptText('agents/title.txt'),
      },
      {
        name: 'summary',
        mode: 'primary',
        options: {},
        native: true,
        hidden: true,
        permission: merge(defaults, denyAll, user),
        prompt: promptText('agents/summary.txt'),
      },
    ];
    for (const agent of natives) this.agents.set(agent.name, agent);

    for (const [key, value] of Object.entries(input.config.agent ?? {})) {
      if (value.disable) {
        this.agents.delete(key);
        continue;
      }
      let item = this.agents.get(key);
      if (!item) {
        item = { name: key, mode: 'all', permission: merge(defaults, user), options: {}, native: false };
        this.agents.set(key, item);
      }
      const normalized = normalizeAgentConfig(value);
      if (value.model) item.model = parseModel(value.model);
      item.variant = value.variant ?? item.variant;
      item.prompt = value.prompt ?? item.prompt;
      item.description = value.description ?? item.description;
      item.temperature = value.temperature ?? item.temperature;
      item.topP = value.top_p ?? item.topP;
      item.mode = value.mode ?? item.mode;
      item.color = value.color ?? item.color;
      item.hidden = value.hidden ?? item.hidden;
      item.name = value.name ?? item.name;
      item.steps = normalized.steps ?? item.steps;
      item.options = mergeDeep(item.options, normalized.options);
      item.permission = merge(item.permission, fromConfig(normalized.permission));
    }

    // The tool-output dir stays readable unless a rule denies exactly that glob.
    for (const agent of this.agents.values()) {
      const explicit = agent.permission.some(
        (rule) => rule.permission === 'external_directory' && rule.action === 'deny' && rule.pattern === truncateGlob,
      );
      if (explicit) continue;
      agent.permission = merge(agent.permission, fromConfig({ external_directory: { [truncateGlob]: 'allow' } }));
    }
  }

  get(name: string): AgentInfo | undefined {
    return this.agents.get(name);
  }

  /** The default agent first, the rest by name. */
  list(): AgentInfo[] {
    const defaultName = this.input.config.default_agent ?? 'build';
    return [...this.agents.values()].sort((a, b) => {
      const aDefault = a.name === defaultName;
      const bDefault = b.name === defaultName;
      if (aDefault !== bDefault) return aDefault ? -1 : 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
  }

  defaultInfo(): AgentInfo {
    const configured = this.input.config.default_agent;
    if (configured) {
      const agent = this.agents.get(configured);
      if (!agent) throw new Error(`default agent "${configured}" not found`);
      if (agent.mode === 'subagent') throw new Error(`default agent "${configured}" is a subagent`);
      if (agent.hidden === true) throw new Error(`default agent "${configured}" is hidden`);
      return agent;
    }
    const visible = [...this.agents.values()].find((agent) => agent.mode !== 'subagent' && agent.hidden !== true);
    if (!visible) throw new Error('no primary visible agent found');
    return visible;
  }

  defaultAgent(): string {
    return this.defaultInfo().name;
  }

  /**
   * Rules for a child session started by the task tool: the parent session's `external_directory` and deny rules
   * carry over, `todowrite` and `task` are denied unless the subagent's own rules mention them.
   */
  static subagentSessionPermission(input: {
    parentSessionPermission: PermissionRuleset;
    subagent: Pick<AgentInfo, 'permission'>;
  }): PermissionRuleset {
    const canTask = input.subagent.permission.some((rule) => rule.permission === 'task');
    const canTodo = input.subagent.permission.some((rule) => rule.permission === 'todowrite');
    return [
      ...input.parentSessionPermission.filter((rule) => rule.permission === 'external_directory' || rule.action === 'deny'),
      ...(canTodo ? [] : [{ permission: 'todowrite', pattern: '*', action: 'deny' as const }]),
      ...(canTask ? [] : [{ permission: 'task', pattern: '*', action: 'deny' as const }]),
    ];
  }
}
