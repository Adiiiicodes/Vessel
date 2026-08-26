// data-intent.ts — "what should actually happen when someone fills this in?"
//
// THE DEFECT THIS EXISTS FOR. A user asks for a consultation site. The build
// includes a consultation form, because every consultation site has one. Nobody
// ever said the word "database", so `promptNeedsDatabase()` — a keyword regex
// over the prompt — says no, the project is scaffolded from `web-blank`, and
// the model is left to wire a form to a workspace with no persistence in it at
// all. The form renders beautifully and throws the submission away. The user
// finds out when a lead does not arrive.
//
// The general shape of the bug: the data surface came from the DOMAIN, not from
// the prompt, so a keyword match on the prompt could never have caught it.
//
// WHY THIS IS A QUESTION AND NOT A SMARTER REGEX. There is no correct default.
// A portfolio's contact form that opens the visitor's mail client is fine; a
// clinic's booking form that silently discards appointments is a serious defect.
// Only the user knows which one they are building, and it takes them one tap.
//
// WHY IT IS NOT PART OF THE AMBIGUITY GATE. That gate's questions are written
// fresh by a model each run, which is right for questions about taste and wrong
// here: this answer has to map deterministically onto a scaffold decision. So
// the question is FIXED, its option ids are FIXED, and reading the answer back
// is a lookup rather than an interpretation. It rides in the same question set
// as the model's own questions, so the user still sees one card.
//
// HONESTY CONSTRAINT. The sandbox has no network egress, so an option like
// "email the submissions to me" would produce a form that looks wired and is
// not — the exact defect being fixed. Every option offered here is something
// the platform can actually deliver.

import type { Question, AnswerEntry } from './questions.types.js';

/** Fixed id — the answer is read back by it, so it must never change. */
export const DATA_INTENT_QUESTION_ID = 'astra_data_intent';

/** What the user chose should happen with submitted data. */
export type DataIntentMode = 'ui_only' | 'database' | 'database_admin';

const OPTION_IDS: Record<string, DataIntentMode> = {
  ui_only: 'ui_only',
  database: 'database',
  database_admin: 'database_admin',
};

/**
 * Surfaces that capture data from a visitor.
 *
 * Deliberately broad on the DOMAIN words, not just the word "form": the whole
 * point is to catch the site whose form is implied by what it is for. A false
 * positive costs the user one extra tap on a question they can answer instantly;
 * a false negative costs them a silently broken feature.
 */
const DATA_SURFACE = new RegExp(
  [
    // The surface, named directly.
    'contact\\s*(us|form|page)?',
    'enquir(y|ies)',
    'inquir(y|ies)',
    'consultation',
    'booking',
    'book\\s+(a|an)\\s+',
    'appointment',
    'reservation',
    'schedule\\s+(a|an)\\s+',
    'quote',
    'estimate',
    'waitlist',
    'wait\\s*list',
    'newsletter',
    'subscribe',
    'sign[\\s-]?up',
    'register(ation)?',
    // Word-bounded on both sides. Without the leading \b, "screen recorder"
    // matches `order`, "project previews" matches `review`, and "applicant
    // tracking" matches `apply` — a false positive here is a question the user
    // did not need, on a site with nothing to submit.
    '\\bappl(y|ication)\\b',
    '\\bfeedback\\b',
    '\\breviews?\\b',
    '\\btestimonial\\s+(form|submission)',
    '\\bsurvey\\b',
    '\\brsvp\\b',
    '\\border(s|ing)?\\b',
    '\\bcheckout\\b',
    '\\bcart\\b',
    '\\bleads?\\b',
    '\\bsubmissions?\\b',
    '\\bform\\b',
    // The business, where a capture surface is implied by what it is.
    'clinic|dental|dentist|salon|spa|therapist|counsell?ing',
    'law\\s+firm|attorney|consultant|consulting|agency',
    'restaurant|cafe|catering|bakery',
    'real\\s*estate|property\\s+listing',
    'gym|fitness\\s+studio|yoga\\s+studio',
    'tutor(ing)?|coaching|course\\s+enrol',
  ].join('|'),
  'i',
);

export interface DataIntentDetection {
  detected: boolean;
  /** The phrase that matched — used to word the question in the user's terms. */
  match: string | null;
}

