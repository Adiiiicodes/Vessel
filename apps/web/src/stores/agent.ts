/**
 * The agent conversation: threads, the transcript, and the one run in flight.
 *
 * A THIRD STORE, and for the same reason there are two already. `stores/
 * workspace.ts` is wiped and rebuilt on every socket connection — that is what
 * makes a reconnect cheap — and a conversation must not be. `stores/
 * workbench-ui.ts` is layout, persisted to localStorage, and a transcript is
 * neither. So the agent gets its own, with its own lifetime: it is keyed by
 * workspace and it survives the socket dropping, because the turn it is
 * watching does too.
 *
 * THE REDUCER IS A PURE FUNCTION AND IT IS EXPORTED. `applyFrame(run, frame)`
 * takes a `RunView` and one decoded SSE frame and answers a new `RunView`. It
 * is where every one of the nineteen contract events becomes a piece of visible
 * state, it is the part of this feature most likely to be wrong, and a pure
 * function of two values is the only version of it that can be tested without a
 * browser, a socket and a container. The store's job around it is I/O.
 *
 * WHAT SURVIVES A RELOAD, AND HOW. Three facts, in three different places, and
 * they are not interchangeable:
 *
 *   the transcript      the server's, read back with `GET /threads/:id`
 *   the run in flight   this tab's, in sessionStorage (`recallRun`) — a run is
 *                       being WATCHED here, which is not a fact the server has
 *   the cursor          this tab's too, and per-run, so a new turn can never
 *                       inherit the last one's `Last-Event-ID`
 *
 * `resume()` uses all three: the stored run reopens its stream with replay, the
 * thread detail refills the history behind it, and the frames after the cursor
 * arrive live on the same connection because the replay endpoint tails.
 *
 * NOTHING HERE CANCELS A RUN EXCEPT `stop()`. Unmounting, navigating and
 * closing the tab all leave the agent working; see the header of
 * `lib/stream-client.ts`.
 */

'use client';

import { create } from 'zustand';

import type {
  RunCancelReason,
  StreamToolCallPayload,
  StreamToolResultPayload,
  ToolStatus,
  TokenUsage,
} from '@vessel/contract';
import { StreamEvents } from '@vessel/contract';

import {
  cancelRun,
  createThread,
  getRun,
  getThread,
  listThreads,
  runEventsUrl,
  runStatusIsLive,
  startTurn,
  toTokens,
  type AgentMessage,
  type AgentThread,
  type TurnIntent,
} from '@/lib/agent-api';
import { getToken, isApiError, refreshSession } from '@/lib/api-client';
import {
  RunStream,
  forgetCursor,
  noteRun,
  recallCursor,
  recallRun,
  type DecodedFrame,
  type StreamStatus,
} from '@/lib/stream-client';

// ─────────────────────────────────────────────────────────────────────────────
// What a run looks like on the screen
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One row of the live timeline.
 *
 * A discriminated union rather than a bag with optional fields, because the
 * three kinds render as three different things — a tool row with a status, a
 * file chip, a one-line notice — and a renderer switching on `kind` cannot show
 * a half-filled row of the wrong sort.
 *
 * `seq` is this run's own arrival counter, not the SSE `id`: replayed frames
 * carry their original ids and a synthesised `done` may carry none at all, so
 * ordering by `id` would put a replayed tail in the wrong place the first time
 * the server had to invent a frame.
 */
export type TimelineEntry =
  | {
      kind: 'tool';
      /** The `callId` — what pairs a start with its result. */
      key: string;
      seq: number;
      name: string;
      status: ToolStatus;
      input: Record<string, unknown> | null;
      durationMs: number | null;
      error: string | null;
    }
  | { kind: 'file'; key: string; seq: number; path: string }
  | {
      kind: 'note';
      key: string;
      seq: number;
      tone: 'status' | 'plan' | 'preview' | 'backend' | 'question' | 'permission' | 'error';
      text: string;
      /** A preview's URL, when the note has somewhere to go. */
      href: string | null;
    };

