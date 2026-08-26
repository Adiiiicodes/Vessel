// plan-phase.ts — decide what to build before building it.
//
// THE GAP. Every generation went straight to the `build` agent: prompt in, code
// out, one shot. opencode ships a read-only `plan` agent and core-services
// registered a model for it (`opencode-config.ts`), but NOTHING ever invoked it.
// Codex and Claude Code both plan first; Astra did not, and the cost shows up as
// incoherence — a page whose sections do not add up to an argument, a data model
// invented one table at a time as each form is written, a 3D scene chosen after
// the layout that has to accommodate it.
//
// A plan turn is cheap relative to the build it steers and it is the single
// biggest lever on whether the result hangs together.
//
// TWO AUDIENCES, ONE TURN. The user wants to see that something is thinking, in
// a few lines they can actually read. The build agent wants the whole decision
// record. Asking for two separate turns would pay twice, so the plan turn emits
// both in one response behind a delimiter: the short half is lifted out and
// streamed to the chat, the full half stays in the session where the builder
// picks it up as context.
//
// WHY THE SESSION IS SHARED, not the text re-injected: opencode resolves the
// agent PER MESSAGE (see `session/prompt.ts` — `agent` is an optional field on
// the message, and the handler reads the last user message's agent). So the plan
// turn and the build turn can be two messages in ONE session, and the builder
// simply has the plan in its conversation. Re-sending the plan as prompt text
// would pay for the same tokens twice and invite the model to treat it as a
// suggestion rather than as something it already said.
//
// Pure — prompt construction and parsing only, so the format contract is
// unit-testable without an engine.

/** Delimiter opening the short, user-facing half. */
export const SUMMARY_MARKER = '<<<SUMMARY>>>';
/** Delimiter opening the full, model-facing half. */
export const PLAN_MARKER = '<<<PLAN>>>';

/** Cap on the summary shown in chat. A wall of text is not a summary. */
const MAX_SUMMARY_CHARS = 900;
/** Cap on summary lines, for the same reason. */
const MAX_SUMMARY_LINES = 8;

/**
 * The plan turn's prompt.
 *
 * Written to produce DECISIONS, not an essay. The failure mode of a planning
 * step is a model that restates the brief back in longer words and calls it a
 * plan — which costs a turn and steers nothing. Every bullet below asks for a
 * choice that the build turn would otherwise have to make while it was also
 * writing code.
 */
export function renderPlanPrompt(buildPrompt: string): string {
  return [
    'Plan this build before any code is written. You are read-only for this turn: do NOT create, edit or delete files.',
    '',
    'First look at what is already here — the template, its components, its conventions. Then DECIDE:',
    '',
    '- The PAGES/ROUTES this needs, and why each one earns its place. Most sites need fewer than you think.',
    '- For the main page, the SECTIONS in order, and what each one is actually for. Not "hero, features, footer" — say what the hero claims and what the features section is proving.',
    '- The through-line: what argument the page makes from top to bottom. If the sections do not add up to one, fix the order now.',
    '- The DATA, if any: what is stored, what the tables are, and which surfaces read or write them. If nothing is stored, say so explicitly — a form with nowhere to send data is the most common defect in this system.',
    '- The VISUAL direction in one or two sentences: mood, palette, type weight, density.',
    '- If this build has 3D or heavy motion: what the scene IS, what the visitor sees first, and what it does on scroll. Be concrete — a vague answer here reliably produces a meaningless abstract shape.',
    '- The RISKS: the two or three things most likely to go wrong in this specific build, and how you will avoid them.',
    '',
    'Decide. Do not offer options, do not hedge, and do not ask questions — you own these choices.',
    '',
    `Respond in EXACTLY this format, both sections, markers on their own lines:`,
    '',
    SUMMARY_MARKER,
    'Three to six short lines for the person who asked, in plain language. Say what they are getting — the pages, the through-line, anything notable. No technical terms, no file names, no framework names. This is the only part they will read.',
    '',
    PLAN_MARKER,
    'The full plan, for yourself, at whatever length the decisions need.',
    '',
    '---',
    'The request:',
    buildPrompt,
  ].join('\n');
}

export interface ParsedPlan {
  /**
   * The short half, for the chat. Null when the model ignored the format — in
   * which case the caller shows nothing rather than dumping the whole plan into
   * the conversation, which is exactly the "huge dump" this format exists to
   * prevent.
   */
  summary: string | null;
  /** The full half, or the whole response when the markers are missing. */
  plan: string;
}

/**
 * Trim a summary to something a person will actually read.
 *
 * Enforced HERE rather than trusted to the prompt: "three to six short lines" is
 * an instruction a model under load will quietly ignore, and the cost of it
 * ignoring it is the wall of text the user explicitly did not want in the chat.
 */
function tidySummary(raw: string): string | null {
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    // Drop markdown headings — this renders in a chat bubble, not a document.
    .filter((l) => l.length > 0 && !/^#{1,6}\s/.test(l))
    .slice(0, MAX_SUMMARY_LINES);
  if (lines.length === 0) return null;
  const text = lines.join('\n').trim();
  if (text.length === 0) return null;
  return text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS).trimEnd()}…` : text;
}

/**
 * Split a plan response into its two halves.
 *
 * Tolerant by construction: a model that drops a marker, reorders the sections
 * or wraps the whole thing in a code fence must still yield a usable plan. The
 * plan itself is the load-bearing half (the builder reads it from the session
 * either way), so when parsing is ambiguous the bias is to keep everything as
 * the plan and show the user nothing.
 */
export function parsePlanResponse(text: string): ParsedPlan {
  const raw = (text ?? '').trim();
  if (raw.length === 0) return { summary: null, plan: '' };

  const sIdx = raw.indexOf(SUMMARY_MARKER);
  const pIdx = raw.indexOf(PLAN_MARKER);

  // Both markers, in the documented order.
  if (sIdx !== -1 && pIdx !== -1 && pIdx > sIdx) {
    const summaryRaw = raw.slice(sIdx + SUMMARY_MARKER.length, pIdx);
    const planRaw = raw.slice(pIdx + PLAN_MARKER.length);
    return { summary: tidySummary(summaryRaw), plan: planRaw.trim() || raw };
  }
  // Only the plan marker: everything before it was preamble, not a summary we
  // should show.
  if (pIdx !== -1) {
    return { summary: null, plan: raw.slice(pIdx + PLAN_MARKER.length).trim() || raw };
  }
  // Only the summary marker: the rest is the plan.
  if (sIdx !== -1) {
    return { summary: tidySummary(raw.slice(sIdx + SUMMARY_MARKER.length)), plan: raw };
  }
  // No markers at all. Keep the whole thing as the plan and show nothing —
  // guessing which leading paragraph was "the summary" is how a wall of internal
  // planning text ends up in the user's chat.
  return { summary: null, plan: raw };
}

/**
 * The line handed to the build turn.
 *
 * Short on purpose: the plan is already in the session as the previous message,
 * so this only has to point at it and set the terms. Re-stating the plan here
 * would double its token cost and, worse, present it as reference material
 * rather than as a commitment the model has already made.
 */
export function renderBuildAfterPlanPreamble(): string {
  return (
    'You planned this in the previous message. Build exactly that plan.\n\n' +
    'If you discover while building that part of the plan was wrong, change it and say so in one line — ' +
    'but do not quietly build something else, and do not drop a section because it turned out to be work.\n\n'
  );
}
