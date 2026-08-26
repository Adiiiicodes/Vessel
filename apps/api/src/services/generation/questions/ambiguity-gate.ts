// Pre-build ambiguity gate — CONTRACT.md "Backend semantics":
//   "one cheap LLM call (same client family as the planner; a fast model) that
//   returns either {"clear": true} or the question set. Timeout <=10s; on
//   timeout/error -> clear -> build proceeds."
//
// Mirrors billing/utils/prompt-classifier.util.ts: same chatCompletions()
// primitive, same tolerant-JSON-extraction style, same "never throw past this
// module" contract — the only difference is the JSON shape and that the
// question objects need real validation (a hallucinated shape here would
// otherwise reach the frontend and CONTRACT.md's wire format verbatim).

import {
  chatCompletions,
  OpenRouterError,
  type ChatCompletionsResult,
  type RecordedUsage,
} from '../openrouter.client.js';
import type { Question, QuestionOption } from './questions.types.js';

const SYSTEM_PROMPT =
  'You decide whether a website/app build request is clear enough to start building, ' +
  'or so ambiguous that a non-technical user should be asked 2-4 quick multiple-choice ' +
  'questions first.\n\n' +
  'THE TEST — ask when it would be MATERIAL: could a reasonable builder take this brief in ' +
  'two genuinely different directions, where the difference would be VISIBLE to the user in ' +
  'the finished product (a different hero, a different set of sections, a different tone, a ' +
  'different shape of page)? If yes, ask. If every reasonable reading of the brief converges ' +
  'on roughly the same result, or the only open questions are things nobody would notice ' +
  'looking at the finished page, it is clear — say so and ask nothing. This is NOT "when in ' +
  'doubt, ask": most prompts pass this test easily, because ordinary judgment resolves most ' +
  'apparent ambiguity on its own without troubling the user. Never ask about anything ' +
  'technical (frameworks, databases, hosting) — an implementation decision is never a "two ' +
  'genuinely different directions for the USER" decision, it is yours to just make. Never ask ' +
  'something the prompt already answers.\n\n' +
  'Topics you may ask about — pick only the 2-4 that would most change what gets built for THIS ' +
  'request, never all of them:\n' +
  '- the vibe or style, who it is for, must-have vs nice-to-have features;\n' +
  '- for a WEBSITE, the SHAPE OF THE PAGE ITSELF: should it read as a story-driven scroll film, a ' +
  'straightforward feature-and-benefit page, a long-form product story, or a short one-screen page;\n' +
  '- for a WEBSITE, WHICH CONTENT BLOCKS actually belong on it: specs / technical detail, ' +
  'testimonials, pricing, a photo gallery, an FAQ, a contact or booking form, a team or origin ' +
  'story, a process walk-through;\n' +
  '- for a WEBSITE, HOW BOLD THE MOTION should be: mostly still and easy to read, a few ' +
  'scroll-triggered moments, or a full cinematic scroll experience;\n' +
  '- for a 3D WEBSITE, what the 3D actually IS: what the visitor sees and can do with ' +
  'it, what the centrepiece is, how present it should be on the page.\n' +
  'THESE ARE YOUR QUESTIONS, NOT A FORM. Write each one fresh, in the words this ' +
  'particular brief invites — a bakery and a GPU vendor should not get the same ' +
  'sentence. Never ask a question the prompt already answers, and never pad a set to ' +
  'reach some count: two sharp questions beat four generic ones, and asking nothing at ' +
  'all is the right answer for most prompts.\n' +
  'THE USER OWNS THE STRUCTURE OF THEIR PAGE. There is no fixed set of sections and no house ' +
  'formula, so when a request leaves the structure open AND the answer would visibly change the ' +
  'page, ask instead of assuming. Do NOT ask a structure question when the prompt already ' +
  'describes the page, and never ask about layout mechanics (grids, columns, breakpoints, nav ' +
  'style) — that is craft, not the user\'s decision.\n\n' +
  'Respond with ONLY a JSON object, no markdown, no other text, in exactly one of these two shapes:\n' +
  '{"clear": true}\n' +
  'or\n' +
  '{"clear": false, "questions": [' +
  '{"id": "q1", "text": "...", "multiSelect": false, "options": [' +
  '{"id": "a", "label": "...", "description": "...", "recommended": true}, ' +
  '{"id": "b", "label": "...", "description": "..."}' +
  ']}' +
  ']}\n\n' +
  'Rules when not clear: 2-4 questions, 2-4 options each, plain non-technical language for both ' +
  '`text` and every option `label`, exactly one option per question has "recommended": true ' +
  '(your best default), option `description` is optional and short.';

