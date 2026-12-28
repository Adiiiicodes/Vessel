// Shared shapes of the session layer: the options a runtime is built from and the per-directory services it keeps.
import type { AgentTable } from '../agents/index.js';
import type { ResolvedConfig } from '../config/index.js';
import type { Compaction } from '../context/index.js';
import type { InstructionFs } from '../llm/index.js';
import type { PermissionService } from '../permission/index.js';
import type { Installer, Phase2 } from '../phase2/index.js';
import type { Instance, ServerContext } from '../server/index.js';
import type { SubagentRunner } from '../subagent/index.js';
import type { SkillCatalog } from '../skills/index.js';
import type { MessageWithParts } from '../store/index.js';
import type { ToolPaths, ToolRegistry } from '../tools/index.js';
import type { SessionOps } from './ops.js';
import type { Runner } from './runner.js';

export type LogLevel = 'info' | 'warn' | 'error';

export interface SessionRuntimeOptions {
  ctx: ServerContext;
  /** process environment: provider API keys are read from it (default `process.env`) */
  env?: NodeJS.ProcessEnv;
  /** replaces the global fetch for every provider call, title included (tests replay captured streams here) */
  fetch?: typeof fetch;
  /** build version shown in the provider User-Agent */
  version?: string;
  /** home directory for instruction and skill discovery (default `os.homedir()`) */
  home?: string;
  /** ripgrep executable (default `rg`) */
  rg?: string;
  /** shell for the bash tool (default `$SHELL`, else `bash`) */
  shell?: string;
  /** tool scratch directories (default: derived from `XDG_DATA_HOME`) */
  toolPaths?: ToolPaths;
  /** git worktree root of a directory; Astra has no git detection, so the default is "/" like a non-git workspace */
  worktree?: (directory: string) => string;
  instructionFs?: InstructionFs;
  /** retry back-off sleeper (tests shorten it) */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => Date;
  log?: (level: LogLevel, message: string, data?: Record<string, unknown>) => void;
  /** registers extra Phase 2 hooks on every new directory instance (the test seam; built-in modules install themselves) */
  phase2Hooks?: Installer;
}

/** Everything one directory instance needs, built on its first prompt and dropped with the instance. */
export interface InstanceState {
  instance: Instance;
  ops: SessionOps;
  config: ResolvedConfig;
  worktree: string;
  skills: SkillCatalog;
  agents: AgentTable;
  registry: ToolRegistry;
  permissions: PermissionService;
  compaction: Compaction;
  /** Phase 2 flags, hook registry and request stash of this instance (09-phase2-design.md section 7) */
  phase2: Phase2;
  /** the change-summary side call (always empty: snapshots are dropped) */
  summarize(input: { sessionID: string; messageID: string }): Promise<void>;
  /** binds the task tool's child-session runner to one tool call */
  subagent: SubagentRunner;
  runners: Map<string, Runner<MessageWithParts>>;
  /** the user message whose change summary is still owed after the run went idle */
  trailingSummary: Map<string, string>;
  /** aborts title side calls when the instance is disposed */
  titleAbort: AbortController;
  /** instruction files already carried by the system prompt (the read tool must not attach them again) */
  systemPaths(): Promise<Set<string>>;
}
