// Phase 3 batch D1 (21-phase3-design.md, 18-research-round2.md C9/C10/C19): the production subagent roster.
// Flag `agents.roster`. The HOST declares the agents (reviewer, oracle, planner; explore already exists) in the sealed config, with
// their prompts, read-only permissions, `steps` and per-agent `reasoningEffort` (agent options reach only that agent's own requests,
// so a child session never touches the parent's cached prefix, E4). This module is the runtime half: budgets that the config cannot
// express (wall-clock timeout, output tokens per step), the per-parent concurrency cap, the "partial result" marker, and the parsers for
// the result contracts the host prompts demand. With the flag off nothing here is constructed and the runner behaves as before.

export interface RosterBudget {
  /** wall clock for one child run; on expiry the child is aborted and the caller gets what it had, behind the marker */
  timeoutMs: number;
  /** `max_tokens` of each child step (reasoning included on DeepSeek, so it is generous) */
  maxOutputTokens: number;
}

export const DEFAULT_BUDGETS: Readonly<Record<string, RosterBudget>> = {
  explore: { timeoutMs: 180_000, maxOutputTokens: 6_000 },
  planner: { timeoutMs: 300_000, maxOutputTokens: 10_000 },
  reviewer: { timeoutMs: 300_000, maxOutputTokens: 10_000 },
  oracle: { timeoutMs: 480_000, maxOutputTokens: 16_000 },
};

/** concurrent children per parent session (C19) */
export const DEFAULT_MAX_CONCURRENT = 3;

export interface RosterPolicy {
  maxConcurrent: number;
  budgets: Record<string, RosterBudget>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const posInt = (v: unknown, dflt: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : dflt);

/** `features.raw.roster` (`{ maxConcurrent, budgets: { oracle: { timeoutMs, maxOutputTokens } } }`) to a policy; anything malformed keeps its default. */
export function parseRosterPolicy(raw: unknown): RosterPolicy {
  const budgets: Record<string, RosterBudget> = { ...DEFAULT_BUDGETS };
  const given = isRecord(raw) && isRecord(raw['budgets']) ? raw['budgets'] : {};
  for (const [name, value] of Object.entries(given)) {
    if (!isRecord(value)) continue;
    const base = budgets[name] ?? { timeoutMs: 300_000, maxOutputTokens: 8_000 };
    budgets[name] = { timeoutMs: posInt(value['timeoutMs'], base.timeoutMs), maxOutputTokens: posInt(value['maxOutputTokens'], base.maxOutputTokens) };
  }
  return { maxConcurrent: posInt(isRecord(raw) ? raw['maxConcurrent'] : undefined, DEFAULT_MAX_CONCURRENT), budgets };
}

/** What the child's `postStep` hooks saw, for the marker and the per-child telemetry record. */
export interface ChildStats {
  steps: number;
  costUsd: number;
  servedModel?: string;
  lastFinish?: string;
}

interface Slots {
  active: number;
  waiting: (() => void)[];
}

/** One per directory instance, only built with `agents.roster` (`Phase2.roster`). */
export class Roster {
  private readonly slots = new Map<string, Slots>();
  private readonly children = new Map<string, ChildStats>();
  constructor(readonly policy: RosterPolicy = parseRosterPolicy(undefined)) {}

  budget(agent: string): RosterBudget | undefined {
    return this.policy.budgets[agent];
  }

  maxOutputTokens(agent: string): number | undefined {
    return this.policy.budgets[agent]?.maxOutputTokens;
  }

  /** Called from the child session's `postStep` (builtin/roster.ts). */
  noteStep(childSessionID: string, step: { costUsd: number; servedModel?: string | undefined; finish: string }): void {
    const stats = this.children.get(childSessionID) ?? { steps: 0, costUsd: 0 };
    stats.steps++;
    stats.costUsd += step.costUsd;
    if (step.servedModel) stats.servedModel = step.servedModel;
    stats.lastFinish = step.finish;
    this.children.set(childSessionID, stats);
  }

  stats(childSessionID: string): ChildStats {
    return this.children.get(childSessionID) ?? { steps: 0, costUsd: 0 };
  }

