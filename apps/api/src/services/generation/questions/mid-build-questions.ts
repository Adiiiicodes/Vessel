// Mid-build clarifying questions — Astra asking the user something it could not
// work out on its own.
//
// `phase: 'mid_build'` has been in CONTRACT.md, the DTOs, the Redis store and
// the frontend renderer since the questions feature shipped. Nothing ever
// produced one. This is the producer.
//
// HOW THE MODEL ASKS. It writes `/app/.vessel/questions.json` with its normal
// `write` tool and KEEPS BUILDING its best guess. It does not wait, and it is
// never blocked. The reasons are architectural, not stylistic:
//
//   - the sandbox has ZERO network egress, so the model cannot call us; a file
//     in the workspace is the only channel it already has, and
//   - anything that stopped the model mid-turn to wait would burn the run's
//     wall-clock budget on a question the user may never answer.
//
// WHEN WE ASK. At the turn boundary that already exists — after the build turn,
// before the functionality-audit turn. The answers are appended to the audit
// turn's prompt, so the model acts on them in the same generation. A question
// raised with no follow-up turn to spend it on is not asked at all.
//
// FAIL-OPEN throughout. Every failure — no file, unreadable file, malformed
// JSON, a hallucinated question shape, Redis down, the user never answering —
// resolves to "no suffix", and the audit turn runs exactly as it does today.
// This module must never be the reason a finished build fails.

import { randomUUID } from 'node:crypto';

import { parseQuestionList, type UsageLogger } from './ambiguity-gate.js';
import { waitForResolution, type QuestionEmitter } from './pre-build-gate.js';
import { buildPromptSuffix } from './prompt-suffix.util.js';
import { QuestionsStore } from './questions.store.js';
import {
  DURABLE_EVENT_ASKED,
  DURABLE_EVENT_RESOLVED,
  QUESTION_DEADLINE_MS,
  WIRE_EVENT_ASKED,
  WIRE_EVENT_RESOLVED,
  type AnswerEntry,
  type AstraQuestionPayload,
  type PendingQuestionSet,
  type Question,
} from './questions.types.js';

/**
 * Where the model writes its questions, relative to the workspace root. Under a
 * dot-directory so it never lands in the user's source tree or the shipped zip.
 */
export const MID_BUILD_QUESTIONS_FILE = '.vessel/questions.json';

/**
 * Cap on the file we will read out of the container. A question set is a few
 * hundred bytes; anything approaching this is a runaway write, not a question,
 * and must not be pulled into memory or parsed.
 */
export const MID_BUILD_QUESTIONS_MAX_BYTES = 16 * 1024;

/**
 * At most one mid-build ask per generation.
 *
 * The failure this prevents is the one the user named directly: a model that
 * interrogates instead of building. One ask, at one checkpoint, spending the
 * one follow-up turn that can act on it.
 */
export const MID_BUILD_MAX_ASKS_PER_GENERATION = 1;

export interface MidBuildQuestionDeps {
  redis: import('ioredis').Redis;
  log?: UsageLogger | undefined;
  emitter: QuestionEmitter;
  isCancelled: () => boolean;
  /**
   * Read the questions file out of the workspace. Returns null when it does not
   * exist — the overwhelmingly common case, and not an error.
   */
  readQuestionsFile: () => Promise<string | null>;
  /**
   * Remove the file once consumed, so a later turn (or the next generation on a
   * resumed volume) cannot re-ask the same thing. Best-effort.
   */
  deleteQuestionsFile: () => Promise<void>;
}

/**
 * Parse what the model wrote.
 *
 * Accepts either a bare array or `{ "questions": [...] }` — the instruction
 * asks for the latter, and a model that writes the former is being clear, not
 * wrong. Throws on anything else; the caller fails open.
 *
 * A single question is allowed here (unlike the pre-build gate's minimum of
 * two): a model that stopped to ask one pointed thing has earned it.
 */
export function parseMidBuildQuestions(raw: string): Question[] {
  const parsed: unknown = JSON.parse(raw);
  const list = Array.isArray(parsed)
    ? parsed
    : (parsed as { questions?: unknown } | null)?.questions;
  return parseQuestionList(list, 1);
}

export interface MidBuildQuestionResult {
  /** Empty when nothing was asked — append it to the follow-up prompt regardless. */
  promptSuffix: string;
  questionSetId?: string;
  /**
   * The resolved answers, for the callers that must DO something rather than
   * just say something.
   *
   * A prompt suffix is enough for a question about taste. It is not enough for
   * the data-intent question: answering "save my submissions" here has to change
   * the WORKSPACE (stage the backend the build never got), and only the pipeline
   * can do that. Without this it could only re-word the audit turn's prompt, and
   * the model — asked for persistence in a workspace with none — hand-rolled a
   * file write that errored. Empty when nothing was asked.
   */
  answers?: readonly AnswerEntry[];
}