/** No tokens, as opposed to no measurement. Used only where a total exists. */
const EMPTY_TOKENS: TokenUsage = {
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

/**
 * The plan turn's answer, as the card renders it.
 *
 * The contract's payload is `{engine, summary}` and nothing else, so `steps`
 * and `files` are read LENIENTLY from whatever the plan turn actually puts
 * beside the summary (`steps` / `tasks` / `plan`, `files` / `paths`, each of
 * strings or of objects with a title or a path). A plan is a list of things
 * about to happen to a person's repository; rendering the list when it is there
 * costs one reader and showing only a paragraph when it is not is still the
 * contract's guarantee.
 */
export interface RunPlan {
  summary: string;
  steps: string[];
  files: string[];
}

/**
 * The turn's spend AS THE STREAM ESTIMATES IT. Not the bill.
 *
 * `final` is the frame's own claim to be the run's total rather than one step's
 * — see the `cost_update` arm, which is where the two orders of magnitude live.
 */
export interface RunCost {
  costUsd: number;
  tokens: TokenUsage;
  final: boolean;
}

/**
 * What `GET /runs/:id` says the run cost: `runs.cost_usd`, summed from
 * `llm_call_events` (T096). `costUsd` is the DECIMAL STRING it arrived as.
 */
export interface RunLedger {
  costUsd: string | null;
  tokens: TokenUsage | null;
  status: string | null;
}

export type LedgerState = 'idle' | 'loading' | 'ready' | 'error';

/**
 * One `file_write`, as something for the editor to do about it.
 *
 * A QUEUE RATHER THAN A FLAG, and the `id` is why: two writes to the same path
 * in one turn are two events, and a consumer that reads `files` (which is a
 * deduplicated set) could not tell them apart. The pulse hook keeps the last id
 * it handled and takes everything above it, which also means a consumer that
 * mounts late — the editor area exists before the panel is ever opened — does
 * not replay the whole turn's writes at itself.
 */
export interface FileWriteSignal {
  id: number;
  runId: string;
  path: string;
  at: number;
}

/** An open file the agent rewrote while it had unsaved edits in the browser. */
export interface StaleFile {
  runId: string;
  at: number;
}

/** How many write signals are kept. A build writes tens of files; the hook
 *  drains them within a frame, and the cap is only there so an unmounted
 *  workbench cannot grow the array for the life of the session. */
const MAX_FILE_WRITES = 100;

/** How long after `done` a ledger that answered nothing is asked once more.
 *  `runs.cost_usd` is written as the turn finishes and `done` is the last frame
 *  out; the two are not ordered against each other. */
const LEDGER_RETRY_MS = 2_000;

export interface RunView {
  runId: string;
  threadId: string;
  intent: TurnIntent;
  /** Started here, in epoch ms, for the elapsed clock and the stop latency. */
  startedAt: number;
  /** Reasoning, accumulated. Rendered in the collapsible thinking strip. */
  thinking: string;
  /** Assistant prose, accumulated. Rendered as markdown. */
  prose: string;
  timeline: TimelineEntry[];
  /** Every path the turn wrote, in order, deduplicated. */
  files: string[];
  /** The stream's running estimate. THE CARD'S FINAL FIGURE IS NOT THIS. */
  cost: RunCost | null;
  /** The ledger-derived total, fetched from `GET /runs/:id` when the turn ends. */
  ledger: RunLedger | null;
  ledgerState: LedgerState;
  /** The latest `status` phase, for the one-line progress label. */
  phase: string | null;
  plan: RunPlan | null;
  previewUrl: string | null;
  error: { code: string; message: string } | null;
  cancelReason: RunCancelReason | null;
  /** `run_complete` / `run_error` / `run_cancelled` has arrived. */
  terminal: boolean;
  /** `done` has arrived. The stream is over and will not be reopened. */
  done: boolean;
  ok: boolean | null;
  /** Frames applied. The panel shows it while replaying, and tests count it. */
  frames: number;
  /**
   * The `Last-Event-ID` the stream was opened with. 0 means the turn was
   * replayed from its first frame — see `attach` for when that is right.
   */
  replayedFrom: number;
  /** True when this run was PICKED UP rather than started here: a page reload
   *  on top of a turn, or a thread whose run was still going when it was
   *  opened. It is what the panel's "resumed" line is about. */
  resumed: boolean;
  /** When `POST /runs/:id/cancel` went out, so the stop latency is measurable. */
  cancelSentAt: number | null;
  /** When the resulting `run_cancelled` arrived. */
  cancelledAt: number | null;
  seq: number;
}

export function emptyRun(
  runId: string,
  threadId: string,
  intent: TurnIntent,
  replayedFrom = 0,
  resumed = false,
  now = Date.now(),
): RunView {
  return {
    runId,
    threadId,
    intent,
    startedAt: now,
    thinking: '',
    prose: '',
    timeline: [],
    files: [],
    cost: null,
    ledger: null,
    ledgerState: 'idle',
    phase: null,
    plan: null,
    previewUrl: null,
    error: null,
    cancelReason: null,
    terminal: false,
    done: false,
    ok: null,
    frames: 0,
    replayedFrom,
    resumed,
    cancelSentAt: null,
    cancelledAt: null,
    seq: 0,
  };
}

/** True while the turn can still produce something. */
export function runIsActive(run: RunView | null): boolean {
  return run !== null && !run.done && !run.terminal;
}

/**
 * Append a line, without inventing a blank one.
 *
 * The engine's `log` and `thinking` are line-oriented but do not agree about
 * whether the line ends in a newline — `log` frames from a container's stdout
 * carry one, the ones the pipeline writes itself do not. Joining blindly gives
 * a transcript that is double-spaced in half its paragraphs.
 */
function appendLine(accumulated: string, text: string): string {
  if (!text) return accumulated;
  if (!accumulated) return text;
  if (accumulated.endsWith('\n') || text.startsWith('\n')) return accumulated + text;
  return `${accumulated}\n${text}`;
}

const asBag = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

function note(
  run: RunView,
  tone: Extract<TimelineEntry, { kind: 'note' }>['tone'],
  text: string,
  href: string | null = null,
): TimelineEntry[] {
  return [
    ...run.timeline,
    { kind: 'note', key: `n-${run.seq}`, seq: run.seq, tone, text, href },
  ];
}

/**
 * WHERE THE WORKSPACE IS MOUNTED INSIDE THE CONTAINER.
 *
 * The same `/app` that `code-editor/model-registry.ts` builds its model URIs
 * from (`file:///app/<path>`), and the reason it has to be named here: the
 * agent runs INSIDE the container and reports what it wrote in the container's
 * own terms. Everything on this side of the socket — `openFiles`, the explorer
 * tree, the hub's `file:read` — is keyed by the WORKSPACE-RELATIVE path.
 */
const CONTAINER_ROOT = '/app/';

/**
 * A `file_write` path, as the rest of the application spells it.
 *
 * MEASURED, NOT ASSUMED. `generation_events` for run
 * `a8327bae-73d5-40ba-8ad2-ec3be74fd706` — a real thread turn through T097's
 * driver — holds `{"path": "/app/app/layout.tsx", "engine": "astra"}`, and the
 * file that turn edited is `app/layout.tsx` in every other surface of this
 * application. Without this, the tab showing it would never refresh (the store
 * has no key `/app/app/layout.tsx`), the explorer would grow a root-level node
 * named after an absolute path, and the chip in the timeline would name a file
 * the user cannot find.
 *
 * Only an ABSOLUTE `/app/…` is rewritten. A relative `app/page.tsx` is already
 * what we want, and a workspace with a real top-level `app` directory must not
 * have it stripped.
 */
export function workspacePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === CONTAINER_ROOT.slice(0, -1)) return '';
  const rooted = trimmed.startsWith(CONTAINER_ROOT)
    ? trimmed.slice(CONTAINER_ROOT.length)
    : trimmed;
  return rooted.replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * The path a `file_write` names, from either shape it arrives in.
 *
 * T097's `stream-map.ts` emits the contract's flat `{engine, path}`; the older
 * `event-map.ts` — still the mapper behind the generation pipeline, whose runs
 * are replayable through the same `GET /runs/:id/events` — emits
 * `{engine, data:{path}}`. Both are in this deployment's `generation_events`
 * today.
 */
