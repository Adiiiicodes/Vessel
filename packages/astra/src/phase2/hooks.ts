// Hook registry (09-phase2-design.md section 7.1). Built-in Phase 2 features (telemetry now; prefix freeze, stuck, verify,
// routing later) are hooks, so a feature never edits the hot files again. Rules:
//  - hooks of one point run in registration order, one at a time;
//  - a hook that throws or exceeds its deadline is logged and skipped, the turn goes on;
//  - each call gets its own AbortSignal that fires when the turn aborts OR the hook times out;
//  - hooks never mutate stored history: they return values or call `ctx.append()` (a persisted synthetic user message);
//  - call sites guard with `has(point)` (synchronous), so with no hook registered nothing is awaited and nothing runs.
import type { ModelMessage } from 'ai';
import type { FinishReason } from '../llm/index.js';
import type { LlmTool } from '../llm/types.js';
import type { MessageWithParts, Store, TokenUsage } from '../store/index.js';
import type { ToolResult } from '../tools/types.js';
import type { Features } from './features.js';

export interface HookContext {
  sessionID: string;
  agent: string;
  model: { providerID: string; modelID: string };
  /** the loop's step counter inside this `runLoop` (0 outside the loop, e.g. compaction) */
  step: number;
  /** turn abort OR this hook's deadline */
  signal: AbortSignal;
  /** read-only view of the stored history */
  messages(): readonly MessageWithParts[];
  /** persist a synthetic user message (text part `synthetic: true`) the next step will see */
  append(text: string, meta?: { kind: string }): void;
  /** publish an additive bus event (a new `type` needs no change to events/types.ts) */
  emit(type: string, properties: Record<string, unknown>): void;
  features: Features;
  /** the session store, for modules that persist their own state (B1-A prefix freeze); absent in hand-built test contexts */
  store?: Store;
  /** Ends the current turn like a provider error: `info.error` set, `session.error` published once, pending tools finalised, loop out, status idle. Set by the step processor (preTool/postTool/postStep). */
  abortTurn?(error: { name: 'StuckLoopError'; data: { message: string } }): void;
  /** present only when `experimental.astra.budget` is configured */
  budget?: { spentUsd: number; softUsd?: number; hardUsd?: number };
}

export type ToolCallInfo = { tool: string; args: unknown; callID: string };

export interface StepToolCall {
  tool: string;
  ok: boolean;
  error?: string;
  durationMs?: number;
}

/** What `postStep` receives: the finished step (`kind` summary = compaction summary, child = a subagent session's step). */
export interface StepReport {
  /** `fork-worker` = a step of an orchestration worker (docs/astra-rebuild/24), a child that is a true fork of its parent */
  kind: 'step' | 'summary' | 'child' | 'fork-worker';
  messageID: string;
  finish: FinishReason;
  tokens: TokenUsage;
  costUsd: number;
  /** DeepSeek `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` (= `tokens.cache.read` / `tokens.input`) */
  hit: number;
  miss: number;
  /** the model the provider served, when it said */
  servedModel?: string;
  requestedAt: number;
  respondedAt: number;
  durationMs: number;
  toolCalls: StepToolCall[];
  /** the request this step sent: system text, the tools that were sent (active, sorted, no `invalid`), and the history */
  request: { system: string; tools: readonly LlmTool[]; messages: readonly ModelMessage[] };
}

type Maybe<T> = T | void | Promise<T | void>;
export interface PrepareRequest {
  system: string;
  tools: LlmTool[];
  messages: ModelMessage[];
}

export interface Hooks {
  /** before each main-step provider request: may replace system/tools/messages (first defined value per field wins) */
  requestPrepare?(ctx: HookContext, req: PrepareRequest): Maybe<Partial<PrepareRequest>>;
  preTool?(ctx: HookContext, call: ToolCallInfo): Maybe<{ deny?: string }>;
  postTool?(ctx: HookContext, call: ToolCallInfo & { result: ToolResult | { error: string }; ms: number }): Maybe<void>;
  preStep?(ctx: HookContext): Maybe<void>;
  postStep?(ctx: HookContext, step: StepReport): Maybe<void>;
  /** the loop is about to end on a non-tool-calls finish: `{continue: true}` keeps it running, but only if the hook appended a message */
  stop?(ctx: HookContext, finish: { reason: FinishReason; text: string }): Maybe<{ continue: boolean; reason?: string }>;
  /** `skip` ends the compaction attempt (the loop stops); the pending compaction request is not retried */
  preCompaction?(ctx: HookContext, plan: { headTokens: number; fork: boolean }): Maybe<{ skip?: boolean }>;
  postCompaction?(ctx: HookContext, result: { summaryTokens: number; cost: number }): Maybe<void>;
}

