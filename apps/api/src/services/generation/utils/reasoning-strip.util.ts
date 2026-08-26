// reasoning-strip.util.ts — remove a model's THINKING from text that a human
// is going to read.
//
// WHY THIS EXISTS. Mobile run 2d464e3b persisted a post-generation chat message
// that rendered, verbatim and in full, "<think> Okay, I've got this! … </think>"
// followed by the real summary cut off mid-word ("Fantastic news, Str"). Both
// halves of that have the same cause: a reasoning model inlines its scratchpad
// into `choices[0].message.content`, those tokens are charged against
// `max_tokens`, and nothing between the model and `project_messages.content`
// (TEXT, uncapped) ever looked at the string.
//
// `reasoning: { enabled: false }` in the request body is the FIRST line of
// defence and is not sufficient on its own: it is an OpenRouter gateway field,
// and the same call on the DeepInfra route (DEEPINFRA_ENABLED=true) goes to a
// plain OpenAI-compatible endpoint that does not implement it. So the text is
// sanitised as well — belt and braces, on the read side, where it cannot be
// bypassed by a route swap or a new model that formats its scratchpad slightly
// differently.
//
// THREE shapes are handled, because a truncated response produces exactly the
// ones a naive `<think>.*?</think>` regex misses:
//   1. balanced   `<think> … </think>`  — the ordinary case;
//   2. orphan CLOSE `… </think> answer` — the model streamed reasoning before
//      the tag was opened (or the opener was consumed as a separate
//      `reasoning_content` field); everything up to the closer is scratchpad;
//   3. orphan OPEN  `<think> …`          — `finish_reason: "length"` cut the
//      response INSIDE the block, so nothing after the opener is an answer.
//      This is the shape that produced the reported message.

/**
 * Tag names known to wrap model scratchpad. Kept small and explicit: every entry
 * is a tag observed from a model this service actually calls, not a guess.
 * `think` is DeepSeek's; `thinking` and `reasoning` are the two other spellings
 * in common OpenAI-compatible use.
 */
const REASONING_TAGS = ['think', 'thinking', 'reasoning'] as const;

/**
 * Strip reasoning blocks from model output.
 *
 * Returns the trimmed remainder, which may be an EMPTY string when the response
 * was nothing but reasoning (a completion that spent its whole budget thinking).
 * Callers must treat empty as "no usable text" and fall back — an empty message
 * is a better outcome than a scratchpad, and a caller that already has a
 * fallback path gets the right behaviour for free.
 */
export function stripReasoningBlocks(text: string): string {
  let out = text;
  for (const tag of REASONING_TAGS) {
    // 1. Balanced blocks, anywhere, repeated.
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), '');
    // 2. An orphan CLOSER — after (1) every remaining closer is unmatched, so
    //    everything before it is scratchpad.
    out = out.replace(new RegExp(`^[\\s\\S]*?<\\/${tag}\\s*>`, 'i'), '');
    // 3. An orphan OPENER — the response was cut off inside the block.
    out = out.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*$`, 'i'), '');
  }
  return out.trim();
}

/** True when `text` carries any reasoning tag this module knows how to strip. */
export function hasReasoningMarkup(text: string): boolean {
  return REASONING_TAGS.some((tag) => new RegExp(`<\\/?${tag}\\b`, 'i').test(text));
}

/**
 * Drop a trailing partial sentence.
 *
 * Applied ONLY when the provider reported `finish_reason: "length"` — i.e. the
 * budget ran out mid-completion — so that what the user sees ends at a sentence
 * rather than mid-word ("Fantastic news, Str"). Never used to shorten a
 * completion that finished on its own.
 *
 * If there is no sentence terminator at all the original text is returned
 * unchanged: a single truncated sentence is still more informative than nothing,
 * and silently emptying it would hide the fact that a budget needs raising.
 */
export function dropTrailingPartialSentence(text: string): string {
  const trimmed = text.trimEnd();
  const lastStop = Math.max(
    trimmed.lastIndexOf('.'),
    trimmed.lastIndexOf('!'),
    trimmed.lastIndexOf('?'),
    trimmed.lastIndexOf('…'),
  );
  if (lastStop === -1) return trimmed;
  const cut = trimmed.slice(0, lastStop + 1).trim();
  return cut.length > 0 ? cut : trimmed;
}

/**
 * The two together, for user-facing model text: strip the scratchpad, then —
 * when the response was budget-truncated — end on a whole sentence.
 */
export function sanitizeUserFacingModelText(
  text: string,
  finishReason?: string | null,
): string {
  const stripped = stripReasoningBlocks(text);
  if (stripped.length === 0) return '';
  return finishReason === 'length' ? dropTrailingPartialSentence(stripped) : stripped;
}
