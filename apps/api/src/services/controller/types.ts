// Controller types — the Astra drive layer. "opencode" in identifiers here is
// the previous harness's name; the agent is packages/astra since 2026-12-28.
//
// The Controller drives the agent harness over HTTP inside the warm
// container. It OWNS everything the harness does not: safety gate, spend
// watchdog, secret scan, event-map, session persistence. See Astra_Plan.md §4/§6.
//
// Runner shape confirmed in Phase 0 (PHASE0-FINDINGS.md): we drive the V1 surface
// (`POST /session` + blocking `POST /session/:id/message` + `GET /event`), because
// V1 gives a blocking prompt, a real `session.status: idle`, and real cost (V2
// hardcodes cost:0). We meter tokens ourselves regardless (D9).

import type { ProviderFailure } from './provider-failure.js';
import type { FastifyBaseLogger } from 'fastify';

/** A project targets exactly one platform (D3). */
export type AstraPlatform = 'web' | 'mobile';

/** How a driven run ended. Mirrors EngineHttpResult's outcome vocabulary. */
export type AstraOutcome = 'completed' | 'failed' | 'cancelled';

/** One decoded opencode SSE event off `GET /event`. */
export interface AstraEvent {
  /** Monotonic event id from the stream envelope (opencode's, not ours). */
  id?: string | undefined;
  /** Event type string, e.g. `message.part.updated`, `session.status`. */
  type: string;
  /** Event payload (opencode's `properties`). */
  properties: Record<string, unknown>;
}

/** Token counts as opencode reports them on `step-finish`. */
export interface AstraTokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

/**
 * One LLM call within a turn — captured off each `step-finish` so per-call
 * token + cost usage is persistable to `llm_call_events` (the Tokens tab). The
 * cost is priced with the SAME rate the spend-watchdog uses, so the sum of a
 * turn's call costs reconciles exactly with `AstraRunResult.spentUsd`.
 */
export interface AstraCallEvent {
  /** 0-based position of this call within the turn (→ llm_call_events.call_index). */
  callIndex: number;
  /** Provider segment of the model ref, e.g. `openrouter`. */
  provider: string | null;
  /** Model id without the provider prefix, e.g. `deepseek/deepseek-v4-pro`. */
  model: string;
  tokens: AstraTokens;
  costUsd: number;
  finishReason: string | null;
  /** ISO-8601 timestamp when this step finished. */
  callTs: string;
}

