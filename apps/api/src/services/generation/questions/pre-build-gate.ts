// Pre-build clarifying-question gate — the orchestration shared by all three
// in-scope flows (fresh generate, refine, convert; CONTRACT.md "Scope v1").
//
// Sequence: ambiguity gate -> (if ambiguous) persist pending set -> emit
// `astra_question` -> block until resolved (user answer / server timeout /
// caller cancel) -> emit `astra_question_resolved` -> return the prompt
// suffix to append to the build prompt.
//
// FAIL-OPEN by construction: every awaited step is wrapped so that any
// exception collapses to "proceed with the original prompt, unchanged" — this
// module must never be the reason a generation stalls or errors.

import { randomUUID } from 'node:crypto';
import {
  runAmbiguityGate,
  type AmbiguityGateConfig,
  type AmbiguityGateContext,
  type UsageLogger,
} from './ambiguity-gate.js';
import { buildPromptSuffix } from './prompt-suffix.util.js';
import {
  buildDataIntentQuestion,
  detectDataCaptureIntent,
  readDataIntentMode,
  type DataIntentMode,
} from './data-intent.js';
import { QuestionsStore } from './questions.store.js';
import {
  DURABLE_EVENT_ASKED,
  DURABLE_EVENT_RESOLVED,
  QUESTION_DEADLINE_MS,
  WIRE_EVENT_ASKED,
  WIRE_EVENT_RESOLVED,
  recommendedAnswers,
  type AstraQuestionPayload,
  type AstraQuestionResolvedPayload,
  type PendingQuestionSet,
} from './questions.types.js';

/** Poll interval while waiting for a resolution. Short enough to feel live, cheap enough to run for up to 5 minutes. */
const POLL_INTERVAL_MS = 1000;

export interface QuestionEmitter {
  /**
   * Write `wireEvent` live on whatever SSE stream this call site owns (a
   * no-op if none is open yet) AND persist it durably under `durableEvent`
   * (CONTRACT.md: wire `astra_question`/`astra_question_resolved`, durable
   * `question_asked`/`question_resolved`). Never throws.
   */
  emit(wireEvent: string, durableEvent: string, payload: unknown): void;
}

export interface PreBuildGateDeps {
  redis: import('ioredis').Redis;
  log?: UsageLogger;
  openrouter: AmbiguityGateConfig;
  emitter: QuestionEmitter;
  /** Sync check — the caller's existing AbortController.signal.aborted (client Stop/disconnect-driven cancel). */
  isCancelled: () => boolean;
  /**
   * What this run already knows (build type, film switch). Absent ⇒ the gate
   * sees only the prompt, exactly as before. The `previouslyAsked` half is
   * filled in HERE from the store — callers don't need to know it exists.
   */
  context?: Omit<AmbiguityGateContext, 'previouslyAsked'> | undefined;
  /**
   * Ask what should happen to form submissions when the brief implies a data
   * surface but never says (see data-intent.ts). Absent ⇒ not asked, which is
   * the pre-existing behaviour.
   */
  dataIntent?:
    | {
        /**
         * The user has ALREADY decided — they said "database" in the prompt, or
         * turned the admin panel on. Asking again would be asking them to repeat
         * themselves.
         */
        alreadyDeclared: boolean;
      }
    | undefined;
}

export interface PreBuildGateResult {
  /** Empty string when the prompt was clear (the common, zero-friction case) or the gate failed open. */
  promptSuffix: string;
  questionSetId?: string;
  /**
   * What the user said should happen to submitted data, when asked. Null when
   * the question was not asked or produced no usable answer — callers then fall
   * back to whatever they inferred from the prompt.
   */
  dataIntentMode?: DataIntentMode | null;
}

const CLEAR: PreBuildGateResult = { promptSuffix: '' };

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Block until this question set resolves (any source) or the caller cancels.
 * Never throws. On a genuine deadline miss (nobody resolved it and we're the
 * one noticing), this function itself performs the timeout resolution.
 *
 * EXPORTED (not moved) so every blocking question flow shares ONE implementation
 * of the wait/timeout semantics — see image-choice.ts's askImageChoice. Copying
 * it would let the two drift on the exact thing that must not drift: who
 * performs the timeout resolution and when.
 */
