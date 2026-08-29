// The agent stream contract — the SSE vocabulary of one turn.
//
// Derived from the imported engine's real emitters, not from a design: every
// name below traces to a `writeSse(...)` in
// apps/api/src/services/generation/routes/{generation,partial-gen}.routes.ts and
// apps/api/src/services/project/routes/project.routes.ts, an `onEvent(...)` in
// apps/api/src/services/sandbox/pipeline.service.ts, or a `mapAstraEvent` arm in
// apps/api/src/services/controller/event-map.ts. Where the engine's name was an
// accident of its history the contract renames it, and the mapping is written
// down in docs/specs/stream-contract.md so the shim that translates is one file
// and not thirty call sites.
//
// WHAT THE ENGINE EMITS TODAY (measured by grep, 2026-08-27):
//   pipeline_start · project · routing · status · log · preview
//   agent_start · agent_started · agent_progress · agent_step · agent_complete
//   agent_error · tool_call · file_write · file_generated · file_changed
//   cost_update · plan_ready · sandbox_ready · backend_ready · backend_restarted
//   backend_unhealthy · preview_restarted · preview_unverified
//   triage_complete · checkpoint_created · astra_question ·
//   astra_question_resolved · pipeline_complete · pipeline_error ·
//   pipeline_timeout · pipeline_cancelled · generation_complete ·
//   generation_error · generation_cancelled · analysis_complete ·
//   analysis_error · analysis_cancelled · artifacts_ready ·
//   artifacts_published · publish_complete · summary · done
//
// FOUR DELIBERATE DIFFERENCES FROM THAT LIST:
//
// 1. `thinking` and `tool_result` are NEW NAMES for things the engine already
//    streams inside another event. Reasoning arrives as
//    `agent_progress { data: { thinking } }` and a finished tool arrives as a
//    SECOND `tool_call` whose `state.status` is `completed` — so a client can
//    only tell a start from a result by remembering the previous frame. Both
//    get their own name here.
//
// 2. ONE COMPLETION VOCABULARY. `pipeline_*`, `generation_*` and `analysis_*`
//    are three names for the same three outcomes, chosen by which route was
//    running. They collapse to `run_complete` / `run_error` / `run_cancelled`.
//    `pipeline_timeout` is a `run_error` with `code: 'timeout'` — the engine's
//    own persistence layer already treats it as one (ERROR_EVENTS in
//    sse-persist.util.ts).
//
// 3. `costUsd`, NOT `cost`. The engine emits `{ engine, data: { tokens, cost } }`
//    and its OWN reader looked for `costUsd` — the comment in sse-persist.util.ts
//    records the consequence: "no cost_update entry has ever reached
//    stream_events". The contract names the field once, at the top level.
//
// 4. `permission_asked` / `permission_resolved` ARE EMITTED NOW (T098), and
//    `question_asked` / `question_resolved` carry the AGENT's questions as well
//    as the generation pipeline's (T099). Both pairs were reserved names with
//    no producer, because the host answered opencode's asks itself inside the
//    container and a rejection reached the caller only as
//    `AstraRunResult.permissionDenials`, after the turn was over. A thread turn
//    driven from the IDE now surfaces the ask and takes the answer on
//    `POST /runs/:id/permissions/:permissionId` and
//    `POST /runs/:id/questions/:questionId`. The automatic responder stays as
//    the fallback for HEADLESS runs, where nobody is watching and the only
//    alternatives are refuse and wait forever.
//
// Events dropped rather than renamed: `project`, `routing`, `summary`,
// `triage_complete`, `checkpoint_created`, `artifacts_ready`,
// `artifacts_published`, `publish_complete`. The first two are handoff
// plumbing for the old two-page flow, the rest are machine envelopes the
// engine's own `buildAssembledContent` already refuses to show a user.

import type { CONTRACT_VERSION } from './socket';

// ─────────────────────────────────────────────────────────────────────────────
// Framing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One decoded SSE frame. `id` is the monotonic per-turn sequence a client
 * echoes back as `Last-Event-ID`; see docs/specs/stream-contract.md for the
 * byte-level form.
 */
export interface StreamFrame<T = unknown> {
  id: number;
  event: string;
  data: T;
}

/** The keep-alive the engine writes verbatim, minus the blank line. An SSE
 *  comment: ignored by EventSource, never teed to the replay buffer, so it can
 *  never consume an `id:` a client is using as a cursor. */
