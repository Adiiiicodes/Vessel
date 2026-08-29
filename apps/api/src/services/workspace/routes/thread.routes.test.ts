// HTTP-level tests for threads, turns and runs. (T097.)
//
// The three properties the route layer owns, as opposed to the driver:
// a turn is ACCEPTED rather than awaited, a reader can rejoin a run's stream
// from where it left off, and none of it is reachable without membership.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { createUserId } from '@vessel/shared';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const STRANGER_ID = '22222222-2222-4222-8222-222222222222';
const WORKSPACE_ID = '33333333-3333-4333-8333-333333333333';
const THREAD_ID = '44444444-4444-4444-8444-444444444444';
const RUN_ID = '55555555-5555-4555-8555-555555555555';

// ── Access ───────────────────────────────────────────────────────────────────
const hasAccessMock = vi.fn<[unknown, string, string], Promise<boolean>>();
vi.mock('../../team/membership.js', () => ({
  hasWorkspaceAccess: (db: unknown, ws: string, user: string) => hasAccessMock(db, ws, user),
}));

// ── Repositories ─────────────────────────────────────────────────────────────
const threadsApi = {
  create: vi.fn(),
  findById: vi.fn(),
  listForWorkspace: vi.fn(),
  listMessages: vi.fn(),
  insertMessage: vi.fn(),
  getAgentSessionFor: vi.fn(),
};
const runsApi = { findById: vi.fn(), latestForThread: vi.fn() };

vi.mock('../thread.repository.js', () => ({
  ThreadsRepository: vi.fn().mockImplementation(() => threadsApi),
}));
vi.mock('../run.repository.js', () => ({
  RunsRepository: vi.fn().mockImplementation(() => runsApi),
}));

// ── The driver. Never actually run — the point of 202 is that it has not. ────
const runThreadTurnMock = vi.fn(async () => ({}));
vi.mock('../../run/thread-turn.js', () => ({
  runThreadTurn: (...args: unknown[]) => runThreadTurnMock(...(args as [])),
}));

const { threadRoutes } = await import('./thread.routes.js');
const { openRunStream } = await import('../../generation/utils/run-stream.util.js');

/**
 * A Redis fake with the Stream operations the replay buffer uses.
 *
 * `createFakeRedis` next door covers strings, lists and sorted sets and has no
 * `xadd`/`xread`, which is the whole mechanism here.
 */
function streamRedis(): Redis {
  const streams = new Map<string, Array<[string, string[]]>>();
  const kv = new Map<string, string>();
  let seq = 0;
  const api = {
    async xadd(key: string, _star: string, ...fields: string[]) {
      seq += 1;
      const id = `${seq}-0`;
      const entries = streams.get(key) ?? [];
      entries.push([id, fields]);
      streams.set(key, entries);
      return id;
    },
    async expire() {
      return 1;
    },
    async exists(key: string) {
      return streams.has(key) ? 1 : 0;
    },
    async del(key: string) {
      streams.delete(key);
      return 1;
    },
    async get(key: string) {
      return kv.get(key) ?? null;
    },
    async set(key: string, value: string) {
      kv.set(key, value);
      return 'OK';
    },
    async setex(key: string, _ttl: number, value: string) {
      kv.set(key, value);
      return 'OK';
    },
    async xread(...args: unknown[]) {
      // …'STREAMS', key, lastId
      const key = String(args[args.length - 2]);
      const lastId = String(args[args.length - 1]);
      const entries = (streams.get(key) ?? []).filter(([id]) => id > lastId);
      // No new entries ⇒ the real client blocks and returns null on timeout.
      // Returning null here makes the reader loop once more and re-check its
      // abort signal, which is exactly the live behaviour.
      return entries.length > 0 ? [[key, entries]] : null;
    },
    duplicate() {
      return api as unknown as Redis;
    },
    disconnect() {},
  };
  return api as unknown as Redis;
}

function runRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: RUN_ID,
    thread_id: THREAD_ID,
    workspace_id: WORKSPACE_ID,
    status: 'running',
    termination_reason: null,
    intent: { kind: 'build' },
    cost_usd: '0.123456',
    credits_charged: 0,
    tokens: {},
    started_at: new Date('2026-08-29T09:00:00Z'),
    finished_at: null,
    error: null,
    ...over,
  };
}