const GATE_MAX_TOKENS = 900;
const GATE_TEMPERATURE = 0.3;

export interface AmbiguityGateConfig {
  apiKey: string;
  model: string;
  timeoutMs: number;
  appUrl: string;
  /**
   * Report this call's tokens and cost so it reaches the `llm_call_events`
   * ledger. Absent ⇒ unreported, which is the pre-existing behaviour: the gate
   * emitted a usage LOG LINE and nothing else, so its spend was invisible to
   * every per-generation cost figure the product showed.
   */
  onUsage?: ((usage: RecordedUsage) => void) | undefined;
}

export interface UsageLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export type AmbiguityGateResult = { clear: true } | { clear: false; questions: Question[] };

/**
 * What this run already knows, so the model asks about what is genuinely open
 * instead of re-deriving context from the prompt alone.
 *
 * Every field is optional and an absent one means "no extra context" — the gate
 * behaves exactly as it did before any of this existed.
 */
export interface AmbiguityGateContext {
  /**
   * The motion level the composer chose. '3d' means the user picked the 3D
   * build type, which is the one case where a question about the 3D itself is
   * worth asking on a thin brief.
   */
  motionLevel?: 'standard' | 'animated' | '3d' | undefined;
  /**
   * The user already switched the scroll film ON. Asking whether they want one
   * would be asking a question they have just answered with a control.
   */
  filmAlreadyRequested?: boolean | undefined;
  /**
   * Questions this project has already been asked, newest first. The model is
   * told not to repeat them — a refine turn that re-asks what the user settled
   * two turns ago reads as not listening.
   */
  previouslyAsked?: string[] | undefined;
}

/** How many past questions to put in front of the model. */
const PREVIOUSLY_ASKED_LIMIT = 12;

/**
 * Assemble the user-side message: the brief, plus whatever context this run
 * has. Exported for testing — the exact wording is what steers the model, and
 * it is the only part of this gate that is not otherwise observable.
 */
export function buildGateUserPrompt(prompt: string, ctx?: AmbiguityGateContext): string {
  const parts = [`Build request:\n${prompt}`];

  if (ctx?.motionLevel === '3d') {
    const film = ctx.filmAlreadyRequested === true;
    parts.push(
      'CONTEXT: the user picked the 3D build type, so this site gets a 3D layer ' +
        'whether or not they described one. ' +
        (film
          ? 'They have ALREADY turned the scroll film on — do not ask whether they want ' +
            'one. If anything about the film is unclear, ask what it should SHOW ' +
            '(the subject, and where the camera starts and ends).'
          : 'They did NOT turn the scroll film on, and it costs extra credits — so offer ' +
            'it only if this brief genuinely reads like it wants one, and never as the ' +
            'recommended option.') +
        ' If the brief is thin about the 3D itself, a question about how it should ' +
        'feel is worth asking: what the visitor sees and can do, what the centrepiece ' +
        'is, how present the 3D should be. Ask it in the words THIS brief invites, not ' +
        'a stock phrasing — and do not ask it at all when the brief already says.',
    );
  }

  const asked = (ctx?.previouslyAsked ?? [])
    .map((q) => q.trim())
    .filter((q) => q.length > 0)
    .slice(0, PREVIOUSLY_ASKED_LIMIT);
  if (asked.length > 0) {
    parts.push(
      'ALREADY ASKED on this project — the user has settled these. Do not ask them ' +
        'again, and do not ask a reworded version of them:\n' +
        asked.map((q) => `- ${q}`).join('\n'),
    );
  }

  return parts.join('\n\n');
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/** Validate + coerce one raw option. Returns null when it isn't usable. */
function parseOption(raw: unknown): QuestionOption | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!isNonEmptyString(o.id) || !isNonEmptyString(o.label)) return null;
  const option: QuestionOption = { id: o.id, label: o.label };
  if (isNonEmptyString(o.description)) option.description = o.description;
  if (o.recommended === true) option.recommended = true;
  return option;
}

/**
 * Keep the FIRST entry per id. The model is asked for unique ids and usually
 * obliges, but a repeated id is not a cosmetic defect at either level:
 *
 *  • duplicate OPTION ids ⇒ the frontend keys options by id, so selecting one
 *    renders both as selected, and prompt-suffix.util maps an answer back by
 *    first match — the user's second choice silently becomes their first;
 *  • duplicate QUESTION ids ⇒ the answers endpoint builds a byId map, which
 *    collapses to fewer entries than `questions.length`, and that count
 *    mismatch makes Confirm 400 forever with no way for the user out.
 *
 * First-wins rather than reject-the-set: the leading copy is the one the model
 * meant, and this gate's whole contract is to degrade rather than fail.
 */
