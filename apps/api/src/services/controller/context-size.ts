// context-size.ts — how full a session is, read off the turn's per-call ledger.

/**
 * Context occupancy at the end of a turn. A call's PROMPT is the whole
 * conversation as the provider saw it, so the last call's prompt is the
 * cheapest true proxy for "how full is this session".
 *
 * THE LAST *METERED* CALL, not the last call. A step aborted mid-flight (a
 * user Stop, a watchdog breach, a provider that hung up) still publishes a
 * `step-finish`, with every token counter at zero. Reading that one says the
 * session is empty; the caller records "unknown context", and the next turn
 * throws away a warm session it had every right to reuse — a cold start, a
 * re-read of the tree, and a prompt-cache miss, caused by pressing Stop.
 */
export function contextTokensFromCalls(
  calls: ReadonlyArray<{ tokens: { input: number; cache: { read: number; write: number } } }>,
): number {
  for (let i = calls.length - 1; i >= 0; i--) {
    const t = calls[i]!.tokens;
    const occupancy = t.input + t.cache.read + t.cache.write;
    if (Number.isFinite(occupancy) && occupancy > 0) return occupancy;
  }
  return 0;
}
