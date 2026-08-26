// Astra clarifying questions — shared types.
//
// THE CONTRACT is complete-autonomy-testing-workflow/astra-questions/CONTRACT.md
// (repo-workspace-root, sibling to core-services-v2). The frontend is already
// built and deployed against it. Every shape below is copied verbatim from
// that document — do not rename a field without updating CONTRACT.md in the
// same change.

/**
 * One selectable answer to a question. Exactly one per question has `recommended: true`.
 *
 * Options are TEXT by default. An option MAY additionally carry the image
 * fields below (CONTRACT.md → "Image options") so the frontend renders the
 * question as a picture-picker grid — e.g. four candidate Unsplash photos the
 * user chooses between. Those four fields are OPTIONAL and PURELY ADDITIVE:
 * every image option is still a well-formed text option (`id` + `label`), so a
 * consumer that knows nothing about them renders the label and the set stays
 * answerable. That backward-compatibility property is load-bearing — do not
 * make any of them required, and do not move meaning out of `label`.
 */
export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
  /** Absent ⇒ `'text'`. `'image'` marks the option as a picture pick. */
  kind?: 'text' | 'image';
  /** Full-size image URL. Consumed downstream (image→video); NEVER put in the build prompt. */
  imageUrl?: string;
  /** Smaller URL for the picker grid. Consumers fall back to `imageUrl` when absent. */
  thumbUrl?: string;
  /** Accessible description of the image. Consumers fall back to `label` when absent. */
  alt?: string;
}

export interface Question {
  id: string;
  text: string;
  options: QuestionOption[];
  multiSelect: boolean;
}

export type QuestionPhase = 'pre_build' | 'mid_build';

/** The `astra_question` SSE payload / `question_asked` durable payload. */
export interface AstraQuestionPayload {
  questionSetId: string;
  phase: QuestionPhase;
  deadlineAt: string;
  questions: Question[];
}

export type ResolutionSource = 'user' | 'recommended_button' | 'timeout';

export interface AnswerEntry {
  questionId: string;
  optionIds: string[];
}

/** The `astra_question_resolved` SSE payload / `question_resolved` durable payload. */
export interface AstraQuestionResolvedPayload {
  questionSetId: string;
  source: ResolutionSource;
  answers: AnswerEntry[];
}

/** `POST /generate/questions/:questionSetId/answers` request body. */
export interface AnswersRequestBody {
  answers?: AnswerEntry[];
  useRecommended?: boolean;
}

/** The pending state persisted at `astra:question:<id>` while unresolved. */
export interface PendingQuestionSet {
  questionSetId: string;
  projectId: string;
  generationId: string | null;
  phase: QuestionPhase;
  deadlineAt: string;
  questions: Question[];
  createdAt: string;
}

/** Wire event name emitted on the SSE stream vs. the name persisted durably. */
export const WIRE_EVENT_ASKED = 'astra_question';
export const WIRE_EVENT_RESOLVED = 'astra_question_resolved';
export const DURABLE_EVENT_ASKED = 'question_asked';
export const DURABLE_EVENT_RESOLVED = 'question_resolved';

/** Server-authoritative deadline for one question set (CONTRACT.md). */
export const QUESTION_DEADLINE_MS = 5 * 60_000;

/** Pick the recommended (or first) option for every question — the timeout answer. */
export function recommendedAnswers(questions: Question[]): AnswerEntry[] {
  return questions.map((q) => {
    const rec = q.options.find((o) => o.recommended) ?? q.options[0];
    return { questionId: q.id, optionIds: rec ? [rec.id] : [] };
  });
}