/**
 * Does this brief imply somewhere a visitor submits information?
 *
 * `alreadyDeclared` short-circuits it: when the user has already said they want
 * a database (or turned on the admin panel), the decision is made and asking
 * would be asking them to repeat themselves.
 */
export function detectDataCaptureIntent(
  prompt: string,
  alreadyDeclared: boolean,
): DataIntentDetection {
  if (alreadyDeclared) return { detected: false, match: null };
  const m = DATA_SURFACE.exec(prompt);
  return m ? { detected: true, match: m[0] } : { detected: false, match: null };
}

/**
 * The question, in the user's language.
 *
 * `database` is recommended because a capture surface that discards what it
 * captures is almost never what someone meant to build — and it is the option
 * whose absence produced this bug. The UI-only option stays first-class and
 * plainly worded, because for a portfolio it is genuinely the right answer.
 */
export function buildDataIntentQuestion(): Question {
  return {
    id: DATA_INTENT_QUESTION_ID,
    text: 'When someone fills in a form on this site, what should happen to what they send?',
    multiSelect: false,
    options: [
      {
        id: 'database',
        label: 'Save it so I can see every submission',
        description: 'Submissions are stored and you can read them any time.',
        recommended: true,
      },
      {
        id: 'database_admin',
        label: 'Save it, and give me a page to manage submissions',
        description: 'Adds a private admin page for reviewing and managing what comes in.',
      },
      {
        id: 'ui_only',
        label: 'Nothing — just show a thank-you message',
        description: 'The form works visually but nothing is stored. Fine for a simple brochure site.',
      },
    ],
  };
}

/**
 * Read the chosen mode back out of a resolved answer set. Null when the question
 * was never asked or the answer is unrecognisable — the caller then behaves
 * exactly as it did before this gate existed.
 */
export function readDataIntentMode(answers: readonly AnswerEntry[]): DataIntentMode | null {
  const entry = answers.find((a) => a.questionId === DATA_INTENT_QUESTION_ID);
  const chosen = entry?.optionIds?.[0];
  if (!chosen) return null;
  return OPTION_IDS[chosen] ?? null;
}

/** Does this mode mean the project needs a real database scaffold? */
export function dataIntentNeedsDatabase(mode: DataIntentMode | null): boolean {
  return mode === 'database' || mode === 'database_admin';
}

/** Does this mode mean the project needs the hosted admin panel? */
export function dataIntentNeedsAdminPanel(mode: DataIntentMode | null): boolean {
  return mode === 'database_admin';
}

/**
 * The build directive for the chosen mode.
 *
 * Each one closes the same hole from a different side: the model must never be
 * left to guess whether a form it is writing has anywhere to go. In UI-only mode
 * that means being explicit that discarding is the DECISION, so it does not
 * invent a fake backend to look complete — and being explicit that the user must
 * be told, so a real submission is never silently lost.
 */
export function dataIntentDirective(mode: DataIntentMode | null): string {
  if (!mode) return '';
  if (mode === 'ui_only') {
    return (
      '\n\n--- Forms on this site: display only (the user chose this) ---\n' +
      'There is no database and no backend for form submissions, and that is deliberate.\n' +
      '- Build the form properly: real fields, real validation, real error and success states.\n' +
      '- On submit, show a clear confirmation message. Do NOT invent an API route, a fake ' +
      'fetch, or a setTimeout pretending to save — a submit handler that mimics saving is worse ' +
      'than one that plainly does not.\n' +
      '- Put the real contact details (email, phone) somewhere obvious near the form, so a ' +
      'visitor whose message is not stored still has a way to reach the business.\n'
    );
  }
  const shared =
    '\n\n--- Forms on this site: submissions must actually be stored (the user chose this) ---\n' +
    '- Every form that captures information writes to a real table. Declare it in the Drizzle ' +
    'schema and insert through a server action or route handler.\n' +
    '- Validate on the server, not just in the browser, and return a real error to the user when ' +
    'the write fails. A form that reports success on a failed insert is the defect this is here ' +
    'to prevent.\n' +
    '- A submission is only "done" once it is committed. Do not respond optimistically.\n';
  if (mode === 'database_admin') {
    return (
      shared +
      '- Also build a private admin page that lists submissions newest-first, shows each one in ' +
      'full, and lets them be marked handled. It is a working tool, not a placeholder table.\n'
    );
  }
  return shared;
}
