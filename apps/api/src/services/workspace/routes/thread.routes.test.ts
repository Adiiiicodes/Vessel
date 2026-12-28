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

// ── The agent. The four new routes talk to IT, not to the driver. ───────────
//
// There is deliberately no path from an HTTP handler back into a running turn
// (T097 built the seam that way so a closed tab could not cancel a run), so a
// reply goes to opencode directly and the driver learns the outcome from the
// event stream it is already reading. This fake is therefore the whole
// downstream surface these routes have.
const agentApi = {
  abort: vi.fn(async () => {}),
  listPermissions: vi.fn(async (): Promise<Record<string, unknown>[]> => []),
  listQuestions: vi.fn(async (): Promise<Record<string, unknown>[]> => []),
  // Parameters spelled out: a `vi.fn` declared with none types `mock.calls` as a
  // zero-length tuple, and a test that reads the message argument stops
  // compiling — which is the argument this fake exists to let us make.
  replyPermission: vi.fn(
    async (_id: string, _reply: string, _message?: string): Promise<boolean> => true,
  ),
  replyQuestion: vi.fn(async (_id: string, _answers: string[][]): Promise<boolean> => true),
  revert: vi.fn(
    async (_session: string, _message: string): Promise<{ ok: boolean; status: number }> => ({
      ok: true,
      status: 200,
    }),
  ),
  unrevert: vi.fn(
    async (_session: string): Promise<{ ok: boolean; status: number }> => ({
      ok: true,
      status: 200,
    }),
  ),
  sessionDiff: vi.fn(
    async (_session: string, _message?: string): Promise<Record<string, unknown>[]> => [],
  ),
};
vi.mock('../../controller/opencode-client.js', () => ({
  OpencodeClient: vi.fn().mockImplementation(() => agentApi),
}));

// The wallet the turn route checks before it starts anything. Funded by
// default; the one test that needs an empty one says so.
const getWalletMock = vi.fn(async () => ({ total_credits: 100 }));
vi.mock('../../billing/billing.service.js', () => ({
  BillingService: vi.fn().mockImplementation(() => ({
    getWallet: (...a: unknown[]) => getWalletMock(...(a as [])),
    deductCreditsForAction: vi.fn(async () => ({ success: false, error_code: 'NOT_ENOUGH_CREDITS' })),
  })),
}));

