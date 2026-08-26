// Regression test for P1-4: pipeline_timeout must land in the persisted
// StreamEvent[] (project_messages.stream_events) as an error, same as
// pipeline_error/agent_error. Before the fix, ERROR_EVENTS omitted
// 'pipeline_timeout' so a timed-out run's terminal event was silently
// dropped from the persisted set (out of the switch's else branch).

import { describe, it, expect } from 'vitest';
import { mapToStreamEvents } from './sse-persist.util.js';
import type { SseEvent } from '../summary.util.js';

describe('mapToStreamEvents — pipeline_timeout persistence (P1-4)', () => {
  it('maps a pipeline_timeout event into a persisted error entry', () => {
    const events: SseEvent[] = [
      { event: 'pipeline_start', data: '{}' },
      { event: 'pipeline_timeout', data: '{"error":"wall-clock cap exceeded"}' },
    ];

    const out = mapToStreamEvents(events);

    const errorEntry = out.find((e) => e.type === 'error');
    expect(errorEntry).toBeDefined();
    expect(errorEntry).toMatchObject({ type: 'error', message: 'wall-clock cap exceeded' });
  });
});

// Regression test (train #18): astra_question/astra_question_resolved were
// entirely dropped from project_messages.stream_events — the question-gate's
// emitter wrote straight to the replay buffer, bypassing the collectedSseEvents
// accumulator, and mapToStreamEvents had no case for these events even when
// collected. A completed turn's chat history therefore never showed the
// question card / "You chose: …" summary the live feed rendered.
describe('mapToStreamEvents — Astra clarifying questions persistence', () => {
  it('maps astra_question into a persisted question_asked entry', () => {
    const events: SseEvent[] = [
      {
        event: 'astra_question',
        data: JSON.stringify({
          questionSetId: 'qs1',
          phase: 'pre_build',
          deadlineAt: '2026-07-26T00:05:00.000Z',
          questions: [
            {
              id: 'q1',
              text: 'Which color scheme?',
              options: [{ id: 'opt-a', label: 'Light', recommended: true }],
              multiSelect: false,
            },
          ],
        }),
      },
    ];

    const out = mapToStreamEvents(events);

    expect(out).toEqual([
      expect.objectContaining({
        type: 'question_asked',
        questionSetId: 'qs1',
        phase: 'pre_build',
        deadlineAt: '2026-07-26T00:05:00.000Z',
      }),
    ]);
  });

  it('maps astra_question_resolved into a persisted question_resolved entry', () => {
    const events: SseEvent[] = [
      {
        event: 'astra_question_resolved',
        data: JSON.stringify({
          questionSetId: 'qs1',
          source: 'user',
          answers: [{ questionId: 'q1', optionIds: ['opt-b'] }],
        }),
      },
    ];

    const out = mapToStreamEvents(events);

    expect(out).toEqual([
      expect.objectContaining({
        type: 'question_resolved',
        questionSetId: 'qs1',
        source: 'user',
        answers: [{ questionId: 'q1', optionIds: ['opt-b'] }],
      }),
    ]);
  });
});

// ── SSE keep-alive (2026-08-03, Test 3b) ───────────────────────────────────────
//
// A refine against a project whose container had been reaped spends ~153s in
// hydrate + engine boot before the engine emits anything. The refine route
// opened its SSE stream only AFTER that, so the response wrote ZERO bytes for
// the whole window. Cloudflare cuts an origin idle ~100s: nginx logged the POST
// as 499 at +125s, the browser got Cloudflare's CORS-less error page
// (`No 'Access-Control-Allow-Origin'` + net::ERR_FAILED), and the tab showed no
// progress and no completion card for 891s even though the refine succeeded.
//
// These cover the transport guarantee the fix rests on: a byte at t=0, and a
// byte often enough afterwards that no intermediary ever sees an idle origin.

import { vi, beforeEach, afterEach } from 'vitest';
import type { FastifyReply } from 'fastify';
import { writeSseHeaders, startSseHeartbeat, SSE_HEARTBEAT_INTERVAL_MS } from './sse-persist.util.js';

interface FakeReply {
  reply: FastifyReply;
  writes: string[];
  headers: Record<string, unknown>;
  flushed: number;
  end(): void;
}

function fakeReply(opts: { withFlushHeaders?: boolean } = {}): FakeReply {
  const writes: string[] = [];
  const headers: Record<string, unknown> = {};
  const state = { flushed: 0, ended: false };
  const raw: Record<string, unknown> = {
    get writableEnded() {
      return state.ended;
    },
    setHeader: (name: string, value: unknown) => {
      headers[name] = value;
    },
    writeHead: vi.fn(),
    write: (chunk: string) => {
      writes.push(chunk);
      return true;
    },
  };
  if (opts.withFlushHeaders !== false) {
    raw['flushHeaders'] = () => {
      state.flushed += 1;
    };
  }
  const reply = {
    getHeaders: () => ({}),
    raw,
  } as unknown as FastifyReply;
  return {
    reply,
    writes,
    headers,
    get flushed() {
      return state.flushed;
    },
    end: () => {
      state.ended = true;
    },
  };
}

