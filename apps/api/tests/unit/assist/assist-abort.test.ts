// The client hung up. Did the money stop? (T075b)
//
// `assist-internal.routes.test.ts` covers this surface over `app.inject()`,
// which is the right tool for every other question about it — and is exactly
// why the defect this file exists for shipped. `inject` has NO SOCKET. It calls
// the route with a synthetic request/response pair, so "the client went away
// mid-stream" is not an event it can produce, and a disconnect handler wired to
// an emitter that never fires passes every test in that file.
//
// So the first test here starts the real server on a real ephemeral port, opens
// a real `http.request`, waits for the first SSE bytes, and destroys the socket
// — the same thing `timeout 1 curl -N` does, which is how T075 found this.
//
// WHAT WAS ACTUALLY WRONG. The route listened on `request.raw`. Since Node 16 an
// `IncomingMessage` emits 'close' when the REQUEST has been completed (its body
// finished being read), not when the connection dropped, and it does so on a
// `nextTick` about a millisecond into the handler. The nextTick queue drains
// before the promise microtask queue, so the listener — registered after
// `await resolveActor(...)` — was attached to an emitter that had already
// closed and was never called. The second test pins that Node behaviour
// directly, because it is the entire reason the fix looks like an arbitrary
// choice between two lookalike properties.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';
import type { AppConfig } from '../../../src/config/index.js';

const { streamMock, insertCallEvents } = vi.hoisted(() => ({
  streamMock: vi.fn(),
  insertCallEvents: vi.fn(),
}));

vi.mock('../../../src/services/generation/openrouter.client.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/services/generation/openrouter.client.js')>();
  return { ...actual, streamChatCompletions: streamMock };
});

vi.mock('../../../src/services/usage/llm-usage.repository.js', () => ({
  LlmUsageRepository: class {
    insertCallEvents = insertCallEvents;
  },
}));

import { assistInternalRoutes, HEADER_ACTING_USER } from '../../../src/services/assist/routes/assist-internal.routes.js';
import type { LlmCallRow } from '../../../src/services/usage/llm-usage.repository.js';

const SECRET = 'internal-secret-for-tests';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const MODEL = 'google/gemini-2.5-flash';
const REQUEST_ID = 'req-abort-1';

/**
 * How long the mocked provider keeps generating when nothing stops it. The
 * number is T075's measured reproduction: `timeout 1 curl -N` left the client
 * a second in and the call still ran 2.6 s to completion.
 */
const FULL_RUN_MS = 2_600;

const dbQuery = vi.fn();
let app: FastifyInstance | null = null;

async function buildApp(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  // A resolved promise, not a synchronous return: the `await` in front of the
  // membership check is load-bearing for the bug being fixed (it is what put
  // the old listener's registration one tick too late), so the fake must have
  // one too.
  dbQuery.mockImplementation(() => Promise.resolve({ rows: [{ one: 1 }], rowCount: 1 }));
  instance.decorate('db', { query: dbQuery } as unknown as Pool);
  instance.decorate('config', {
    internal: {
      sharedSecret: SECRET,
      mtlsEnabled: false,
      mtlsCaPath: '',
      mtlsClientCertPath: '',
      mtlsClientKeyPath: '',
    },
    openrouter: {
      apiKey: 'sk-or-v1-test',
      model: MODEL,
      classifierModel: MODEL,
      visionModel: MODEL,
      questionsModel: MODEL,
      timeoutMs: 20_000,
    },
    github: { frontendUrl: 'https://vessel.localhost' },
  } as unknown as AppConfig);
  await instance.register(assistInternalRoutes, { prefix: '/internal/assist' });
  await instance.ready();
  return instance;
}

const BODY = {
  workspaceId: WORKSPACE_ID,
  requestId: REQUEST_ID,
  file: { path: 'src/billing.ts', language: 'typescript' },
  content: 'const RATE = 0.2;\nfunction total(items) {}\n',
  cursor: { line: 2, col: 1 },
};

/** What the mocked provider was observed doing, from the test's side. */
interface StreamProbe {
  /** The signal the route handed down. Null if the route passed none at all. */
  signal: AbortSignal | null;
  /** Milliseconds from the upstream call starting to its signal firing. */
  abortedAfterMs: number | null;
  /** Deltas the route asked us to emit. */
  chunks: string[];
}