export const STREAM_HEARTBEAT_COMMENT = ': keepalive';

/** Cadence of that comment (SSE_HEARTBEAT_INTERVAL_MS in sse-persist.util.ts).
 *  Chosen to sit well inside Cloudflare's ~100s origin-idle cutoff. */
export const STREAM_HEARTBEAT_INTERVAL_MS = 15_000;

/** The turn's true terminal, always written last — after run_complete /
 *  run_error / run_cancelled — so a replay tail stops here and can never
 *  truncate a success. A client stops reconnecting when it sees this. */
export const STREAM_TERMINAL_EVENT = 'done';

// ─────────────────────────────────────────────────────────────────────────────
// Event names
// ─────────────────────────────────────────────────────────────────────────────

/** Model reasoning. Engine: `agent_progress { data: { thinking } }`. */
export const StreamThinking = 'thinking';

/** One line of assistant prose or engine output. Engine: `log`. */
export const StreamLog = 'log';

/** A tool the model started. Engine: `tool_call` with a non-terminal status. */
export const StreamToolCall = 'tool_call';

/** That tool finished. Engine: a second `tool_call` with `status: completed`. */
export const StreamToolResult = 'tool_result';

/** A file the turn wrote. Engine: `file_write` / `file_generated` / `file_changed`. */
export const StreamFileWrite = 'file_write';

/**
 * The CONTENT of a change, as a patch — the companion to `file_write`.
 *
 * Two events rather than one because they answer different questions and have
 * wildly different sizes. `file_write` is a name a code panel refreshes on; it
 * is small, it is emitted for every write, and clients already consume it. A
 * patch carries the before and after and is bounded but large, so a client that
 * only wants to know "which file changed" must not be made to receive it.
 * `file_write` therefore keeps its exact shape and this arrives beside it.
 */
export const StreamFilePatch = 'file_patch';

/** The plan turn's summary, ready to render. Engine: `plan_ready`. */
export const StreamPlanReady = 'plan_ready';

/** Cumulative spend for the turn. Engine: `cost_update` (see note 3 above). */
export const StreamCostUpdate = 'cost_update';

/** Clarifying questions the user must answer. Engine wire name: `astra_question`. */
export const StreamQuestionAsked = 'question_asked';

/** Those questions were answered, timed out, or auto-answered. Engine wire
 *  name: `astra_question_resolved`. */
export const StreamQuestionResolved = 'question_resolved';

/** The agent wants permission for something the sandbox cannot decide alone. */
export const StreamPermissionAsked = 'permission_asked';

/** That permission was granted, refused or timed out. */
export const StreamPermissionResolved = 'permission_resolved';

/** A preview URL is live and serving. Engine: `preview { url }`. */
export const StreamPreviewReady = 'preview_ready';

/** The backend lane changed state. Engine: `backend_ready` / `backend_restarted`
 *  / `backend_unhealthy`, collapsed into one event with a `state` field. */
export const StreamBackendState = 'backend_state';

/** The turn is running and the workspace id is known. Engine: `pipeline_start`. */
export const StreamRunStart = 'run_start';

/** A coarse phase label for the progress UI. Engine: `status`. */
export const StreamStatus = 'status';

/** The turn finished its work. Engine: `pipeline_complete` / `generation_complete`
 *  / `analysis_complete`. */
export const StreamRunComplete = 'run_complete';

/** The turn failed. Engine: `pipeline_error` / `pipeline_timeout` /
 *  `generation_error` / `analysis_error` / `agent_error`. */
export const StreamRunError = 'run_error';

/** The turn was stopped — by the user, a disconnect or a spend cap. NOT an
 *  error: the engine's own persistence deliberately keeps `pipeline_cancelled`
 *  out of its ERROR_EVENTS set, because classifying a closed tab as a failure
 *  put a permanent red chip in the chat history. */
export const StreamRunCancelled = 'run_cancelled';

/** The agent undid a run's edits — `POST /runs/:id/undo`. The `file_patch`
 *  frames that follow carry the restored content, so an open editor refreshes
 *  from the stream rather than by polling. */
export const StreamRunReverted = 'run_reverted';

/** Those edits were put back — `POST /runs/:id/redo`. */
export const StreamRunRestored = 'run_restored';

