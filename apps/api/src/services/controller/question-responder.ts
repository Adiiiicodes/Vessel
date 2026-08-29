// question-responder.ts — the agent asks the user something, and now somebody
// can answer.
//
// MEASURED, on the first live chat turn T097 ever ran. The read-only `plan`
// agent answered "what does this project do?" in full, then called its
// `question` tool to offer a follow-up — and stopped. opencode parks the tool
// call on a Deferred with no timeout and no default; the only things that can
// resolve it are `POST /question/:id/reply` and `POST /question/:id/reject`,
// and the API implemented neither. The turn sat `busy` with a tool reported
// `running`, which is exactly the state that suppresses the no-progress arm, so
// the fifteen-minute TOOL CEILING was the only thing left to end it.
//
// That is known defect #8: the imported source ENABLES the question
// tool (opencode's `build` and `plan` agents both overlay `question: 'allow'`
// onto a base default of `deny`), and nothing on the host answered it — so a
// turn that asked a question ran to the tool ceiling every time.
//
// T097 answered that by DECLINING every question, and said in its own log why
// that was a placeholder: "picking an option on the user's behalf is a decision
// this layer has no basis for … until a thread turn has somewhere to SHOW a
// question, declining is the honest behaviour". T099 gives it somewhere. A
// thread turn from the IDE now emits `question_asked`, takes the answer on
// `POST /runs/:id/questions/:questionId`, and CONTINUES. Declining stays as the
// fallback for headless runs, where the premise — nobody is watching — is still
// true.
//
// THE ANSWER VOCABULARY IS LABELS. opencode's reply route takes
// `{ answers: string[][] }`: an array positionally aligned to the questions,
// each entry the SELECTED LABEL STRINGS. Its options have no ids at all
// (`{ label, description }`), so the contract's `QuestionOption.id` is the
// label — see the note there. That is what makes the route a forwarder instead
// of a translator holding a per-run id table.

import type { AstraEvent } from './types.js';

/** Who answers this turn's questions. Mirrors `PermissionMode` exactly. */
export type QuestionMode = 'auto' | 'user';

/** One choice the agent offered. */
export interface QuestionAskOption {
  /** The label. It is also the identity — opencode has no option ids. */
  label: string;
  description?: string;
  /**
   * Is this the one the agent suggests?
   *
   * A HEURISTIC, and it has to be, because opencode's schema has no flag for
   * it. Its tool prompt (`tool/question.txt`) instructs the model to put the
   * recommended option FIRST and to append "(Recommended)" to its label, so
   * both signals are read: an explicit marker wins, and failing that the first
   * option of a single-select question is the suggestion. Marked rather than
   * chosen — nothing auto-answers with it on the user path.
   */
  recommended?: boolean;
}

/** One question, normalised out of opencode's `Question.Info`. */
export interface QuestionAskItem {
  /** The question's INDEX in the set, as a string. Answers are positional. */
  id: string;
  /** The full question text. */
  text: string;
  /** opencode's `header` — a short label, ≤30 chars by its own schema. */
  header?: string;
  options: QuestionAskOption[];
  multiSelect: boolean;
  /** opencode's `custom`, absent ⇒ true: may the user type their own answer? */
  allowCustom: boolean;
}