// ── The driver. Never actually run — the point of 202 is that it has not. ────
const runThreadTurnMock = vi.fn(async () => ({}));
vi.mock('../../run/thread-turn.js', () => ({
  runThreadTurn: (...args: unknown[]) => runThreadTurnMock(...(args as [])),
  // Not decoration: the four T098/T099 routes import this to scope their agent
  // client, and a mock that omits an export the module under test imports fails
  // the ROUTE with a 500 whose reason is only in the response body.
  THREAD_WORK_DIR: '/app',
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
    /**
     * Every record in a stream, in order.
     *
     * NOT reachable through `GET /runs/:id/events`, and that is the point rather
     * than a shortcut: `GenerationReplayBuffer.replay` tails until it sees the
     * terminal `done`, so frames APPENDED AFTER a run finished — which is every
     * frame undo and redo write — can never come back out of the reader. A test
     * that asked the reader for them would hang, which is precisely what this
     * one did before it was written this way.
     */
    __records(key: string): string[] {
      return (streams.get(key) ?? []).map(([, fields]) => {
        const i = fields.indexOf('record');
        return i >= 0 ? (fields[i + 1] ?? '') : '';
      });
    },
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
  app.decorate('config', {
    docker: { containerTtlMinutes: 30 },
    // T107 — the turn's 202 reports whether a vision pre-pass is possible, and
    // that is read off config rather than probed.
    openrouter: { apiKey: 'sk-test', visionModel: 'google/gemini-2.5-flash', visionTimeoutMs: 1_000 },
    github: { frontendUrl: 'https://app.test' },
  } as never);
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
  // T107. EVERY turn asks the thread for its pending uploads — an absent
  // `attachments` field means "adopt whatever the composer has attached" — so
  // this is not optional decoration, it is on the path of the plainest turn
  // there is. The attachment surface itself is covered next door in
  // `thread-attachments.routes.test.ts`, against the real service.
  app.decorate('attachmentService', {
    getRepository: () => ({ listPendingForThread: async () => [], findById: async () => null }),
    resolveForThread: async () => [],
    upload: async () => [],
  } as never);
  app.decorate('storageService', { downloadAssetBuffer: async () => Buffer.alloc(0) } as never);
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
  agentApi.listPermissions.mockResolvedValue([]);
  agentApi.listQuestions.mockResolvedValue([]);
  agentApi.replyPermission.mockResolvedValue(true);
  agentApi.replyQuestion.mockResolvedValue(true);
  agentApi.revert.mockResolvedValue({ ok: true, status: 200 });
  agentApi.unrevert.mockResolvedValue({ ok: true, status: 200 });
  agentApi.sessionDiff.mockResolvedValue([]);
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

  it('refuses with 402, and starts nothing, when the caller has no credits', async () => {
    getWalletMock.mockResolvedValueOnce({ total_credits: 0 });
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'add a footer with the year' },
    });
    expect(res.statusCode).toBe(402);
    expect(runThreadTurnMock).not.toHaveBeenCalled();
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

// ─── T098 / T099: answering the agent ────────────────────────────────────────
//
// The property these own is the one the driver cannot: a reply reaches the
// AGENT, from a request that proved membership, without any path back into the
// running turn. `permission_resolved` is deliberately NOT asserted here — the
// driver emits it when opencode confirms on the event stream, because that is
// the only place the outcome of a reply somebody else sent exists.

describe('POST /runs/:id/permissions/:permissionId', () => {
  beforeEach(() => {
    threadsApi.getAgentSessionFor.mockResolvedValue('ses_live');
    agentApi.listPermissions.mockResolvedValue([
      { id: 'per_1', sessionID: 'ses_live', permission: 'read', patterns: ['app/.env.local'] },
    ]);
  });

  it('forwards `once` to the agent and answers 202', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/permissions/per_1`,
      payload: { reply: 'once' },
    });
    expect(res.statusCode).toBe(202);
    expect(agentApi.replyPermission).toHaveBeenCalledWith('per_1', 'once', undefined);
    await app.close();
  });

  it('tells the model WHY a person refused, in a person\'s vocabulary', async () => {
    // The automatic responder says "this is an automated build with no operator";
    // a user's refusal is a decision about this project the model should adapt to
    // and report on. Same route, different sentence, on purpose.
    const app = await buildApp(streamRedis());
    await app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/permissions/per_1`,
      payload: { reply: 'reject' },
    });
    const [, decision, message] = agentApi.replyPermission.mock.calls[0]!;
    expect(decision).toBe('reject');
    expect(message).toMatch(/user declined/i);
    expect(message).toContain('app/.env.local');
    await app.close();
  });

  it('accepts `always`, which the automatic responder never sends', async () => {
    // A saved approval outliving the tool call is a choice a machine has no
    // basis for and a user does. The vocabularies differ for that reason alone.
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/permissions/per_1`,
      payload: { reply: 'always' },
    });
    expect(res.statusCode).toBe(202);
    await app.close();
  });

  it('refuses a reply that is not one of the three', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/permissions/per_1`,
      payload: { reply: 'maybe' },
    });
    expect(res.statusCode).toBe(400);
    expect(agentApi.replyPermission).not.toHaveBeenCalled();
    await app.close();
  });

  it('404s an id the agent is not actually parked on', async () => {
    // Membership proves the RUN is the caller's. It says nothing about whether
    // the permission id they typed belongs to it.
    agentApi.listPermissions.mockResolvedValue([]);
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/permissions/per_someone_elses`,
      payload: { reply: 'once' },
    });
    expect(res.statusCode).toBe(404);
    expect(agentApi.replyPermission).not.toHaveBeenCalled();
    await app.close();
  });

  it('404s a stranger, before it looks at anything', async () => {
    hasAccessMock.mockResolvedValue(false);
    const app = await buildApp(streamRedis(), STRANGER_ID);
    const res = await app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/permissions/per_1`,
      payload: { reply: 'once' },
    });
    expect(res.statusCode).toBe(404);
    expect(agentApi.listPermissions).not.toHaveBeenCalled();
    await app.close();
  });

  it('409s once the turn is over — there is nothing left parked', async () => {
    runsApi.findById.mockResolvedValue(
      runRow({ status: 'succeeded', finished_at: new Date(), termination_reason: 'completed' }),
    );
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/permissions/per_1`,
      payload: { reply: 'once' },
    });
    expect(res.statusCode).toBe(409);
    await app.close();
  });
});

describe('POST /runs/:id/questions/:questionId', () => {
  beforeEach(() => {
    threadsApi.getAgentSessionFor.mockResolvedValue('ses_live');
    agentApi.listQuestions.mockResolvedValue([
      {
        id: 'que_1',
        sessionID: 'ses_live',
        questions: [{ question: 'Which fields?' }, { question: 'Which layout?' }],
      },
    ]);
  });

  it('turns a single answer into the positional array opencode zips', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/questions/que_1`,
      payload: { answer: 'Name and email' },
    });
    expect(res.statusCode).toBe(202);
    // TWO entries for two questions, even though only one was answered: an entry
    // that is not there is an answer that lands against the wrong question.
    expect(agentApi.replyQuestion).toHaveBeenCalledWith('que_1', [['Name and email'], []]);
    await app.close();
  });

  it('takes the contract\'s AnswerEntry list and places it by question id', async () => {
    const app = await buildApp(streamRedis());
    await app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/questions/que_1`,
      payload: { answers: [{ questionId: '1', optionIds: ['Stacked'] }] },
    });
    expect(agentApi.replyQuestion).toHaveBeenCalledWith('que_1', [[], ['Stacked']]);
    await app.close();
  });

  it('refuses a body that answered nothing rather than resolving with nothing', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/questions/que_1`,
      payload: { answers: [] },
    });
    expect(res.statusCode).toBe(400);
    expect(agentApi.replyQuestion).not.toHaveBeenCalled();
    await app.close();
  });

  it('404s a question the agent is not parked on', async () => {
    agentApi.listQuestions.mockResolvedValue([]);
    const app = await buildApp(streamRedis());
    const res = await app.inject({
      method: 'POST',
      url: `/runs/${RUN_ID}/questions/que_ghost`,
      payload: { answer: 'yes' },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('POST /runs/:id/undo · /redo', () => {
  const finishedRun = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    runRow({
      status: 'succeeded',
      termination_reason: 'completed',
      finished_at: new Date('2026-08-29T09:02:00Z'),
      summary: { agentSessionId: 'ses_live', agentMessageId: 'msg_turn_1' },
      ...over,
    });

  beforeEach(() => {
    threadsApi.getAgentSessionFor.mockResolvedValue('ses_live');
    runsApi.findById.mockResolvedValue(finishedRun());
    agentApi.sessionDiff.mockResolvedValue([
      {
        file: 'app/layout.tsx',
        patch: '--- a/app/layout.tsx\n+++ b/app/layout.tsx\n@@ -41,1 +41,1 @@\n-Built with Vessel\n+© 2026 Fieldnote',
        additions: 1,
        deletions: 1,
        status: 'modified',
      },
    ]);
  });

  it('reverts to the message THIS run sent, not the newest one', async () => {
    // A thread's session is shared by every turn in it. Reverting the latest
    // message would undo whichever turn happened to be last, which is a
    // different run than the one the user pressed undo on.
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'POST', url: `/runs/${RUN_ID}/undo` });
    expect(res.statusCode).toBe(200);
    expect(agentApi.revert).toHaveBeenCalledWith('ses_live', 'msg_turn_1');
    const body = res.json<{ files: string[]; patches: { unifiedDiff: string }[] }>();
    expect(body.files).toEqual(['app/layout.tsx']);
    expect(body.patches[0]?.unifiedDiff).toContain('+© 2026 Fieldnote');
    await app.close();
  });

  it('/redo calls unrevert, which needs no message id at all', async () => {
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'POST', url: `/runs/${RUN_ID}/redo` });
    expect(res.statusCode).toBe(200);
    expect(agentApi.unrevert).toHaveBeenCalledWith('ses_live');
    expect(agentApi.revert).not.toHaveBeenCalled();
    await app.close();
  });

  it('409s a run that has no recorded message — it does not guess one', async () => {
    // Every run from before T099 is in this state: nothing captured the agent
    // message id, and reverting an id we invented would undo somebody else's turn.
    runsApi.findById.mockResolvedValue(finishedRun({ summary: null }));
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'POST', url: `/runs/${RUN_ID}/undo` });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toBe('run_not_revertable');
    await app.close();
  });

  it('409s while the turn is still running, before asking the agent', async () => {
    // opencode refuses to revert a busy session and is right to — rewriting files
    // underneath a running turn races that turn's own writes. Caught here so the
    // answer names the run rather than relaying an agent error code.
    runsApi.findById.mockResolvedValue(runRow({ status: 'running' }));
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'POST', url: `/runs/${RUN_ID}/undo` });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toBe('run_still_active');
    expect(agentApi.revert).not.toHaveBeenCalled();
    await app.close();
  });

  it('relays the agent\'s own busy refusal as a 409 rather than a 502', async () => {
    agentApi.revert.mockResolvedValue({ ok: false, status: 409 });
    const app = await buildApp(streamRedis());
    const res = await app.inject({ method: 'POST', url: `/runs/${RUN_ID}/undo` });
    expect(res.statusCode).toBe(409);
    expect(res.json<{ error: string }>().error).toBe('agent_session_busy');
    await app.close();
  });

  it('404s a stranger', async () => {
    hasAccessMock.mockResolvedValue(false);
    const app = await buildApp(streamRedis(), STRANGER_ID);
    const res = await app.inject({ method: 'POST', url: `/runs/${RUN_ID}/undo` });
    expect(res.statusCode).toBe(404);
    expect(agentApi.revert).not.toHaveBeenCalled();
    await app.close();
  });

  it('appends run_reverted and a patch per file to the run\'s own stream', async () => {
    // The durable record of a workspace that moved after its turn ended, and
    // what a second tab replaying the run from a cursor would find. The tab that
    // pressed undo does NOT get them — it has consumed this run's `done` and
    // stopped reconnecting — which is why the HTTP response carries the whole
    // result and why this asserts on the buffer rather than on the reader.
    const redis = streamRedis();
    const app = await buildApp(redis);
    await app.inject({ method: 'POST', url: `/runs/${RUN_ID}/undo` });
    const records = (redis as unknown as { __records(k: string): string[] }).__records(
      `md:gen:replay:${RUN_ID}`,
    );
    const events = records.map((r) => /^event: (.+)$/m.exec(r)?.[1]);
    expect(events).toEqual(['run_reverted', 'file_write', 'file_patch']);
    expect(records.join('')).toContain('app/layout.tsx');
    // The ids CONTINUE the run's own sequence rather than restarting at 1 — two
    // writers stamping `id: 1` would make one `Last-Event-ID` address two frames.
    // `latestSeqForRun` finds nothing against the stub db, so this run's space
    // starts empty and the appended frames are 1..3; what is pinned is that they
    // are consecutive and ascending from wherever it was told to start.
    const ids = records.map((r) => Number(/^id: (\d+)$/m.exec(r)?.[1]));
    expect(ids).toEqual([ids[0], ids[0]! + 1, ids[0]! + 2]);
    await app.close();
  });
});
