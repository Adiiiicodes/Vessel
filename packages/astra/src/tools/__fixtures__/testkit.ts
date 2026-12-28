// Shared scaffolding for the tool tests (no vitest import: tests pass it plain data).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInstructionResolver, type SkillInfo, type ToolDeps } from '../deps.js';
import { defaultToolPaths } from '../support.js';
import { OutputTruncator } from '../truncate.js';
import type {
  Metadata,
  SubagentRequest,
  SubagentResult,
  TodoItem,
  ToolContext,
  ToolMessage,
  ToolPermissionRequest,
  ToolResult,
  WatcherEvent,
} from '../types.js';

export interface Harness {
  dir: string;
  ctx: ToolContext;
  asks: ToolPermissionRequest[];
  edited: string[];
  watcher: Array<{ file: string; event: WatcherEvent }>;
  metadataCalls: Array<{ title?: string; metadata?: Metadata }>;
  todos: TodoItem[][];
  controller: AbortController;
  messages: ToolMessage[];
  outputDir: string;
  deps: ToolDeps;
}

export function makeTempDir(prefix = 'astra-tools-'): string {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** rg from PATH, else ASTRA_TEST_RG, else undefined (rg-dependent tests skip). */
export function findRg(): string | undefined {
  const candidates = [process.env['ASTRA_TEST_RG'], 'rg'].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { stdio: 'ignore' });
    if (probe.status === 0) return candidate;
  }
  return undefined;
}

export function makeHarness(options: {
  skills?: Record<string, SkillInfo>;
  ask?: (request: ToolPermissionRequest) => Promise<void>;
  runSubagent?: (request: SubagentRequest) => Promise<SubagentResult>;
  limits?: { maxLines?: number; maxBytes?: number };
  worktree?: string;
  bashDefaultTimeoutMs?: number;
} = {}): Harness {
  const dir = makeTempDir();
  const outputDir = makeTempDir('astra-output-');
  const controller = new AbortController();
  const asks: ToolPermissionRequest[] = [];
  const edited: string[] = [];
  const watcher: Array<{ file: string; event: WatcherEvent }> = [];
  const metadataCalls: Array<{ title?: string; metadata?: Metadata }> = [];
  const todos: TodoItem[][] = [];
  const messages: ToolMessage[] = [];
  const skills = options.skills ?? {};

  const truncator = new OutputTruncator(outputDir, options.limits);
  const deps: ToolDeps = {
    truncator,
    paths: { ...defaultToolPaths(), toolOutputDir: outputDir },
    rg: findRg() ?? 'rg',
    bashDefaultTimeoutMs: options.bashDefaultTimeoutMs ?? 120_000,
    skills: {
      require(name) {
        const found = skills[name];
        if (!found) {
          throw new Error(`Skill "${name}" not found. Available skills: ${Object.keys(skills).sort().join(', ') || 'none'}`);
        }
        return found;
      },
    },
    instructions: createInstructionResolver({ directory: dir }),
    env: { ...process.env },
    hasAgent: (name) => name === 'explore' || name === 'general',
  };

  const ctx: ToolContext = {
    sessionID: 'ses_test',
    messageID: 'msg_test',
    agent: 'build',
    callID: 'call_1',
    abort: controller.signal,
    directory: dir,
    worktree: options.worktree ?? dir,
    messages,
    metadata(input) {
      metadataCalls.push(input);
    },
    askQuestion: () => Promise.resolve([]),
    async ask(request) {
      asks.push(request);
      await options.ask?.(request);
    },
    fileEdited(file) {
      edited.push(file);
    },
    fileWatcherUpdated(file, event) {
      watcher.push({ file, event });
    },
    async updateTodos(list) {
      todos.push(list);
    },
    async runSubagent(request) {
      if (!options.runSubagent) throw new Error('runSubagent not provided');
      return options.runSubagent(request);
    },
  };

  return { dir, ctx, asks, edited, watcher, metadataCalls, todos, controller, messages, outputDir, deps };
}

/** A completed tool part as the session layer stores it, wrapped in a message. */
export function toolMessage(input: {
  messageID: string;
  callID: string;
  tool: string;
  args?: Record<string, unknown>;
  output?: string;
  metadata?: Metadata;
  compacted?: boolean;
}): ToolMessage {
  return {
    info: { id: input.messageID, role: 'assistant' },
    parts: [
      {
        type: 'tool',
        tool: input.tool,
        callID: input.callID,
        state: {
          status: 'completed',
          input: input.args ?? {},
          output: input.output ?? '',
          ...(input.metadata ? { metadata: input.metadata } : {}),
          time: { start: 1, end: 2, ...(input.compacted ? { compacted: 3 } : {}) },
        },
      },
    ],
  };
}

export const outputOf = (result: ToolResult): string => result.output;