/** Terminal. Always last, on every path including cancellation and replay. */
export const StreamDone = 'done';

export const StreamEvents = {
  Thinking: StreamThinking,
  Log: StreamLog,
  ToolCall: StreamToolCall,
  ToolResult: StreamToolResult,
  FileWrite: StreamFileWrite,
  FilePatch: StreamFilePatch,
  PlanReady: StreamPlanReady,
  CostUpdate: StreamCostUpdate,
  QuestionAsked: StreamQuestionAsked,
  QuestionResolved: StreamQuestionResolved,
  PermissionAsked: StreamPermissionAsked,
  PermissionResolved: StreamPermissionResolved,
  PreviewReady: StreamPreviewReady,
  BackendState: StreamBackendState,
  RunStart: StreamRunStart,
  Status: StreamStatus,
  RunComplete: StreamRunComplete,
  RunError: StreamRunError,
  RunCancelled: StreamRunCancelled,
  RunReverted: StreamRunReverted,
  RunRestored: StreamRunRestored,
  Done: StreamDone,
} as const;

export type StreamEventName = (typeof StreamEvents)[keyof typeof StreamEvents];

// ─────────────────────────────────────────────────────────────────────────────
// Shared value types
// ─────────────────────────────────────────────────────────────────────────────

/** Which lane produced the frame. The engine calls this `engine` and puts
 *  `astra` / `web` / `mobile` in it. */
export type StreamEngine = 'astra' | 'web' | 'mobile' | 'backend';

/** Token counts exactly as the runner reports them on `step-finish`. */
export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export type ToolStatus = 'pending' | 'running' | 'completed' | 'error';

/**
 * One choice.
 *
 * `id` IS THE LABEL on the agent lane, and that is a decision rather than an
 * accident. opencode's `question` tool gives its options no identity at all —
 * `{ label, description }` — and its reply route takes the SELECTED LABEL
 * STRINGS back (`POST /question/:id/reply { answers: string[][] }`). Minting
 * synthetic ids here would mean something has to hold the id→label table
 * between the ask and the answer, which is a per-run map on a worker that may
 * not be the worker taking the reply. Making them the same string removes the
 * table: a client echoes the id it was given, the route forwards it verbatim,
 * and a free-typed answer is just an id the ask did not offer.
 */
export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
  /** Absent ⇒ `'text'`. `'image'` makes the set render as a picture picker. */
  kind?: 'text' | 'image';
  imageUrl?: string;
  thumbUrl?: string;
  alt?: string;
}

/** `id` is the question's INDEX in the set, as a string, on the agent lane —
 *  opencode's answers are positional, so the position is the identity. */
export interface Question {
  id: string;
  text: string;
  options: QuestionOption[];
  multiSelect: boolean;
  /** Short label (opencode's `header`), when the asker gave one. */
  header?: string;
  /** May the user type an answer that is not on the list? Absent ⇒ yes. */
  allowCustom?: boolean;
}

/** `agent_turn` is a question opencode's own `question` tool raised inside a
 *  thread turn; the other two are the generation pipeline's own gate. */
export type QuestionPhase = 'pre_build' | 'mid_build' | 'agent_turn';

/** `host` — the automatic responder answered for a headless run. `declined` —
 *  it dismissed the question instead, which opencode reports to the model as a
 *  rejected tool call rather than as an answer. */
export type QuestionResolutionSource =
  | 'user'
  | 'recommended_button'
  | 'timeout'
  | 'host'
  | 'declined';

export interface AnswerEntry {
  questionId: string;
  optionIds: string[];
}

export type PermissionDecision = 'allowed' | 'denied' | 'timeout';

export type PreviewTarget = 'web' | 'mobile' | 'backend';

export type BackendLaneState = 'starting' | 'ready' | 'restarted' | 'unhealthy' | 'unrecovered';

/** Why a run stopped short. `spend_cap` and `no_progress` are watchdog stops,
 *  not user ones, and a UI should say so. */
export type RunCancelReason = 'user' | 'disconnect' | 'spend_cap' | 'no_progress' | 'shutdown';

// ─────────────────────────────────────────────────────────────────────────────
// Payloads
// ─────────────────────────────────────────────────────────────────────────────

export interface StreamThinkingPayload {
  engine: StreamEngine;
  text: string;
}

export interface StreamLogPayload {
  engine: StreamEngine;
  text: string;
}

