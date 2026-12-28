// Stuck-loop detector (09-phase2-design.md section 6.1). Pure bookkeeping, no model calls: `observe` records finished
// tool calls (the `postTool` hook), `take` turns what it saw into at most one escalation per step (the `postStep` hook).
// The existing per-message doom_loop ask in session/processor.ts is a different, unchanged mechanism.
import { createHash } from 'node:crypto';

export interface StuckConfig {
  /** same signature (tool, args, result, exit code) this many times inside `window` calls */
  repeat: number;
  window: number;
  /** same tool and args failing this many times inside `window` calls */
  failures: number;
  /** A,B,A,B... alternation for this many cycles (2 calls each) */
  pingPongCycles: number;
  /** same file read this many times with unchanged content and no write in between */
  readChurn: number;
  /** edits that undo an earlier edit of the same file (or rewrite it with earlier content) */
  oscillations: number;
  /** a trigger within this many steps of the previous one escalates, later ones start over at the nudge */
  escalationWindow: number;
  /** the escalation level that aborts the turn (1 nudge, 2 stronger nudge, 3 abort) */
  maxEscalations: number;
  /** extra tool ids that legitimately repeat */
  polling: string[];
}

export const STUCK_DEFAULTS: StuckConfig = {
  repeat: 4,
  window: 12,
  failures: 3,
  pingPongCycles: 6,
  readChurn: 3,
  oscillations: 2,
  escalationWindow: 8,
  maxEscalations: 3,
  polling: [],
};

/** `experimental.astra.stuck`: any key that is not a positive integer (or a string list for `polling`) keeps its default. */
export function parseStuckConfig(raw: unknown): StuckConfig {
  const block = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const out: StuckConfig = { ...STUCK_DEFAULTS, polling: [] };
  for (const key of Object.keys(STUCK_DEFAULTS) as Array<keyof StuckConfig>) {
    const value = block[key];
    if (key === 'polling') {
      if (Array.isArray(value)) out.polling = value.filter((v): v is string => typeof v === 'string');
    } else if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
      (out as unknown as Record<string, number>)[key] = value;
    }
  }
  return out;
}

export type StuckKind = 'repeat' | 'failure' | 'pingpong' | 'read-churn' | 'oscillation';

export interface ToolObservation {
  tool: string;
  args: unknown;
  /** false for a thrown error or a non-zero bash exit */
  ok: boolean;
  /** result text (or error text) */
  output: string;
  /** bash exit code */
  exit?: number | null | undefined;
}

export interface StuckVerdict {
  /** 1 nudge, 2 stronger nudge, `maxEscalations` abort */
  level: number;
  kind: StuckKind;
  tool: string;
  count: number;
  /** files or commands involved */
  subjects: string[];
  abort: boolean;
  message: string;
}

/** bash commands that are polled on purpose (09 section 6.1 exemptions) */
const EXEMPT_BASH = /^(sleep|tail -f|curl .*(localhost|127\.0\.0\.1)|ps |lsof|cat .*\.log)/;
const WRITERS = new Set(['edit', 'write', 'apply_patch', 'multiedit', 'write_files']);
const IGNORED_ARGS = new Set(['timeout', 'description']);

const hash = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 16);

function normalize(value: unknown): unknown {
  if (typeof value === 'string') return value.trim().replace(/\\/g, '/');
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !IGNORED_ARGS.has(key))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, v]) => [key, normalize(v)]),
    );
  }
  return value;
}

const field = (args: unknown, name: string): string | undefined => {
  const value = typeof args === 'object' && args !== null ? (args as Record<string, unknown>)[name] : undefined;
  return typeof value === 'string' ? value : undefined;
};

/** the file a call is about, or the (shortened) bash command */
function subjectOf(tool: string, args: unknown): string {
  const file = field(args, 'filePath') ?? field(args, 'path');
  if (file) return String(normalize(file));
  const command = field(args, 'command');
  if (command) return command.trim().slice(0, 120);
  return tool;
}

interface Call {
  tool: string;
  key: string;
  sig: string;
  ok: boolean;
  subject: string;
}

const SUGGESTION: Record<StuckKind, string> = {
  repeat: 'the result will not change, so use a different tool, different arguments, or re-read what you already have before acting',
  failure: 'it fails every time, so read the error, fix the cause (missing file, bad flag, wrong directory) or try another approach',
  pingpong: 'you are alternating between the same two calls, so stop and decide which result you actually need, then act on it',
  'read-churn': 'the file has not changed since you last read it, so use what you already read and move on to editing or the next file',
  oscillation: 'your edits keep undoing each other, so settle on one version of the change and stop rewriting it',
};

export class StuckDetector {
  private calls: Call[] = [];
  private reads = new Map<string, { hash: string; count: number }>();
  private edits = new Map<string, { old: string; neu: string }[]>();
  private writes = new Map<string, string[]>();
  private oscillated = new Map<string, number>();
  private pending: { kind: StuckKind; call: Call; count: number } | undefined;
  private level = 0;
  private lastStep = -Infinity;

  constructor(private readonly config: StuckConfig) {}