function readWritePath(raw: unknown): string {
  const top = asBag(raw);
  const candidate = typeof top.path === 'string' ? top.path : asBag(top.data).path;
  return typeof candidate === 'string' ? workspacePath(candidate) : '';
}

/** A list of strings, from a list of strings or of objects that name one. */
function textList(value: unknown, keys: readonly string[]): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string') {
      if (entry.trim()) out.push(entry.trim());
      continue;
    }
    const bag = asBag(entry);
    for (const key of keys) {
      const candidate = bag[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        out.push(candidate.trim());
        break;
      }
    }
  }
  return out;
}

/**
 * `plan_ready`'s payload, read for everything it might carry.
 *
 * THE CONTRACT AND THE ONLY PRODUCER DISAGREE, and the producer wins because it
 * is what arrives. `packages/contract/src/events/stream.ts` declares
 * `{engine, summary}`; `apps/api/src/services/run/turn.ts:450` is the one line
 * in the API that emits this event and it sends
 * `{engine:'web', data:{summary}}` — nested, and `web` rather than `astra`.
 * The single `plan_ready` row in this deployment's `generation_events` is that
 * shape. A client written strictly to the contract renders no plan at all.
 *
 * `steps` and `files` are read from either level for the same reason the cost
 * frame is: whichever mapper is in front of the panel, the answer is the same.
 */
function readPlan(raw: unknown): RunPlan | null {
  const top = asBag(raw);
  const inner = asBag(top.data);
  const summaryOf = (source: Record<string, unknown>): string =>
    typeof source.summary === 'string' ? source.summary.trim() : '';
  const summary = summaryOf(inner) || summaryOf(top);

  const listOf = (keys: readonly string[], fields: readonly string[]): string[] => {
    for (const source of [inner, top]) {
      for (const key of keys) {
        const found = textList(source[key], fields);
        if (found.length) return found;
      }
    }
    return [];
  };

  const steps = listOf(
    ['steps', 'tasks', 'plan'],
    ['title', 'text', 'step', 'description', 'name'],
  );
  const files = listOf(['files', 'paths'], ['path', 'file', 'name']);
  if (!summary && !steps.length && !files.length) return null;
  return { summary, steps, files };
}

/**
 * One `cost_update`, read the way the server reads it.
 *
 * TWO SHAPES AND A CLAIM. The contract's payload is flat (`{tokens, costUsd}`);
 * the engine's own frame nests everything under `data` and calls the money
 * `cost` — `apps/api/…/sandbox/run-cost.ts` reads both, and the API's
 * `mapToStreamEvents` records that the mismatch is why no `cost_update` ever
 * reached `stream_events`. `final` is the frame's claim to be the run's TOTAL
 * rather than one step's.
 */
function readCostFrame(raw: unknown): RunCost | null {
  const top = asBag(raw);
  const inner = asBag(top.data);
  const numberOf = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  const costUsd =
    numberOf(inner.costUsd) ??
    numberOf(inner.cost) ??
    numberOf(top.costUsd) ??
    numberOf(top.cost);
  const tokens = toTokens(inner.tokens ?? top.tokens);
  if (costUsd === null && tokens === null) return null;
  return {
    costUsd: costUsd ?? 0,
    tokens: tokens ?? EMPTY_TOKENS,
    final: inner.final === true || top.final === true,
  };
}

/**
 * One frame, applied.
 *
 * PURE, and immutable in the parts that are read by a selector: a tool result
 * replaces exactly the row it names and leaves every other row pointing at the
 * object it did before, which is what stops one `tool_result` re-rendering
 * fifty rows.
 *
 * Unknown event names are counted and otherwise ignored. The contract is
 * versioned and the engine is older than it: a frame this build has never heard
 * of is a thing to survive, not to throw on.
 */