export type HookPoint = keyof Hooks;
export const DEFAULT_HOOK_TIMEOUT_MS = 2_000;
export const STOP_HOOK_TIMEOUT_MS = 120_000;

type Log = (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;
interface Entry {
  name: string;
  hooks: Hooks;
  timeoutMs: number | undefined;
}

export class HookRegistry {
  private entries: Entry[] = [];

  constructor(private readonly log?: Log) {}

  /** Returns the unregister function. Hooks of one registration share `timeoutMs` (default 2 s, 120 s for `stop`). */
  register(name: string, hooks: Hooks, opts?: { timeoutMs?: number }): () => void {
    const entry: Entry = { name, hooks, timeoutMs: opts?.timeoutMs };
    this.entries.push(entry);
    return () => {
      this.entries = this.entries.filter((e) => e !== entry);
    };
  }

  /** Synchronous: whether any registered module has this hook. Call sites await nothing when it is false. */
  has(point: HookPoint): boolean {
    return this.entries.some((e) => e.hooks[point] !== undefined);
  }

  /** Every non-undefined result of the point, in registration order; failures are logged and skipped. */
  private async run<T>(point: HookPoint, ctx: HookContext, args: unknown[]): Promise<T[]> {
    const results: T[] = [];
    for (const entry of [...this.entries]) {
      const fn = entry.hooks[point] as ((ctx: HookContext, ...rest: unknown[]) => unknown) | undefined;
      if (!fn) continue;
      const timeoutMs = entry.timeoutMs ?? (point === 'stop' ? STOP_HOOK_TIMEOUT_MS : DEFAULT_HOOK_TIMEOUT_MS);
      const controller = new AbortController();
      const onAbort = (): void => controller.abort();
      if (ctx.signal.aborted) controller.abort();
      else ctx.signal.addEventListener('abort', onAbort, { once: true });
      let timer: NodeJS.Timeout | undefined;
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`timed out after ${timeoutMs} ms`));
          }, timeoutMs);
          timer.unref();
        });
        const value = (await Promise.race([Promise.resolve().then(() => fn.call(entry.hooks, { ...ctx, signal: controller.signal }, ...args)), deadline])) as T | undefined;
        if (value !== undefined) results.push(value);
      } catch (error) {
        this.log?.('warn', 'hook failed', { hook: entry.name, point, error: error instanceof Error ? error.message : String(error) });
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
      }
    }
    return results;
  }

  async requestPrepare(ctx: HookContext, req: PrepareRequest): Promise<Partial<PrepareRequest>> {
    const merged: Partial<PrepareRequest> = {};
    for (const patch of await this.run<Partial<PrepareRequest>>('requestPrepare', ctx, [req])) {
      if (merged.system === undefined && patch.system !== undefined) merged.system = patch.system;
      if (merged.tools === undefined && patch.tools !== undefined) merged.tools = patch.tools;
      if (merged.messages === undefined && patch.messages !== undefined) merged.messages = patch.messages;
    }
    return merged;
  }

  /** The first hook that denies wins. */
  async preTool(ctx: HookContext, call: ToolCallInfo): Promise<{ deny: string } | undefined> {
    for (const verdict of await this.run<{ deny?: string }>('preTool', ctx, [call])) if (verdict.deny !== undefined) return { deny: verdict.deny };
    return undefined;
  }

  async postTool(ctx: HookContext, call: ToolCallInfo & { result: ToolResult | { error: string }; ms: number }): Promise<void> {
    await this.run('postTool', ctx, [call]);
  }

  async preStep(ctx: HookContext): Promise<void> {
    await this.run('preStep', ctx, []);
  }

  async postStep(ctx: HookContext, step: StepReport): Promise<void> {
    await this.run('postStep', ctx, [step]);
  }

  /** `continue` if any hook asked for it; `reason` is the first one given. */
  async stop(ctx: HookContext, finish: { reason: FinishReason; text: string }): Promise<{ continue: boolean; reason?: string }> {
    const verdicts = (await this.run<{ continue: boolean; reason?: string }>('stop', ctx, [finish])).filter((v) => v.continue);
    const reason = verdicts.find((v) => v.reason !== undefined)?.reason;
    return { continue: verdicts.length > 0, ...(reason === undefined ? {} : { reason }) };
  }

  async preCompaction(ctx: HookContext, plan: { headTokens: number; fork: boolean }): Promise<{ skip: boolean }> {
    return { skip: (await this.run<{ skip?: boolean }>('preCompaction', ctx, [plan])).some((v) => v.skip === true) };
  }

  async postCompaction(ctx: HookContext, result: { summaryTokens: number; cost: number }): Promise<void> {
    await this.run('postCompaction', ctx, [result]);
  }
}