  /** Whether a call is exempt from the signature window (polling is not a loop). */
  exempt(tool: string, args: unknown): boolean {
    if (this.config.polling.includes(tool)) return true;
    return tool === 'bash' && EXEMPT_BASH.test((field(args, 'command') ?? '').trim());
  }

  /** Records a finished call; the first trigger of a step is kept for `take`. */
  observe(obs: ToolObservation): void {
    if (this.exempt(obs.tool, obs.args)) return;
    const { config } = this;
    const norm = JSON.stringify(normalize(obs.args)) ?? '';
    const call: Call = {
      tool: obs.tool,
      key: `${obs.tool}\0${norm}`,
      sig: `${obs.tool}\0${norm}\0${hash(obs.output.slice(0, 2048))}\0${obs.exit ?? ''}`,
      ok: obs.ok,
      subject: subjectOf(obs.tool, obs.args),
    };
    this.calls.push(call);
    const keep = Math.max(config.window, 2 * config.pingPongCycles);
    if (this.calls.length > keep) this.calls.splice(0, this.calls.length - keep);
    if (WRITERS.has(obs.tool)) this.reads.clear();
    if (this.pending) return;

    const recent = this.calls.slice(-config.window);
    const same = recent.filter((c) => c.sig === call.sig).length;
    const failed = obs.ok ? 0 : recent.filter((c) => c.key === call.key && !c.ok).length;
    const trigger = (kind: StuckKind, count: number): void => {
      this.pending = { kind, call, count };
    };

    if (failed >= config.failures) return trigger('failure', failed);
    if (same >= config.repeat) return trigger('repeat', same);
    if (this.pingPong()) return trigger('pingpong', config.pingPongCycles * 2);
    if (obs.tool === 'read' && obs.ok) {
      const seen = this.reads.get(call.subject);
      const h = hash(obs.output);
      const entry = seen && seen.hash === h ? { hash: h, count: seen.count + 1 } : { hash: h, count: 1 };
      this.reads.set(call.subject, entry);
      if (entry.count >= config.readChurn) return trigger('read-churn', entry.count);
    }
    if (obs.ok && this.oscillates(obs, call.subject) >= config.oscillations) return trigger('oscillation', config.oscillations + 1);
  }

  private pingPong(): boolean {
    const need = 2 * this.config.pingPongCycles;
    const tail = this.calls.slice(-need);
    // by call, not result: ping-pong with a changing output is the case the repeat window misses
    if (tail.length < need || tail[0]?.key === tail[1]?.key) return false;
    return tail.every((c, i) => c.key === tail[i % 2]?.key);
  }

  /** how many times this file has been flipped back to earlier content */
  private oscillates(obs: ToolObservation, file: string): number {
    if (obs.tool === 'edit') {
      const old = field(obs.args, 'oldString') ?? '';
      const neu = field(obs.args, 'newString') ?? '';
      const history = this.edits.get(file) ?? [];
      if (history.some((e) => e.old === neu && e.neu === old)) this.oscillated.set(file, (this.oscillated.get(file) ?? 0) + 1);
      this.edits.set(file, [...history, { old, neu }]);
    } else if (obs.tool === 'write') {
      const h = hash(field(obs.args, 'content') ?? '');
      const history = this.writes.get(file) ?? [];
      if (history.length > 0 && history[history.length - 1] !== h && history.includes(h)) this.oscillated.set(file, (this.oscillated.get(file) ?? 0) + 1);
      this.writes.set(file, [...history, h]);
    }
    return this.oscillated.get(file) ?? 0;
  }

  /** The escalation for the step that just finished, if a trigger fired. The window starts over after it. */
  take(step: number): StuckVerdict | undefined {
    const hit = this.pending;
    if (!hit) return undefined;
    this.pending = undefined;
    // ping-pong needs 2 x cycles calls to re-trigger, so the window is never shorter than that
    const gap = Math.max(this.config.escalationWindow, this.config.window, 2 * this.config.pingPongCycles);
    this.level = step - this.lastStep <= gap ? this.level + 1 : 1;
    this.lastStep = step;
    const subjects = [...new Set(this.calls.filter((c) => c.tool === hit.call.tool).map((c) => c.subject))].slice(-5);
    this.calls = [];
    this.reads.clear();
    this.edits.clear();
    this.writes.clear();
    this.oscillated.clear();

    const { level } = this;
    const abort = level >= this.config.maxEscalations;
    const what =
      hit.kind === 'failure'
        ? `You have run ${hit.call.tool} with the same arguments ${hit.count} times and it failed each time`
        : `You have run ${hit.call.tool} with the same arguments ${hit.count} times with the same result`;
    const message = abort
      ? `Stuck loop: ${hit.call.tool} (${hit.kind}) kept repeating after ${level - 1} warnings (${subjects.join(', ')}). The turn was ended.`
      : level === 1
        ? `${what}; change approach: ${SUGGESTION[hit.kind]}.`
        : `Warning: you are still stuck (${hit.kind}) on ${subjects.join(', ')}. ${what}. Do something different now: ${SUGGESTION[hit.kind]}. If you cannot make progress, stop and explain what is blocking you.`;
    return { level, kind: hit.kind, tool: hit.call.tool, count: hit.count, subjects, abort, message };
  }
}
