// HTTP-level tests for /internal/assist/* — the hub's assistant surface (T075).
//
// Two things are being defended here and they pull in opposite directions.
//
// The first is the same as T073's: a shared secret plus a header naming the user
// whose authority is being borrowed, either of which can fail open invisibly. So
// most of what follows is about what does NOT happen — no membership SELECT
// before the secret is checked, no prompt built and no model call made before
// the membership check passes.
//
// The second is new and is the point of the task: this surface SPENDS MONEY. A
// route that streams a perfect answer and forgets to write the ledger row looks
// completely healthy from the outside and is the exact defect being fixed — the
// source shipped all three of these features with no accounting of any kind. So
// the happy path asserts the ledger write, its stage, its actor and its cost,
// not just the frames on the wire.
//
// The LLM client is mocked at the module boundary. `OpenRouterError` is kept
// REAL (importOriginal), because the route's error frame depends on an
// `instanceof` check and a stubbed class would make that branch pass here while
// failing in production.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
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
import { OpenRouterError } from '../../../src/services/generation/openrouter.client.js';
import type { LlmCallRow } from '../../../src/services/usage/llm-usage.repository.js';

const SECRET = 'internal-secret-for-tests';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const STRANGER_ID = '99999999-9999-4999-8999-999999999999';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const MODEL = 'google/gemini-2.5-flash';
const REQUEST_ID = 'req-7';

const dbQuery = vi.fn();

async function buildApp(
  opts: { member?: boolean; apiKey?: string } = {},
): Promise<FastifyInstance> {
  const member = opts.member ?? true;
  const app = Fastify({ logger: false });
  dbQuery.mockImplementation(() =>
    Promise.resolve({ rows: member ? [{ one: 1 }] : [], rowCount: member ? 1 : 0 }),
  );
  app.decorate('db', { query: dbQuery } as unknown as Pool);
  app.decorate('config', {
    internal: {
      sharedSecret: SECRET,
      mtlsEnabled: false,
      mtlsCaPath: '',
      mtlsClientCertPath: '',
      mtlsClientKeyPath: '',
    },
    openrouter: {
      apiKey: opts.apiKey ?? 'sk-or-v1-test',
      model: MODEL,
      classifierModel: MODEL,
      visionModel: MODEL,
      questionsModel: MODEL,
      timeoutMs: 20_000,
    },
    github: { frontendUrl: 'https://vessel.localhost' },
  } as unknown as AppConfig);
  await app.register(assistInternalRoutes, { prefix: '/internal/assist' });
  await app.ready();
  return app;
}

interface CallOpts {
  secret?: string | null;
  actor?: string | null;
  body?: Record<string, unknown>;
}

const BASE_BODY = {
  workspaceId: WORKSPACE_ID,
  requestId: REQUEST_ID,
  file: { path: 'src/index.ts', language: 'typescript' },
  content: 'const a = 1;\nconst b = 2;\n',
  cursor: { line: 2, col: 13 },
};

function call(
  app: FastifyInstance,
  route: 'complete' | 'explain' | 'diagnose',
  opts: CallOpts = {},
): ReturnType<FastifyInstance['inject']> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const secret = opts.secret === undefined ? SECRET : opts.secret;
  if (secret !== null) headers['x-internal-token'] = secret;
  const actor = opts.actor === undefined ? USER_ID : opts.actor;
  if (actor !== null) headers[HEADER_ACTING_USER] = actor;
  const body = {
    ...BASE_BODY,
    ...(route === 'diagnose' ? { errorText: "TypeError: undefined is not a function" } : {}),
    ...(opts.body ?? {}),
  };
  return app.inject({ method: 'POST', url: `/internal/assist/${route}`, headers, payload: body });
}

/** One parsed SSE frame. Keep-alive comments are dropped, as a client drops them. */
interface Frame {
  id?: string;
  event?: string;
  data?: unknown;
}