const NONE: MidBuildQuestionResult = { promptSuffix: '' };

/**
 * Run the mid-build gate for one generation. Returns the (possibly empty)
 * suffix to append to the follow-up turn's prompt.
 *
 * NEVER THROWS.
 */
export async function runMidBuildQuestionGate(
  projectId: string,
  generationId: string,
  deps: MidBuildQuestionDeps,
  /**
   * Questions the HOST decided to ask, independent of whether the model wrote a
   * file.
   *
   * The file protocol depends on the model noticing a problem and choosing to
   * write about it. Some problems are better detected by us: a static scan of
   * the generated code knows for certain whether a form has anywhere to send
   * data, and does not have to be talked into caring. Those questions ride the
   * same set — same card, same deadline, same answers endpoint — so the user
   * sees one prompt rather than two.
   *
   * Placed AFTER the model's own questions for the same reason the pre-build
   * gate puts the data-intent question last: the model's are about what the user
   * is imagining, ours are about plumbing.
   */
  hostQuestions: Question[] = [],
): Promise<MidBuildQuestionResult> {
  let questions: Question[];
  try {
    const raw = await deps.readQuestionsFile();
    // No file is the normal outcome: the model had nothing worth asking. Host
    // questions still stand on their own — they are why we may be here at all.
    if (raw === null || raw.trim() === '') {
      if (hostQuestions.length === 0) return NONE;
      questions = [];
    } else if (raw.length > MID_BUILD_QUESTIONS_MAX_BYTES) {
      deps.log?.warn(
        { projectId, generationId, bytes: raw.length },
        'astra_mid_build_questions_too_large',
      );
      questions = [];
    } else {
      questions = parseMidBuildQuestions(raw);
    }
  } catch (err) {
    deps.log?.warn({ err, projectId, generationId }, 'astra_mid_build_questions_unreadable');
    // An unparseable file does not invalidate a question WE decided to ask.
    questions = [];
  } finally {
    // Consumed either way — a file we could not parse must not be re-read on
    // the next turn or after a resume.
    await deps.deleteQuestionsFile().catch(() => {
      /* best-effort */
    });
  }

  // The model's questions first, ours after — and de-duplicated by id so a
  // model that happened to write the same fixed-id question cannot produce a
  // set the answers endpoint rejects for a count mismatch.
  const seen = new Set(questions.map((q) => q.id));
  const allQuestions = [...questions, ...hostQuestions.filter((q) => !seen.has(q.id))];
  if (allQuestions.length === 0) return NONE;

  const store = new QuestionsStore(deps.redis, deps.log);
  const questionSetId = `qs_${randomUUID()}`;
  const deadlineAt = new Date(Date.now() + QUESTION_DEADLINE_MS).toISOString();
  const pending: PendingQuestionSet = {
    questionSetId,
    projectId,
    generationId,
    phase: 'mid_build',
    deadlineAt,
    questions: allQuestions,
    createdAt: new Date().toISOString(),
  };

  try {
    // Cancelled before we even asked — never open a question the user cannot
    // answer because their run is already stopping.
    if (deps.isCancelled()) return NONE;

    const created = await store.create(pending);
    if (!created) return NONE;

    // Same ordering rule as the pre-build gate: record BEFORE blocking, so an
    // abandoned run's question does not come back unchanged next time.
    await store.rememberAsked(
      projectId,
      allQuestions.map((q) => q.text),
    );

    const askedPayload: AstraQuestionPayload = {
      questionSetId,
      phase: 'mid_build',
      deadlineAt,
      questions: allQuestions,
    };
    deps.emitter.emit(WIRE_EVENT_ASKED, DURABLE_EVENT_ASKED, askedPayload);

    const resolution = await waitForResolution(store, pending, deps.isCancelled);

    if (await store.claimPersist(questionSetId, deadlineAt)) {
      deps.emitter.emit(WIRE_EVENT_RESOLVED, DURABLE_EVENT_RESOLVED, resolution);
    }

    return {
      promptSuffix: buildPromptSuffix(allQuestions, resolution.answers),
      questionSetId,
      answers: resolution.answers,
    };
  } catch (err) {
    deps.log?.warn(
      { err, projectId, generationId, questionSetId },
      'astra_mid_build_questions_failed_open',
    );
    return NONE;
  }
}