describe('writeSseHeaders — the response must be live at t=0', () => {
  it('flushes the header block instead of waiting for the first body write', () => {
    const f = fakeReply();
    writeSseHeaders(f.reply);
    // writeHead only QUEUES headers; without flushHeaders a route that opens the
    // stream and then awaits a slow resume puts nothing on the socket at all.
    expect(f.flushed).toBe(1);
    expect(f.headers['Content-Type']).toBe('text/event-stream');
    // nginx must not buffer the stream into oblivion either.
    expect(f.headers['X-Accel-Buffering']).toBe('no');
  });

  it('does not require flushHeaders to exist', () => {
    const f = fakeReply({ withFlushHeaders: false });
    expect(() => writeSseHeaders(f.reply)).not.toThrow();
  });
});

describe('startSseHeartbeat', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes a keepalive immediately, not one interval later', () => {
    const f = fakeReply();
    const stop = startSseHeartbeat(f.reply);
    try {
      // t=0. A 15s hole at the very start is still a hole, and the pre-output
      // window is exactly where this bug lived.
      expect(f.writes).toEqual([': keepalive\n\n']);
    } finally {
      stop();
    }
  });

  it('keeps writing through a 153s silent pre-output window, never idling 100s', () => {
    const f = fakeReply();
    const stop = startSseHeartbeat(f.reply);
    try {
      // The measured cold-resume duration from Test 3b.
      vi.advanceTimersByTime(153_000);
      expect(f.writes.length).toBe(1 + Math.floor(153_000 / SSE_HEARTBEAT_INTERVAL_MS));
      // The property that actually matters: no gap reaches Cloudflare's ~100s
      // origin-idle timeout.
      expect(SSE_HEARTBEAT_INTERVAL_MS).toBeLessThan(100_000);
      expect(f.writes.every((w) => w === ': keepalive\n\n')).toBe(true);
    } finally {
      stop();
    }
  });

  it('emits ONLY SSE comments — no event name, no data, no id', () => {
    const f = fakeReply();
    const stop = startSseHeartbeat(f.reply);
    vi.advanceTimersByTime(SSE_HEARTBEAT_INTERVAL_MS * 2);
    stop();

    for (const frame of f.writes) {
      for (const line of frame.split('\n').filter(Boolean)) {
        expect(line.startsWith(':')).toBe(true);
      }
    }
    // Comments carry no `id:`, so a keepalive can never advance (or alias) the
    // Last-Event-ID cursor a reconnecting client replays from.
    expect(f.writes.join('')).not.toMatch(/^id:/m);
    // ...and no `event:`/`data:`, so no parser sees a named frame it must know.
    expect(f.writes.join('')).not.toMatch(/^(event|data):/m);
  });

  it('stops the moment real output starts — no interleaving after stop()', () => {
    const f = fakeReply();
    const stop = startSseHeartbeat(f.reply);
    vi.advanceTimersByTime(SSE_HEARTBEAT_INTERVAL_MS);
    const beforeStop = f.writes.length;
    stop();
    vi.advanceTimersByTime(SSE_HEARTBEAT_INTERVAL_MS * 10);
    expect(f.writes.length).toBe(beforeStop);
  });

  it('never writes onto an ended response', () => {
    const f = fakeReply();
    const stop = startSseHeartbeat(f.reply);
    try {
      f.end();
      const afterEnd = f.writes.length;
      vi.advanceTimersByTime(SSE_HEARTBEAT_INTERVAL_MS * 3);
      expect(f.writes.length).toBe(afterEnd);
    } finally {
      stop();
    }
  });

  it('survives a socket that throws on write (client vanished mid-beat)', () => {
    const f = fakeReply();
    (f.reply.raw as unknown as { write: () => never }).write = () => {
      throw new Error('EPIPE');
    };
    const stop = startSseHeartbeat(f.reply);
    expect(() => vi.advanceTimersByTime(SSE_HEARTBEAT_INTERVAL_MS * 3)).not.toThrow();
    stop();
  });
});

// ── cost_update reaches stream_events at all ────────────────────────────────
//
// This branch matched `costUsd` at the top level or one level down, under event
// names 'cost.update'/'cost_update'. The engine emits
// `{engine, data:{tokens, cost}}` — key `cost`, always nested — so the branch
// matched nothing and no cost_update entry has ever been persisted.

describe('mapToStreamEvents — cost_update', () => {
  it('persists the cost from the shape the engine actually emits', () => {
    const out = mapToStreamEvents([
      {
        event: 'cost_update',
        data: JSON.stringify({
          engine: 'astra',
          data: { tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0.0079 },
        }),
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'cost_update', costUsd: 0.0079 });
  });

  it('still persists the legacy Anton shape', () => {
    const out = mapToStreamEvents([
      { event: 'cost.update', data: JSON.stringify({ costUsd: 0.5 }) },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'cost_update', costUsd: 0.5 });
  });

  it('drops a malformed frame rather than persisting a fake zero', () => {
    const out = mapToStreamEvents([
      { event: 'cost_update', data: 'not json' },
      { event: 'cost_update', data: JSON.stringify({ engine: 'astra', data: {} }) },
    ]);
    expect(out).toEqual([]);
  });
});
