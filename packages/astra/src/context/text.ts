import { setText } from '../prompts/index.js';

// Model-visible compaction text, copied verbatim from the previous harness (MIT, see THIRD_PARTY_NOTICES.md)
// (the compaction modules of the former vendored harness). Contains no product name, so no
// substitution applies. It is part of the wire body: do not reword. The astra-v1 prompt set replaces these texts through
// `setText` (src/prompts/sets/astra-v1/text/context); with the default `legacy` set nothing here changes.

export const SUMMARY_TEMPLATE = `Output exactly the Markdown structure shown inside <template> and keep the section order unchanged. Do not include the <template> tags in your response.
<template>
## Objective
- [one or two brief sentences describing what the user is trying to accomplish]

## Important Details
- [constraints/preferences, decisions and why, important facts/assumptions, exact context needed to continue, or "(none)"]

## Work State
### Completed
- [finished work, verified facts, or changes made; otherwise "(none)"]

### Active
- [current work, partial changes, or investigation state; otherwise "(none)"]

### Blocked
- [blockers, failing commands, or unknowns; otherwise "(none)"]

## Next Move
1. [immediate concrete action, or "(none)"]
2. [next action if known, or "(none)"]

## Relevant Files
- [file or directory path: why it matters, or "(none)"]
</template>

Rules:
- Keep every section, even when empty.
- Use terse bullets, not prose paragraphs.
- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers when known.
- Do not mention the summary process or that context was compacted.`;

/** The user prompt of the summary request. `context` is always empty in our deployment (no plugins). */
export const buildSummaryPrompt = (input: { previousSummary?: string | undefined; context: readonly string[] }): string =>
  [
    input.previousSummary
      ? setText(
          'context/summary-update.txt',
          `Update the anchored summary below using the conversation history above.\nPreserve still-true details, remove stale details, and merge in the new facts.\n<previous-summary>\n{{previous}}\n</previous-summary>`,
        ).replace('{{previous}}', () => input.previousSummary as string)
      : setText('context/summary-new.txt', 'Create a new anchored summary from the conversation history.'),
    setText('context/summary-template.txt', SUMMARY_TEMPLATE),
    ...input.context,
  ].join('\n\n');

/** Synthetic user message that follows an auto compaction. */
export const CONTINUE_TEXT = 'Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.';

/** Prefix of the continue text when the compaction was triggered by an oversized request (media). */
export const OVERFLOW_CONTINUE_PREFIX =
  "The previous request exceeded the provider's size limit due to large media attachments. The conversation was compacted and media files were removed from context. If the user was asking about attached images or files, explain that the attachments were too large to process and suggest they try again with smaller or fewer files.\n\n";

export const COMPACT_TOO_LARGE_REPLAY = 'Conversation history too large to compact - exceeds model context limit';
export const COMPACT_TOO_LARGE = 'Session too large to compact - context exceeds model limit even after stripping media';
