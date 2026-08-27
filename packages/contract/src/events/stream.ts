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
// 4. `permission_asked` / `permission_resolved` ARE NOT EMITTED TODAY. The host
//    answers opencode's permission asks itself inside the container
//    (controller/permission-responder.ts) and only logs
//    `astra_permission_ask` / `astra_permission_ask_unanswered`; refusals reach
//    the caller as `AstraRunResult.permissionDenials` after the turn is over.
//    They are defined here because a user-facing IDE has to be able to show the
//    ask and take the answer, and because a name added later is a version bump
//    while a name reserved now is free. Nothing emits them yet — see the log.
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

/** The plan turn's summary, ready to render. Engine: `plan_ready`. */
export const StreamPlanReady = 'plan_ready';

/** Cumulative spend for the turn. Engine: `cost_update` (see note 3 above). */
export const StreamCostUpdate = 'cost_update';

/** Clarifying questions the user must answer. Engine wire name: `astra_question`. */
export const StreamQuestionAsked = 'question_asked';

/** Those questions were answered, timed out, or auto-answered. Engine wire
 *  name: `astra_question_resolved`. */
export const StreamQuestionResolved = 'question_resolved';

/** The agent wants permission for something the sandbox cannot decide alone.
 *  NOT EMITTED YET — see note 4 above. */
export const StreamPermissionAsked = 'permission_asked';

/** That permission was granted, refused or timed out. NOT EMITTED YET. */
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

/** Terminal. Always last, on every path including cancellation and replay. */
export const StreamDone = 'done';

export const StreamEvents = {
  Thinking: StreamThinking,
  Log: StreamLog,
  ToolCall: StreamToolCall,
  ToolResult: StreamToolResult,
  FileWrite: StreamFileWrite,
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

export interface Question {
  id: string;
  text: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

export type QuestionPhase = 'pre_build' | 'mid_build';

export type QuestionResolutionSource = 'user' | 'recommended_button' | 'timeout';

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

export interface StreamFileWritePayload {
  engine: StreamEngine;
  path: string;
}

export interface StreamPlanReadyPayload {
  engine: StreamEngine;
  summary: string;
}

/**
 * Cumulative, not incremental — the engine re-sends the running total on every
 * `step-finish`, so a client that misses a frame is still correct after the
 * next one.
 */
export interface StreamCostUpdatePayload {
  engine: StreamEngine;
  tokens: TokenUsage;
  costUsd: number;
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

/** `resources` is the concrete list the action names — paths, hosts, commands. */
export interface StreamPermissionAskedPayload {
  permissionId: string;
  action: string;
  resources: string[];
  deadlineAt: string;
}

export interface StreamPermissionResolvedPayload {
  permissionId: string;
  decision: PermissionDecision;
  /** userId, or `'host'` when the sandbox policy answered on the user's behalf. */
  decidedBy: string;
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
