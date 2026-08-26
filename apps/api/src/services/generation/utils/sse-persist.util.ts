// Shared SSE → persistence helpers.
//
// These reshape an engine's raw SSE event stream into the artifacts the chat
// log + billing need: the SSE response headers, the typed StreamEvent[] stored
// in project_messages.stream_events, and the final assistant-message text.
//
// `writeSseHeaders` / `startSseHeartbeat` are the ONE copy every SSE route uses
// — the refinement route (project/routes/project.routes.ts), the
// initial-generation route (generation/routes/generation.routes.ts) and the
// partial/import wizard (generation/routes/partial-gen.routes.ts) all import
// them from here. They used to be three byte-identical inline copies, which is
// how the refine stream ended up being the only one without a keep-alive.

import type { FastifyReply } from 'fastify';
import type { OutgoingHttpHeaders } from 'node:http';
import { pickFinalEvent, type SseEvent } from '../summary.util.js';
import { isCostUpdateEvent, parseCostUpdateFrame } from '../../sandbox/run-cost.js';
import type { StreamEvent } from '../../project/types/project.types.js';
import {
  WIRE_EVENT_ASKED,
  WIRE_EVENT_RESOLVED,
  type AstraQuestionPayload,
  type AstraQuestionResolvedPayload,
} from '../questions/questions.types.js';

/**
 * Flip the reply into raw SSE mode (preserving any headers already set).
 *
 * `writeHead` only QUEUES the header block — Node flushes it with the first
 * body write. A route that opens the stream and then awaits something slow
 * before writing a frame therefore puts zero bytes on the socket, which is
 * indistinguishable from a hung origin to anything in front of us. Call
 * `flushHeaders()` so the 200 + `Content-Type: text/event-stream` reach
 * Cloudflare/nginx at t=0 and the response counts as active from then on.
 * (Guarded: some unit-test reply fakes have no `flushHeaders`.)
 */
export function writeSseHeaders(reply: FastifyReply): void {
  const existingHeaders = reply.getHeaders() as OutgoingHttpHeaders;
  for (const [name, value] of Object.entries(existingHeaders)) {
    if (value !== undefined) {
      reply.raw.setHeader(name, value);
    }
  }

  reply.raw.setHeader('Content-Type', 'text/event-stream');
  reply.raw.setHeader('Cache-Control', 'no-cache');
  reply.raw.setHeader('Connection', 'keep-alive');
  reply.raw.setHeader('X-Accel-Buffering', 'no');
  reply.raw.writeHead(200);
  if (typeof reply.raw.flushHeaders === 'function') reply.raw.flushHeaders();
}

/** Cadence of the SSE keep-alive comment. Well inside Cloudflare's ~100s
 *  origin-idle timeout and nginx's 300s `proxy_read_timeout`. */
export const SSE_HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * SSE keep-alive for ANY stream that can go quiet on the wire.
 *
 * Every long-lived stream here has silent stretches: a warm-pool claim, a cold
 * container resume (hydrate + engine boot ≈ 150s), an `npm run build`, a long
 * reasoning burst, dehydrateWorkspace, or a replay tail blocked on XREAD.
 * Cloudflare severs a response whose origin has been idle ~100s and answers the
 * browser with its own error page — which carries no CORS headers, so the tab
 * sees `net::ERR_FAILED` and no progress at all, while the run keeps going
 * server-side with no way to rejoin it.
 *
 * Emit a `: keepalive` comment every 15s. Comments are ignored by EventSource
 * per the SSE spec and by every parser here, and they are NOT teed to the
 * replay buffer, so this cannot pollute the event ids a client uses as its
 * Last-Event-ID cursor. The FIRST frame is written synchronously, not one
 * interval later, so a stream that opens and immediately blocks still puts a
 * byte on the wire at t=0.
 *
 * Only call AFTER the SSE headers are written. Returns a stop() the caller MUST
 * invoke in a `finally`.
 */
export function startSseHeartbeat(
  reply: FastifyReply,
  options: { intervalMs?: number } = {},
): () => void {
  const beat = (): void => {
    if (reply.raw.writableEnded) return;
    try {
      reply.raw.write(': keepalive\n\n');
    } catch {
      /* socket gone — the finally-stop clears this timer */
    }
  };
  beat();
  const timer = setInterval(beat, options.intervalMs ?? SSE_HEARTBEAT_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return () => clearInterval(timer);
}

/**
 * Build the assistant message text persisted in project_messages.content.
 *
 * The detail page renders this verbatim in the chat log, so machine-only
 * handoff envelopes (artifacts_ready, publish_complete, …) that carry internal
 * URLs / presigned download links MUST NOT be persisted — those belong in
 * projects.artifact_url, not a user-visible message.
 */
export function buildAssembledContent(events: SseEvent[]): string {
  if (events.length === 0) return '';
  const final = pickFinalEvent(events);
  if (!final) return '';

  const MACHINE_EVENTS = new Set([
    'artifacts_ready',
    'artifacts_published',
    'publish_complete',
  ]);
  if (final.event && MACHINE_EVENTS.has(final.event)) return '';

  // Defensive: reject any payload that looks like the artifact handoff JSON
  // (contains downloadUrl with credentials) even if the event name differs.
  try {
    const parsed = JSON.parse(final.data) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && 'downloadUrl' in parsed) return '';
  } catch {
    // Not JSON — fall through to use as content.
  }

  return final.data;
}

