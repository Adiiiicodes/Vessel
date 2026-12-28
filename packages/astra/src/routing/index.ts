// B2-R model routing (09-phase2-design.md section 5). Flag `routing.enabled`; policy in `experimental.astra.routing`:
//   { subagents: { explore: 'deepseek/deepseek-flash' }, maxEscalationsPerSession: 2, exploreParallel: 2 }
// Only SUBAGENT calls are routed: the main build agent never changes model mid-session (one session, one cache), compaction
// summaries stay on the main model (cache-safe fork beats flash-cold, 09 section 5.1), and the title is config-only
// (`small_model`). `subagents` is a per-agent-name map, so a future vision or plan critic agent routes by adding a key.
import path from 'node:path';
import { parseModel } from '../agents/table.js';

export interface ModelRef {
  providerID: string;
  modelID: string;
}

export interface RoutingPolicy {
  /** subagent (agent name) -> model; `subagents` present in the config replaces the default map */
  subagents: Record<string, ModelRef>;
  /** after this many escalations in one parent session, its routed calls go straight to the caller's model */
  maxEscalationsPerSession: number;
  /** concurrent routed children per parent session (two-request cache rule: a burst on a cold family pays the prefix more than once) */
  exploreParallel: number;
}

export const DEFAULT_POLICY: RoutingPolicy = {
  subagents: { explore: { providerID: 'deepseek', modelID: 'deepseek-flash' } },
  maxEscalationsPerSession: 2,
  exploreParallel: 2,
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const posInt = (v: unknown, dflt: number, min: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= min ? v : dflt);

/** `features.raw.routing` to a policy; anything malformed keeps its default. */
export function parseRoutingPolicy(raw: unknown): RoutingPolicy {
  if (!isRecord(raw)) return DEFAULT_POLICY;
  let subagents = DEFAULT_POLICY.subagents;
  if (isRecord(raw['subagents'])) {
    subagents = {};
    for (const [name, ref] of Object.entries(raw['subagents'])) {
      if (typeof ref !== 'string') continue;
      const model = parseModel(ref);
      if (model.providerID && model.modelID) subagents[name] = model;
    }
  }
  return {
    subagents,
    maxEscalationsPerSession: posInt(raw['maxEscalationsPerSession'], DEFAULT_POLICY.maxEscalationsPerSession, 0),
    exploreParallel: posInt(raw['exploreParallel'], DEFAULT_POLICY.exploreParallel, 1),
  };
}

export interface RouteGrant {
  model: ModelRef;
  /** give the concurrency slot back (idempotent) */
  release(): void;
}

export interface GuardContext {
  /** the instance directory: relative paths in the result resolve against it */
  directory: string;
  stat(filepath: string): Promise<unknown>;
}

const ASKS_FOR_FILES = /\b(files?|paths?|where|which|find|locate)\b/i;
const GARBLED = /\uFFFD|<[|｜]DSML|<tool_call>|<function_calls>/;

/** Candidate file paths in free text: absolute tokens as they are, relative ones (with a `/` and an extension, or a bare `name.ext`) against `directory`. */
export function citedPaths(text: string, directory: string): string[] {
  const out = new Set<string>();
  for (const token of text.split(/[\s`"'<>()[\],;]+/)) {
    const clean = token.replace(/(:\d+){1,2}$/, '').replace(/[.:!?*]+$/, '');
    if (!clean) continue;
    // a bare file name (`package.json`, `a.txt`) is relative to the instance directory: root-level files are the commonest answer
    if (!/[\\/]/.test(clean)) {
      if (/^[\w@-][\w@.-]*\.[A-Za-z0-9]{1,10}$/.test(clean)) out.add(path.resolve(directory, clean));
      continue;
    }
    if (path.isAbsolute(clean)) out.add(clean);
    else if (/\.\w+$/.test(clean) && !clean.includes('://')) out.add(path.resolve(directory, clean));
    if (out.size >= 20) break;
  }
  return [...out];
}

/**
 * Structural check of a routed subagent's result (09 section 5.2 guard 1), deterministic and free: empty or garbled text
 * fails; when the prompt asked for files, at least one cited path must exist. Returns the failure reason, or undefined.
 */
export async function checkSubagentResult(prompt: string, text: string, ctx: GuardContext): Promise<string | undefined> {
  const body = text.trim();
  if (body.length < 10) return 'empty';
  if (GARBLED.test(body)) return 'garbled';
  if (!ASKS_FOR_FILES.test(prompt)) return undefined;
  for (const candidate of citedPaths(body, ctx.directory)) if (await ctx.stat(candidate)) return undefined;
  return 'no_existing_path';
}

interface Slots {
  active: number;
  waiting: (() => void)[];
}

/** One per directory instance (`Phase2.routing`), only built when `routing.enabled` is on. */
export class Routing {
  /** set by the session runtime: whether the sealed config declares the model (an undeclared one would fail mid-run) */
  available: (ref: ModelRef) => boolean = () => true;
  private readonly escalations = new Map<string, number>();
  private readonly slots = new Map<string, Slots>();

  constructor(
    readonly policy: RoutingPolicy,
    private readonly log: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void = () => undefined,
  ) {}

  escalationCount(sessionID: string): number {
    return this.escalations.get(sessionID) ?? 0;
  }

  /** Counts one escalation of this parent session and returns the new count. */
  escalated(sessionID: string): number {
    const count = this.escalationCount(sessionID) + 1;
    this.escalations.set(sessionID, count);
    return count;
  }

  /**
   * The model for a subagent call of `sessionID`, or undefined (route nothing): not in the policy, the model is not declared
   * in the config, or the session used up its escalations. Waits for a concurrency slot; rejects when `signal` aborts.
   */
  async route(sessionID: string, agent: string, signal: AbortSignal): Promise<RouteGrant | undefined> {
    const model = this.policy.subagents[agent];
    if (!model || this.escalationCount(sessionID) >= this.policy.maxEscalationsPerSession) return undefined;
    if (!this.available(model)) {
      this.log('warn', 'routing: model not declared in the config, not routing', { agent, model: `${model.providerID}/${model.modelID}` });
      return undefined;
    }
    const slots = this.slots.get(sessionID) ?? { active: 0, waiting: [] };
    this.slots.set(sessionID, slots);
    if (slots.active >= this.policy.exploreParallel) {
      await new Promise<void>((resolve, reject) => {
        const wake = (): void => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = (): void => {
          slots.waiting = slots.waiting.filter((w) => w !== wake);
          reject(new Error('Task cancelled'));
        };
        if (signal.aborted) return onAbort();
        slots.waiting.push(wake);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    } else slots.active++;
    let released = false;
    return {
      model,
      release: () => {
        if (released) return;
        released = true;
        const next = slots.waiting.shift();
        if (next) next();
        else slots.active--;
      },
    };
  }
}