async function buildApp(redis: Redis, userId = USER_ID): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate('db', { query: async () => ({ rows: [], rowCount: 0 }) } as never);
  app.decorate('redis', redis);
  app.decorate('config', { docker: { containerTtlMinutes: 30 } } as never);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.userId = createUserId(userId);
  });
  app.decorate('containerService', {
    getProjectContainerRow: async () => ({ container_id: 'ctr', status: 'running' }),
    getContainerEndpoints: async () => ({ host: '127.0.0.1', ports: { agent: 8000 } }),
  } as never);
  app.decorate('resumeService', { resume: async () => ({}) } as never);
  app.decorate('sandboxPipeline', {
    llmUsage: undefined,
    waitForEngineServices: async () => {},
    cancelRegistry: { abortLocal: () => true, register: () => {}, release: () => {} },
  } as never);
  await app.register(threadRoutes);
  await app.ready();
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  hasAccessMock.mockResolvedValue(true);
  threadsApi.findById.mockResolvedValue({ id: THREAD_ID, workspace_id: WORKSPACE_ID });
  threadsApi.listMessages.mockResolvedValue([]);
  threadsApi.listForWorkspace.mockResolvedValue([]);
  threadsApi.insertMessage.mockResolvedValue({ id: 'msg-1' });
  threadsApi.create.mockResolvedValue({ id: THREAD_ID, workspace_id: WORKSPACE_ID });
  threadsApi.getAgentSessionFor.mockResolvedValue(null);
  runsApi.findById.mockResolvedValue(runRow());
  runsApi.latestForThread.mockResolvedValue(null);
});