export function applyFrame(run: RunView, frame: DecodedFrame): RunView {
  const next: RunView = { ...run, frames: run.frames + 1, seq: run.seq + 1 };
  const data = asBag(frame.data);

  switch (frame.event) {
    case StreamEvents.RunStart: {
      // The stream naming a DIFFERENT run than the one we opened is the
      // cross-turn hazard arriving from the other side. Say so rather than
      // silently interleaving two turns into one transcript.
      const runId = typeof data.runId === 'string' ? data.runId : run.runId;
      if (runId !== run.runId) {
        return {
          ...next,
          timeline: note(next, 'error', `this stream is serving run ${runId}`),
        };
      }
      return next;
    }

    case StreamEvents.Status: {
      // `text` is the human half and `phase` the machine one; the progress line
      // shows a person the sentence and falls back to the label.
      const text = typeof data.text === 'string' && data.text ? data.text : null;
      const phase = typeof data.phase === 'string' && data.phase ? data.phase : null;
      return { ...next, phase: text ?? phase ?? next.phase };
    }

    case StreamEvents.Thinking:
      return {
        ...next,
        thinking: appendLine(run.thinking, typeof data.text === 'string' ? data.text : ''),
      };

    case StreamEvents.Log:
      return {
        ...next,
        prose: appendLine(run.prose, typeof data.text === 'string' ? data.text : ''),
      };

    case StreamEvents.ToolCall: {
      const payload = frame.data as StreamToolCallPayload;
      const key = typeof payload?.callId === 'string' ? payload.callId : `call-${run.seq}`;
      const row: TimelineEntry = {
        kind: 'tool',
        key,
        seq: run.seq,
        name: typeof payload?.name === 'string' ? payload.name : 'tool',
        status: payload?.status ?? 'running',
        input: payload?.input ? (payload.input as Record<string, unknown>) : null,
        durationMs: null,
        error: null,
      };
      const at = run.timeline.findIndex((e) => e.kind === 'tool' && e.key === key);
      // A repeated start for the same callId UPDATES the row. The engine sends
      // `pending` then `running` for the same call, and two rows for one tool
      // is how a timeline starts lying about how much work happened.
      const timeline =
        at === -1
          ? [...run.timeline, row]
          : run.timeline.map((entry, index) =>
              index === at ? { ...row, seq: entry.seq } : entry,
            );
      return { ...next, timeline };
    }

    case StreamEvents.ToolResult: {
      const payload = frame.data as StreamToolResultPayload;
      const key = typeof payload?.callId === 'string' ? payload.callId : '';
      const at = run.timeline.findIndex((e) => e.kind === 'tool' && e.key === key);
      const patch = {
        status: (payload?.status ?? 'completed') as ToolStatus,
        durationMs: typeof payload?.durationMs === 'number' ? payload.durationMs : null,
        error: typeof payload?.error === 'string' ? payload.error : null,
      };
      if (at === -1) {
        // A result for a start we never saw. Possible whenever a cursor lands
        // between the two — show the tool rather than dropping it.
        return {
          ...next,
          timeline: [
            ...run.timeline,
            {
              kind: 'tool',
              key: key || `result-${run.seq}`,
              seq: run.seq,
              name: typeof payload?.name === 'string' ? payload.name : 'tool',
              input: null,
              ...patch,
            },
          ],
        };
      }
      return {
        ...next,
        timeline: run.timeline.map((entry, index) =>
          index === at && entry.kind === 'tool' ? { ...entry, ...patch } : entry,
        ),
      };
    }

    case StreamEvents.FileWrite: {
      const path = readWritePath(frame.data);
      if (!path) return next;
      return {
        ...next,
        files: run.files.includes(path) ? run.files : [...run.files, path],
        timeline: [
          ...run.timeline,
          { kind: 'file', key: `f-${run.seq}`, seq: run.seq, path },
        ],
      };
    }

    case StreamEvents.PlanReady: {
      // NO TIMELINE NOTE. A plan is not a line saying a plan happened; it is
      // the card at the top of the run, and a "Plan ready" row underneath it
      // would be the same fact told twice in a 260-pixel panel.
      const plan = readPlan(frame.data);
      return plan ? { ...next, plan } : next;
    }

    case StreamEvents.CostUpdate: {
      // TWO ORDERS OF MAGNITUDE LIVE IN THIS ARM.
      //
      // The contract says `cost_update` is cumulative, so REPLACING rather than
      // adding is right. What the contract does not say — and what the engine
      // actually does — is that the stream carries dozens of PER-STEP frames
      // and exactly one run total, and which of them arrives last is a matter
      // of ordering luck: `run-cost.ts` calls that out by name, because a
      // verification turn streams its own step frames AFTER the total. The
      // repository's own fixture has the two numbers side by side: a step at
      // `cost: 0.0079` and the run total at `1.0422`. A card showing "the last
      // one" shows $0.0079 for a run that billed $1.04.
      //
      // So `final` — the frame's own claim to be the total — wins, and once a
      // final frame has been seen a later step frame cannot pull the estimate
      // back down. This is still only the ESTIMATE; the card's closing figure
      // is the ledger's, fetched by `refreshLedger`.
      const estimate = readCostFrame(frame.data);
      if (!estimate) return next;
      if (next.cost?.final && !estimate.final) return next;
      return { ...next, cost: estimate };
    }

    case StreamEvents.QuestionAsked: {
      const questions = Array.isArray(data.questions) ? data.questions.length : 0;
      return {
        ...next,
        timeline: note(
          next,
          'question',
          `The agent asked ${questions} question${questions === 1 ? '' : 's'}`,
        ),
      };
    }

    case StreamEvents.QuestionResolved:
      return {
        ...next,
        timeline: note(
          next,
          'question',
          `Questions resolved by ${typeof data.source === 'string' ? data.source : 'the server'}`,
        ),
      };

    case StreamEvents.PermissionAsked:
      return {
        ...next,
        timeline: note(
          next,
          'permission',
          `Permission requested: ${typeof data.action === 'string' ? data.action : 'an action'}`,
        ),
      };

    case StreamEvents.PermissionResolved:
      return {
        ...next,
        timeline: note(
          next,
          'permission',
          `Permission ${typeof data.decision === 'string' ? data.decision : 'resolved'}`,
        ),
      };

    case StreamEvents.PreviewReady: {
      const url = typeof data.url === 'string' ? data.url : null;
      return {
        ...next,
        previewUrl: url,
        timeline: note(next, 'preview', 'Preview ready', url),
      };
    }

    case StreamEvents.BackendState:
      return {
        ...next,
        timeline: note(
          next,
          'backend',
          `Backend ${typeof data.state === 'string' ? data.state : 'changed'}`,
        ),
      };

    case StreamEvents.RunComplete:
      return {
        ...next,
        terminal: true,
        ok: data.ok !== false,
        previewUrl: typeof data.previewUrl === 'string' ? data.previewUrl : next.previewUrl,
        // `run_complete.costUsd` is the run's own total, so it outranks every
        // step frame before it — and `final` here is what stops a late
        // per-step `cost_update` (a replayed tail, a verification turn) pulling
        // the estimate back down to the price of one call.
        cost:
          typeof data.costUsd === 'number'
            ? { costUsd: data.costUsd, tokens: next.cost?.tokens ?? EMPTY_TOKENS, final: true }
            : next.cost,
      };

    case StreamEvents.RunError: {
      const message = typeof data.message === 'string' ? data.message : 'the run failed';
      return {
        ...next,
        terminal: true,
        ok: false,
        error: { code: typeof data.code === 'string' ? data.code : 'error', message },
        timeline: note(next, 'error', message),
      };
    }

    case StreamEvents.RunCancelled: {
      const reason = (typeof data.reason === 'string' ? data.reason : 'user') as RunCancelReason;
      return {
        ...next,
        terminal: true,
        // A cancel is NOT a failure — the contract is explicit about it, and
        // `ok: false` here is what put a permanent red chip in codex's history.
        ok: next.ok,
        cancelReason: reason,
        cancelledAt: Date.now(),
      };
    }

    case StreamEvents.Done:
      return { ...next, done: true };

    default:
      return next;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The transcript
// ─────────────────────────────────────────────────────────────────────────────

export interface TranscriptEntry {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string | null;
  /** Set on an assistant entry produced by a run this session watched. */
  runId: string | null;
  /** True while the server has not confirmed it. */
  pending?: boolean;
}

function fromMessage(message: AgentMessage): TranscriptEntry {
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    createdAt: message.createdAt,
    runId: message.runId,
  };
}

/** What an assistant entry says when a run ended without prose. */
function closingText(run: RunView): string {
  if (run.error) return run.error.message;
  if (run.cancelReason) {
    return run.cancelReason === 'user'
      ? 'Stopped.'
      : `Stopped by the server (${run.cancelReason.replace(/_/g, ' ')}).`;
  }
  if (run.files.length) {
    return `Done — ${run.files.length} file${run.files.length === 1 ? '' : 's'} written.`;
  }
  return 'Done.';
}

// ─────────────────────────────────────────────────────────────────────────────
// The store
// ─────────────────────────────────────────────────────────────────────────────

export type LoadState = 'idle' | 'loading' | 'ready' | 'error';

export interface AgentStore {
  workspaceId: string | null;

  threads: AgentThread[];
  threadsState: LoadState;
  activeThreadId: string | null;

  messages: TranscriptEntry[];
  messagesState: LoadState;

  /** Every run this session has watched, by id, so a finished turn keeps its
   *  timeline under the assistant message it produced. */
  runs: Record<string, RunView>;
  /** The run whose stream is open, or the last one until a new turn starts. */
  activeRunId: string | null;

  stream: { status: StreamStatus; failures: number; lastEventId: number };

  /**
   * WHAT THE EDITOR HAS TO DO ABOUT `file_write`, as a queue.
   *
   * The reducer's job is the timeline; refreshing a tab, restoring its caret
   * and patching the explorer are I/O against another store, and neither
   * belongs in a pure function. So the frames land here in arrival order and
   * `components/agent/file-pulse.tsx` drains them.
   */
  fileWrites: FileWriteSignal[];
  /** Ids handed out to `fileWrites`. Monotonic for the life of the workspace. */
  writeSeq: number;
  /** path → the id of the write whose pulse is on its tab right now. */
  pulses: Record<string, number>;
  /** Open files the agent rewrote while the browser held unsaved edits. */
  stale: Record<string, StaleFile>;

  draft: string;
  intent: TurnIntent;
  sending: boolean;
  /** The last thing that went wrong, for a line the user can read. */
  error: string | null;

  /** Bumped by `focusComposer()`; the composer watches it and takes focus. */
  focusToken: number;

  setWorkspace(workspaceId: string): void;
  refreshThreads(): Promise<void>;
  newThread(title?: string): Promise<void>;
  selectThread(threadId: string): Promise<void>;
  setDraft(draft: string): void;
  setIntent(intent: TurnIntent): void;
  send(): Promise<void>;
  stop(): Promise<void>;
  /** Reopen the stream this tab was watching before the page reloaded. */
  resume(): Promise<void>;
  /**
   * Re-read the run from `GET /runs/:id`, so the cost card can show the
   * LEDGER's total rather than the stream's estimate of it.
   */
  refreshLedger(runId: string, attempt?: number): Promise<void>;
  /** Start / end a tab's pulse. The id is the write it belongs to, so a second
   *  write's pulse is not cancelled by the first one's timer. */
  notePulse(path: string, id: number): void;
  clearPulse(path: string, id: number): void;
  /** The agent rewrote a file the browser has unsaved edits in. */
  markStale(path: string, runId: string): void;
  clearStale(path: string): void;

  /** Stop listening. Never cancels. Called on unmount. */
  detach(): void;
  focusComposer(): void;
  reset(): void;
}

/**
 * THE STREAM IS NOT IN THE STORE.
 *
 * It is a live object with a socket behind it; putting it in the state would
 * make every subscriber a subscriber to a thing that cannot be compared, and
 * `set({stream})` on every frame would defeat the whole point of selecting.
 * The store holds the run's STATE; this module-level handle holds the
 * connection, exactly as `use-terminal-stream` holds its emulators.
 */
let live: RunStream | null = null;

function closeLive(): void {
  live?.close();
  live = null;
}

const initial = {
  workspaceId: null,
  threads: [],
  threadsState: 'idle' as LoadState,
  activeThreadId: null,
  messages: [],
  messagesState: 'idle' as LoadState,
  runs: {} as Record<string, RunView>,
  activeRunId: null,
  stream: { status: 'idle' as StreamStatus, failures: 0, lastEventId: 0 },
  fileWrites: [] as FileWriteSignal[],
  writeSeq: 0,
  pulses: {} as Record<string, number>,
  stale: {} as Record<string, StaleFile>,
  draft: '',
  intent: 'build' as TurnIntent,
  sending: false,
  error: null,
  focusToken: 0,
};

const messageOf = (error: unknown): string =>
  isApiError(error)
    ? error.error
    : error instanceof Error
      ? error.message
      : 'something went wrong';

export const useAgentStore = create<AgentStore>()((set, get) => {
  /** Fold one frame into the named run, and finalise the turn when it ends. */
  function onFrame(runId: string, frame: DecodedFrame): void {
    const state = get();
    const before = state.runs[runId];
    if (!before) return;

    const after = applyFrame(before, frame);
    const patch: Partial<AgentStore> = { runs: { ...state.runs, [runId]: after } };

    // A FILE ON DISK CHANGED UNDER AN OPEN EDITOR. Queued rather than acted on:
    // see `fileWrites`. A replayed frame raises the signal again, and that is
    // correct rather than tolerated — a tab that has just been reloaded has no
    // idea what is on disk either, so re-reading it is exactly what it needs.
    if (frame.event === StreamEvents.FileWrite) {
      // The SAME reader the reducer used, so the chip in the timeline and the
      // tab that refreshes are talking about one file.
      const path = readWritePath(frame.data);
      if (path) {
        const id = state.writeSeq + 1;
        patch.writeSeq = id;
        patch.fileWrites = [...state.fileWrites, { id, runId, path, at: Date.now() }].slice(
          -MAX_FILE_WRITES,
        );
      }
    }

    // The turn ended: its prose becomes an assistant message, once. Written on
    // the TERMINAL event rather than on `done`, because `done` also arrives on
    // a replay of an already-finished run and the guard below is what keeps
    // that from producing a second copy.
    if (after.terminal && !before.terminal) {
      // AN ASSISTANT message for this run — the USER's message carries the run
      // id too (it is the turn it started), so a bare `m.runId === runId` test
      // matches the prompt and the answer is never written. That is a bug the
      // store's own suite found, and it looked exactly like a silent agent.
      const already = state.messages.some((m) => m.role === 'assistant' && m.runId === runId);
      if (!already) {
        patch.messages = [
          ...state.messages,
          {
            id: `run-${runId}`,
            role: 'assistant',
            content: after.prose || closingText(after),
            createdAt: new Date().toISOString(),
            runId,
          },
        ];
      }
    }

    set(patch);

    // THE CARD'S CLOSING FIGURE IS NOT ON THIS STREAM. `done` is the last frame
    // on every path (§ 5.3), which makes it the one moment the run row is
    // final and worth asking for.
    if (after.done && !before.done) void get().refreshLedger(runId);
  }

  /**
   * Open (or keep) the stream for a run.
   *
   * WHERE A RESUMED STREAM STARTS, AND WHY IT IS USUALLY 0 — this is the one
   * thing about `Last-Event-ID` that is easy to get exactly backwards, and the
   * end-to-end suite is what found it.
   *
   * A cursor is a claim: "I already have every frame up to N." That claim is
   * true for a RECONNECT — a dropped connection inside a live session, where
   * the transcript is still in memory and re-sending it would duplicate every
   * row — and `RunStream` makes it on its own, from the id it last saw.
   *
   * It is FALSE after a page reload. The store is new, `runs` is empty, and the
   * transcript the cursor indexes went with the old JavaScript heap. Opening at
   * the stored cursor there gets you the tail of a turn and nothing before it:
   * a panel showing the second half of the tool timeline and no explanation of
   * where the first half went. The replay buffer holds the whole turn
   * byte-for-byte precisely so it can be asked for again.
   *
   * So the rule is one line: USE THE CURSOR ONLY IF THE FRAMES IT COVERS ARE
   * STILL HERE. The stored cursor's other half — which run, in which thread —
   * is what a reload actually needs, and it is used unconditionally.
   */
  function attach(
    runId: string,
    threadId: string,
    intent: TurnIntent,
    options: { resume?: boolean } = {},
  ): void {
    // Already watching this exact run. Remounting the view — which happens
    // every time the side bar switches away and back — must not tear down a
    // working connection and replay everything it already has.
    const watching =
      live?.runId === runId &&
      live.state !== 'done' &&
      live.state !== 'error' &&
      live.state !== 'closed';
    if (watching) return;

    closeLive();

    const known = get().runs[runId];
    const from = options.resume && known ? recallCursor(runId) : 0;
    if (!options.resume) noteRun(runId, { threadId, intent });

    set((state) => ({
      activeRunId: runId,
      // A rerun of the same id keeps whatever it already accumulated, so a
      // reconnect adds to the transcript instead of restarting it.
      runs: state.runs[runId]
        ? state.runs
        : {
            ...state.runs,
            [runId]: emptyRun(runId, threadId, intent, from, options.resume === true),
          },
      stream: { status: 'connecting', failures: 0, lastEventId: from },
    }));

    live = new RunStream({
      runId,
      url: runEventsUrl(runId),
      token: getToken,
      lastEventId: from,
      onUnauthorized: async () => (await refreshSession()) !== null,
      onFrame: (frame) => onFrame(runId, frame),
      onStatus: (status, detail) =>
        set({
          stream: {
            status,
            failures: detail.failures,
            lastEventId: detail.lastEventId,
          },
        }),
    }).start();
  }

  return {
    ...initial,

    setWorkspace: (workspaceId) => {
      if (get().workspaceId === workspaceId) return;
      closeLive();
      set({ ...initial, workspaceId });
    },

    refreshThreads: async () => {
      const workspaceId = get().workspaceId;
      if (!workspaceId) return;
      set({ threadsState: 'loading' });
      try {
        const threads = await listThreads(workspaceId);
        set({ threads, threadsState: 'ready', error: null });
        // A workspace ALWAYS has a thread (migration 0007 creates one in the
        // same statement as the workspace), so an empty list is a real answer
        // about this deployment rather than a state to paper over.
        if (!get().activeThreadId && threads.length) {
          await get().selectThread(threads[0].id);
        }
      } catch (error) {
        set({ threadsState: 'error', error: messageOf(error) });
      }
    },

    newThread: async (title) => {
      const workspaceId = get().workspaceId;
      if (!workspaceId) return;
      try {
        const thread = await createThread(
          workspaceId,
          title?.trim() || `Thread ${get().threads.length + 1}`,
        );
        set((state) => ({
          threads: [thread, ...state.threads.filter((t) => t.id !== thread.id)],
          activeThreadId: thread.id,
          messages: [],
          messagesState: 'ready',
          error: null,
        }));
        get().focusComposer();
      } catch (error) {
        set({ error: messageOf(error) });
      }
    },

    selectThread: async (threadId) => {
      if (get().activeThreadId !== threadId) {
        // Switching threads stops WATCHING the other one's run. It does not
        // stop the run.
        closeLive();
        set({ activeThreadId: threadId, messages: [], activeRunId: null });
      }
      set({ messagesState: 'loading' });
      try {
        const detail = await getThread(threadId);
        set((state) => ({
          messages: detail.messages.map(fromMessage),
          messagesState: 'ready',
          error: null,
          threads: state.threads.some((t) => t.id === detail.thread.id)
            ? state.threads.map((t) => (t.id === detail.thread.id ? detail.thread : t))
            : [detail.thread, ...state.threads],
        }));
        if (detail.run && runStatusIsLive(detail.run.status)) {
          const intent = (detail.run.intent ?? get().intent) as TurnIntent;
          attach(detail.run.id, threadId, intent, { resume: true });
        }
      } catch (error) {
        set({ messagesState: 'error', error: messageOf(error) });
      }
    },

    setDraft: (draft) => set({ draft }),
    setIntent: (intent) => set({ intent }),

    send: async () => {
      const { draft, intent, activeThreadId, sending } = get();
      const prompt = draft.trim();
      if (!prompt || !activeThreadId || sending) return;
      if (runIsActive(get().runs[get().activeRunId ?? ''] ?? null)) return;

      const optimistic: TranscriptEntry = {
        id: `local-${Date.now()}`,
        role: 'user',
        content: prompt,
        createdAt: new Date().toISOString(),
        runId: null,
        pending: true,
      };
      set((state) => ({
        messages: [...state.messages, optimistic],
        draft: '',
        sending: true,
        error: null,
      }));

      try {
        const runId = await startTurn(activeThreadId, prompt, intent);
        set((state) => ({
          sending: false,
          messages: state.messages.map((m) =>
            m.id === optimistic.id ? { ...m, pending: false, runId } : m,
          ),
        }));
        attach(runId, activeThreadId, intent);
      } catch (error) {
        // Put the prompt back in the box. A composer that eats what it could
        // not send is a composer people stop trusting with a long prompt.
        set((state) => ({
          sending: false,
          draft: prompt,
          messages: state.messages.filter((m) => m.id !== optimistic.id),
          error: messageOf(error),
        }));
      }
    },

    stop: async () => {
      const state = get();
      const runId = state.activeRunId;
      const run = runId ? state.runs[runId] : null;
      if (!runId || !run || run.terminal) return;
      // EXACTLY ONCE. The button, the palette command and a double click all
      // land here, and a second cancel on a run that already took one is a
      // 404 or a 409 the user reads as a failure to stop.
      if (run.cancelSentAt !== null) return;

      set({ runs: { ...state.runs, [runId]: { ...run, cancelSentAt: Date.now() } } });
      try {
        await cancelRun(runId);
      } catch (error) {
        set((current) => {
          const latest = current.runs[runId];
          return {
            error: messageOf(error),
            // Let it be retried: the run is still going and the user still
            // wants it stopped.
            runs: latest ? { ...current.runs, [runId]: { ...latest, cancelSentAt: null } } : current.runs,
          };
        });
      }
    },

    resume: async () => {
      const pending = recallRun();
      if (!pending?.meta?.threadId) return;
      const { runId, meta } = pending;
      const threadId = meta.threadId;
      const intent = (meta.intent as TurnIntent) ?? 'build';

      set({ activeThreadId: threadId });
      // The stream first, the history second: the turn is producing frames NOW
      // and the transcript behind it is not going anywhere.
      attach(runId, threadId, intent, { resume: true });
      await get().selectThread(threadId);
    },

    /**
     * THE NUMBER ON THE CARD COMES FROM THE LEDGER, NOT FROM THE STREAM.
     *
     * `cost_update` is an estimate the engine narrates, and the arm that reads
     * it explains how far wrong "the last one" can be. `runs.cost_usd` is
     * `sum(llm_call_events.cost_usd)` for the run (T096) — the same number the
     * spend cap is enforced against and the same one a bill is made of — and it
     * arrives as a decimal string, kept as text all the way to the screen.
     *
     * ONE RETRY, and only when the answer was nothing. The row is written as
     * the turn finishes and `done` is the last frame out of the stream; the two
     * are not ordered against each other, so a first read can legitimately land
     * on a run whose cost has not been summed yet. A second read two seconds
     * later settles it. Anything beyond that is a poll, and a poll for a number
     * that is already on the screen as an estimate is not worth the request.
     */
    refreshLedger: async (runId, attempt = 0) => {
      if (!get().runs[runId]) return;
      set((state) => {
        const run = state.runs[runId];
        return run
          ? { runs: { ...state.runs, [runId]: { ...run, ledgerState: 'loading' } } }
          : state;
      });

      try {
        const summary = await getRun(runId);
        const ledger: RunLedger = {
          costUsd: summary?.costUsd ?? null,
          tokens: summary?.tokens ?? null,
          status: summary?.status ?? null,
        };
        set((state) => {
          const run = state.runs[runId];
          if (!run) return state;
          return {
            runs: { ...state.runs, [runId]: { ...run, ledger, ledgerState: 'ready' } },
          };
        });

        // "The row exists and has no money in it" — tested as TEXT, because
        // parsing it here would be the one place in this feature that parses
        // money, and a habit is easier to keep than an exception.
        const silent = ledger.costUsd === null || /^[-+]?0*(\.0*)?$/.test(ledger.costUsd);
        const estimated = (get().runs[runId]?.cost?.costUsd ?? 0) > 0;
        if (silent && estimated && attempt < 1) {
          setTimeout(() => void get().refreshLedger(runId, attempt + 1), LEDGER_RETRY_MS);
        }
      } catch (error) {
        // NOT a user-visible error. The turn worked; the receipt is late. The
        // card falls back to the estimate and says which one it is showing.
        // AND NO RETRY. The one retry above is for a race that resolves
        // itself; a route that refused is a route that will refuse again, and
        // a second request buys a second failure. The card falls back to the
        // estimate and says which number it is showing.
        set((state) => {
          const run = state.runs[runId];
          if (!run) return state;
          return { runs: { ...state.runs, [runId]: { ...run, ledgerState: 'error' } } };
        });
        void error;
      }
    },

    notePulse: (path, id) => set((state) => ({ pulses: { ...state.pulses, [path]: id } })),

    clearPulse: (path, id) =>
      set((state) => {
        // Only the write that started this pulse may end it: a second write
        // landing inside the first one's two seconds owns the tab now, and its
        // predecessor's timer must not cut the new pulse short.
        if (state.pulses[path] !== id) return state;
        const pulses = { ...state.pulses };
        delete pulses[path];
        return { pulses };
      }),

    markStale: (path, runId) =>
      set((state) => ({ stale: { ...state.stale, [path]: { runId, at: Date.now() } } })),

    clearStale: (path) =>
      set((state) => {
        if (!state.stale[path]) return state;
        const stale = { ...state.stale };
        delete stale[path];
        return { stale };
      }),

    detach: () => {
      closeLive();
      set({ stream: { status: 'idle', failures: 0, lastEventId: 0 } });
    },

    focusComposer: () => set((state) => ({ focusToken: state.focusToken + 1 })),

    reset: () => {
      closeLive();
      forgetCursor();
      set({ ...initial });
    },
  };
});

// ─────────────────────────────────────────────────────────────────────────────
// Selectors
// ─────────────────────────────────────────────────────────────────────────────

export const selectThreads = (s: AgentStore) => s.threads;
export const selectActiveThreadId = (s: AgentStore) => s.activeThreadId;
export const selectMessages = (s: AgentStore) => s.messages;
export const selectStream = (s: AgentStore) => s.stream;
export const selectDraft = (s: AgentStore) => s.draft;
export const selectIntent = (s: AgentStore) => s.intent;

export const selectFileWrites = (s: AgentStore) => s.fileWrites;
export const selectPulses = (s: AgentStore) => s.pulses;
export const selectStale = (s: AgentStore) => s.stale;

export const selectActiveRun = (s: AgentStore): RunView | null =>
  s.activeRunId ? (s.runs[s.activeRunId] ?? null) : null;

/** True when there is a turn the Stop button applies to. */
export const selectRunning = (s: AgentStore): boolean => runIsActive(selectActiveRun(s));

/** Tests only — the store outlives a React tree and vitest reuses the module. */
export function resetAgentStore(): void {
  useAgentStore.getState().reset();
}
