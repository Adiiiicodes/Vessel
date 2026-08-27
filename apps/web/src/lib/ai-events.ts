/**
 * The six AI event names that `@vessel/contract` deliberately does NOT define.
 *
 * `docs/specs/socket-contract.md` § "Dropped, deliberately" removes `ai-suggest`,
 * `ai-explain`, `ai-debug-error` and their three replies from the socket
 * vocabulary: the agent is an SSE turn stream now (`events/stream.ts`), not a
 * socket event. The three AI panels in `src/components/ai/*` still speak the old
 * events, so their names live here — locally, and only here — until those panels
 * are ported to the turn stream.
 *
 * Nothing else in the app may import these. When the panels move to SSE this
 * file and `src/lib/aiClient.ts` are deleted together.
 */

export const AiClientEvents = {
  AI_SUGGEST: 'ai-suggest',
  AI_EXPLAIN: 'ai-explain',
  AI_DEBUG_ERROR: 'ai-debug-error',
} as const;

export const AiServerEvents = {
  AI_SUGGESTION: 'ai-suggestion',
  AI_EXPLAIN_RESULT: 'ai-explain-result',
  AI_ERROR_FIX: 'ai-error-fix',
} as const;

export type AiClientEventName = (typeof AiClientEvents)[keyof typeof AiClientEvents];
export type AiServerEventName = (typeof AiServerEvents)[keyof typeof AiServerEvents];
