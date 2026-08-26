// Turn a resolved question set into the plain-language block appended to the
// build prompt — CONTRACT.md: "Answers are appended to the build prompt as a
// plain-language 'USER PREFERENCES (from clarifying questions)' block."

import type { AnswerEntry, Question } from './questions.types.js';

/**
 * LABEL-ONLY INVARIANT (CONTRACT.md → "Image options"): only `option.label`
 * ever reaches the build prompt. An image option's `imageUrl`/`thumbUrl` is
 * consumed by the image→video pipeline, NOT by the code generator — leaking a
 * raw URL in here pollutes the build prompt (the model tries to embed/fetch it)
 * and burns tokens on a signed CDN query string. `description`, `kind` and
 * `alt` are deliberately omitted for the same reason: the label is the
 * plain-language statement of what the user chose.
 */
export function buildPromptSuffix(questions: Question[], answers: AnswerEntry[]): string {
  const lines: string[] = [];
  for (const answer of answers) {
    const question = questions.find((q) => q.id === answer.questionId);
    if (!question) continue;
    const labels = answer.optionIds
      .map((id) => question.options.find((o) => o.id === id)?.label)
      .filter((label): label is string => Boolean(label));
    if (labels.length === 0) continue;
    lines.push(`- ${question.text} -> ${labels.join(', ')}`);
  }
  if (lines.length === 0) return '';
  return `\n\nUSER PREFERENCES (from clarifying questions):\n${lines.join('\n')}`;
}
