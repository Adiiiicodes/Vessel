// prompts.ts — the three assist prompts (T075).
//
// PORTED from v1 `src/ai-modules/core/prompt-builder.js`. The wording is
// kept as close to the source as the new inputs allow, because the wording is
// the part that was actually tuned — `c162e48 improved the ai terminal
// suggestions` is a commit about these strings. Where a line had to change, the
// reason is recorded beside it rather than in a diff nobody will read.
//
// WHAT THE SOURCE HAD THAT WE DO NOT, and why the prompts are shorter for it:
// its error-detective shelled into the user's container (`ls -la`), read project
// metadata out of MongoDB, and appended a JSON-file "langmem" of the last ten
// errors, then interpolated all of it into a `=== PROJECT CONTEXT ===` block
// that was — uniquely among its inputs — never passed through the scrubber. This
// surface takes what the hub sends and nothing else, so that block has no
// source and is gone. `Project type:` and `Project root:` go with it: both were
// pure interpolations of that same metadata, and a prompt line that always reads
// `unknown` teaches the model to ignore the ones that do not.
//
// TEMPERATURE IS PINNED HERE, and the source pinned nothing — it sent only
// `model`, `messages`, `max_tokens` and `stream`, so every call inherited Groq's
// server-side default. That is fine until the default moves and a completion
// feature starts improvising. These are metered calls against a shared budget;
// the sampling parameters are part of the contract, so they are written down.

import { CURSOR_MARKER } from './window.js';

/** How verbose an explanation should be. Source: `depthInstructions`. */
export type ExplainLevel = 'brief' | 'detailed' | 'withExamples';

/** A prompt pair plus the sampling parameters that belong with it. */
export interface AssistPrompt {
  system: string;
  user: string;
  maxTokens: number;
  temperature: number;
}

/**
 * Token ceilings, from the source's env-defaulted constants
 * (`AI_MAX_COMPLETION_TOKENS` 256 / `AI_MAX_EXPLAIN_TOKENS` 512 /
 * `AI_MAX_FIX_TOKENS` 1024). Constants rather than config: they are a property
 * of the prompt (a completion that runs past ~256 tokens has stopped being an
 * inline completion), not a deployment knob.
 */
export const ASSIST_MAX_TOKENS = {
  complete: 256,
  explain: 512,
  diagnose: 1_024,
} as const;

/**
 * One line appended to every system prompt.
 *
 * The source scrubbed its inputs too, but never TOLD the model it had — so a
 * model shown `apiKey: "[REDACTED]"` was free to read it as a literal string
 * value and write code comparing against it, or to helpfully "restore" what it
 * guessed had been there. Naming the placeholder costs eleven words and removes
 * a whole class of confidently wrong answer.
 */
const REDACTION_NOTE =
  '- Text reading [REDACTED] is a secret that was removed before this request left ' +
  "the user's machine. Treat it as an opaque placeholder; never guess or reconstruct it.";

function label(value: string | undefined | null): string {
  const v = (value ?? '').trim();
  return v.length > 0 ? v : 'unknown';
}

// ── 1. Inline completion ─────────────────────────────────────────────────────

export interface CompletePromptInput {
  /** The cursor window, marker already spliced in. */
  window: string;
  language?: string | undefined;
  path?: string | undefined;
}

/**
 * Source `buildCompletionPrompt`, verbatim but for the redaction note.
 *
 * Temperature 0.1: a completion is a prediction of what the user was already
 * typing, and the failure mode that annoys people is not "boring", it is
 * "invented a function that does not exist".
 */
export function buildCompletePrompt(input: CompletePromptInput): AssistPrompt {
  const system = [
    'You are an expert code-completion assistant embedded in a collaborative IDE.',
    `Language: ${label(input.language)}`,
    `File: ${label(input.path)}`,
    '',
    'Rules:',
    '- Return ONLY the completion text — no markdown fences, no explanations.',
    `- Complete the code at the ${CURSOR_MARKER} marker.`,
    '- Match the existing indentation and coding style exactly.',
    '- Keep the completion concise (≤ 15 lines unless the context demands more).',
    '- If the cursor is inside a statement, complete only that statement.',
    `- Never repeat code that appears before ${CURSOR_MARKER}.`,
    REDACTION_NOTE,
  ].join('\n');

  return {
    system,
    user: `Complete the code at ${CURSOR_MARKER}:\n\n${input.window}`,
    maxTokens: ASSIST_MAX_TOKENS.complete,
    temperature: 0.1,
  };
}

// ── 2. Explanation ───────────────────────────────────────────────────────────

/** Source `depthInstructions`, verbatim. */
const DEPTH_INSTRUCTIONS: Record<ExplainLevel, readonly string[]> = {
  brief: [
    'Explain what this code does in 2-3 sentences.',
    'Focus on the intent, not implementation details.',
  ],
  detailed: [
    'Provide a detailed explanation:',
    '1. What the code does',
    '2. Parameters / inputs and their types',
    '3. Return value or side effects',
    '4. Edge cases or error conditions to be aware of',
  ],
  withExamples: [
    'Explain the code and then provide 1-2 concrete usage examples.',
    'Keep examples short and directly runnable.',
  ],
};