export async function waitForResolution(
  store: QuestionsStore,
  pending: PendingQuestionSet,
  isCancelled: () => boolean,
): Promise<AstraQuestionResolvedPayload> {
  const deadlineMs = new Date(pending.deadlineAt).getTime();
  const timeoutResolution: AstraQuestionResolvedPayload = {
    questionSetId: pending.questionSetId,
    source: 'timeout',
    answers: recommendedAnswers(pending.questions),
  };

  // A corrupt/unparseable `deadlineAt` (a hand-edited or truncated Redis value)
  // makes deadlineMs NaN, and NaN poisons BOTH loop exits: `Date.now() >= NaN`
  // is false forever, and the backoff computes
  // `Math.max(50, Math.min(1000, NaN))` = NaN, which setTimeout floors to ~1ms.
  // The result is an unbounded ~1000/s spin against Redis that no timeout ever
  // ends. Resolve to the recommended answers immediately instead — the same
  // outcome the deadline would have produced, minus the meltdown.
  if (!Number.isFinite(deadlineMs)) return timeoutResolution;

  for (;;) {
    const existing = await store.getResolution(pending.questionSetId);
    if (existing) return existing;

    if (Date.now() >= deadlineMs || isCancelled()) {
      const { resolution } = await store.resolve(pending.questionSetId, timeoutResolution, pending.deadlineAt);
      return resolution;
    }

    const wait = Math.max(50, Math.min(POLL_INTERVAL_MS, deadlineMs - Date.now()));
    await sleep(wait);
  }
}

/**
 * Run the pre-build gate for one prompt. Returns the (possibly empty) prompt
 * suffix to append before driving the engine.
 */
export async function runPreBuildQuestionGate(
  prompt: string,
  projectId: string,
  generationId: string | null,
  deps: PreBuildGateDeps,
): Promise<PreBuildGateResult> {
  const store = new QuestionsStore(deps.redis, deps.log);

  let gateResult;
  try {
    // What this project has already been asked, so the model can be told not to
    // repeat it. `recentAsked` never throws — an empty list just means the gate
    // behaves as it did before this existed.
    const previouslyAsked = await store.recentAsked(projectId);
    gateResult = await runAmbiguityGate(prompt, deps.openrouter, deps.log, {
      ...(deps.context ?? {}),
      previouslyAsked,
    });
  } catch (err) {
    deps.log?.warn({ err, projectId }, 'astra_questions_gate_threw_failing_open');
    return CLEAR;
  }

  // The data-intent question is decided SEPARATELY from the ambiguity gate, and
  // can be the only reason we ask anything at all. "Build me a dental clinic
  // site" is a perfectly clear brief — the gate is right to pass it — and it is
  // also exactly the brief that ends up with a booking form wired to nothing.
  // Clarity about the design says nothing about where the data goes.
  const dataIntentQuestion =
    deps.dataIntent && detectDataCaptureIntent(prompt, deps.dataIntent.alreadyDeclared).detected
      ? buildDataIntentQuestion()
      : null;

  if (gateResult.clear && !dataIntentQuestion) return CLEAR;

  // Asked LAST: the model's questions are about what the user is imagining, and
  // this one is about plumbing. Leading with plumbing on an otherwise clear
  // brief makes the product feel like a form to fill in.
  const questions = [...(gateResult.clear ? [] : gateResult.questions), ...(dataIntentQuestion ? [dataIntentQuestion] : [])];

  const questionSetId = `qs_${randomUUID()}`;
  const deadlineAt = new Date(Date.now() + QUESTION_DEADLINE_MS).toISOString();
  const pending: PendingQuestionSet = {
    questionSetId,
    projectId,
    generationId,
    phase: 'pre_build',
    deadlineAt,
    questions,
    createdAt: new Date().toISOString(),
  };

  try {
    const created = await store.create(pending);
    if (!created) return CLEAR;

    // Remember what we asked BEFORE blocking on the answer: the record is what
    // stops the next turn re-asking it, and a run the user abandons mid-question
    // is exactly the one whose question must not come back unchanged.
    await store.rememberAsked(
      projectId,
      pending.questions.map((q) => q.text),
    );

    const askedPayload: AstraQuestionPayload = {
      questionSetId,
      phase: 'pre_build',
      deadlineAt,
      questions: pending.questions,
    };
    deps.emitter.emit(WIRE_EVENT_ASKED, DURABLE_EVENT_ASKED, askedPayload);

    const resolution = await waitForResolution(store, pending, deps.isCancelled);

    // Exactly-once emission of the resolved event, regardless of whether this
    // call, the answers endpoint, or a boot sweep resolved the set.
    if (await store.claimPersist(questionSetId, deadlineAt)) {
      deps.emitter.emit(WIRE_EVENT_RESOLVED, DURABLE_EVENT_RESOLVED, resolution);
    }

    return {
      promptSuffix: buildPromptSuffix(pending.questions, resolution.answers),
      questionSetId,
      // Read back by fixed id, so it is a lookup rather than an interpretation
      // of prose. Drives the scaffold choice, not just the prompt text — a
      // "save my submissions" answer has to reach the template decision or the
      // model still has nowhere to write.
      dataIntentMode: dataIntentQuestion ? readDataIntentMode(resolution.answers) : null,
    };
  } catch (err) {
    deps.log?.warn({ err, projectId, questionSetId }, 'astra_questions_gate_wait_failed_open');
    return CLEAR;
  }
}