function parseSse(payload: string): Frame[] {
  const frames: Frame[] = [];
  for (const block of payload.split('\n\n')) {
    const lines = block.split('\n').filter((l) => l.length > 0);
    if (lines.length === 0) continue;
    if (lines.every((l) => l.startsWith(':'))) continue;
    const frame: Frame = {};
    for (const line of lines) {
      if (line.startsWith('id: ')) frame.id = line.slice(4);
      else if (line.startsWith('event: ')) frame.event = line.slice(7);
      else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6));
    }
    if (frame.event) frames.push(frame);
  }
  return frames;
}

/** The default stub: two deltas, then a usage report, then a clean finish. */
function goodStream(usage: Partial<{ tokensIn: number; tokensOut: number; costUsd: number }> = {}) {
  const tokensIn = usage.tokensIn ?? 812;
  const tokensOut = usage.tokensOut ?? 97;
  const costUsd = usage.costUsd ?? 0.000123;
  return async (
    req: {
      model: string;
      caller?: string;
      onUsage?: (u: Record<string, unknown>) => void;
    },
    onChunk: (s: string) => void,
  ): Promise<Record<string, unknown>> => {
    onChunk('const ');
    onChunk('sum = a + b;');
    req.onUsage?.({
      caller: req.caller ?? 'unknown',
      model: req.model,
      tokensIn,
      tokensOut,
      costUsd,
      latencyMs: 42,
      finishReason: 'stop',
      providerGenId: 'gen-abc',
      providerName: 'Google',
      servedModel: req.model,
      provider: 'openrouter',
      costSource: 'provider',
    });
    return {
      text: 'const sum = a + b;',
      costUsd,
      tokensIn,
      tokensOut,
      finishReason: 'stop',
      requestedModel: req.model,
      servedModel: req.model,
      provider: 'openrouter',
      aborted: false,
    };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  insertCallEvents.mockResolvedValue(1);
  streamMock.mockImplementation(goodStream());
});

const ROUTES = ['complete', 'explain', 'diagnose'] as const;

// ── The guard ────────────────────────────────────────────────────────────────