/** A question the agent is blocked on. */
export interface QuestionAsk {
  /** `que_…` — the id `POST /question/:id/{reply,reject}` takes. */
  id: string;
  /** The session that asked. Used to ignore other drivers' questions. */
  sessionId: string | null;
  /** The `header` of each question — short labels, for the log line. */
  headers: string[];
  /** The questions themselves, in the order the answers must be given in. */
  questions: QuestionAskItem[];
  /** The tool call this is blocking, when opencode named one. */
  callId?: string;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** The suffix opencode's tool prompt tells the model to mark its pick with. */
const RECOMMENDED_MARKER = /\(recommended\)\s*$/i;

function parseOptions(raw: unknown, multiSelect: boolean): QuestionAskOption[] {
  if (!Array.isArray(raw)) return [];
  const out: QuestionAskOption[] = [];
  for (const entry of raw) {
    const o = record(entry);
    // Tolerate a bare string option: the schema says `{label, description}`, but
    // an ask we cannot parse is an ask we cannot show, and the cost of that is
    // the wedged turn this whole module exists to prevent.
    const label = o ? str(o['label']) : str(entry);
    if (!label) continue;
    const description = o ? str(o['description']) : undefined;
    out.push({
      label,
      ...(description ? { description } : {}),
      ...(RECOMMENDED_MARKER.test(label) ? { recommended: true } : {}),
    });
  }
  // No explicit marker anywhere ⇒ fall back to opencode's ordering convention,
  // and only for a single-select question: "the first of several you may pick"
  // is not a recommendation, it is just the first.
  if (!multiSelect && out.length > 0 && !out.some((o) => o.recommended)) {
    out[0] = { ...out[0]!, recommended: true };
  }
  return out;
}

/**
 * Recognise a question ask on the event stream.
 *
 * BOTH VOCABULARIES. opencode publishes `question.asked` today
 * (`packages/schema/src/v1/question.ts`) and `question.v2.asked` is the name in
 * the newer protocol surface. Matching both costs one string comparison and
 * means a harness upgrade that moves back and forth does not silently
 * reintroduce the hang.
 */
export function parseQuestionAsk(ev: AstraEvent): QuestionAsk | null {
  if (ev.type !== 'question.v2.asked' && ev.type !== 'question.asked') return null;
  const p = ev.properties;
  const id = str(p['id']) ?? str(p['requestID']);
  if (!id) return null;
  const raw = Array.isArray(p['questions']) ? p['questions'] : [];
  const headers: string[] = [];
  const questions: QuestionAskItem[] = [];
  for (const entry of raw) {
    const q = record(entry);
    if (!q) continue;
    const header = str(q['header']);
    const text = str(q['question']) ?? header;
    if (header ?? text) headers.push((header ?? text ?? '').slice(0, 120));
    if (!text) continue;
    const multiSelect = q['multiple'] === true;
    questions.push({
      id: String(questions.length),
      text,
      ...(header ? { header } : {}),
      options: parseOptions(q['options'], multiSelect),
      multiSelect,
      // `custom` is optional in the schema and the tool passes the variant that
      // does not carry it, so it is normally ABSENT on the wire. Absent means
      // allowed — the opposite reading would silently take away the free-text
      // box on every question the agent ever asks.
      allowCustom: q['custom'] !== false,
    });
  }
  const callId = str(record(p['tool'])?.['callID']);
  return {
    id,
    sessionId: str(p['sessionID']) ?? null,
    headers,
    questions,
    ...(callId ? { callId } : {}),
  };
}

/**
 * A question that has been resolved — by us, or by anything else holding this
 * container (a human on the TUI, a plugin, the reply route). Either way the turn
 * is unblocked and the watchdog has to be told, or a turn that recovered on its
 * own is still reaped by the fuse that was watching it.
 */
export function parseQuestionResolved(ev: AstraEvent): string | null {
  if (
    ev.type !== 'question.v2.replied' &&
    ev.type !== 'question.v2.rejected' &&
    ev.type !== 'question.replied' &&
    ev.type !== 'question.rejected'
  ) {
    return null;
  }
  return str(ev.properties['requestID']) ?? str(ev.properties['id']) ?? null;
}

/** True when the resolution was a REJECTION rather than an answer. */
export function isQuestionRejection(ev: AstraEvent): boolean {
  return ev.type === 'question.rejected' || ev.type === 'question.v2.rejected';
}

/**
 * The answers off a `question.replied` event, as the contract's `AnswerEntry`
 * list — `answers[i]` belongs to question `i`, which is why the contract's
 * `Question.id` is that index.
 */
export function parseQuestionAnswers(ev: AstraEvent): { questionId: string; optionIds: string[] }[] {
  const raw = ev.properties['answers'];
  if (!Array.isArray(raw)) return [];
  return raw.map((entry, i) => ({
    questionId: String(i),
    optionIds: Array.isArray(entry) ? entry.filter((v): v is string => typeof v === 'string') : [],
  }));
}

/**
 * Normalise what a client sent into opencode's positional `string[][]`.
 *
 * THREE ACCEPTED SHAPES, one outgoing shape. A dialog answering one question
 * sends `{ answer: 'Email and message' }`; a client written against the stream
 * contract sends `{ answers: [{ questionId, optionIds }] }`; a client written
 * against opencode sends `{ answers: [['Email and message']] }`. They are the
 * same fact and rejecting two of them would be a rule with no reason behind it.
 *
 * `questionCount` is what makes it positional: a set of three questions answered
 * only at index 2 must still send three entries, because opencode zips the array
 * against its own list and an entry that is not there is not "unanswered", it is
 * an answer belonging to the wrong question.
 */
export function normaliseQuestionAnswers(
  body: { answer?: unknown; answers?: unknown },
  questionCount: number,
): string[][] {
  const slots: string[][] = Array.from({ length: Math.max(questionCount, 1) }, () => []);
  const put = (index: number, values: string[]): void => {
    if (index >= 0 && index < slots.length) slots[index] = values;
  };

  if (typeof body.answer === 'string' && body.answer.length > 0) {
    put(0, [body.answer]);
    return slots;
  }

  const answers = body.answers;
  if (Array.isArray(answers)) {
    answers.forEach((entry, i) => {
      if (Array.isArray(entry)) {
        put(i, entry.filter((v): v is string => typeof v === 'string'));
        return;
      }
      const e = record(entry);
      if (!e) return;
      const ids = Array.isArray(e['optionIds'])
        ? e['optionIds'].filter((v): v is string => typeof v === 'string')
        : typeof e['answer'] === 'string'
          ? [e['answer']]
          : [];
      const qid = Number(e['questionId']);
      put(Number.isInteger(qid) ? qid : i, ids);
    });
  }
  return slots;
}