/**
 * Reshape engine SSE events into the typed StreamEvent[] persisted in
 * project_messages.stream_events. Anton/Dax emit these wire event names; we
 * translate them into the four UI-facing types (file_write, status, error,
 * cost_update). The DB column is JSONB so a future widening is forward-compatible.
 *
 * `pipeline_cancelled` is deliberately NOT in ERROR_EVENTS: a cancel (user stop
 * / client disconnect) is benign, not a failure — classifying it as type:'error'
 * persisted a permanent red error chip into the chat history for what is often
 * just a closed tab. It is handled as a synthesized `status` event below
 * (mirrors the fix applied to generation.routes.ts's copy of this function).
 */
export function mapToStreamEvents(events: SseEvent[]): StreamEvent[] {
  const out: StreamEvent[] = [];
  const STATUS_EVENTS = new Set([
    'pipeline_start',
    'agent_start',
    'agent_started',
    'agent_progress',
    'agent_complete',
    'pipeline_complete',
    'triage_complete',
    'checkpoint_created',
    'status',
  ]);
  const ERROR_EVENTS = new Set(['agent_error', 'pipeline_error', 'pipeline_timeout', 'error', 'cancelled']);
  const FILE_EVENTS = new Set(['file_generated', 'file_write', 'file_changed']);

  for (const e of events) {
    if (!e.event) continue;
    const ts = new Date().toISOString();

    if (FILE_EVENTS.has(e.event)) {
      try {
        const data = JSON.parse(e.data) as { path?: unknown; data?: { path?: unknown } };
        const path =
          typeof data.path === 'string' ? data.path :
          typeof data.data?.path === 'string' ? data.data.path :
          null;
        if (path) {
          out.push({ type: 'file_write', path, ts });
        }
      } catch {
        // ignore malformed event
      }
    } else if (STATUS_EVENTS.has(e.event)) {
      let value: string = e.event;
      try {
        const data = JSON.parse(e.data) as {
          value?: unknown;
          agent_name?: unknown;
          data?: { agent_name?: unknown; status?: unknown };
        };
        if (typeof data.value === 'string') value = data.value;
        else if (typeof data.agent_name === 'string') value = `${e.event}: ${data.agent_name}`;
        else if (typeof data.data?.agent_name === 'string') value = `${e.event}: ${data.data.agent_name}`;
        else if (typeof data.data?.status === 'string') value = `${e.event}: ${data.data.status}`;
      } catch {
        // not JSON — use event name as the label
      }
      out.push({ type: 'status', value, ts });
    } else if (e.event === 'pipeline_cancelled') {
      // Benign cancellation (user stop / client disconnect) — a STATUS
      // event, not an error. Synthesize a neutral label rather than reusing
      // the STATUS_EVENTS extraction above: the cancel payload has no
      // user-facing message field worth surfacing.
      out.push({ type: 'status', value: 'Generation cancelled', ts });
    } else if (ERROR_EVENTS.has(e.event)) {
      let message: string = e.event;
      try {
        const data = JSON.parse(e.data) as {
          error?: unknown;
          message?: unknown;
          data?: { error?: unknown; message?: unknown };
        };
        if (typeof data.error === 'string') message = data.error;
        else if (typeof data.message === 'string') message = data.message;
        else if (typeof data.data?.error === 'string') message = data.data.error;
        else if (typeof data.data?.message === 'string') message = data.data.message;
      } catch {
        // not JSON — use event name
      }
      out.push({ type: 'error', message, ts });
    } else if (isCostUpdateEvent(e.event)) {
      // The emitted shape is `{engine, data:{tokens, cost, ...}}` — the key is
      // `cost`, not `costUsd`, and it is always nested. This branch used to look
      // for `costUsd` at the top level or one level down, so it matched nothing
      // and no cost_update entry has ever reached stream_events. One shared
      // parser now, so a reader cannot drift from the emitter again.
      const frame = parseCostUpdateFrame(e.data);
      if (frame?.costUsd !== null && frame !== null) {
        out.push({ type: 'cost_update', costUsd: frame.costUsd, ts });
      }
    } else if (e.event === WIRE_EVENT_ASKED) {
      try {
        const data = JSON.parse(e.data) as AstraQuestionPayload;
        out.push({
          type: 'question_asked',
          questionSetId: data.questionSetId,
          phase: data.phase,
          deadlineAt: data.deadlineAt,
          questions: data.questions,
          ts,
        });
      } catch {
        // ignore malformed event
      }
    } else if (e.event === WIRE_EVENT_RESOLVED) {
      try {
        const data = JSON.parse(e.data) as AstraQuestionResolvedPayload;
        out.push({
          type: 'question_resolved',
          questionSetId: data.questionSetId,
          source: data.source,
          answers: data.answers,
          ts,
        });
      } catch {
        // ignore malformed event
      }
    }
    // All other event types (done, artifacts_ready, summary) are dropped.
  }
  return out;
}