describe('POST /threads/:id/turns', () => {
  it('answers 202 with a run id BEFORE the turn has done anything', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'add a footer with the year' },
    });
    expect(res.statusCode).toBe(202);
    const body = res.json<{ runId: string; threadId: string; intent: string }>();
    expect(body.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.threadId).toBe(THREAD_ID);
    // Defaulted, not required.
    expect(body.intent).toBe('build');
    // The turn was STARTED, not awaited — the 202 is the whole point.
    expect(runThreadTurnMock).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('writes the user message and opens the run in the same statement', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'what does this project do?', intent: 'chat' },
    });
    const { runId } = res.json<{ runId: string }>();
    // `thread_messages.run_id` has a foreign key and the write order is
    // backwards from what that implies, so the message insert has to carry the
    // run it names. T096 found this the hard way.
    expect(threadsApi.insertMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: THREAD_ID,
        workspaceId: WORKSPACE_ID,
        role: 'user',
        runId,
        intent: { kind: 'chat', source: 'thread_turn' },
      }),
    );
    await app.close();
  });

  it('carries the intent through to the driver', async () => {
    const app = await buildApp(streamRedis());
    await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'tidy the footer', intent: 'refine' },
    });
    const call = runThreadTurnMock.mock.calls[0] as unknown as [unknown, { intent: string }];
    expect(call[1].intent).toBe('refine');
    await app.close();
  });

  it('refuses an unknown intent at the schema, not by guessing', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'x', intent: 'delete-everything' },
    });
    expect(res.statusCode).toBe(400);
    expect(runThreadTurnMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('404s for a caller who is not a member, without saying whether it exists', async () => {
    hasAccessMock.mockResolvedValue(false);
    const app = await buildApp(streamRedis(), STRANGER_ID);
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'add a footer' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found' });
    expect(runThreadTurnMock).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('threads', () => {
  it('creates one, and names it something a sidebar can render', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE_ID}/threads`,
      payload: {},
    });
    expect(res.statusCode).toBe(201);
    expect(threadsApi.create).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: WORKSPACE_ID, title: 'New thread' }),
    );
    await app.close();
  });

  it('returns a thread WITH its messages', async () => {
    threadsApi.listMessages.mockResolvedValue([{ id: 'm1', role: 'user', content: 'hi' }]);
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'GET', url: `/threads/${THREAD_ID}` });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ thread: unknown; messages: unknown[] }>();
    expect(body.thread).toBeTruthy();
    expect(body.messages).toHaveLength(1);
    await app.close();
  });

  /**
   * THE REJOIN. Without `activeRun` the run id exists only in the reply to
   * `POST /threads/:id/turns`, so the tab that started a turn is the only thing
   * in the world that can watch it — a second tab, or the same tab after a
   * reload, sees a conversation with no way to discover that it is still being
   * written to.
   */
  it('carries the thread s newest run, so a second tab can rejoin it', async () => {
    runsApi.latestForThread.mockResolvedValue(runRow({ status: 'running' }));
    const app = await buildApp(streamRedis());
    app.db.query = (async () => ({ rows: [{ seq: 42 }], rowCount: 1 })) as never;
    const res = await app.inject({ method: 'GET', url: `/threads/${THREAD_ID}` });
    const body = res.json<{ activeRun: Record<string, unknown> | null }>();
    expect(body.activeRun).toMatchObject({
      id: RUN_ID,
      status: 'running',
      startedAt: '2026-08-29T09:00:00.000Z',
      lastEventId: 42,
      // The same shape `GET /runs/:id` returns, so a client parses one run and
      // not two that drift — including the decimal STRING cost.
      costUsd: '0.123456',
    });
    await app.close();
  });

  it('reports the LAST run too, not only a live one', async () => {
    // "The last turn finished" and "I missed the start of a turn" are different
    // states, and a client has to be able to tell them apart. `status` is what
    // it switches on.
    runsApi.latestForThread.mockResolvedValue(
      runRow({ status: 'succeeded', termination_reason: 'completed' }),
    );
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'GET', url: `/threads/${THREAD_ID}` });
    const body = res.json<{ activeRun: { status: string } | null }>();
    expect(body.activeRun?.status).toBe('succeeded');
    await app.close();
  });

  it('is null for a thread nothing has ever run in', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'GET', url: `/threads/${THREAD_ID}` });
    expect(res.json<{ activeRun: unknown }>().activeRun).toBeNull();
    await app.close();
  });

  it('404s a non-member on every one of them', async () => {
    hasAccessMock.mockResolvedValue(false);
    const app = await buildApp(streamRedis(), STRANGER_ID);
    for (const url of [
      `/workspaces/${WORKSPACE_ID}/threads`,
      `/threads/${THREAD_ID}`,
      `/runs/${RUN_ID}`,
      `/runs/${RUN_ID}/events`,
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
    }
    const cancel = await app.inject({ method: 'POST', url: `/runs/${RUN_ID}/cancel` });
    expect(cancel.statusCode).toBe(404);
    await app.close();
  });
});

describe('GET /runs/:id', () => {
  it('reports status, cost, timestamps and the termination reason', async () => {
    runsApi.findById.mockResolvedValue(
      runRow({
        status: 'succeeded',
        termination_reason: 'completed',
        finished_at: new Date('2026-08-29T09:04:00Z'),
      }),
    );
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'GET', url: `/runs/${RUN_ID}` });
    expect(res.statusCode).toBe(200);
    const { run } = res.json<{ run: Record<string, unknown> }>();
    expect(run).toMatchObject({
      id: RUN_ID,
      status: 'succeeded',
      terminationReason: 'completed',
      // A decimal STRING. Parsing it into a float here is how a ledger loses
      // its last two digits.
      costUsd: '0.123456',
      startedAt: '2026-08-29T09:00:00.000Z',
      finishedAt: '2026-08-29T09:04:00.000Z',
    });
    await app.close();
  });

  it('404s a run that does not exist', async () => {
    runsApi.findById.mockResolvedValue(null);
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'GET', url: `/runs/${RUN_ID}` });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('GET /runs/:id/events', () => {
  /** Put a finished run's frames in the buffer, the way a real turn would. */
  async function seed(redis: Redis): Promise<void> {
    const { writer } = await openRunStream({
      redis,
      store: { recordFor: () => {} },
      ttlSeconds: 60,
      workspaceId: WORKSPACE_ID,
      runId: RUN_ID,
      log: { warn: () => {} } as never,
    });
    writer.write('run_start', { runId: RUN_ID });
    writer.write('thinking', { engine: 'astra', text: 'one' });
    writer.write('file_write', { engine: 'astra', path: 'app/page.tsx' });
    writer.write('run_complete', { runId: RUN_ID, ok: true });
    writer.write('done', { source: 'live' });
  }

  it('replays the whole turn to a client with no cursor', async () => {
    const redis = streamRedis();
    await seed(redis);
    const app = await buildApp(redis);
    const res = await app.inject({ method: 'GET', url: `/runs/${RUN_ID}/events` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.body).toContain('id: 1\nevent: run_start');
    expect(res.body).toContain('event: file_write');
    expect(res.body.trimEnd().endsWith('data: {"source":"live"}')).toBe(true);
    await app.close();
  });

  it('NO cursor means EVERYTHING — a client that lost its frames replays whole', async () => {
    // The panel resumes from the start when its in-memory frames are gone, so
    // "no `Last-Event-ID` header" must never be read as "from here on".
    const redis = streamRedis();
    await seed(redis);
    const app = await buildApp(redis);
    const res = await app.inject({ method: 'GET', url: `/runs/${RUN_ID}/events` });
    expect(res.body).toContain('id: 1\nevent: run_start');
    expect(res.body).toContain('id: 5\nevent: done');
    expect((res.body.match(/^event: /gm) ?? []).length).toBe(5);
    await app.close();
  });

  it('resumes from Last-Event-ID, byte-for-byte, with the same ids', async () => {
    // Live and replayed frames have to be indistinguishable, or reconnection
    // is not transparent and a client has to de-duplicate by hand.
    const redis = streamRedis();
    await seed(redis);
    const app = await buildApp(redis);
    const res = await app.inject({
      method: 'GET',
      url: `/runs/${RUN_ID}/events`,
      headers: { 'last-event-id': '2' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('event: run_start');
    expect(res.body).not.toContain('"text":"one"');
    expect(res.body).toContain('id: 3\nevent: file_write');
    expect(res.body).toContain('id: 5\nevent: done');
    await app.close();
  });

  it('treats a nonsense cursor as no cursor rather than dropping the turn', async () => {
    const redis = streamRedis();
    await seed(redis);
    const app = await buildApp(redis);
    const res = await app.inject({
      method: 'GET',
      url: `/runs/${RUN_ID}/events`,
      headers: { 'last-event-id': 'banana' },
    });
    expect(res.body).toContain('id: 1\nevent: run_start');
    await app.close();
  });

  it('falls back to the durable log when the buffer has expired', async () => {
    const redis = streamRedis(); // nothing seeded ⇒ no buffer
    const app = await buildApp(redis);
    // The store is constructed inside the plugin against `fastify.db`, so the
    // fallback is driven by what the database returns.
    app.db.query = (async () => ({
      rows: [{ record: 'id: 1\nevent: log\ndata: {"text":"from history"}\n\n' }],
      rowCount: 1,
    })) as never;
    const res = await app.inject({ method: 'GET', url: `/runs/${RUN_ID}/events` });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('from history');
    // The run never persisted its own terminal, so one is synthesised — a
    // client that never sees `done` reconnects to a stream that cannot grow.
    expect(res.body).toContain('event: done\ndata: {"source":"persisted"}');
    await app.close();
  });

  it('404s when there is neither a buffer nor a durable row', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'GET', url: `/runs/${RUN_ID}/events` });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('POST /runs/:id/cancel', () => {
  it('accepts, and signals the run in this process', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'POST', url: `/runs/${RUN_ID}/cancel` });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ runId: RUN_ID, status: 'cancelling' });
    await app.close();
  });

  it('is idempotent on a run that has already ended', async () => {
    // Pressing Stop twice, or pressing it as the turn lands, is not an error.
    runsApi.findById.mockResolvedValue(runRow({ status: 'succeeded' }));
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'POST', url: `/runs/${RUN_ID}/cancel` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'succeeded', cancelled: false });
    await app.close();
  });
});
