/**
 * The turn stream's transport, against a fake SSE server.
 *
 * WHAT IS FAKE HERE AND WHY IT IS ALLOWED TO BE. `GET /runs/:id/events` does
 * not exist yet — T097 owns it — so the server side of every test below is a
 * `fetch` that answers with a scripted body. That is a real limitation and it
 * is stated in the log entry: these tests prove the CLIENT's half of
 * `docs/specs/stream-contract.md` § 1 and § 3 and nothing about the server's.
 *
 * The five properties worth a test are the five that are expensive to get
 * wrong in production and impossible to observe by reading:
 *
 *   1. framing survives arbitrary chunk boundaries — a network read splits
 *      mid-frame as a matter of course;
 *   2. `: keepalive` is invisible, and above all does not move the cursor;
 *   3. a drop reconnects with `Last-Event-ID` at the last id SEEN;
 *   4. a new run starts at 0 — the cross-turn hazard, which is a CLIENT
 *      obligation the contract states in § 3;
 *   5. `done` ends it, and `close()` does not cancel anything.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RunStream,
  SseDecoder,
  backoffDelay,
  noteRun,
  recallCursor,
  recallRun,
  rememberCursor,
  type DecodedFrame,
} from './stream-client';

// ─────────────────────────────────────────────────────────────────────────────
// A fake stream
// ─────────────────────────────────────────────────────────────────────────────

/** A body that hands out the given chunks and then ends. */
function bodyOf(chunks: string[]) {
  let index = 0;
  return {
    getReader: () => ({
      read: async () =>
        index < chunks.length
          ? { done: false, value: chunks[index++] }
          : { done: true, value: undefined },
      cancel: () => undefined,
    }),
  };
}

interface Answer {
  status?: number;
  chunks: string[];
}

/** A `fetch` that answers each call from the script, in order, and records the
 *  request it was given. */