  /** Waits for one of the parent's `maxConcurrent` child slots; the returned release is idempotent. Rejects when `signal` aborts while waiting. */
  async acquire(parentSessionID: string, signal: AbortSignal): Promise<() => void> {
    const slots = this.slots.get(parentSessionID) ?? { active: 0, waiting: [] };
    this.slots.set(parentSessionID, slots);
    if (slots.active >= this.policy.maxConcurrent) {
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
    return () => {
      if (released) return;
      released = true;
      const next = slots.waiting.shift();
      if (next) next(); // the slot passes straight to the next waiter
      else slots.active--;
    };
  }
}

/** First line of a result whose budget ran out; callers (and the model) can match on the prefix. */
export const PARTIAL_PREFIX = '[subagent budget exhausted:';
export const partialMarker = (reason: string): string => `${PARTIAL_PREFIX} ${reason}. The result below is partial.]`;

// ---- result contracts: the headings the host prompts demand (src/services/controller/astra-config.ts) ----

export const REVIEWER_HEADINGS = ['VERDICT', 'FINDINGS', 'UNMET BRIEF ITEMS', 'CHECKED'] as const;
export const ORACLE_HEADINGS = ['DIAGNOSIS', 'EVIDENCE', 'FIX PLAN', 'CONFIDENCE', 'IF WRONG'] as const;
export const PLANNER_HEADINGS = ['PAGES', 'SHARED', 'ORDER', 'RISKS'] as const;

/** `HEADING:` at the start of a line (markdown bold or `#` tolerated) up to the next known heading. Missing headings are absent from the result. */
export function parseSections(text: string, headings: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  let current: string | undefined;
  for (const line of text.split('\n')) {
    const match = /^\s*(?:#+\s*)?(?:\*\*)?([A-Z][A-Z ]+?)(?:\*\*)?\s*:(?:\*\*)?\s*(.*)$/.exec(line);
    const heading = match?.[1] && headings.includes(match[1]) ? match[1] : undefined;
    if (heading) {
      current = heading;
      out[heading] = match?.[2] ?? '';
    } else if (current) out[current] += `\n${line}`;
  }
  for (const key of Object.keys(out)) out[key] = (out[key] ?? '').trim();
  return out;
}

const bullets = (body: string | undefined): string[] =>
  (body ?? '').split('\n').map((l) => l.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim()).filter((l) => l !== '' && !/^none\.?$/i.test(l));

export interface ReviewFinding {
  severity: 'blocker' | 'major' | 'minor';
  text: string;
}

export interface ReviewResult {
  /** `malformed`: no parseable VERDICT; treat the whole text as unstructured advice */
  verdict: 'pass' | 'fail' | 'malformed';
  findings: ReviewFinding[];
  unmet: string[];
  checked: string[];
}

export function parseReview(text: string): ReviewResult {
  const sections = parseSections(text, REVIEWER_HEADINGS);
  const verdictWord = /^(pass|fail)\b/i.exec(sections['VERDICT'] ?? '')?.[1]?.toLowerCase();
  const findings = bullets(sections['FINDINGS']).map((line): ReviewFinding => {
    const severity = /\[(?:severity:\s*)?(blocker|major|minor)\]/i.exec(line)?.[1]?.toLowerCase() as ReviewFinding['severity'] | undefined;
    return { severity: severity ?? 'major', text: line.replace(/\[(?:severity:\s*)?(?:blocker|major|minor)\]\s*/i, '') };
  });
  const verdict = verdictWord === 'pass' || verdictWord === 'fail' ? verdictWord : 'malformed';
  return { verdict, findings, unmet: bullets(sections['UNMET BRIEF ITEMS']), checked: (sections['CHECKED'] ?? '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean) };
}

export interface OracleResult {
  diagnosis: string;
  evidence: string[];
  plan: string[];
  confidence: 'high' | 'medium' | 'low' | 'unknown';
  ifWrong: string;
}

/** undefined when there is no DIAGNOSIS or no FIX PLAN: the answer is not usable as a plan. */
export function parseOracle(text: string): OracleResult | undefined {
  const s = parseSections(text, ORACLE_HEADINGS);
  const plan = bullets(s['FIX PLAN']);
  if (!s['DIAGNOSIS'] || plan.length === 0) return undefined;
  const confidence = /^(high|medium|low)\b/i.exec(s['CONFIDENCE'] ?? '')?.[1]?.toLowerCase();
  return { diagnosis: s['DIAGNOSIS'], evidence: bullets(s['EVIDENCE']), plan, confidence: (confidence as OracleResult['confidence'] | undefined) ?? 'unknown', ifWrong: s['IF WRONG'] ?? '' };
}