function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

/** Validate + coerce one raw question. Returns null when it isn't usable. */
function parseQuestion(raw: unknown): Question | null {
  if (!raw || typeof raw !== 'object') return null;
  const q = raw as Record<string, unknown>;
  if (!isNonEmptyString(q.id) || !isNonEmptyString(q.text)) return null;
  if (!Array.isArray(q.options)) return null;
  // Deduped BEFORE the arity check: two options sharing an id are one option,
  // and a "question" with one real choice is not a question.
  const options = dedupeById(
    q.options.map(parseOption).filter((o): o is QuestionOption => o !== null),
  );
  if (options.length < 2) return null;
  // Exactly one recommended option — if the model gave zero or several, pick the first as
  // canonical rather than reject the whole question (CONTRACT requires exactly one; the
  // FE pre-selects it, so this must never be ambiguous).
  let sawRecommended = false;
  for (const o of options) {
    if (o.recommended && !sawRecommended) {
      sawRecommended = true;
    } else if (o.recommended) {
      delete o.recommended;
    }
  }
  if (!sawRecommended && options[0]) options[0].recommended = true;
  return {
    id: q.id,
    text: q.text,
    options: options.slice(0, 4),
    multiSelect: q.multiSelect === true,
  };
}

/**
 * Extract a `{...}` JSON object from a response that may be wrapped in
 * markdown fences or preceded/followed by prose. Mirrors parseComplexity's
 * tolerance in prompt-classifier.util.ts.
 */
function extractJsonObject(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]! : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) throw new Error('no JSON object found');
  return JSON.parse(candidate.slice(start, end + 1));
}

/**
 * Validate a raw array into usable questions: per-question validation, dedupe,
 * and the 4-question cap.
 *
 * Shared with the mid-build producer (`mid-build-questions.ts`), which receives
 * questions written by the model into a FILE rather than returned from this
 * gate's own call. Same wire contract reaches the frontend either way, so it
 * gets the same validation — a hallucinated shape must not be able to enter
 * through the newer door.
 *
 * `minQuestions` differs by caller: this gate demands 2 (it decided the prompt
 * was ambiguous, so one question means it barely was), while a mid-build ask is
 * legitimately allowed to be a single pointed question.
 */
export function parseQuestionList(raw: unknown, minQuestions: number): Question[] {
  if (!Array.isArray(raw)) throw new Error('missing questions array');
  // Dedupe BEFORE the 4-cap and the arity check, so a set of four questions
  // that is really two doesn't crowd out a genuine third, and doesn't reach the
  // answers endpoint as an unanswerable set (see dedupeById).
  const questions = dedupeById(
    raw.map(parseQuestion).filter((q): q is Question => q !== null),
  ).slice(0, 4);
  if (questions.length < minQuestions) {
    throw new Error(`fewer than ${minQuestions} usable questions`);
  }
  return questions;
}

/** Parse the model's response into a validated gate result. Throws on any malformed shape — caller fails open. */
export function parseAmbiguityResponse(text: string): AmbiguityGateResult {
  const parsed = extractJsonObject(text) as Record<string, unknown>;
  if (parsed.clear === true) return { clear: true };
  return { clear: false, questions: parseQuestionList(parsed.questions, 2) };
}

/**
 * Run the ambiguity gate. NEVER throws — CONTRACT.md's fail-open invariant:
 * "any error in ambiguity gating ... must let the run proceed as if the
 * feature didn't exist". Every failure mode (timeout, upstream error, bad
 * JSON, an unusable question shape) resolves to `{ clear: true }`.
 */
export async function runAmbiguityGate(
  prompt: string,
  config: AmbiguityGateConfig,
  log?: UsageLogger,
  context?: AmbiguityGateContext,
): Promise<AmbiguityGateResult> {
  if (!prompt || !prompt.trim()) return { clear: true };
  try {
    const result: ChatCompletionsResult = await chatCompletions({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt: buildGateUserPrompt(prompt.trim(), context),
      apiKey: config.apiKey,
      model: config.model,
      maxTokens: GATE_MAX_TOKENS,
      temperature: GATE_TEMPERATURE,
      timeoutMs: config.timeoutMs,
      appUrl: config.appUrl,
      caller: 'astra_questions_gate',
      log,
      onUsage: config.onUsage,
      disableReasoning: true,
    });
    return parseAmbiguityResponse(result.text);
  } catch (err) {
    const code = err instanceof OpenRouterError ? err.code : 'parse_error';
    log?.warn({ err, code }, 'astra_questions_gate_failed_open');
    return { clear: true };
  }
}
