// When a session must be compacted (02 section 6.1). Same arithmetic as the previous harness: the usable window is the
// model's context minus what one reply may take, and a step overflows once its total token count reaches it.
import { maxOutputTokens } from '../llm/transform.js';
import type { ModelInfo } from '../llm/types.js';
import type { CompactionConfig } from '../config/types.js';
import type { TokenUsage } from '../store/model.js';

const COMPACTION_BUFFER = 20_000;

export interface OverflowInput {
  /** the sealed config's `compaction` block (only `auto` and `reserved` are read here) */
  compaction?: Pick<CompactionConfig, 'auto' | 'reserved'> | undefined;
  model: ModelInfo;
  /** the host never sets one; kept for parity with the experimental env override */
  outputTokenMax?: number | undefined;
}

/** Tokens of context a conversation may fill before it has to be summarised. 0 means "unknown window". */
export function usable(input: OverflowInput): number {
  const context = input.model.limit.context;
  if (context === 0) return 0;
  const maxOut = maxOutputTokens(input.model, input.outputTokenMax);
  const reserved = input.compaction?.reserved ?? Math.min(COMPACTION_BUFFER, maxOut);
  // `limit.input` is truthiness-tested like the old code: 0 behaves as unset.
  return input.model.limit.input ? Math.max(0, input.model.limit.input - reserved) : Math.max(0, context - maxOut);
}

/**
 * `tokens` are the usage of the last finished step. Cache reads and writes count (they occupy the window); `total`
 * wins when the provider reported one, a missing or zero total falls back to the sum.
 */
export function isOverflow(input: OverflowInput & { tokens: TokenUsage }): boolean {
  if (input.compaction?.auto === false) return false;
  if (input.model.limit.context === 0) return false;
  const { tokens } = input;
  const count = tokens.total || tokens.input + tokens.output + tokens.cache.read + tokens.cache.write;
  return count >= usable(input);
}
