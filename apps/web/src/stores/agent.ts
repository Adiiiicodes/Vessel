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
  AnswerEntry,
  PermissionDecision,
  Question,
  QuestionOption,
  RunCancelReason,
  StreamToolCallPayload,
  StreamToolResultPayload,
  ToolStatus,
  TokenUsage,
} from '@vessel/contract';
import { StreamEvents } from '@vessel/contract';

import {
  answerQuestion as postQuestionAnswer,
  cancelRun,
  createThread,
  getRun,
  getThread,
  listThreads,
  replyPermission,
  revertRun,
  runEventsUrl,
  runStatusIsLive,
  startTurn,
  toFailure,
  toFilePatch,
  toTokens,
  type AgentMessage,
  type AgentRunSummary,
  type AgentThread,
  type FilePatchView,
  type PermissionReply,
  type RunRevertResult,
  type TurnFailure,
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
  /**
   * A permission ask and a question set, AS ROWS OF THE TIMELINE.
   *
   * They carry an id rather than the ask itself, and that is the whole point:
   * the row is where the ask happened and never moves, while the ask it names
   * goes on changing — `permission_resolved` may arrive minutes later, from
   * another tab, and the card has to settle in place. Copying the payload into
   * the row would freeze it at the moment it arrived.
   */
  | { kind: 'ask'; key: string; seq: number; permissionId: string }
  | { kind: 'question'; key: string; seq: number; questionSetId: string }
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

// ─────────────────────────────────────────────────────────────────────────────
// THREE EVENT NAMES SPELLED OUT, AND WHY THEY ARE NOT `StreamEvents.FilePatch`
// ─────────────────────────────────────────────────────────────────────────────
//
// `@vessel/contract` is a BUILT package: `apps/web` imports `dist/`, and the web
// container's copy of `packages/contract` is baked into its image — only
// `apps/web` is bind-mounted, which is what "the container hot-reloads
// apps/web/src" actually means. So the dist the browser runs against is the one
// that existed when the image was built, and today that one has
// `permission_asked`, `permission_resolved`, `question_asked` and
// `question_resolved` (they predate T098) and does NOT have `file_patch`,
// `run_reverted` or `run_restored`, which T099 added hours ago:
//
//     docker exec vessel-web-1 grep -c file_patch \
//       /app/packages/contract/dist/events/stream.js   →  0
//
// `StreamEvents.FilePatch` would therefore be `undefined` in the browser while
// typechecking clean on the host, and a `case undefined:` arm matches no frame
// ever — the diff review would simply never populate, silently, and only in the
// deployed app. Spelling the three names here removes the dependency on when an
// image was last built. It is the same move `apps/api/…/controller/stream-map.ts`
// makes for the same reason, and like that one it is PINNED TO THE CONTRACT BY A
// TEST (`agent.test.ts`) that imports `StreamEvents` on the host, where the dist
// is current. Delete these the day the contract ships as source.
const EVENT_FILE_PATCH = 'file_patch';
const EVENT_RUN_REVERTED = 'run_reverted';
const EVENT_RUN_RESTORED = 'run_restored';

/** Tests only: what this module believes those three names are. */
export const PINNED_EVENT_NAMES = {
  filePatch: EVENT_FILE_PATCH,
  runReverted: EVENT_RUN_REVERTED,
  runRestored: EVENT_RUN_RESTORED,
} as const;

/**
 * One permission ask, pending or settled.
 *
 * `decision === null` IS "pending" — not a separate flag, because the two could
 * disagree and then something would have to decide which one is the truth.
 *
 * `sending` is THIS TAB's in-flight reply and is deliberately not a decision:
 * § 6.4 says the route replies to the agent and the DRIVER emits
 * `permission_resolved`, so a card that settled on its own POST would be drawing
 * an outcome it has not been told about — and would be wrong whenever the reply
 * was refused downstream (a 409 on a turn that has already ended).
 */
export interface PermissionAsk {
  permissionId: string;
  /** The tool action: `bash`, `read`, `external_directory`, `webfetch`, … */
  action: string;
  /** The concrete things the action names — paths, hosts, commands. */
  resources: string[];
  /** ISO-8601, the HOST's watchdog deadline. When it passes the run ends with
   *  `termination_reason: 'unanswered_permission'`. */
  deadlineAt: string | null;
  /** When this tab first saw it, for ordering asks that share a deadline. */
  askedAt: number;
  /** The tool call this ask is blocking — pairs with `tool_call.callId`. */
  callId: string | null;
  path: string | null;
  command: string | null;
  url: string | null;
  /** The proposed change, when the ask is about an edit. */
  diff: string | null;
  summary: string | null;
  /** What a `reply: 'always'` would approve for the rest of the session. */
  always: string[];
  decision: PermissionDecision | null;
  decidedBy: 'host' | 'user' | null;
  reply: PermissionReply | null;
  sending: PermissionReply | null;
  error: string | null;
}

/** One question set, pending or answered. */
export interface QuestionAsk {
  questionSetId: string;
  phase: string;
  deadlineAt: string | null;
  askedAt: number;
  questions: Question[];
  /** Filled in by `question_resolved`, whoever answered. */
  answers: AnswerEntry[];
  source: string | null;
  resolved: boolean;
  sending: boolean;
  error: string | null;
}

export type ChangeReview = 'pending' | 'accepted' | 'rejected';

/**
 * Everything one run did to ONE file.
 *
 * GROUPED BY PATH, and `patches` keeps every frame in arrival order rather than
 * collapsing them, because a reject has to replay them backwards: an `edit`
 * carries the fragment it replaced, and patch 2 was applied to the text patch 1
 * produced. `file-revert.ts` is where that is used and argued.
 */
export interface FileChange {
  /** Workspace-relative, as the explorer and the tabs spell it. */
  path: string;
  /** Arrival order, so the list is stable while the turn runs. */
  seq: number;
  /** Every patch's diff, in order, joined — what the expanded row renders. */
  unifiedDiff: string;
  patches: FilePatchView[];
  additions: number;
  deletions: number;
  change: 'created' | 'modified' | 'deleted';
  truncated: boolean;
  review: ChangeReview;
  /** Why a reject could not be done, when one was refused. */
  error: string | null;
}

/** `undone` is a run whose files have been put back; `idle` covers both "never
 *  undone" and "undone and then redone", which are the same state on disk. */
export type RevertState = 'idle' | 'undoing' | 'undone' | 'redoing' | 'error';

export interface RunRevert {
  direction: 'undo' | 'redo';
  files: string[];
  additions: number;
  deletions: number;
}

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
  /** The API's human failure (title, detail, action, incident id), from the
   *  terminal frame or, after a reload, from `runs.summary.failure`. */
  failure: TurnFailure | null;
  /** The post-turn check's closing line ("Checked the app — …"), kept after
   *  the turn ends instead of vanishing with the phase label. */
  checkText: string | null;
  cancelReason: RunCancelReason | null;
  /** Permission asks, in arrival order. Pending ones have `decision === null`. */
  asks: PermissionAsk[];
  /** Question sets, in arrival order. */
  questions: QuestionAsk[];
  /** What the turn changed, one entry per PATH. The diff review's whole input. */
  changes: FileChange[];
  revertState: RevertState;
  revertError: string | null;
  reverted: RunRevert | null;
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
    failure: null,
    checkText: null,
    cancelReason: null,
    asks: [],
    questions: [],
    changes: [],
    revertState: 'idle',
    revertError: null,
    reverted: null,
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

/** A list of strings, tolerating the odd non-string the engine slips in. */
function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** The payload, from either the flat contract shape or the nested engine one —
 *  the correction T103 had to make twice, for `plan_ready` and `cost_update`. */
function payloadOf(raw: unknown, key: string): Record<string, unknown> {
  const top = asBag(raw);
  return typeof top[key] === 'string' ? top : asBag(top.data);
}

const readText = (bag: Record<string, unknown>, key: string): string | null =>
  typeof bag[key] === 'string' && bag[key] !== '' ? (bag[key] as string) : null;

/** An ask we were told about only when it RESOLVED — a cursor landing between
 *  the two frames. Shown settled rather than dropped: somebody answered it, and
 *  that is a fact about the turn. */
function unseenAsk(permissionId: string, now: number): PermissionAsk {
  return {
    permissionId,
    action: 'a permission',
    resources: [],
    deadlineAt: null,
    askedAt: now,
    callId: null,
    path: null,
    command: null,
    url: null,
    diff: null,
    summary: null,
    always: [],
    decision: null,
    decidedBy: null,
    reply: null,
    sending: null,
    error: null,
  };
}

export function readAsk(raw: unknown, now: number): PermissionAsk | null {
  const body = payloadOf(raw, 'permissionId');
  const permissionId = readText(body, 'permissionId');
  if (!permissionId) return null;
  const rawPath = readText(body, 'path') ?? readText(body, 'filepath');
  return {
    ...unseenAsk(permissionId, now),
    action: readText(body, 'action') ?? 'a permission',
    // `resources` is the contract's name; `patterns` is opencode's own, and the
    // route reads the ask back off the agent in that vocabulary.
    resources: stringList(body.resources).concat(stringList(body.patterns)),
    deadlineAt: readText(body, 'deadlineAt'),
    callId: readText(body, 'callId'),
    // The agent reports container paths — `/app/app/layout.tsx` — and every
    // other surface here says `app/layout.tsx`. T103 measured this.
    path: rawPath ? workspacePath(rawPath) : null,
    command: readText(body, 'command'),
    url: readText(body, 'url'),
    diff: readText(body, 'diff'),
    summary: readText(body, 'summary'),
    always: stringList(body.always),
  };
}

function readOption(raw: unknown): QuestionOption | null {
  const bag = asBag(raw);
  const label = readText(bag, 'label') ?? readText(bag, 'text') ?? readText(bag, 'id');
  if (!label) return null;
  const description = readText(bag, 'description');
  return {
    // THE ID IS THE LABEL, per § 6.5 — opencode's options have no ids and its
    // reply route takes the selected labels back. An index-based id would need
    // a table somebody has to hold between the ask and the answer.
    id: readText(bag, 'id') ?? label,
    label,
    ...(description ? { description } : {}),
    ...(bag.recommended === true ? { recommended: true } : {}),
  };
}

function readQuestion(raw: unknown, index: number): Question | null {
  const bag = asBag(raw);
  const body = readText(bag, 'text') ?? readText(bag, 'question') ?? readText(bag, 'prompt');
  if (!body) return null;
  const header = readText(bag, 'header');
  return {
    // The INDEX is the identity on the agent lane: opencode zips the answers
    // array against its own question list positionally.
    id: readText(bag, 'id') ?? String(index),
    text: body,
    options: Array.isArray(bag.options)
      ? bag.options
          .map(readOption)
          .filter((option): option is QuestionOption => option !== null)
      : [],
    multiSelect: bag.multiSelect === true,
    ...(header ? { header } : {}),
    ...(bag.allowCustom === false ? { allowCustom: false } : {}),
  };
}

export function readQuestionSet(raw: unknown, now: number): QuestionAsk | null {
  const body = payloadOf(raw, 'questionSetId');
  const questionSetId = readText(body, 'questionSetId');
  if (!questionSetId) return null;
  return {
    questionSetId,
    phase: readText(body, 'phase') ?? 'agent_turn',
    deadlineAt: readText(body, 'deadlineAt'),
    askedAt: now,
    questions: Array.isArray(body.questions)
      ? body.questions.map(readQuestion).filter((q): q is Question => q !== null)
      : [],
    answers: [],
    source: null,
    resolved: false,
    sending: false,
    error: null,
  };
}

function readAnswers(raw: unknown): AnswerEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry, index) => {
    if (Array.isArray(entry)) {
      return [{ questionId: String(index), optionIds: stringList(entry) }];
    }
    const bag = asBag(entry);
    const questionId = readText(bag, 'questionId') ?? String(index);
    return [{ questionId, optionIds: stringList(bag.optionIds) }];
  });
}

