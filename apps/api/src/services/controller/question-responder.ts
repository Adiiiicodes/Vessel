// question-responder.ts — the agent asks the user something, and nobody is there.
//
// MEASURED, on the first live chat turn T097 ever ran. The read-only `plan`
// agent answered "what does this project do?" in full, then called its
// `question` tool to offer a follow-up — and stopped. opencode parks the tool
// call on a Deferred with no timeout and no default; the only things that can
// resolve it are `POST /question/:id/reply` and `POST /question/:id/reject`,
// and the API implements neither. The turn sat `busy` with a tool reported
// `running`, which is exactly the state that suppresses the no-progress arm, so
// the fifteen-minute TOOL CEILING was the only thing left to end it.
//
// That is the same failure as generation 70db5940 — an unanswered permission
// ask, 12m06s of silence, a run ended only by its container being deleted — and
// it gets the same answer, for the same reason: when nobody is watching, the
// alternatives are "refuse" and "wait forever", and waiting forever is not one.
//
// REJECT, NOT ANSWER. Picking an option on the user's behalf is a decision this
// layer has no basis for: the agent's questions are about what the user wants,
// and inventing a preference is worse than declining and letting the model
// proceed on what it already knows. The generation pipeline has a real
// clarifying-question flow (`astra_question`, a deadline, recommended answers)
// and the stream contract reserves `question_asked` / `question_resolved` for
// the IDE's; until a thread turn has somewhere to show a question, declining is
// the honest behaviour and the log line is the record that it happened.

import type { AstraEvent } from './types.js';

/** A question the agent is blocked on. */
export interface QuestionAsk {
  /** `que_…` — the id `POST /question/:id/reject` takes. */
  id: string;
  /** The session that asked. Used to ignore other drivers' questions. */
  sessionId: string | null;
  /** The `header` of each question — short labels, for the log line. */
  headers: string[];
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/**
 * Recognise a question ask on the event stream.
 *
 * BOTH VOCABULARIES. opencode publishes `question.v2.asked` today
 * (`packages/schema/src/question.ts`) and `question.asked` is the v1 name still
 * in the event manifest. Matching both costs one string comparison and means a
 * harness upgrade that moves back and forth does not silently reintroduce the
 * hang.
 */
export function parseQuestionAsk(ev: AstraEvent): QuestionAsk | null {
  if (ev.type !== 'question.v2.asked' && ev.type !== 'question.asked') return null;
  const p = ev.properties;
  const id = str(p['id']) ?? str(p['requestID']);
  if (!id) return null;
  const questions = Array.isArray(p['questions']) ? p['questions'] : [];
  const headers: string[] = [];
  for (const q of questions) {
    if (!q || typeof q !== 'object') continue;
    const header = str((q as Record<string, unknown>)['header']) ??
      str((q as Record<string, unknown>)['question']);
    if (header) headers.push(header.slice(0, 120));
  }
  return { id, sessionId: str(p['sessionID']) ?? null, headers };
}

/**
 * A question that has been resolved — by us, or by anything else holding this
 * container (a human on the TUI, a plugin). Either way the turn is unblocked
 * and the watchdog has to be told, or a turn that recovered on its own is still
 * reaped by the fuse that was watching it.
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