export interface ExplainPromptInput {
  /** The selection when the user made one, otherwise the cursor window. */
  code: string;
  language?: string | undefined;
  path?: string | undefined;
  /** Unknown values fall back to `brief`, as in the source. */
  level?: ExplainLevel | undefined;
}

/**
 * Source `buildExplainPrompt`. The `Language: …  File: …` line keeps the
 * source's two-space separator and single-line layout (the completion prompt
 * splits them across two lines; the inconsistency is theirs and is not worth a
 * behavioural change to tidy).
 */
export function buildExplainPrompt(input: ExplainPromptInput): AssistPrompt {
  const level: ExplainLevel = input.level && input.level in DEPTH_INSTRUCTIONS ? input.level : 'brief';
  const instructions = DEPTH_INSTRUCTIONS[level].join('\n');

  const system = [
    'You are a senior engineer providing inline documentation for a code editor.',
    `Language: ${label(input.language)}  File: ${label(input.path)}`,
    '',
    instructions,
    '',
    'Style:',
    '- Plain prose, no markdown headers.',
    '- Max 300 words.',
    '- No filler phrases ("Certainly!", "Sure!", etc.).',
    REDACTION_NOTE,
  ].join('\n');

  return {
    system,
    user: `Explain this code:\n\n${input.code}`,
    maxTokens: ASSIST_MAX_TOKENS.explain,
    temperature: 0.3,
  };
}

// ── 3. Error detective ───────────────────────────────────────────────────────

export interface DiagnosePromptInput {
  /** Whatever the user pointed at: a stack trace, a compiler error, a log tail. */
  errorText: string;
  /** The cursor window, or the selection when there is one. */
  code: string;
  language?: string | undefined;
  path?: string | undefined;
}

/**
 * Source `buildErrorDetectivePrompt`, minus the container/Mongo/langmem inputs
 * this surface does not have (see the file header).
 *
 * The DIAGNOSIS/FIX output format is kept EXACTLY, including the ```command```
 * and ```fix``` fences and the `NO_FILE_FIX` sentinel, because it is a parseable
 * contract: the source has a regex reader for it
 * (`error-detective-service.js:133`) and any client that wants structure rather
 * than prose will want the same four captures. Changing the fence names here
 * would silently break that on the far side of the socket.
 *
 * The "be DEFINITIVE, never hedge" block reads as bluster and is kept anyway:
 * it is the difference between an answer and a list of things that might be
 * true, and a list of things that might be true is what the user already has.
 */
export function buildDiagnosePrompt(input: DiagnosePromptInput): AssistPrompt {
  const path = label(input.path);
  const system = [
    'You are an expert debugging assistant. You analyze errors with absolute certainty and provide definitive solutions.',
    '',
    'CRITICAL RULES:',
    '- Be DEFINITIVE. Never say "might be", "could be", "possibly", "perhaps", or "maybe".',
    '- State the exact cause with confidence. You KNOW what the error is.',
    '- Provide the EXACT fix — not suggestions, not options, THE solution.',
    '- When the error is due to a wrong command, provide the CORRECT command that will work.',
    '',
    'OUTPUT FORMAT — follow EXACTLY:',
    '',
    'DIAGNOSIS: <single sentence stating the EXACT root cause — no hedging>',
    '',
    'FIX: <brief explanation of the EXACT change needed>',
    '',
    'If the error is due to a WRONG COMMAND (typo, wrong flags, wrong path, wrong syntax):',
    '```command',
    '<the EXACT corrected command to run — ready to execute>',
    '```',
    '',
    'If the error requires a CODE FIX in the file:',
    '```fix',
    '<the corrected code snippet — minimal change only>',
    '```',
    '',
    'If no fix is possible (e.g., external service down, hardware issue):',
    '```fix',
    'NO_FILE_FIX',
    '```',
    '',
    'Additional rules:',
    '- For command errors: always include ```command``` block with the corrected command.',
    '- For code errors: always include ```fix``` block with the corrected code.',
    '- For dependency errors: provide the install command in ```command``` block.',
    '- No greetings, no "I" statements, no explanations beyond DIAGNOSIS and FIX.',
    `- Language: ${label(input.language)}`,
    REDACTION_NOTE,
  ].join('\n');

  const user = [
    `Working file: ${path}`,
    '',
    '=== ERROR OUTPUT ===',
    input.errorText.trim().length > 0 ? input.errorText : '(empty)',
    '',
    `=== FILE CONTENT: ${path} ===`,
    input.code.trim().length > 0 ? input.code : '(no file content provided)',
  ].join('\n');

  return {
    system,
    user,
    maxTokens: ASSIST_MAX_TOKENS.diagnose,
    // Lowest of the three. A diagnosis that invents a plausible-sounding cause
    // is worse than no diagnosis, because the user will go and act on it.
    temperature: 0,
  };
}