function fakeFetch(answers: Answer[]) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    const answer = answers[Math.min(calls.length, answers.length - 1)];
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const status = answer.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      body: bodyOf(answer.chunks),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const frame = (id: number, event: string, data: unknown) =>
  `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** Wait until the predicate holds, on real timers. */
async function until(predicate: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 500; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`${label} never became true`);
}

function collector() {
  const frames: DecodedFrame[] = [];
  return { frames, onFrame: (f: DecodedFrame) => frames.push(f) };
}

beforeEach(() => {
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────

describe('SseDecoder', () => {
  it('decodes id, event and JSON data', () => {
    const decoder = new SseDecoder();
    const frames = decoder.push(frame(7, 'log', { engine: 'astra', text: 'hello' }));

    expect(frames).toHaveLength(1);
    expect(frames[0].id).toBe(7);
    expect(frames[0].event).toBe('log');
    expect(frames[0].data).toEqual({ engine: 'astra', text: 'hello' });
  });

  it('joins repeated data lines with a newline, per the spec', () => {
    const decoder = new SseDecoder();
    const [decoded] = decoder.push('id: 1\nevent: log\ndata: {"a":\ndata: 1}\n\n');

    expect(decoded.text).toBe('{"a":\n1}');
    expect(decoded.data).toEqual({ a: 1 });
  });

  it('survives a split in the middle of a frame', () => {
    const decoder = new SseDecoder();
    const whole = frame(1, 'thinking', { engine: 'astra', text: 'considering' });

    expect(decoder.push(whole.slice(0, 11))).toHaveLength(0);
    expect(decoder.push(whole.slice(11, 30))).toHaveLength(0);
    const frames = decoder.push(whole.slice(30));

    expect(frames).toHaveLength(1);
    expect(frames[0].event).toBe('thinking');
  });

  it('ignores the keepalive comment', () => {
    const decoder = new SseDecoder();
    expect(decoder.push(': keepalive\n\n: keepalive\n\n')).toHaveLength(0);
    expect(decoder.push(frame(2, 'log', { text: 'after' }))).toHaveLength(1);
  });

  it('accepts CRLF framing', () => {
    const decoder = new SseDecoder();
    const frames = decoder.push('id: 3\r\nevent: log\r\ndata: {"text":"x"}\r\n\r\n');
    expect(frames).toHaveLength(1);
    expect(frames[0].id).toBe(3);
  });

  it('hands back unparseable data as text rather than dropping the frame', () => {
    const decoder = new SseDecoder();
    const [decoded] = decoder.push('id: 4\nevent: log\ndata: not json\n\n');
    expect(decoded.data).toBe('not json');
  });

  it('dispatches nothing for a frame with no data', () => {
    const decoder = new SseDecoder();
    expect(decoder.push('id: 9\n\n')).toHaveLength(0);
  });
});

describe('the cursor', () => {
  it('is per run, so a new run can never inherit the last one', () => {
    rememberCursor('run-a', 42);
    expect(recallCursor('run-a')).toBe(42);
    // THE CROSS-TURN HAZARD, closed: stream-contract.md § 3 requires a client
    // to reset its cursor on a new turn, and there is no code path here that
    // can answer anything but 0 for a run it has not seen.
    expect(recallCursor('run-b')).toBe(0);
  });

  it('keeps the run meta across cursor advances, and drops it on a new run', () => {
    noteRun('run-a', { threadId: 't1', intent: 'build' });
    rememberCursor('run-a', 5);
    expect(recallRun()).toEqual({
      runId: 'run-a',
      lastEventId: 5,
      meta: { threadId: 't1', intent: 'build' },
    });

    noteRun('run-b', { threadId: 't1', intent: 'chat' });
    expect(recallRun()?.lastEventId).toBe(0);
  });
});

describe('backoff', () => {
  it('doubles and then stops doubling', () => {
    const policy = { baseMs: 500, factor: 2, maxMs: 10_000 };
    expect(backoffDelay(1, policy, false)).toBe(500);
    expect(backoffDelay(2, policy, false)).toBe(1_000);
    expect(backoffDelay(3, policy, false)).toBe(2_000);
    expect(backoffDelay(8, policy, false)).toBe(10_000);
    expect(backoffDelay(40, policy, false)).toBe(10_000);
  });
});

describe('RunStream', () => {
  it('delivers frames and stops on done', async () => {
    const { frames, onFrame } = collector();
    const fetcher = fakeFetch([
      {
        chunks: [
          ': keepalive\n\n',
          frame(1, 'run_start', { runId: 'r1', workspaceId: 'w', engine: 'astra', agent: 'build' }),
          frame(2, 'tool_call', { engine: 'astra', callId: 'c1', name: 'edit', status: 'running' }),
          frame(3, 'done', { source: 'live' }),
        ],
      },
    ]);

    const stream = new RunStream({
      runId: 'r1',
      url: 'https://api.test/runs/r1/events',
      onFrame,
      fetchImpl: fetcher.impl,
      sleep: async () => undefined,
      jitter: false,
    }).start();

    await until(() => stream.state === 'done', 'the stream finishing');

    expect(frames.map((f) => f.event)).toEqual(['run_start', 'tool_call', 'done']);
    expect(stream.lastEventId).toBe(3);
    // ONE connection: `done` is terminal and must not be followed by a retry.
    expect(fetcher.calls).toHaveLength(1);
  });

  it('opens with no Last-Event-ID and reconnects with the last id it saw', async () => {
    const { frames, onFrame } = collector();
    const fetcher = fakeFetch([
      // The connection drops after two frames, without `done`.
      { chunks: [frame(1, 'log', { text: 'one' }), frame(2, 'log', { text: 'two' })] },
      { chunks: [frame(3, 'log', { text: 'three' }), frame(4, 'done', { source: 'live' })] },
    ]);

    const stream = new RunStream({
      runId: 'r1',
      url: 'https://api.test/runs/r1/events',
      onFrame,
      fetchImpl: fetcher.impl,
      sleep: async () => undefined,
      jitter: false,
    }).start();

    await until(() => stream.state === 'done', 'the stream finishing');

    expect(fetcher.calls).toHaveLength(2);
    expect(fetcher.calls[0].headers['last-event-id']).toBeUndefined();
    expect(fetcher.calls[1].headers['last-event-id']).toBe('2');
    expect(frames.map((f) => f.text)).toEqual([
      '{"text":"one"}',
      '{"text":"two"}',
      '{"text":"three"}',
      '{"source":"live"}',
    ]);
  });

  it('resumes from the cursor a previous page load left behind', async () => {
    rememberCursor('r1', 17);
    const { onFrame } = collector();
    const fetcher = fakeFetch([{ chunks: [frame(18, 'done', { source: 'live' })] }]);

    const stream = new RunStream({
      runId: 'r1',
      url: 'https://api.test/runs/r1/events',
      onFrame,
      fetchImpl: fetcher.impl,
      sleep: async () => undefined,
      jitter: false,
    }).start();

    await until(() => stream.state === 'done');
    expect(fetcher.calls[0].headers['last-event-id']).toBe('17');
  });

  it('does NOT resume from another run’s cursor', async () => {
    rememberCursor('r-other', 99);
    const { onFrame } = collector();
    const fetcher = fakeFetch([{ chunks: [frame(1, 'done', { source: 'live' })] }]);

    const stream = new RunStream({
      runId: 'r1',
      url: 'https://api.test/runs/r1/events',
      onFrame,
      fetchImpl: fetcher.impl,
      sleep: async () => undefined,
      jitter: false,
    }).start();

    await until(() => stream.state === 'done');
    expect(fetcher.calls[0].headers['last-event-id']).toBeUndefined();
  });

  it('never sends anything but a GET to the events URL — closing is not cancelling', async () => {
    const { onFrame } = collector();
    // One frame, and then a body that never ends — so `close()` happens with
    // the stream open AND with a cursor worth keeping.
    let release: (() => void) | null = null;
    const calls: Array<{ url: string; method: string }> = [];
    const impl = (async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' });
      let first = true;
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: () => {
              if (first) {
                first = false;
                return Promise.resolve({
                  done: false,
                  value: frame(11, 'log', { text: 'working' }),
                });
              }
              return new Promise<{ done: boolean; value?: string }>((resolve) => {
                release = () => resolve({ done: true });
              });
            },
            cancel: () => release?.(),
          }),
        },
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const stream = new RunStream({
      runId: 'r1',
      url: 'https://api.test/runs/r1/events',
      onFrame,
      fetchImpl: impl,
      sleep: async () => undefined,
      jitter: false,
    }).start();

    await until(() => stream.lastEventId === 11, 'the first frame arriving');
    stream.close();
    await until(() => stream.state === 'closed');
    // Give a bug room to show itself: a `close()` that cancelled would fire
    // its POST here.
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(calls).toEqual([{ url: 'https://api.test/runs/r1/events', method: 'GET' }]);
    // The cursor is deliberately LEFT BEHIND: the run is still going and the
    // next page load resumes it.
    expect(recallRun()?.runId).toBe('r1');
  });

  it('gives up after the configured number of consecutive failures', async () => {
    const { onFrame } = collector();
    const fetcher = fakeFetch([{ status: 503, chunks: [] }]);
    const slept: number[] = [];

    const stream = new RunStream({
      runId: 'r1',
      url: 'https://api.test/runs/r1/events',
      onFrame,
      fetchImpl: fetcher.impl,
      sleep: async (ms) => {
        slept.push(ms);
      },
      jitter: false,
      maxFailures: 3,
    }).start();

    await until(() => stream.state === 'error', 'the stream giving up');

    expect(fetcher.calls).toHaveLength(4); // three retries after the first
    expect(slept).toEqual([500, 1_000, 2_000]);
  });

  it('treats 404 as final — there is nothing to reconnect to', async () => {
    const { onFrame } = collector();
    const fetcher = fakeFetch([{ status: 404, chunks: [] }]);

    const stream = new RunStream({
      runId: 'r1',
      url: 'https://api.test/runs/r1/events',
      onFrame,
      fetchImpl: fetcher.impl,
      sleep: async () => undefined,
      jitter: false,
    }).start();

    await until(() => stream.state === 'error');
    expect(fetcher.calls).toHaveLength(1);
  });

  it('retries once immediately when a refresh answers a 401', async () => {
    const { onFrame } = collector();
    const fetcher = fakeFetch([
      { status: 401, chunks: [] },
      { chunks: [frame(1, 'done', { source: 'live' })] },
    ]);
    const slept: number[] = [];

    const stream = new RunStream({
      runId: 'r1',
      url: 'https://api.test/runs/r1/events',
      onFrame,
      fetchImpl: fetcher.impl,
      onUnauthorized: async () => true,
      sleep: async (ms) => {
        slept.push(ms);
      },
      jitter: false,
    }).start();

    await until(() => stream.state === 'done');
    expect(fetcher.calls).toHaveLength(2);
    // A refreshed token is not a network failure: no backoff was waited out.
    expect(slept).toEqual([]);
  });

  it('sends the bearer token it is given, read fresh on every attempt', async () => {
    const { onFrame } = collector();
    const fetcher = fakeFetch([
      { chunks: [frame(1, 'log', { text: 'a' })] },
      { chunks: [frame(2, 'done', { source: 'live' })] },
    ]);
    const tokens = ['first', 'second'];

    const stream = new RunStream({
      runId: 'r1',
      url: 'https://api.test/runs/r1/events',
      onFrame,
      token: () => tokens.shift() ?? null,
      fetchImpl: fetcher.impl,
      sleep: async () => undefined,
      jitter: false,
    }).start();

    await until(() => stream.state === 'done');
    expect(fetcher.calls[0].headers.authorization).toBe('Bearer first');
    expect(fetcher.calls[1].headers.authorization).toBe('Bearer second');
  });
});