/**
 * `callId` is what pairs a start with its result. The engine has no such id
 * today — its two `tool_call` frames are correlated only by tool name and
 * arrival order, which breaks the moment two tools run concurrently.
 */
export interface StreamToolCallPayload {
  engine: StreamEngine;
  callId: string;
  name: string;
  status: ToolStatus;
  /** The tool's arguments, as the runner reported them. Shape is tool-specific. */
  input?: Record<string, unknown>;
}

export interface StreamToolResultPayload {
  engine: StreamEngine;
  callId: string;
  name: string;
  status: ToolStatus;
  durationMs?: number;
  /** Set only when `status` is `'error'`. */
  error?: string;
}

/**
 * UNCHANGED BY T099, deliberately. The agent panel consumes this today and the
 * patch fields went into their own event rather than in here, so a client that
 * never learns about `file_patch` is byte-identical to before.
 */
export interface StreamFileWritePayload {
  engine: StreamEngine;
  path: string;
}

/**
 * What actually changed in one file.
 *
 * `unifiedDiff` is always present and is the field to render; `oldContent` and
 * `newContent` are present only when both were known and small enough to carry
 * (an `edit` gives both, a whole-file `write` gives only the new one, and a
 * revert reads both back from the agent's own snapshot diff). `truncated` says
 * the diff was cut at the size ceiling, so a client shows what it has and
 * fetches the file rather than believing it has the whole change.
 */
export interface StreamFilePatchPayload {
  engine: StreamEngine;
  path: string;
  unifiedDiff: string;
  oldContent?: string;
  newContent?: string;
  additions?: number;
  deletions?: number;
  /** `created` · `modified` · `deleted`. */
  change?: 'created' | 'modified' | 'deleted';
  truncated?: boolean;
  /** Which tool call produced it, when it came from one — pairs with `tool_call`. */
  callId?: string;
  /** `tool` — synthesised from the edit's own arguments as it happened.
   *  `revert` — read back from the agent after an undo/redo. */
  source: 'tool' | 'revert';
}

export interface StreamPlanReadyPayload {
  engine: StreamEngine;
  summary: string;
}

/**
 * Cumulative, not incremental — the engine re-sends the running total on every
 * `step-finish`, so a client that misses a frame is still correct after the
 * next one.
 *
 * `final` marks the ONE frame per turn that carries the settled total, written
 * after the turn has ended. Without it a client showing "the last cost_update"
 * is showing whichever step happened to be last before the stream went quiet,
 * which is a fraction of the turn whenever the final step's frame is missed —
 * and it cannot tell "the turn is still going" from "this is the answer".
 * Absent is false.
 */
export interface StreamCostUpdatePayload {
  engine: StreamEngine;
  tokens: TokenUsage;
  costUsd: number;
  final?: boolean;
}

export interface StreamQuestionAskedPayload {
  questionSetId: string;
  phase: QuestionPhase;
  /** ISO-8601. Server-authoritative: the set auto-resolves to the recommended
   *  answers at this instant whether or not a client is watching. */
  deadlineAt: string;
  questions: Question[];
}

export interface StreamQuestionResolvedPayload {
  questionSetId: string;
  source: QuestionResolutionSource;
  answers: AnswerEntry[];
}

/**
 * `resources` is the concrete list the action names — paths, hosts, commands.
 *
 * `deadlineAt` is the HOST's, not the agent's: opencode parks an ask on a
 * Deferred with no timeout and no default of its own, so the only deadline that
 * exists is the one the driver's watchdog is counting down. A client that
 * renders a countdown is rendering the moment the turn gets reaped.
 *
 * The optional fields are lifted out of opencode's per-tool `metadata` so a
 * dialog can say what is being asked WITHOUT knowing the tool vocabulary:
 * `edit` carries `{ filepath, diff }`, `bash` carries `{ command }`,
 * `external_directory` carries `{ command, directories }`, `webfetch` carries
 * `{ url }`. `summary` is the one-line form for a compact list.
 */
export interface StreamPermissionAskedPayload {
  permissionId: string;
  action: string;
  resources: string[];
  deadlineAt: string;
  /** The tool call this ask is blocking — pairs with `tool_call.callId`. */
  callId?: string;
  path?: string;
  command?: string;
  url?: string;
  /** The proposed change, when the ask is about an edit. */
  diff?: string;
  summary?: string;
  /** Patterns that a `reply: 'always'` would approve for the rest of the session. */
  always?: string[];
}