/**
 * Fold one patch into the per-path group.
 *
 * A REPLAYED PATCH IS NOT A SECOND EDIT. The replay endpoint re-sends a turn
 * byte for byte, and a group that counted the same frame twice would show
 * doubled line counts and — much worse — invert the same edit twice on a
 * reject, which for a fragment substitution is not idempotent.
 */
export function mergePatch(
  changes: FileChange[],
  raw: FilePatchView,
  seq: number,
): FileChange[] {
  const path = workspacePath(raw.path);
  if (!path) return changes;
  const patch: FilePatchView = { ...raw, path };

  const at = changes.findIndex((change) => change.path === path);
  if (at === -1) {
    return [
      ...changes,
      {
        path,
        seq,
        unifiedDiff: patch.unifiedDiff,
        patches: [patch],
        additions: patch.additions,
        deletions: patch.deletions,
        change: patch.change,
        truncated: patch.truncated,
        review: 'pending',
        error: null,
      },
    ];
  }

  const found = changes[at];
  const already = found.patches.some(
    (seen) => seen.callId === patch.callId && seen.unifiedDiff === patch.unifiedDiff,
  );
  if (already) return changes;

  const patches = [...found.patches, patch];
  return changes.map((change, index) =>
    index === at
      ? {
          ...change,
          patches,
          unifiedDiff: patches
            .map((entry) => entry.unifiedDiff)
            .filter(Boolean)
            .join('\n'),
          additions: change.additions + patch.additions,
          deletions: change.deletions + patch.deletions,
          // A file this turn CREATED stays created however often it is then
          // edited: the way to undo it is still to delete it.
          change: change.change === 'created' ? 'created' : patch.change,
          truncated: change.truncated || patch.truncated,
        }
      : change,
  );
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
      // A `verifying` text is the post-turn check talking; its LAST one is the
      // result, written just before the terminal, so it is kept for the outcome.
      return {
        ...next,
        phase: text ?? phase ?? next.phase,
        checkText: phase === 'verifying' && text ? text : next.checkText,
      };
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
      const files = run.files.includes(path) ? run.files : [...run.files, path];
      // One write arrives as two back-to-back frames (the tool's and the file
      // watcher's); the second is the same fact. A later write to the same file
      // is a new event and keeps its chip.
      const last = run.timeline[run.timeline.length - 1];
      if (last?.kind === 'file' && last.path === path) return { ...next, files };
      return {
        ...next,
        files,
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

    case StreamEvents.PermissionAsked: {
      const ask = readAsk(frame.data, Date.now());
      if (!ask) return next;
      const at = run.asks.findIndex((a) => a.permissionId === ask.permissionId);
      if (at !== -1) {
        // A REPLAYED ASK, not a second one. The card keeps whatever it has
        // learned about the outcome — a replay re-sends the ask before it
        // re-sends the resolution, and resetting `decision` here would make a
        // settled card go pending again for one frame and offer three buttons
        // for a call that is long gone.
        return {
          ...next,
          asks: run.asks.map((seen, index) =>
            index === at
              ? {
                  ...ask,
                  askedAt: seen.askedAt,
                  decision: seen.decision,
                  decidedBy: seen.decidedBy,
                  reply: seen.reply,
                  sending: seen.sending,
                  error: seen.error,
                }
              : seen,
          ),
        };
      }
      return {
        ...next,
        asks: [...run.asks, ask],
        timeline: [
          ...run.timeline,
          {
            kind: 'ask',
            key: `a-${ask.permissionId}`,
            seq: run.seq,
            permissionId: ask.permissionId,
          },
        ],
      };
    }

    case StreamEvents.PermissionResolved: {
      const body = payloadOf(frame.data, 'permissionId');
      const permissionId = readText(body, 'permissionId');
      if (!permissionId) return next;
      const decision = (readText(body, 'decision') ?? 'allowed') as PermissionDecision;
      const decidedBy =
        body.decidedBy === 'host' ? 'host' : body.decidedBy === 'user' ? 'user' : null;
      const reply = readText(body, 'reply') as PermissionReply | null;

      const at = run.asks.findIndex((a) => a.permissionId === permissionId);
      if (at === -1) {
        return {
          ...next,
          asks: [
            ...run.asks,
            { ...unseenAsk(permissionId, Date.now()), decision, decidedBy, reply },
          ],
          timeline: [
            ...run.timeline,
            { kind: 'ask', key: `a-${permissionId}`, seq: run.seq, permissionId },
          ],
        };
      }
      return {
        ...next,
        asks: run.asks.map((seen, index) =>
          index === at
            ? { ...seen, decision, decidedBy, reply, sending: null, error: null }
            : seen,
        ),
      };
    }

    case StreamEvents.QuestionAsked: {
      const asked = readQuestionSet(frame.data, Date.now());
      if (!asked) return next;
      const at = run.questions.findIndex((q) => q.questionSetId === asked.questionSetId);
      if (at !== -1) {
        return {
          ...next,
          questions: run.questions.map((seen, index) =>
            index === at
              ? { ...asked, askedAt: seen.askedAt, answers: seen.answers, source: seen.source, resolved: seen.resolved, sending: seen.sending, error: seen.error }
              : seen,
          ),
        };
      }
      return {
        ...next,
        questions: [...run.questions, asked],
        timeline: [
          ...run.timeline,
          {
            kind: 'question',
            key: `q-${asked.questionSetId}`,
            seq: run.seq,
            questionSetId: asked.questionSetId,
          },
        ],
      };
    }

    case StreamEvents.QuestionResolved: {
      const body = payloadOf(frame.data, 'questionSetId');
      const questionSetId = readText(body, 'questionSetId');
      if (!questionSetId) return next;
      const answers = readAnswers(body.answers);
      const source = readText(body, 'source');
      const at = run.questions.findIndex((q) => q.questionSetId === questionSetId);
      if (at === -1) {
        return {
          ...next,
          questions: [
            ...run.questions,
            {
              questionSetId,
              phase: 'agent_turn',
              deadlineAt: null,
              askedAt: Date.now(),
              questions: [],
              answers,
              source,
              resolved: true,
              sending: false,
              error: null,
            },
          ],
          timeline: [
            ...run.timeline,
            { kind: 'question', key: `q-${questionSetId}`, seq: run.seq, questionSetId },
          ],
        };
      }
      return {
        ...next,
        questions: run.questions.map((seen, index) =>
          index === at
            ? { ...seen, answers, source, resolved: true, sending: false, error: null }
            : seen,
        ),
      };
    }

    case EVENT_FILE_PATCH: {
      const patch = toFilePatch(frame.data);
      if (!patch) return next;
      // A REVERT'S OWN PATCHES ARE NOT REVIEWABLE CHANGES. § 6.7 replays the
      // undo onto the run's stream as `file_write` + `file_patch` pairs with
      // `source: 'revert'`; folding those into this list would offer a Reject
      // that inverts an undo, and would double the line counts of a turn the
      // user has already put back. The `file_write` beside each one is what
      // refreshes the editor, which is the part a second tab needs.
      if (patch.origin === 'revert') return next;
      return { ...next, changes: mergePatch(run.changes, patch, run.seq) };
    }

    case EVENT_RUN_REVERTED:
    case EVENT_RUN_RESTORED: {
      const undone = frame.event === EVENT_RUN_REVERTED;
      return {
        ...next,
        revertState: undone ? 'undone' : 'idle',
        revertError: null,
        reverted: {
          direction: undone ? 'undo' : 'redo',
          files: stringList(data.files).map(workspacePath).filter(Boolean),
          additions: typeof data.additions === 'number' ? data.additions : 0,
          deletions: typeof data.deletions === 'number' ? data.deletions : 0,
        },
      };
    }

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
      const failure = toFailure(data.failure) ?? next.failure;
      return {
        ...next,
        terminal: true,
        ok: false,
        error: { code: typeof data.code === 'string' ? data.code : 'error', message },
        failure,
        // The outcome row says it, with the detail and the action, when the
        // API sent a failure. The bare note is for a server that did not.
        timeline: failure ? next.timeline : note(next, 'error', message),
      };
    }

    case StreamEvents.RunCancelled: {
      const reason = (typeof data.reason === 'string' ? data.reason : 'user') as RunCancelReason;
      return {
        ...next,
        terminal: true,
        // A cancel is NOT a failure — the contract is explicit about it, and
        // `ok: false` here is what put a permanent red chip in the history of an earlier version.
        ok: next.ok,
        cancelReason: reason,
        failure: toFailure(data.failure) ?? next.failure,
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

/**
 * How a finished turn ended, as the outcome row says it. Null while it runs.
 *
 * The API's `failure` wins: it is the one place failure copy is written, and it
 * says what to do. A spend-cap stop is amber, not red: the work so far is kept.
 */
export interface TurnOutcome {
  tone: 'ok' | 'warn' | 'error' | 'muted';
  title: string;
  detail: string | null;
  action: string | null;
  incidentId: string | null;
}

export function turnOutcome(run: RunView): TurnOutcome | null {
  if (!run.terminal) return null;
  const plain = { detail: null, action: null, incidentId: null };
  const failure = run.failure;
  if (failure && failure.code !== 'cancelled') {
    return {
      tone: failure.code === 'spend_cap' || failure.code === 'credits_exhausted' ? 'warn' : 'error',
      title: failure.title,
      detail: failure.detail || null,
      action: failure.action === 'none' ? null : failure.action,
      incidentId: failure.incidentId,
    };
  }
  if (run.cancelReason) {
    return run.cancelReason === 'user'
      ? { tone: 'muted', title: 'You stopped this turn', ...plain }
      : {
          tone: 'warn',
          title: `The server stopped this turn (${run.cancelReason.replace(/_/g, ' ')})`,
          ...plain,
        };
  }
  if (run.error) return { tone: 'error', title: run.error.message, ...plain, action: 'retry' };
  if (run.ledger?.status === 'succeeded_with_warnings') {
    return {
      tone: 'warn',
      title: 'Finished with warnings',
      detail: 'Some of the work this turn described may not have reached the disk. Check the changes before building on them.',
      action: null,
      incidentId: null,
    };
  }
  return { tone: 'ok', title: 'Finished', ...plain };
}

/**
 * The check line, rebuilt from `runs.summary.postTurn` after a reload. Mirrors
 * `postTurnStatusText` in `apps/api/…/run/thread-policy.ts` minus the quoted
 * first finding, which the stream had and the summary keeps only as data.
 */
export function postTurnLine(postTurn: Record<string, unknown> | null | undefined): string | null {
  if (!postTurn) return null;
  const preview = asBag(postTurn.preview);
  const checks = asBag(postTurn.checks);
  const findings = Array.isArray(checks.findings) ? checks.findings : [];
  let problems = findings.filter((f) => asBag(f).severity === 'error').length;
  if (preview.ok === false && preview.notBootable !== true && preview.reason) problems += 1;
  if (problems > 0) return `Checked the app — ${problems} problem${problems === 1 ? '' : 's'} found`;
  if (postTurn.timedOut === true) return 'Checking the app took too long — stopped before it finished';
  if ((Array.isArray(checks.ran) && checks.ran.length > 0) || preview.ok === true) {
    return 'Checked the app — no problems found';
  }
  return 'The app could not be checked after this turn';
}

/**
 * Close a run from what `GET /runs/:id` (or a thread's `activeRun`) says about
 * it. Used after a reload, and when the stream gave up on a run that then
 * finished. What the stream already said is kept; the summary fills the gaps.
 */
export function settleRun(run: RunView, summary: AgentRunSummary): RunView {
  const failure = run.failure ?? summary.failure ?? null;
  const cancelled = summary.status === 'cancelled';
  return {
    ...run,
    terminal: true,
    done: true,
    ok:
      summary.status === 'succeeded' || summary.status === 'succeeded_with_warnings'
        ? true
        : summary.status === 'failed'
          ? false
          : run.ok,
    failure,
    checkText: run.checkText ?? postTurnLine(summary.postTurn),
    error:
      run.error ??
      (summary.status === 'failed'
        ? { code: failure?.code ?? 'error', message: failure?.title ?? summary.error ?? 'The turn did not finish' }
        : null),
    cancelReason:
      run.cancelReason ??
      (!cancelled
        ? null
        : failure?.code === 'spend_cap' || failure?.code === 'credits_exhausted'
          ? 'spend_cap'
          : summary.terminationReason === 'client_disconnect'
            ? 'disconnect'
            : 'user'),
    ledger: { costUsd: summary.costUsd, tokens: summary.tokens, status: summary.status },
    ledgerState: 'ready',
  };
}

// ── The brief a new workspace is booting for ────────────────────────────────
//
// `POST /workspaces` takes the brief and starts the first turn only when the
// dev server is up, minutes later, and the brief is not a thread message until
// then. The dashboard hands it over here so the panel can show it as pending
// and keep the composer shut: a prompt typed in that window takes the
// workspace's lease and the brief's own run then fails with a 409.

const BRIEF_KEY = 'vessel.agent.pendingBrief.';
/** ponytail: a fixed expiry instead of reading provisioning state; a boot
 *  that failed stops blocking the composer after this. */
const BRIEF_TTL_MS = 15 * 60_000;

export function rememberBrief(workspaceId: string, brief: string): void {
  try {
    sessionStorage.setItem(BRIEF_KEY + workspaceId, JSON.stringify({ brief, at: Date.now() }));
  } catch {
    // A blocked storage loses the pending line, nothing else.
  }
}

function recallBrief(workspaceId: string): string | null {
  try {
    const raw = sessionStorage.getItem(BRIEF_KEY + workspaceId);
    if (!raw) return null;
    const { brief, at } = JSON.parse(raw) as { brief?: unknown; at?: unknown };
    if (typeof brief === 'string' && brief && typeof at === 'number' && Date.now() - at < BRIEF_TTL_MS) {
      return brief;
    }
    sessionStorage.removeItem(BRIEF_KEY + workspaceId);
  } catch {
    // Unreadable is the same as absent.
  }
  return null;
}

function forgetBrief(workspaceId: string | null): void {
  if (!workspaceId) return;
  try {
    sessionStorage.removeItem(BRIEF_KEY + workspaceId);
  } catch {
    // Nothing to clean up.
  }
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

  /** A new workspace's brief, waiting for the boot. See `rememberBrief`. */
  pendingBrief: string | null;
  clearPendingBrief(): void;
  /** The brief of a boot that failed, kept so the panel can say what was lost. */
  lostBrief: string | null;
  /** The boot failed: the brief will never start. */
  losePendingBrief(): void;
  /** The workspace is up but no run came: hand the brief back as a draft to send. */
  releasePendingBrief(): void;
  /** Send again the prompt that started `runId`. */
  retry(runId: string): Promise<void>;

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
   * Attach to a run that started AFTER this panel last looked.
   *
   * Answers true when it opened a stream. See the implementation for why a
   * failed read here is not an error on the screen.
   */
  adoptActiveRun(): Promise<boolean>;
  /**
   * Poll the active thread for a run to adopt. Returns the stop function; one
   * timer exists however many times this is called.
   */
  watchForRun(): () => void;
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

  /**
   * Answer one permission ask.
   *
   * It does NOT settle the card. § 6.4: the route replies to the agent, and the
   * driver — the only writer on a run's stream — emits `permission_resolved`
   * when opencode confirms. So this marks the ask `sending` and waits, which is
   * also what makes an answer from another tab look identical to one from here.
   */
  answerPermission(runId: string, permissionId: string, reply: PermissionReply): Promise<void>;
  /** Answer one question set. Settles on `question_resolved`, same rule. */
  answerQuestion(runId: string, questionSetId: string, answers: AnswerEntry[]): Promise<void>;

  /** Mark one file reviewed, or record why a reject could not be done. The I/O
   *  that actually reverts a file is `components/agent/file-revert.ts`. */
  reviewChange(runId: string, path: string, review: ChangeReview, error?: string | null): void;
  /** Undo everything a run wrote — `POST /runs/:id/undo` — and refresh the
   *  editors from the patches it answers with. */
  undoRun(runId: string): Promise<void>;
  redoRun(runId: string): Promise<void>;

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

/**
 * Is a stream open on a run that has not ended?
 *
 * `done`, `error` and `closed` are the three states in which the handle is a
 * record of a connection rather than a connection. Everything else — `idle`
 * included, because `start()` is asynchronous and the status moves off `idle`
 * inside it — is a reader this store must not tear down and must not duplicate.
 */
function streamIsOpen(runId?: string): boolean {
  if (!live) return false;
  if (runId !== undefined && live.runId !== runId) return false;
  return live.state !== 'done' && live.state !== 'error' && live.state !== 'closed';
}

/**
 * HOW OFTEN THE PANEL ASKS WHETHER A TURN HAS STARTED.
 *
 * `GET /threads/:id` is a project row, its messages and its newest run; asking
 * for it every five seconds while nothing is running is the same order of
 * request as the preview pane's own status poll (2.5 s while it waits), and it
 * stops the moment there is a run to watch.
 */
export const ADOPT_POLL_MS = 5_000;

/** The interval `watchForRun` owns. Module state, exactly as `live` is. */
let watch: ReturnType<typeof setInterval> | null = null;

function stopWatch(): void {
  if (watch === null) return;
  clearInterval(watch);
  watch = null;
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
  pendingBrief: null as string | null,
  lostBrief: null as string | null,
};

const messageOf = (error: unknown): string =>
  isApiError(error)
    ? error.error
    : error instanceof Error
      ? error.message
      : 'something went wrong';

/** One run, patched, leaving every other run's object identity alone. */
function patchRun(
  runs: Record<string, RunView>,
  runId: string,
  patch: Partial<RunView>,
): Record<string, RunView> {
  const run = runs[runId];
  return run ? { ...runs, [runId]: { ...run, ...patch } } : runs;
}

function patchAsk(
  runs: Record<string, RunView>,
  runId: string,
  permissionId: string,
  patch: Partial<PermissionAsk>,
): Record<string, RunView> {
  const run = runs[runId];
  if (!run) return runs;
  return patchRun(runs, runId, {
    asks: run.asks.map((ask) =>
      ask.permissionId === permissionId ? { ...ask, ...patch } : ask,
    ),
  });
}

function patchQuestion(
  runs: Record<string, RunView>,
  runId: string,
  questionSetId: string,
  patch: Partial<QuestionAsk>,
): Record<string, RunView> {
  const run = runs[runId];
  if (!run) return runs;
  return patchRun(runs, runId, {
    questions: run.questions.map((asked) =>
      asked.questionSetId === questionSetId ? { ...asked, ...patch } : asked,
    ),
  });
}

export const useAgentStore = create<AgentStore>()((set, get) => {
  /**
   * An undo/redo landed: record it, and put the files it moved in front of the
   * editor.
   *
   * FROM THE HTTP RESPONSE, NOT FROM THE STREAM, and § 6.7 says why in as many
   * words: the frames are appended to a run whose `done` this client has
   * already consumed, so it has stopped reconnecting and will never see them —
   * which is correct behaviour on its part, and is the reason the response
   * carries the whole result. The stream frames are for the durable record and
   * for a second tab replaying from a cursor.
   *
   * The refresh is the SAME QUEUE a `file_write` uses, so an undo gets T103's
   * four cases for free: a clean tab is re-read with its caret restored, a
   * dirty one is refused and given the banner, a closed path patches the
   * explorer, and every open tab pulses.
   */
  function applyRevert(runId: string, result: RunRevertResult): void {
    const state = get();
    const run = state.runs[runId];
    if (!run) return;

    const paths = [
      ...new Set(
        [...result.files, ...result.patches.map((patch) => patch.path)]
          .map(workspacePath)
          .filter((path) => path !== ''),
      ),
    ];

    // AN UNDO THAT MOVED NO FILE DID NOT UNDO ANYTHING, and it answers 200.
    //
    // Measured live on 2026-08-29, run `4fa6c079-04ed-4a13-a99f-0725363d66f0`:
    // a turn that created `README.md`, then
    // `POST /runs/…/undo` → `200 {"files":[],"additions":0,"deletions":0,
    // "patches":[]}` — and the file was still there. The cause is one line of
    // § 6.7: the mechanism is `POST /session/:id/revert`, which "takes a git
    // snapshot of the worktree", and `/app` in a sandbox container is NOT a git
    // repository (`git rev-parse` → `fatal: not a git repository`). With no
    // snapshots the revert succeeds vacuously and the diff is empty.
    //
    // The panel cannot fix that and must not paper over it: drawing "This
    // turn's changes were undone" over a tree that still holds every one of
    // them is the worst available outcome, because the next thing the user does
    // is stop looking. So an empty result is reported as an empty result and
    // the run stays undoable.
    if (paths.length === 0) {
      set({
        runs: patchRun(state.runs, runId, {
          revertState: 'idle',
          revertError:
            'The agent had no snapshot of this turn, so nothing was put back.',
          reverted: null,
        }),
      });
      return;
    }

    let writeSeq = state.writeSeq;
    const signals: FileWriteSignal[] = paths.map((path) => {
      writeSeq += 1;
      return { id: writeSeq, runId, path, at: Date.now() };
    });

    set({
      writeSeq,
      fileWrites: [...state.fileWrites, ...signals].slice(-MAX_FILE_WRITES),
      runs: patchRun(state.runs, runId, {
        revertState: result.direction === 'undo' ? 'undone' : 'idle',
        revertError: null,
        reverted: {
          direction: result.direction,
          files: paths,
          additions: result.additions,
          deletions: result.deletions,
        },
      }),
    });
  }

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
    // NOT for a run that is already over: that is a reload replaying a finished
    // turn for its timeline, and pulsing the editor for old writes is noise.
    if (frame.event === StreamEvents.FileWrite && !before.done) {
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
            // Empty when the turn said nothing: the outcome row under the run
            // says how it ended, so the message does not repeat it.
            content: after.prose,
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
    if (streamIsOpen(runId)) return;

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

  /**
   * Show a FINISHED run the way it ended: its outcome, cost and check line from
   * the summary at once, then its timeline and changes replayed from the run's
   * event log (which ends on its own `done`, so nothing is finalised twice).
   * `messages`, when given, is the server's transcript, which already holds the
   * answer the turn wrote; an empty assistant entry hosts the outcome when the
   * turn wrote none.
   */
  function settleFinished(
    threadId: string,
    summary: AgentRunSummary,
    messages: TranscriptEntry[] | null = null,
  ): void {
    const intent = (summary.intent ?? get().intent) as TurnIntent;
    const known = get().runs[summary.id];
    // ATTACH FIRST. A run this tab does not hold yet (a reload) must replay
    // from 0: attach only trusts the stored cursor for a run already in
    // `runs`, and putting it there first made the replay start at its last
    // frame — outcome row, empty timeline. A run already held (a stream given
    // up on) still continues from its cursor.
    attach(summary.id, threadId, intent, { resume: true });
    set((state) => {
      const base = messages ?? state.messages;
      const answered = base.some((m) => m.role === 'assistant' && m.runId === summary.id);
      // attach marks a run it creates as resumed; a finished run shown after a
      // reload is not one, so it carries no "Resumed" note.
      const held = state.runs[summary.id];
      const run = known ?? (held ? { ...held, resumed: false } : emptyRun(summary.id, threadId, intent));
      return {
        runs: {
          ...state.runs,
          [summary.id]: settleRun(run, summary),
        },
        messages: answered
          ? base
          : [
              ...base,
              {
                id: `run-${summary.id}`,
                role: 'assistant',
                content: known?.prose ?? '',
                createdAt: null,
                runId: summary.id,
              },
            ],
      };
    });
  }

  return {
    ...initial,

    setWorkspace: (workspaceId) => {
      if (get().workspaceId === workspaceId) return;
      closeLive();
      stopWatch();
      set({ ...initial, workspaceId, pendingBrief: recallBrief(workspaceId) });
    },

    clearPendingBrief: () => {
      if (get().pendingBrief === null) return;
      forgetBrief(get().workspaceId);
      set({ pendingBrief: null });
    },

    releasePendingBrief: () => {
      const { pendingBrief, activeRunId } = get();
      if (pendingBrief === null || activeRunId !== null) return;
      forgetBrief(get().workspaceId);
      set({ pendingBrief: null, draft: pendingBrief });
    },

    losePendingBrief: () => {
      const brief = get().pendingBrief;
      if (brief === null) return;
      forgetBrief(get().workspaceId);
      set({ pendingBrief: null, lostBrief: brief });
    },

    retry: async (runId) => {
      const prompt = get().messages.find((m) => m.role === 'user' && m.runId === runId)?.content;
      if (!prompt) return;
      set({ draft: prompt });
      await get().send();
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
        } else {
          // A THREAD IS ALREADY SELECTED, AND A RUN MAY HAVE STARTED SINCE.
          // Refresh used to re-read the thread LIST and nothing else, so the
          // header's one manual control could not recover the case below.
          await get().adoptActiveRun();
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
        if (detail.messages.length > 0) get().clearPendingBrief();
        if (detail.run && runStatusIsLive(detail.run.status)) {
          const intent = (detail.run.intent ?? get().intent) as TurnIntent;
          attach(detail.run.id, threadId, intent, { resume: true });
        } else if (detail.latest && !get().runs[detail.latest.id]) {
          // A reload, or a thread opened after its last turn ended: show how
          // that turn ended instead of a bare prompt and answer.
          settleFinished(threadId, detail.latest);
        }
      } catch (error) {
        set({ messagesState: 'error', error: messageOf(error) });
      }
    },

    setDraft: (draft) => set({ draft }),
    setIntent: (intent) => set({ intent }),

    send: async () => {
      const { draft, intent, activeThreadId, sending, pendingBrief } = get();
      const prompt = draft.trim();
      if (!prompt || !activeThreadId || sending || pendingBrief) return;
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
     * A RUN THAT STARTS AFTER THIS PANEL MOUNTED IS STILL THIS PANEL'S RUN.
     *
     * `selectThread` is the one place that attaches to a live turn, and until
     * now it was reached exactly once per workspace: `refreshThreads` called it
     * only `if (!activeThreadId)`. That is fine when the run predates the panel
     * and wrong for the case the product is built around — a brief creates a
     * workspace and its first run starts at the END of provisioning, 209 s
     * after the browser lands on `/project/<id>` (T111). Somebody who opens the
     * Agent panel while waiting, which is the obvious thing to do since waiting
     * is all there is to do, selected the thread before the run existed; the
     * header's Refresh re-read the thread LIST, and nothing ever re-read the
     * thread. The turn was invisible until a reload.
     *
     * So the adoption is its own action, it is re-runnable, and it is driven by
     * a poll rather than by a mount.
     */
    adoptActiveRun: async () => {
      const threadId = get().activeThreadId;
      // Nothing to adopt onto, or this tab is already reading a turn.
      if (!threadId || streamIsOpen()) return false;
      // A turn this tab is starting attaches itself the moment the 202 lands;
      // adopting underneath it would open a second stream on the same run.
      if (get().sending) return false;

      // A POLL, NOT SOMETHING THE USER ASKED FOR. A failed background read is
      // not a line to put on the screen — `error` is where a send failure and a
      // refused reply go, and filling it from a tick would make the panel
      // apologise for a network blip nobody noticed.
      const detail = await getThread(threadId).catch(() => null);
      if (!detail) return false;

      // The thread can be switched, and a turn can be started from the
      // composer, while the read is in flight.
      if (get().activeThreadId !== threadId || streamIsOpen()) return false;

      const run = detail.run;

      // THE STREAM GAVE UP ON A RUN THAT HAS SINCE ENDED. `RunStream` stops
      // after its last retry, and a run that finished during the outage is no
      // longer live, so nothing above would ever reattach and the panel would
      // spin until a reload. Ask the run itself once per tick instead.
      const stuckId = get().activeRunId;
      const stuck = stuckId ? get().runs[stuckId] : null;
      if (stuckId && stuck && !stuck.terminal && stuck.threadId === threadId && run?.id !== stuckId) {
        const summary =
          detail.latest?.id === stuckId ? detail.latest : await getRun(stuckId).catch(() => null);
        if (summary && !runStatusIsLive(summary.status) && !streamIsOpen()) {
          settleFinished(threadId, summary, detail.messages.map(fromMessage));
          return false;
        }
      }

      if (!run || !runStatusIsLive(run.status)) return false;

      // The transcript is rewritten only WITH an adoption. The run's own user
      // message is the thing this tab is missing — a brief's first prompt was
      // written by `POST /workspaces` and a teammate's turn by their browser —
      // and a poll that rewrote the messages on every tick would fight the
      // optimistic entry `send` puts there.
      set((state) => ({
        messages: detail.messages.map(fromMessage),
        messagesState: 'ready',
        threads: state.threads.some((t) => t.id === detail.thread.id)
          ? state.threads.map((t) => (t.id === detail.thread.id ? detail.thread : t))
          : [detail.thread, ...state.threads],
      }));
      // `resume: true` is the honest word for it — the turn is under way and
      // this panel has none of it — and `attach`'s own rule then replays from
      // frame 1, because a cursor is a claim to already hold those frames.
      // The brief's run has started, so it is no longer pending.
      get().clearPendingBrief();
      attach(run.id, threadId, (run.intent ?? get().intent) as TurnIntent, { resume: true });
      return true;
    },

    watchForRun: () => {
      // ONE TIMER, whoever asks. This view is unmounted and remounted every
      // time the activity bar switches away and back, and an interval per mount
      // would multiply the polling for the life of the page.
      if (watch === null) {
        watch = setInterval(() => {
          void get().adoptActiveRun();
        }, ADOPT_POLL_MS);
      }
      return stopWatch;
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
            runs: {
              ...state.runs,
              [runId]: {
                ...run,
                ledger,
                ledgerState: 'ready',
                // What the stream said wins; the row fills what it did not.
                failure: run.failure ?? summary?.failure ?? null,
                checkText: run.checkText ?? postTurnLine(summary?.postTurn),
              },
            },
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

    answerPermission: async (runId, permissionId, reply) => {
      const run = get().runs[runId];
      const ask = run?.asks.find((a) => a.permissionId === permissionId);
      // ONCE. Two clicks, or a click and the Enter chord, must not become two
      // POSTs: the second one answers a permission that is no longer pending
      // and comes back 404, which a user reads as "it did not work".
      if (!run || !ask || ask.decision !== null || ask.sending !== null) return;

      set((state) => ({
        runs: patchAsk(state.runs, runId, permissionId, { sending: reply, error: null }),
      }));
      try {
        await replyPermission(runId, permissionId, reply);
      } catch (error) {
        // The ask goes back to pending. A 409 (`run_not_active`) means the turn
        // ended under it and there is nothing to answer; a 502 means the agent
        // refused the reply. Both are worth showing on the card rather than in
        // the panel's one error line, which is about the conversation.
        set((state) => ({
          runs: patchAsk(state.runs, runId, permissionId, {
            sending: null,
            error: messageOf(error),
          }),
        }));
      }
    },

    answerQuestion: async (runId, questionSetId, answers) => {
      const run = get().runs[runId];
      const asked = run?.questions.find((q) => q.questionSetId === questionSetId);
      if (!run || !asked || asked.resolved || asked.sending) return;
      // An empty body is a 400 (§ 6.5): "a body that answers nothing" is not an
      // answer, and cancelling is how a user escapes a question.
      if (answers.every((entry) => entry.optionIds.length === 0)) return;

      set((state) => ({
        runs: patchQuestion(state.runs, runId, questionSetId, { sending: true, error: null }),
      }));
      try {
        await postQuestionAnswer(runId, questionSetId, answers);
      } catch (error) {
        set((state) => ({
          runs: patchQuestion(state.runs, runId, questionSetId, {
            sending: false,
            error: messageOf(error),
          }),
        }));
      }
    },

    reviewChange: (runId, path, review, error = null) =>
      set((state) => {
        const run = state.runs[runId];
        if (!run) return state;
        const at = run.changes.findIndex((change) => change.path === path);
        if (at === -1) return state;
        return {
          runs: {
            ...state.runs,
            [runId]: {
              ...run,
              changes: run.changes.map((change, index) =>
                index === at ? { ...change, review, error } : change,
              ),
            },
          },
        };
      }),

    undoRun: async (runId) => {
      const run = get().runs[runId];
      if (!run || run.revertState === 'undoing' || run.revertState === 'undone') return;
      set((state) => ({
        runs: patchRun(state.runs, runId, { revertState: 'undoing', revertError: null }),
      }));
      try {
        applyRevert(runId, await revertRun(runId, 'undo'));
      } catch (error) {
        set((state) => ({
          runs: patchRun(state.runs, runId, {
            revertState: 'idle',
            revertError: messageOf(error),
          }),
        }));
      }
    },

    redoRun: async (runId) => {
      const run = get().runs[runId];
      if (!run || run.revertState !== 'undone') return;
      set((state) => ({
        runs: patchRun(state.runs, runId, { revertState: 'redoing', revertError: null }),
      }));
      try {
        applyRevert(runId, await revertRun(runId, 'redo'));
      } catch (error) {
        set((state) => ({
          runs: patchRun(state.runs, runId, {
            revertState: 'undone',
            revertError: messageOf(error),
          }),
        }));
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
      stopWatch();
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

/**
 * The oldest permission ask nobody has answered, anywhere in the active run.
 *
 * Returns the ASK OBJECT rather than a derived record, so the reference is
 * stable between renders and a subscriber does not re-render on every frame of
 * a turn. Null is the common case and is cheap.
 */
export const selectPendingAsk = (s: AgentStore): PermissionAsk | null => {
  const run = selectActiveRun(s);
  return run?.asks.find((ask) => ask.decision === null) ?? null;
};

/** The changes of the run a given path belongs to, for the palette command. */
export const selectPendingChange = (
  s: AgentStore,
  path: string,
): FileChange | null => {
  const run = selectActiveRun(s);
  return (
    run?.changes.find((change) => change.path === path && change.review === 'pending') ?? null
  );
};

/** Tests only — the store outlives a React tree and vitest reuses the module. */
export function resetAgentStore(): void {
  useAgentStore.getState().reset();
}
