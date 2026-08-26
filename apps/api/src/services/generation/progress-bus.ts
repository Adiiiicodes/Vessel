// Generation progress bus (Redis pub/sub).
//
// When generation runs out-of-process from the live SSE stream (served by the
// HTTP request handler), partial stdout can't be returned directly — results
// arrive only when the run COMPLETES. So the producer publishes each log
// line / status marker to a per-generation Redis channel, and the SSE handler
// subscribes to that channel and relays them to the browser in real time.
//
//   producer  --publish-->  gen:<generationId>:progress  --subscribe-->  SSE route
//
// Authoritative results (preview URL, zipKey, ok) still come from the workflow's
// return value via handle.result(); this channel carries only progress.

import type { Redis } from 'ioredis';

export type ProgressMessage =
  | { type: 'log'; engine?: 'anton' | 'dax'; text: string }
  | { type: 'status'; phase: string; text?: string };

/** Per-generation pub/sub channel name. */
export function progressChannel(generationId: string): string {
  return `gen:${generationId}:progress`;
}

/**
 * Publish a progress message for a generation. Best-effort: a Redis hiccup must
 * never break the generation itself, so failures are swallowed.
 */
export async function publishProgress(
  redis: Redis,
  generationId: string,
  msg: ProgressMessage,
): Promise<void> {
  try {
    await redis.publish(progressChannel(generationId), JSON.stringify(msg));
  } catch {
    // progress is non-critical — drop on failure
  }
}