describe('/internal/assist/* — the internal secret', () => {
  it.each(ROUTES)('401s %s with no token, before anything is read', async (route) => {
    const app = await buildApp();
    const res = await call(app, route, { secret: null });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'Invalid internal credentials' });
    // The membership SELECT never ran — that is what pins the guard to
    // `onRequest` rather than `preHandler`, which sits after body validation.
    expect(dbQuery).not.toHaveBeenCalled();
    expect(streamMock).not.toHaveBeenCalled();
    await app.close();
  });

  it.each(ROUTES)('401s %s with a wrong token', async (route) => {
    const app = await buildApp();
    const res = await call(app, route, { secret: 'not-the-secret' });
    expect(res.statusCode).toBe(401);
    expect(streamMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('401s on a SHORT token without throwing — timingSafeEqual rejects unequal lengths', async () => {
    // A 500 here would be a signal a prober can use.
    const app = await buildApp();
    const res = await call(app, 'explain', { secret: 'x' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('never accepts a Bearer in place of the internal token', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/internal/assist/explain',
      headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
      payload: BASE_BODY,
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe('/internal/assist/* — the acting user', () => {
  it.each(ROUTES)('400s %s when the hub names no actor', async (route) => {
    const app = await buildApp();
    const res = await call(app, route, { actor: null });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'missing_acting_user' });
    expect(streamMock).not.toHaveBeenCalled();
    await app.close();
  });

  it.each(ROUTES)('404s %s for an actor who is not a member — no model call', async (route) => {
    const app = await buildApp({ member: false });
    const res = await call(app, route, { actor: STRANGER_ID });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found' });
    expect(streamMock).not.toHaveBeenCalled();
    expect(insertCallEvents).not.toHaveBeenCalled();
    await app.close();
  });

  it('404s — never 403 — so a caller cannot probe which workspaces exist', async () => {
    const app = await buildApp({ member: false });
    expect((await call(app, 'explain')).statusCode).toBe(404);
    await app.close();
  });

  it('404s a malformed workspace id rather than letting Postgres 22P02 it into a 500', async () => {
    const app = await buildApp();
    const res = await call(app, 'explain', { body: { workspaceId: 'not-a-uuid' } });
    expect(res.statusCode).toBe(404);
    expect(dbQuery).not.toHaveBeenCalled();
    await app.close();
  });
});

// ── Configuration and input ──────────────────────────────────────────────────

describe('/internal/assist/* — provider not configured', () => {
  it.each(ROUTES)('503s %s with a typed code and NO stream', async (route) => {
    const app = await buildApp({ apiKey: '' });
    const res = await call(app, route);
    expect(res.statusCode).toBe(503);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.json()).toMatchObject({ error: { code: 'ASSIST_PROVIDER_NOT_CONFIGURED' } });
    expect(streamMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('answers 404 before 503 — a stranger does not learn the deployment is unconfigured', async () => {
    const app = await buildApp({ apiKey: '', member: false });
    expect((await call(app, 'explain')).statusCode).toBe(404);
    await app.close();
  });
});

describe('/internal/assist/* — body and model validation', () => {
  it('400s an unconfigured model rather than passing the spend decision through', async () => {
    const app = await buildApp();
    const res = await call(app, 'explain', { body: { model: 'anthropic/claude-opus-4' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'ASSIST_MODEL_NOT_ALLOWED' } });
    expect(streamMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('accepts a configured model', async () => {
    const app = await buildApp();
    const res = await call(app, 'explain', { body: { model: MODEL } });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('400s /diagnose with no errorText — there is nothing to diagnose', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/internal/assist/diagnose',
      headers: { 'x-internal-token': SECRET, [HEADER_ACTING_USER]: USER_ID },
      payload: BASE_BODY,
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('400s /complete with no cursor — a completion IS a position', async () => {
    const app = await buildApp();
    const { cursor: _cursor, ...noCursor } = BASE_BODY;
    const res = await app.inject({
      method: 'POST',
      url: '/internal/assist/complete',
      headers: { 'x-internal-token': SECRET, [HEADER_ACTING_USER]: USER_ID },
      payload: noCursor,
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

// ── The stream ───────────────────────────────────────────────────────────────

describe('/internal/assist/* — SSE framing', () => {
  it('opens as an event-stream with the proxy-safe headers', async () => {
    const app = await buildApp();
    const res = await call(app, 'explain');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['x-accel-buffering']).toBe('no');
    await app.close();
  });

  it('writes a keepalive comment at t=0 so nothing in the path sees a silent origin', async () => {
    const app = await buildApp();
    const res = await call(app, 'explain');
    expect(res.payload.startsWith(': keepalive\n\n')).toBe(true);
    await app.close();
  });

  it('emits one chunk frame per delta, then a terminal done carrying usage', async () => {
    const app = await buildApp();
    const res = await call(app, 'complete');
    const frames = parseSse(res.payload);
    expect(frames.map((f) => f.event)).toEqual(['chunk', 'chunk', 'done']);
    expect(frames[0]?.data).toEqual({ requestId: REQUEST_ID, text: 'const ' });
    expect(frames[1]?.data).toEqual({ requestId: REQUEST_ID, text: 'sum = a + b;' });
    expect(frames[2]?.data).toEqual({
      requestId: REQUEST_ID,
      usage: { promptTokens: 812, completionTokens: 97, costUsd: 0.000123 },
      model: MODEL,
    });
    await app.close();
  });

  it('stamps a monotonic id on every frame, per the stream contract', async () => {
    const app = await buildApp();
    const frames = parseSse((await call(app, 'complete')).payload);
    expect(frames.map((f) => f.id)).toEqual(['1', '2', '3']);
    await app.close();
  });

  it('ends with an error frame and NO done when the provider fails', async () => {
    streamMock.mockRejectedValueOnce(new OpenRouterError('rate_limited', 429, 'OpenRouter rate limit exceeded'));
    const app = await buildApp();
    const res = await call(app, 'explain');
    // Still a 200: the headers were flushed before the upstream was called, so
    // the failure can only be reported in-band.
    expect(res.statusCode).toBe(200);
    const frames = parseSse(res.payload);
    expect(frames.map((f) => f.event)).toEqual(['error']);
    expect(frames[0]?.data).toEqual({
      requestId: REQUEST_ID,
      code: 'rate_limited',
      message: 'OpenRouter rate limit exceeded',
    });
    await app.close();
  });

  it('does not leak an unknown error message to the client', async () => {
    streamMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2'));
    const app = await buildApp();
    const frames = parseSse((await call(app, 'explain')).payload);
    expect(frames[0]?.data).toEqual({
      requestId: REQUEST_ID,
      code: 'internal_error',
      message: 'The assistant request failed.',
    });
    expect((frames[0]?.data as { message: string }).message).not.toContain('hunter2');
    await app.close();
  });
});

// ── The ledger ───────────────────────────────────────────────────────────────

describe('/internal/assist/* — metering', () => {
  const stageFor = { complete: 'assist_complete', explain: 'assist_explain', diagnose: 'assist_diagnose' } as const;

  it.each(ROUTES)('writes one %s row with the right stage, actor and workspace', async (route) => {
    const app = await buildApp();
    await call(app, route);
    expect(insertCallEvents).toHaveBeenCalledTimes(1);
    const rows = insertCallEvents.mock.calls[0]?.[0] as LlmCallRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      generation_id: `assist:${REQUEST_ID}`,
      project_id: WORKSPACE_ID,
      user_id: USER_ID,
      stage: stageFor[route],
      model: MODEL,
      prompt_tokens: 812,
      completion_tokens: 97,
      total_tokens: 909,
      // NUMERIC(14,6) as a decimal string — a JS number goes through pg's float
      // path and these values live in the sixth decimal place.
      cost_usd: '0.000123',
      cost_source: 'provider',
      provider: 'openrouter',
      provider_name: 'Google',
      served_model: MODEL,
    });
    await app.close();
  });

  it('meters BEFORE the done frame, so "finished" and "paid for" are one moment', async () => {
    const order: string[] = [];
    insertCallEvents.mockImplementation(async () => {
      order.push('ledger');
      return 1;
    });
    const app = await buildApp();
    const res = await call(app, 'explain');
    if (parseSse(res.payload).some((f) => f.event === 'done')) order.push('done');
    expect(order).toEqual(['ledger', 'done']);
    await app.close();
  });

  it('still answers the user when the ledger write throws', async () => {
    // Losing a reporting row must not read to a user as a broken feature.
    insertCallEvents.mockRejectedValueOnce(new Error('deadlock detected'));
    const app = await buildApp();
    const frames = parseSse((await call(app, 'explain')).payload);
    expect(frames.map((f) => f.event)).toEqual(['chunk', 'chunk', 'done']);
    await app.close();
  });

  it('records zero-cost rather than a guess when the provider reports no cost', async () => {
    streamMock.mockImplementationOnce(async (req: { model: string; onUsage?: (u: unknown) => void }, onChunk: (s: string) => void) => {
      onChunk('hi');
      req.onUsage?.({
        caller: 'assist_explain',
        model: req.model,
        tokensIn: 10,
        tokensOut: 2,
        costUsd: null,
        latencyMs: 5,
        finishReason: 'stop',
        providerGenId: null,
        providerName: null,
        servedModel: null,
        provider: 'openrouter',
        costSource: 'unknown',
      });
      return {
        text: 'hi',
        costUsd: null,
        tokensIn: 10,
        tokensOut: 2,
        finishReason: 'stop',
        requestedModel: req.model,
        servedModel: null,
        provider: 'openrouter',
        aborted: false,
      };
    });
    const app = await buildApp();
    await call(app, 'explain');
    const rows = insertCallEvents.mock.calls[0]?.[0] as LlmCallRow[];
    expect(rows[0]).toMatchObject({ cost_usd: '0.000000', cost_source: 'unknown' });
    await app.close();
  });

  it('meters a call that failed AFTER the provider reported usage', async () => {
    streamMock.mockImplementationOnce(async (req: { model: string; onUsage?: (u: unknown) => void }) => {
      req.onUsage?.({
        caller: 'assist_explain',
        model: req.model,
        tokensIn: 5,
        tokensOut: 1,
        costUsd: 0.00001,
        latencyMs: 1,
        finishReason: 'stop',
        providerGenId: null,
        providerName: null,
        servedModel: null,
        provider: 'openrouter',
        costSource: 'provider',
      });
      throw new OpenRouterError('upstream_error', 502, 'boom');
    });
    const app = await buildApp();
    await call(app, 'explain');
    expect(insertCallEvents).toHaveBeenCalledTimes(1);
    await app.close();
  });
});

// ── What actually reaches the model ──────────────────────────────────────────

describe('/internal/assist/* — the outgoing prompt', () => {
  const LEAKY = 'const cfg = {};\nOPENAI_API_KEY=sk-abc123\nconst x = 1;';

  it.each(ROUTES)('scrubs secrets out of the file content on %s', async (route) => {
    const app = await buildApp();
    await call(app, route, { body: { content: LEAKY, cursor: { line: 3, col: 1 } } });
    const sent = streamMock.mock.calls[0]?.[0] as { systemPrompt: string; userPrompt: string };
    const wire = `${sent.systemPrompt}\n${sent.userPrompt}`;
    expect(wire).not.toContain('sk-abc123');
    expect(wire).toContain('OPENAI_API_KEY=[REDACTED]');
    await app.close();
  });

  it('scrubs the selection, which never passes through the window builder', async () => {
    const app = await buildApp();
    await call(app, 'explain', { body: { selection: 'const k = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz01";' } });
    const sent = streamMock.mock.calls[0]?.[0] as { userPrompt: string };
    expect(sent.userPrompt).not.toContain('ghp_AbCdEf');
    expect(sent.userPrompt).toContain('[REDACTED]');
    await app.close();
  });

  it('scrubs the errorText on /diagnose — a stack trace carries env values', async () => {
    const app = await buildApp();
    await call(app, 'diagnose', {
      body: { errorText: 'Error: auth failed for postgres://app:hunter2secret@db:5432/x' },
    });
    const sent = streamMock.mock.calls[0]?.[0] as { userPrompt: string };
    expect(sent.userPrompt).not.toContain('hunter2secret');
    expect(sent.userPrompt).toContain('postgres://app:[REDACTED]@db:5432/x');
    await app.close();
  });

  it('sends a windowed prompt with the cursor marked at the column', async () => {
    const app = await buildApp();
    await call(app, 'complete', { body: { content: 'const a = foo(bar);', cursor: { line: 1, col: 15 } } });
    const sent = streamMock.mock.calls[0]?.[0] as { userPrompt: string };
    expect(sent.userPrompt).toContain('const a = foo(<CURSOR>bar);');
    await app.close();
  });

  it('labels each flow with its own caller so the usage log can tell them apart', async () => {
    const app = await buildApp();
    for (const route of ROUTES) await call(app, route);
    expect(streamMock.mock.calls.map((c) => (c[0] as { caller: string }).caller)).toEqual([
      'assist_complete',
      'assist_explain',
      'assist_diagnose',
    ]);
    await app.close();
  });

  it('passes an abort signal so a client disconnect can stop the upstream call', async () => {
    const app = await buildApp();
    await call(app, 'explain');
    const sent = streamMock.mock.calls[0]?.[0] as { signal?: AbortSignal };
    expect(sent.signal).toBeInstanceOf(AbortSignal);
    await app.close();
  });
});