/**
 * A provider that streams one delta immediately and then talks for
 * {@link FULL_RUN_MS} unless its signal fires.
 *
 * The first delta is what lets the test client know the stream is live and hang
 * up on it, which is the only way to reproduce a mid-stream disconnect. The
 * usage it reports back mirrors the real client exactly: on an abort OpenRouter
 * never sends the final usage chunk, so every number is null and the finish
 * reason is 'client_abort'.
 */
function slowProvider(probe: StreamProbe) {
  return async (
    req: {
      model: string;
      caller?: string;
      signal?: AbortSignal;
      onUsage?: (u: Record<string, unknown>) => void;
    },
    onChunk: (delta: string) => void,
  ): Promise<Record<string, unknown>> => {
    probe.signal = req.signal ?? null;
    const startedAt = Date.now();
    const first = 'This function ';
    probe.chunks.push(first);
    onChunk(first);

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FULL_RUN_MS);
      const onAbort = (): void => {
        probe.abortedAfterMs = Date.now() - startedAt;
        clearTimeout(timer);
        resolve();
      };
      if (req.signal?.aborted) onAbort();
      else req.signal?.addEventListener('abort', onAbort, { once: true });
    });

    const aborted = probe.abortedAfterMs !== null;
    req.onUsage?.({
      caller: req.caller ?? 'unknown',
      model: req.model,
      // Null, not zero, and null all the way down: the usage frame is the LAST
      // frame of an OpenRouter stream and an aborted stream never reaches it.
      tokensIn: aborted ? null : 176,
      tokensOut: aborted ? null : 293,
      costUsd: aborted ? null : 0.0007853,
      latencyMs: Date.now() - startedAt,
      finishReason: aborted ? 'client_abort' : 'stop',
      // Captured from the stream's FIRST frame, so it survives an abort. This
      // is the key that makes the real billed cost recoverable later.
      providerGenId: 'gen-abc123',
      providerName: 'Google',
      servedModel: req.model,
      provider: 'openrouter',
      costSource: aborted ? 'unknown' : 'provider',
    });

    return {
      text: probe.chunks.join(''),
      costUsd: aborted ? null : 0.0007853,
      tokensIn: aborted ? null : 176,
      tokensOut: aborted ? null : 293,
      finishReason: aborted ? 'client_abort' : 'stop',
      requestedModel: req.model,
      servedModel: req.model,
      provider: 'openrouter',
      aborted,
    };
  };
}