/** Everything the Controller needs to drive one Astra generation turn. */
export interface AstraRunSpec {
  /** Reachable host for opencode: bridge IP (prod) or 127.0.0.1 (local dev). */
  host: string;
  /** opencode serve port (VESSEL_AGENT_OPENCODE_PORT). */
  port: number;
  platform: AstraPlatform;
  projectId: string;
  generationId: string;
  userId: string;
  prompt: string;
  /**
   * Absolute in-container directory opencode writes INTO (the workspace, `/app`).
   * Sent as `?directory=` on every V1 call so the session is scoped to it.
   */
  directory: string;
  /**
   * Resume an existing session (refinement flow, D7). When set the Controller
   * reuses this session id instead of creating a new one — the conversation +
   * file context carry over and opencode auto-compacts.
   *
   * VERIFIED, NOT ASSUMED. The Controller probes `GET /session/:id` first: a
   * persisted id is only resumable while the opencode process that owns it still
   * has it open, and a resume against a dead id used to 404 and do no work at
   * all. Not live ⇒ the Controller opens a fresh session and reports that back
   * via `resumedSession: false`, so the caller can supply a context primer.
   */
  resumeSessionId?: string | undefined;
  /**
   * Refuse to silently substitute a fresh session when `resumeSessionId` turns
   * out not to be live — return `resumeUnavailable` instead, having sent no
   * prompt and spent nothing.
   *
   * The caller needs this when the PROMPT depends on the session being warm. A
   * refinement that expects to continue the build conversation is told "you
   * already know this project, do not go exploring" and is given no workspace
   * index, because it should not need one. If the session died between the
   * caller's probe and this one, quietly running that prompt in a blank session
   * hands the model an instruction not to look things up together with no way to
   * know them — actively worse than a cold start. Better to say so and let the
   * caller rebuild the prompt.
   */
  requireResume?: boolean | undefined;
  /** Called once with the session id as soon as it's known, so the caller can
   *  persist it to `projects.astra_session_id` for resume. */
  onSessionId?: ((sessionId: string) => void) | undefined;
  /** Relay each mapped event as a flattened text line (logs). */
  onChunk?: ((text: string) => void) | undefined;
  /** Relay each mapped event in STRUCTURED browser form (name + data). */
  onEvent?: ((eventName: string, data: string) => void) | undefined;
  /**
   * Relay each event in the STREAM CONTRACT's vocabulary
   * (`packages/contract/src/events/stream.ts` — `thinking`, `tool_call`,
   * `tool_result`, `file_write`, `cost_update`).
   *
   * Separate from `onEvent` rather than replacing it, because the two speak to
   * different clients. `onEvent` speaks the engine's historical names and the
   * generation routes and their frontend are written against them; renaming
   * those in place is a wire break for a client nobody has migrated. A caller
   * that wants the contract asks for it, and a caller that does not is
   * byte-identical to before.
   *
   * `data` is the payload OBJECT, not a JSON string: the run-stream writer
   * serialises once when it stamps the frame's `id:`, and handing it a string
   * would mean parsing to re-serialise.
   */
  onStream?: ((eventName: string, data: Record<string, unknown>) => void) | undefined;
  /** Client disconnect / stop-button → abort the run. */
  abortSignal?: AbortSignal | undefined;
  log?: FastifyBaseLogger | undefined;
  /**
   * Which opencode agent answers this turn (e.g. `'plan'`). Omitted ⇒ the
   * configured default, `build`, which is every pre-existing call site.
   *
   * opencode resolves the agent per MESSAGE, so a plan turn and the build turn
   * that follows it can share one session — the builder then has the plan in its
   * own conversation rather than being handed it again as prompt text.
   */
  agent?: string | undefined;
  /** Per-run hard USD spend cap (VESSEL_AGENT_MAX_SPEND_USD). */
  maxSpendUsd?: number | undefined;
  /**
   * Fraction of `maxSpendUsd` at which the run reports wind-down
   * (VESSEL_AGENT_SPEND_WINDDOWN_RATIO). Absent ⇒ the env default.
   */
  spendWinddownRatio?: number | undefined;
  /** No-progress stall timeout in ms (VESSEL_AGENT_NO_PROGRESS_TIMEOUT_MS). */
  noProgressMs?: number | undefined;
  /** Wall-clock ceiling in ms (VESSEL_AGENT_MAX_WALLCLOCK_MS). */
  maxWallclockMs?: number | undefined;
  /**
   * Ceiling on ONE tool execution in ms (VESSEL_AGENT_TOOL_EXECUTION_TIMEOUT_MS). While
   * a tool call is in flight the no-progress arm is suppressed (a long bash
   * streams no events but is not a stall) and this longer budget bounds the run.
   */
  toolExecutionMs?: number | undefined;
  /**
   * How long a turn BLOCKED on an unanswered permission ask may sit before the
   * stall arm reaps it (VESSEL_AGENT_PERMISSION_ASK_TIMEOUT_MS). The host answers asks
   * in milliseconds, so reaching this means the reply never landed. Clamped to
   * `noProgressMs` — a blocked turn can never outlive the ordinary stall budget.
   */
  permissionAskMs?: number | undefined;
  /**
   * Who answers this turn's permission asks. Absent ⇒ `'auto'`.
   *
   * `'auto'` is the behaviour every caller had before T098 and every headless
   * caller still has: `permission-responder.ts` answers in milliseconds, because
   * nobody is watching and the alternatives are refuse and wait forever.
   *
   * `'user'` means an ask goes out as a `permission_asked` frame and the turn
   * blocks until `POST /runs/:id/permissions/:permissionId` answers it — which
   * replies to the agent directly, so this driver learns the outcome from
   * opencode's own `permission.replied` event rather than from a callback.
   *
   * DEFAULTING TO AUTO IS THE SAFETY PROPERTY. A caller that forgets to state a
   * mode gets the one that cannot hang, and only a caller that KNOWS there is a
   * screen and a person in front of it opts into waiting.
   */
  permissionMode?: 'auto' | 'user' | undefined;
  /** The same choice for the agent's `question` tool. Absent ⇒ `'auto'`, which
   *  declines. See question-responder.ts for why declining was ever right. */
  questionMode?: 'auto' | 'user' | undefined;
  /**
   * How long THIS turn may run without writing a file
   * (VESSEL_AGENT_NO_WRITE_PROGRESS_TIMEOUT_MS). Absent/0 ⇒ the arm is off.
   *
   * Deliberately per-turn rather than global: a plan or audit turn writes
   * nothing by design and would breach instantly. Only the turns whose job is
   * to change files — build and the gate repairs — pass it.
   */
  noWriteProgressMs?: number | undefined;
  /**
   * The user's OWN words for this turn, unwrapped — no preamble, recap or
   * context blocks. Restated at the top of every truncation continuation (see
   * `request-anchor.ts`). Absent ⇒ the driver anchors on `prompt` itself, whose
   * tail is where a thread turn's rendered prompt carries the user's message.
   */
  userRequest?: string | undefined;
  /**
   * Consecutive provider failures (engine retries) that end the turn, and how
   * long the streak must have lasted. Absent ⇒ the driver's defaults (3 over
   * two minutes); 0 disables the arm. See `BreachReason` → `provider_failures`.
   */
  maxConsecutiveProviderFailures?: number | undefined;
  providerFailureWindowMs?: number | undefined;
}