export interface StreamPermissionResolvedPayload {
  permissionId: string;
  decision: PermissionDecision;
  /**
   * `'host'` when the automatic responder answered — a headless run, where
   * nobody is watching. `'user'` when a person did, through
   * `POST /runs/:id/permissions/:permissionId` or the agent's own UI.
   *
   * NOT a userId. The driver learns that an ask was settled from opencode's
   * `permission.replied` event, which carries the reply and not the replier,
   * and the driver is the only writer on a run's stream. Attributing a
   * teammate's answer by name would need a second side channel between the
   * route and the driver for a string nothing reads yet.
   */
  decidedBy: 'host' | 'user';
  /** opencode's own vocabulary, when the reply came back on the event stream. */
  reply?: 'once' | 'always' | 'reject';
}

export interface StreamPreviewReadyPayload {
  target: PreviewTarget;
  url: string;
  port?: number;
}

export interface StreamBackendStatePayload {
  state: BackendLaneState;
  port?: number;
}

export interface StreamRunStartPayload {
  runId: string;
  workspaceId: string;
  engine: StreamEngine;
  /** Which agent answers this turn — `build`, `plan`, … */
  agent: string;
}

export interface StreamStatusPayload {
  phase: string;
  text: string;
}

export interface StreamRunCompletePayload {
  runId: string;
  ok: boolean;
  previewUrl: string | null;
  artifactUrl: string | null;
  durationMs: number;
  costUsd: number;
}

/** `code` is a stable machine string (`timeout`, `blocked_by_ic`, `spend_cap`,
 *  `warm_generation_failed`, …); `message` is for humans. */
export interface StreamRunErrorPayload {
  runId: string;
  code: string;
  message: string;
}

export interface StreamRunCancelledPayload {
  runId: string;
  reason: RunCancelReason;
}

/**
 * A run's file changes were undone (`run_reverted`) or put back
 * (`run_restored`). `files` is the paths that moved, and a `file_patch` frame
 * follows for each one carrying the content an open editor should now show.
 */
export interface StreamRunRevertedPayload {
  runId: string;
  files: string[];
  additions: number;
  deletions: number;
}

export type StreamRunRestoredPayload = StreamRunRevertedPayload;

/** `source` distinguishes a live terminal from one synthesised by the replay
 *  endpoint for a run whose own `done` was never persisted. */
export interface StreamDonePayload {
  source: 'live' | 'persisted';
}

// ─────────────────────────────────────────────────────────────────────────────
// Name → payload map
// ─────────────────────────────────────────────────────────────────────────────

export type StreamPayloads = {
  thinking: StreamThinkingPayload;
  log: StreamLogPayload;
  tool_call: StreamToolCallPayload;
  tool_result: StreamToolResultPayload;
  file_write: StreamFileWritePayload;
  file_patch: StreamFilePatchPayload;
  plan_ready: StreamPlanReadyPayload;
  cost_update: StreamCostUpdatePayload;
  question_asked: StreamQuestionAskedPayload;
  question_resolved: StreamQuestionResolvedPayload;
  permission_asked: StreamPermissionAskedPayload;
  permission_resolved: StreamPermissionResolvedPayload;
  preview_ready: StreamPreviewReadyPayload;
  backend_state: StreamBackendStatePayload;
  run_start: StreamRunStartPayload;
  status: StreamStatusPayload;
  run_complete: StreamRunCompletePayload;
  run_error: StreamRunErrorPayload;
  run_cancelled: StreamRunCancelledPayload;
  run_reverted: StreamRunRevertedPayload;
  run_restored: StreamRunRestoredPayload;
  done: StreamDonePayload;
};

/** A fully-typed frame — the discriminated union a client switches on. */
export type StreamEnvelope = {
  [E in StreamEventName]: { id: number; event: E; data: StreamPayloads[E] };
}[StreamEventName];

/** The stream shares the socket contract's version: one bump moves both, so a
 *  client cannot be current on one surface and stale on the other. */
export type StreamContractVersion = typeof CONTRACT_VERSION;

type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;

const _streamPayloadsCoverEveryStreamEvent: Exact<StreamEventName, keyof StreamPayloads> = true;

void _streamPayloadsCoverEveryStreamEvent;