/** Fire a real request at a real socket and hang up on the first body bytes. */
function hangUpOnFirstChunk(port: number, route = 'explain'): Promise<void> {
  return new Promise<void>((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: `/internal/assist/${route}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-token': SECRET,
          [HEADER_ACTING_USER]: USER_ID,
        },
      },
      (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      },
    );
    // ECONNRESET on our own destroy — expected, and not this test's subject.
    req.on('error', () => resolve());
    req.end(JSON.stringify(BODY));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  insertCallEvents.mockResolvedValue(1);
});

afterEach(async () => {
  if (app) await app.close();
  app = null;
});

// ── The defect, over a real socket ───────────────────────────────────────────

describe('/internal/assist/* — a client that hangs up mid-stream', () => {
  it('aborts the upstream call within a second instead of generating for 2.6 s', async () => {
    const probe: StreamProbe = { signal: null, abortedAfterMs: null, chunks: [] };
    streamMock.mockImplementation(slowProvider(probe));

    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;

    await hangUpOnFirstChunk(port);

    await vi.waitFor(() => expect(probe.abortedAfterMs).not.toBeNull(), {
      timeout: 2_000,
      interval: 10,
    });
    // The assertion that matters is not "it aborted" but "it aborted BEFORE the
    // provider would have finished anyway" — a signal that fires at 2 600 ms
    // costs exactly as much as no signal at all.
    expect(probe.abortedAfterMs).toBeLessThan(FULL_RUN_MS / 2);
    expect(probe.signal).toBeInstanceOf(AbortSignal);
  });

  it('still writes ONE ledger row, marked client_abort, for what did stream', async () => {
    const probe: StreamProbe = { signal: null, abortedAfterMs: null, chunks: [] };
    streamMock.mockImplementation(slowProvider(probe));

    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;

    await hangUpOnFirstChunk(port);
    await vi.waitFor(() => expect(insertCallEvents).toHaveBeenCalledTimes(1), {
      timeout: 3_000,
      interval: 10,
    });

    const rows = insertCallEvents.mock.calls[0]?.[0] as LlmCallRow[];
    expect(rows).toHaveLength(1);
    // An abandoned request is NOT an unbilled request. The row exists, it is
    // attributed to the same workspace and actor a completed one would be, and
    // it is findable as an abort.
    expect(rows[0]).toMatchObject({
      generation_id: `assist:${REQUEST_ID}`,
      project_id: WORKSPACE_ID,
      user_id: USER_ID,
      stage: 'assist_explain',
      finish_reason: 'client_abort',
      provider_gen_id: 'gen-abc123',
    });
  });
});

// ── The ledger row on abort, in isolation ────────────────────────────────────

describe('/internal/assist/* — the ledger row an aborted call writes', () => {
  /**
   * Drive the metering path without a socket, by having the provider report an
   * abort the way the real client does. Everything below is about the ROW; the
   * tests above are about the abort reaching the provider at all.
   */
  async function abortedRow(): Promise<LlmCallRow> {
    streamMock.mockImplementation(
      async (
        req: { model: string; caller?: string; onUsage?: (u: Record<string, unknown>) => void },
        onChunk: (d: string) => void,
      ) => {
        onChunk('This function ');
        req.onUsage?.({
          caller: req.caller ?? 'unknown',
          model: req.model,
          tokensIn: null,
          tokensOut: null,
          costUsd: null,
          latencyMs: 412,
          finishReason: 'client_abort',
          providerGenId: 'gen-abc123',
          providerName: 'Google',
          servedModel: req.model,
          provider: 'openrouter',
          costSource: 'unknown',
        });
        return {
          text: 'This function ',
          costUsd: null,
          tokensIn: null,
          tokensOut: null,
          finishReason: 'client_abort',
          requestedModel: req.model,
          servedModel: req.model,
          provider: 'openrouter',
          aborted: true,
        };
      },
    );
    app = await buildApp();
    await app.inject({
      method: 'POST',
      url: '/internal/assist/complete',
      headers: {
        'content-type': 'application/json',
        'x-internal-token': SECRET,
        [HEADER_ACTING_USER]: USER_ID,
      },
      payload: BODY,
    });
    expect(insertCallEvents).toHaveBeenCalledTimes(1);
    return (insertCallEvents.mock.calls[0]?.[0] as LlmCallRow[])[0] as LlmCallRow;
  }

  it("marks the abort in finish_reason — the ledger's only place for it", async () => {
    // There is no `aborted` column on llm_call_events and this task did not add
    // one. `finish_reason` already distinguishes 'stop' from 'length', so
    // 'client_abort' lands beside them and one query separates all three.
    expect((await abortedRow()).finish_reason).toBe('client_abort');
  });

  it('records zero tokens and an UNKNOWN cost rather than inventing a number', async () => {
    const row = await abortedRow();
    // OpenRouter reports usage only in a stream's final chunk, which an aborted
    // stream never receives. Zero here is "the provider told us nothing", said
    // out loud by cost_source — not a claim that the call was free, and not a
    // chars/4 guess dressed up as a measurement.
    expect(row.prompt_tokens).toBe(0);
    expect(row.completion_tokens).toBe(0);
    expect(row.total_tokens).toBe(0);
    expect(row.cost_usd).toBe('0.000000');
    expect(row.cost_source).toBe('unknown');
  });

  it("keeps the provider's generation id, so the billed figure stays recoverable", async () => {
    // `cost_source='unknown'` + a non-null `provider_gen_id` is exactly what
    // getRowsPendingCostReconciliation selects: the row is a candidate for
    // OpenRouter's own `GET /api/v1/generation` figure whenever something asks.
    const row = await abortedRow();
    expect(row.provider_gen_id).toBe('gen-abc123');
    expect(row.cost_source).not.toBe('provider');
  });

  it('attributes the abandoned spend to the same workspace and actor as a completed call', async () => {
    // The cheap wrong fix for a superseded request is to drop it on the floor.
    // That restores the exact reporting gap metering exists to close: nobody
    // can then ask what cancellation is costing.
    const row = await abortedRow();
    expect(row.project_id).toBe(WORKSPACE_ID);
    expect(row.user_id).toBe(USER_ID);
    expect(row.stage).toBe('assist_complete');
    expect(row.generation_id).toBe(`assist:${REQUEST_ID}`);
  });
});

// ── The abort that lands before the upstream answers ─────────────────────────

describe('streamChatCompletions — a client that hangs up before the first byte', () => {
  // NOT mocked: this drives the REAL client, with `fetch` stubbed underneath it.
  // The three tests above mock the client, so none of them can see this path —
  // and this path is the COMMON one on a completion endpoint, where a keystroke
  // supersedes the previous request well inside the model's time-to-first-token.
  // It used to return silently, so the most frequent kind of abandoned call was
  // the one kind that left no ledger row at all.
  it('still reports usage, so the caller can still write its row', async () => {
    const { streamChatCompletions } = await vi.importActual<
      typeof import('../../../src/services/generation/openrouter.client.js')
    >('../../../src/services/generation/openrouter.client.js');

    // A gateway that has accepted the request and not yet answered — which is
    // precisely when there is nothing to measure and something to record.
    const fetchStub = vi.fn(
      (_url: string, init: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('This operation was aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal('fetch', fetchStub);

    const usage: Array<Record<string, unknown>> = [];
    const client = new AbortController();
    setTimeout(() => client.abort(), 25);

    const result = await streamChatCompletions(
      {
        systemPrompt: 'sys',
        userPrompt: 'user',
        apiKey: 'sk-or-v1-test',
        model: MODEL,
        maxTokens: 256,
        temperature: 0.2,
        timeoutMs: 20_000,
        appUrl: 'https://vessel.localhost',
        caller: 'assist_explain',
        onUsage: (u) => usage.push(u as unknown as Record<string, unknown>),
        signal: client.signal,
      },
      () => {
        throw new Error('no delta can arrive before the response does');
      },
    );

    vi.unstubAllGlobals();

    expect(result.aborted).toBe(true);
    expect(result.text).toBe('');
    expect(usage).toHaveLength(1);
    // Every number NULL, not zero. "Nothing was measured" and "nothing was
    // spent" are different claims and only the first one is true here — the
    // prompt reached the gateway and the model was already running.
    expect(usage[0]).toMatchObject({
      finishReason: 'client_abort',
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
      costSource: 'unknown',
    });
  });
});

// ── Why the fix is `reply.raw` and not `request.raw` ─────────────────────────

describe('Node 20 disconnect semantics (the reason the original wiring never fired)', () => {
  it("emits request.raw 'close' when the BODY is read, one tick before a handler can listen", async () => {
    const seen: string[] = [];
    const probe = Fastify({ logger: false });
    let resolveDone: () => void = () => {};
    const done = new Promise<void>((r) => {
      resolveDone = r;
    });

    probe.post('/sse', async (request, reply) => {
      // Registered SYNCHRONOUSLY, before any await. This one sees the event.
      request.raw.on('close', () => seen.push('request.raw:sync'));
      // Registered after an await, which is what `await resolveActor(...)`
      // makes the real route do. This is the listener that never fired.
      await new Promise((r) => setImmediate(r));
      request.raw.on('close', () => seen.push('request.raw:after-await'));
      reply.raw.on('close', () => {
        seen.push('reply.raw');
        resolveDone();
      });

      reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
      for (let i = 0; i < 12 && !reply.raw.destroyed; i++) {
        try {
          reply.raw.write(`event: chunk\ndata: ${i}\n\n`);
        } catch {
          /* client gone */
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      if (!reply.raw.writableEnded) reply.raw.end();
    });

    await probe.listen({ port: 0, host: '127.0.0.1' });
    const { port } = probe.server.address() as AddressInfo;
    await new Promise<void>((resolve) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/sse', method: 'POST', headers: { 'content-type': 'application/json' } },
        (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', () => resolve());
      req.end(JSON.stringify({ a: 1 }));
    });
    await done;
    await probe.close();

    // The whole bug, in one assertion: the event a handler CAN still subscribe
    // to on request.raw is not the one it wants, and the one it wants has
    // already been emitted.
    expect(seen).toContain('request.raw:sync');
    expect(seen).not.toContain('request.raw:after-await');
    expect(seen).toContain('reply.raw');
  });
});