/**
 * What the harness's in-session checks reported this turn, folded from its
 * `astra.verify` (typecheck/build, `guard.verify`) and `astra.acceptance` events.
 *
 * ALL ZERO MEANS "NEVER RAN", NOT "PASSED": the gate only runs after a turn
 * that wrote something, so a chat turn, a read-only turn and a workspace with
 * no checks declared all land there. A caller that reads `failed === 0` as a
 * green build is reporting a check nobody ran.
 */
export interface AstraVerification {
  verify: {
    runs: number;
    passed: number;
    failed: number;
    maxRound: number;
    /** Rounds exhausted with a check still failing — the turn ended on a broken build. */
    giveUps: number;
    /** Names of the checks that failed at least once, in first-seen order. */
    failedChecks: string[];
    autofixResolved: number;
    autofixReverted: number;
  };
  acceptance: {
    runs: number;
    passed: number;
    failed: number;
    maxRound: number;
    giveUps: number;
    /** Unmet count of the LAST acceptance run (a level, not a sum). */
    unmet: number;
    firsts: string[];
  };
}

/** Result of one driven Astra turn. Superset of EngineHttpResult so a pipeline
 *  adapter can map it into the legacy shape during migration. */
export interface AstraRunResult {
  platform: AstraPlatform;
  outcome: AstraOutcome;
  /** The session id used (created or resumed) — persist for the next refinement. */
  sessionId: string | null;
  /**
   * true when `resumeSessionId` was asked for AND proved live, so this turn
   * continued a real conversation. false covers both "no resume asked" and
   * "resume asked but the session was gone" — the caller distinguishes them by
   * whether it passed a `resumeSessionId` at all.
   */
  resumedSession: boolean;
  /**
   * true when `requireResume` was set and the session was not live, so NOTHING
   * ran. The caller should rebuild its prompt for a cold session and try again.
   */
  resumeUnavailable: boolean;
  /** true when the client aborted mid-run (stop button / spend kill). */
  cancelled: boolean;
  /** true when opencode could not be reached at all (before any byte). */
  connectFailed: boolean;
  /** true when an internal timeout (no-progress / wall-clock) aborted the run. */
  timedOut: boolean;
  /** true when the spend cap tripped the abort. */
  spendCapped: boolean;
  /**
   * true when the turn crossed the wind-down threshold — most of the budget is
   * gone, so the caller should finish what exists rather than start anything new.
   *
   * Distinct from `spendCapped`, which means the run was already killed. This is
   * the warning that arrives while there is still money left to land the plane:
   * the caller uses it to skip further repair rounds and verification passes,
   * whose cost is exactly what pushes a run over the cap mid-write and leaves
   * the user an app in a state nobody designed.
   */
  spendWinddown: boolean;
  /**
   * The assistant's final prose for this turn, reasoning excluded. '' when the
   * turn produced none or the response shape was unrecognised.
   *
   * Most turns are judged by the files they wrote and ignore this. The planning
   * turn cannot be: it is read-only, so its text IS its output.
   */
  text: string;
  /** Total tokens summed across the turn (all step-finish events). */
  tokens: AstraTokens;
  /** Our own priced spend for the turn (we never trust opencode's `cost`). */
  spentUsd: number;
  /** Per-call ledger (one per step-finish) for persistence to `llm_call_events`. */
  calls: AstraCallEvent[];
  /**
   * true only when a clean terminal (`session.status: idle`) was observed. A run
   * whose stream ended mid-flight with no terminal is classified `failed` even if
   * the HTTP call returned — a missing terminal is failure, not success
   * (landmine: dead runs must not bill as successes).
   */
  sawTerminal: boolean;
  /**
   * The turn ran out of CONTINUATIONS while still being cut off by the model's
   * per-response output cap — so its last tool call never ran and the work it
   * announced is not on disk.
   *
   * This is NOT the same as failure. The HTTP call returned 200 and the session
   * went idle, so every terminal signal says "finished"; the model simply never
   * got to say what it was about to. Generation feb1c2c2 ended exactly here —
   * `finish_reason: length` mid-`edit` of `app/page.tsx`, the call recorded as
   * `input: {}` / `Tool execution aborted`, and the untouched starter template
   * shipped as a success. `finishReason` was already captured at the time and
   * read by nothing but the cost ledger.
   *
   * The caller must treat it as "the build did not finish": route it into the
   * repair loop rather than reporting the turn as clean. See
   * `pipeline.service.ts` → `truncatedBuildFinding`.
   */
  truncated: boolean;
  /** How many continuation prompts this turn needed. 0 on the normal path. */
  continuations: number;
  /**
   * The last engine-reported failure of this turn, or null.
   *
   * On the blocking path a failure came back as a non-200 status and the caller
   * could read it off the response. `POST /session/:id/prompt_async` has
   * already answered 204 by the time anything can go wrong, and opencode
   * publishes the reason as a `session.error` event instead — so this field is
   * the only place it exists. Without it, a turn that died on a provider auth
   * error and one that died on a context overflow are the same silent
   * `failed`, and `runs.error` has nothing to record.
   *
   * ABORTS ARE EXCLUDED. A cancelled turn emits `session.error` with `Aborted`,
   * which is this driver's own stop signal coming back to it; recording that
   * would put an engine failure against every user Stop.
   */
  errorMessage: string | null;
  /**
   * Permission requests the host REFUSED on the model's behalf, in order.
   *
   * Empty on every healthy turn. A non-empty list means the engine tried to do
   * something the sandbox has no way to approve — nobody is watching, so the
   * only alternatives are "refuse" and "wait forever", and waiting forever is
   * what cost generation 70db5940 twelve silent minutes and $0.65. Surfaced as a
   * finding rather than swallowed: a run that was refused something it wanted is
   * a run whose output deserves a second look.
   */
  permissionDenials: { action: string; resources: string[] }[];
  /**
   * The turn ended because an ask ran out its fuse with nobody answering.
   *
   * Set ALONGSIDE `timedOut`, never instead of it, so every existing reader
   * keeps working. It exists because on the `user` path this is an ordinary
   * outcome — the tab was closed, the user walked away — and recording that as
   * a plain timeout puts it in the same bucket as a model that stopped
   * emitting, which is a defect. `runs.termination_reason` splits them:
   * `unanswered_permission` here, `timed_out` for everything else.
   */
  permissionUnanswered: boolean;
  /**
   * opencode's id for the USER message that started this turn, or null.
   *
   * THE ANCHOR UNDO REVERTS TO. `POST /session/:id/revert { messageID }` undoes
   * that message and everything downstream of it, so "undo this run" is exactly
   * "revert to the message this run sent" — and nothing else in the system knows
   * which message that was. A thread's session is shared by every turn in it, so
   * a run cannot be identified by its session, and opencode's message ids are
   * not ours to guess.
   *
   * Taken off the event stream (`message.updated`, `info.role === 'user'`, first
   * one of the turn) rather than from the prompt call, because `prompt_async`
   * answers 204 with no body.
   */
  promptMessageId: string | null;
  /** In-session verify / acceptance outcomes — see `AstraVerification`. */
  verification: AstraVerification;
  /**
   * How full the session's context is after this turn: the prompt occupancy of
   * the last METERED call (`contextTokensFromCalls`). 0 ⇒ unknown, which
   * session reuse treats as "no headroom". Persist this, not a figure re-derived
   * from `calls[last]` — an aborted final step carries zero tokens.
   */
  contextTokens: number;
  /**
   * Set when the MODEL PROVIDER is what stopped the turn: a rejected key, an
   * empty balance, or an outage the engine could not retry its way out of.
   * null on every other turn, including one that hit a provider error and then
   * recovered.
   *
   * `code` is stable and is what to branch and alert on; `message` is fixed
   * public copy. When this is set `errorMessage` carries that same public
   * sentence — the provider's own text reaches the server log and nothing else,
   * because it is not ours to vouch for and has carried key fragments before.
   *
   * Optional in the type only so a hand-built fixture still compiles; the
   * driver always sets it.
   */
  providerFailure?: ProviderFailure | null;
  /**
   * The driver asked the engine to stop this turn and could NOT confirm that it
   * did (the abort was refused, or the session was still busy afterwards).
   *
   * A cancelled or timed-out turn whose session is still running is still
   * WRITING FILES. A caller about to undo the turn, or start another one in the
   * same workspace, must not read `cancelled` as "nothing is touching the
   * worktree" when this is true. Optional for the same reason as above.
   */
  abortUnconfirmed?: boolean;
}

/** Zero-value token accumulator. */
export function emptyTokens(): AstraTokens {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}
