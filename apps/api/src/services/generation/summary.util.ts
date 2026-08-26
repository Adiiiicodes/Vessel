// Pure helpers for generating LLM summaries from Anton output.
// No I/O — used by both the SSE flow (/plan/stream, /plan/resume) and the
// sync /refine flow.

/**
 * Event types that signal "this is the final result of the pipeline."
 *
 * Ordered by preference (most informative first). Anton emits `pipeline_complete`
 * as the final ProjectResponse-bearing event and `artifacts_ready` once the zip
 * is uploaded. `done` is just a sentinel (data: `{}`) and must NOT be picked as
 * the assistant content. The legacy `complete`/`result` names are kept for
 * backwards compatibility with older Anton versions.
 */
export const SUMMARY_FINAL_EVENT_TYPES = [
  'pipeline_complete',
  'artifacts_ready',
  'agent_complete',
  'complete',
  'result',
] as const;

/** Fallback event type tried before the last-of-any heuristic. */
export const SUMMARY_FALLBACK_EVENT_TYPE = 'code';

/**
 * Sentinel event types whose `data` is intentionally empty (e.g. `{}`).
 * `pickFinalEvent` must not return one of these as the assistant content.
 */
export const SENTINEL_EVENT_TYPES = new Set<string>(['done', 'pipeline_cancelled']);

export interface SseEvent {
  event: string | null;
  data: string;
}

/**
 * Parse a buffered SSE text into discrete events.
 *
 * SSE events are separated by blank lines. Within a block, lines starting with
 * `event:`, `data:`, `id:`, or `retry:` are field assignments; multiple `data:`
 * lines are concatenated with `\n`. Malformed blocks are dropped silently — we
 * never throw on a half-formed buffer.
 */
export function parseSseBuffer(buf: string): SseEvent[] {
  if (!buf) return [];

  // Normalize line endings; SSE allows \r\n or \n.
  const normalized = buf.replace(/\r\n/g, '\n');
  const blocks = normalized.split(/\n\n+/);

  const events: SseEvent[] = [];
  for (const block of blocks) {
    if (!block.trim()) continue;

    let event: string | null = null;
    const dataLines: string[] = [];

    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;

      const colon = line.indexOf(':');
      if (colon === -1) continue;

      const field = line.slice(0, colon);
      let value = line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);

      if (field === 'event') {
        event = value;
      } else if (field === 'data') {
        dataLines.push(value);
      }
      // ignore id, retry, and unknown fields
    }

    if (dataLines.length === 0 && event === null) continue;

    events.push({ event, data: dataLines.join('\n') });
  }

  return events;
}

/**
 * Pick the event most likely to represent the pipeline's final artifact.
 *
 * Priority:
 *   1. last `complete` | `done` | `result` event
 *   2. last `code` event (current Anton convention for the file map)
 *   3. last parseable event of any kind
 *   4. null when nothing is parseable
 */
export function pickFinalEvent(events: SseEvent[]): SseEvent | null {
  if (events.length === 0) return null;

  const preferred = (SUMMARY_FINAL_EVENT_TYPES as readonly string[]);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]!.event && preferred.includes(events[i]!.event!)) {
      return events[i]!;
    }
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]!.event === SUMMARY_FALLBACK_EVENT_TYPE) {
      return events[i]!;
    }
  }
  // Fallback: last non-sentinel event. Sentinels (e.g. Anton's `done` with
  // data `{}`) carry no payload and must not become the assistant content.
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (!ev.event || !SENTINEL_EVENT_TYPES.has(ev.event)) {
      return ev;
    }
  }
  return null;
}

/**
 * Extract cost + token info from an SSE event's data payload.
 *
 * Anton's final event data is a JSON string with `total_cost_estimate_usd`
 * and `total_tokens_used` fields (matches ProjectResponseSchema). This
 * helper tries to parse it and pull those out — used by the streaming
 * routes to bill the actual LLM cost after the stream closes.
 *
 * Returns null when the data isn't valid JSON, isn't an object, or has no
 * cost field. Caller falls back to ANTON_FALLBACK_COST_CENTS in that case.
 */
export function extractCostFromFinalEvent(
  finalEvent: SseEvent,
): { costUsd: number | null; tokensUsed: number | null } | null {
  if (!finalEvent.data) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(finalEvent.data);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null) return null;

  const obj = parsed as { total_cost_estimate_usd?: unknown; total_tokens_used?: unknown };
  const costUsd =
    typeof obj.total_cost_estimate_usd === 'number' && Number.isFinite(obj.total_cost_estimate_usd)
      ? obj.total_cost_estimate_usd
      : null;
  const tokensUsed =
    typeof obj.total_tokens_used === 'number' && Number.isFinite(obj.total_tokens_used)
      ? obj.total_tokens_used
      : null;

  if (costUsd === null && tokensUsed === null) return null;
  return { costUsd, tokensUsed };
}

/**
 * Cap a string to `maxBytes` (UTF-8 character length, approximate).
 *
 * When the input exceeds the cap, splice `... [truncated] ...` between the
 * head and tail halves. We work in JS string length (UTF-16 code units) for
 * simplicity; the LLM tokenizer already absorbs that approximation.
 */
export function truncateForSummary(s: string, maxBytes: number): string {
  if (s.length <= maxBytes) return s;

  const marker = '\n... [truncated] ...\n';
  const keep = maxBytes - marker.length;
  if (keep <= 0) return marker.trim();

  const headLen = Math.floor(keep / 2);
  const tailLen = keep - headLen;
  return s.slice(0, headLen) + marker + s.slice(s.length - tailLen);
}
