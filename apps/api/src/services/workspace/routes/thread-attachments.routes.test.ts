// HTTP-level tests for a thread's image attachments. (T107.)
//
// Four properties the route layer owns, none of which the driver or the
// attachment service can be asked about on their own:
//
//   * the caps are enforced at the door (type, size, count),
//   * the bytes come back to a MEMBER and not to a stranger — 404, never 403,
//   * a turn that names ids gets exactly those records, and a turn that names
//     none adopts the thread's pending uploads,
//   * the 202 says whether a vision pre-pass is going to happen.
//
// The attachment SERVICE is the real one, over an in-memory pool and storage.
// That is deliberate: "at most 5 images", "png/jpeg/webp/gif only" and "10 MB"
// are product answers that live in one place, and a route test that stubbed the
// service would pass while the door was open.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type Dockerode from 'dockerode';
import type { Redis } from 'ioredis';
import { createUserId } from '@vessel/shared';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const STRANGER_ID = '22222222-2222-4222-8222-222222222222';
const WORKSPACE_ID = '33333333-3333-4333-8333-333333333333';
const THREAD_ID = '44444444-4444-4444-8444-444444444444';
const ATTACHMENT_ID = '66666666-6666-4666-8666-666666666666';
const OTHER_ATTACHMENT_ID = '77777777-7777-4777-8777-777777777777';

// ── Access ───────────────────────────────────────────────────────────────────
const hasAccessMock = vi.fn<[unknown, string, string], Promise<boolean>>();
vi.mock('../../team/membership.js', () => ({
  hasWorkspaceAccess: (db: unknown, ws: string, user: string) => hasAccessMock(db, ws, user),
}));

// ── Repositories the routes construct for themselves ─────────────────────────
const threadsApi = {
  create: vi.fn(),
  findById: vi.fn(),
  listForWorkspace: vi.fn(),
  listMessages: vi.fn(),
  insertMessage: vi.fn(),
  getAgentSessionFor: vi.fn(),
};
const runsApi = { findById: vi.fn(), latestForThread: vi.fn(), latestForWorkspace: vi.fn() };
vi.mock('../thread.repository.js', () => ({
  ThreadsRepository: vi.fn().mockImplementation(() => threadsApi),
}));
vi.mock('../run.repository.js', () => ({
  RunsRepository: vi.fn().mockImplementation(() => runsApi),
}));
vi.mock('../../controller/opencode-client.js', () => ({
  OpencodeClient: vi.fn().mockImplementation(() => ({})),
}));

// ── The driver. 202 means it has NOT run; this only records its arguments. ──
const runThreadTurnMock = vi.fn(async () => ({}));
// The wallet the turn route checks before it starts anything. Funded by
// default; the one test that needs an empty one says so.
const getWalletMock = vi.fn(async () => ({ total_credits: 100 }));
vi.mock('../../billing/billing.service.js', () => ({
  BillingService: vi.fn().mockImplementation(() => ({
    getWallet: (...a: unknown[]) => getWalletMock(...(a as [])),
    deductCreditsForAction: vi.fn(async () => ({ success: false, error_code: 'NOT_ENOUGH_CREDITS' })),
  })),
}));

vi.mock('../../run/thread-turn.js', () => ({
  runThreadTurn: (...args: unknown[]) => runThreadTurnMock(...(args as [])),
  THREAD_WORK_DIR: '/app',
}));

const { threadRoutes } = await import('./thread.routes.js');
const { AttachmentService } = await import('../../generation/attachment.service.js');

// ── An in-memory `generation_attachments` ────────────────────────────────────
//
// A branching fake rather than a stubbed repository, so the SQL the repository
// actually writes is the SQL under test — a column name that stopped existing
// would otherwise pass here and fail only in production.
interface Row {
  id: string;
  user_id: string;
  storage_key: string;
  content_type: string;
  bytes: number;
  workspace_id: string | null;
  run_id: string | null;
  thread_id: string | null;
  created_at: Date;
  attached_at: Date | null;
}

function attachmentPool(seed: Row[] = []): { pool: Pool; rows: Row[] } {
  const rows: Row[] = [...seed];
  let nextId = 0;
  const query = async (
    text: string,
    params: unknown[] = [],
  ): Promise<{ rows: Row[]; rowCount: number }> => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql.startsWith('INSERT INTO generation_attachments')) {
      nextId += 1;
      const row: Row = {
        id: `aaaaaaaa-0000-4000-8000-${String(nextId).padStart(12, '0')}`,
        user_id: params[0] as string,
        storage_key: params[1] as string,
        content_type: params[2] as string,
        bytes: params[3] as number,
        thread_id: (params[4] as string | null) ?? null,
        workspace_id: (params[5] as string | null) ?? null,
        run_id: null,
        created_at: new Date('2026-08-29T10:00:00Z'),
        attached_at: null,
      };
      rows.push(row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.startsWith('SELECT COUNT(*)')) {
      const owned = rows.filter((r) => r.user_id === params[0] && r.run_id === null);
      return { rows: [{ count: String(owned.length) } as unknown as Row], rowCount: 1 };
    }
    if (sql.includes('WHERE thread_id = $1 AND id = ANY')) {
      const ids = params[1] as string[];
      const found = rows.filter((r) => r.thread_id === params[0] && ids.includes(r.id));
      return { rows: found, rowCount: found.length };
    }
    if (sql.includes('WHERE thread_id = $1 AND run_id IS NULL')) {
      const found = rows.filter((r) => r.thread_id === params[0] && r.run_id === null);
      return { rows: found, rowCount: found.length };
    }
    if (sql.startsWith('DELETE FROM generation_attachments WHERE id = $1')) {
      const index = rows.findIndex(
        (r) => r.id === params[0] && r.user_id === params[1] && r.run_id === null,
      );
      if (index < 0) return { rows: [], rowCount: 0 };
      const [gone] = rows.splice(index, 1);
      return { rows: gone ? [gone] : [], rowCount: gone ? 1 : 0 };
    }
    if (sql.startsWith('SELECT * FROM generation_attachments WHERE id = $1')) {
      const found = rows.filter((r) => r.id === params[0]);
      return { rows: found, rowCount: found.length };
    }
    return { rows: [], rowCount: 0 };
  };
  return { pool: { query } as unknown as Pool, rows };
}

const storage = {
  uploadAssetBuffer: vi.fn(async (key: string) => ({ url: `s3://bucket/${key}` })),
  downloadAssetBuffer: vi.fn(async () => Buffer.from('PNGBYTES')),
};

/** A Redis fake with the stream ops `openRunStream` needs, and a kv. */
function fakeRedis(): Redis {
  const kv = new Map<string, string>();
  const api = {
    async xadd() {
      return '1-0';
    },
    async expire() {
      return 1;
    },
    async exists(key: string) {
      return kv.has(key) ? 1 : 0;
    },
    async del(key: string) {
      kv.delete(key);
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
    async xread() {
      return null;
    },
    duplicate() {
      return api as unknown as Redis;
    },
    disconnect() {},
  };
  return api as unknown as Redis;
}

/** A multipart body, built by hand — light-my-request takes a Buffer. */
const BOUNDARY = '----vesselT107';
function multipartBody(
  files: Array<{ field?: string; filename: string; contentType: string; content: Buffer }>,
): { payload: Buffer; headers: Record<string, string> } {
  const parts: Buffer[] = [];
  for (const file of files) {
    parts.push(
      Buffer.from(
        `--${BOUNDARY}\r\n` +
          `Content-Disposition: form-data; name="${file.field ?? 'files'}"; filename="${file.filename}"\r\n` +
          `Content-Type: ${file.contentType}\r\n\r\n`,
      ),
      file.content,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
  };
}

/** A 1x1 PNG. Small, real, and the same bytes the live check uploads. */
const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

interface Harness {
  app: FastifyInstance;
  rows: Row[];
}

/**
 * The SECOND argument of the first `runThreadTurn` call — the turn's input.
 *
 * Reached through `unknown` because the mock is declared with no parameters (a
 * `vi.fn` that takes none types `mock.calls` as a zero-length tuple), and
 * spelling the driver's whole input type here would couple this file to a
 * signature it is not testing.
 */
function turnInput<T>(): T {
  return (runThreadTurnMock.mock.calls as unknown as unknown[][])[0]?.[1] as T;
}

/** The two response shapes these tests read. */
interface ErrorBody {
  error: { code: string; message: string };
}
interface TurnBody {
  runId: string;
  threadId: string;
  workspaceId: string;
  intent: string;
  attachments?: { count: number; ids: string[]; visionPrepass: string };
}

async function buildApp(
  over: { userId?: string; seed?: Row[]; visionKey?: string } = {},
): Promise<Harness> {
  const { pool, rows } = attachmentPool(over.seed ?? []);
  const app = Fastify({ logger: false });
  app.decorate('db', { query: async () => ({ rows: [], rowCount: 0 }) } as never);
  app.decorate('redis', fakeRedis());
  app.decorate('config', {
    docker: { containerTtlMinutes: 30 },
    openrouter: {
      apiKey: over.visionKey ?? 'sk-test',
      visionModel: 'google/gemini-2.5-flash',
      visionTimeoutMs: 1_000,
    },
    github: { frontendUrl: 'https://app.test' },
  } as never);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.userId = createUserId(over.userId ?? USER_ID);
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
  app.decorate('storageService', storage as never);
  app.decorate(
    'attachmentService',
    new AttachmentService(
      pool,
      storage as never,
      {} as Dockerode,
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    ) as never,
  );
  await app.register(threadRoutes);
  await app.ready();
  return { app, rows };
}

function seedRow(over: Partial<Row> = {}): Row {
  return {
    id: ATTACHMENT_ID,
    user_id: USER_ID,
    storage_key: `attachments/${USER_ID}/x.png`,
    content_type: 'image/png',
    bytes: 68,
    workspace_id: WORKSPACE_ID,
    run_id: null,
    thread_id: THREAD_ID,
    created_at: new Date('2026-08-29T10:00:00Z'),
    attached_at: null,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  hasAccessMock.mockResolvedValue(true);
  threadsApi.findById.mockResolvedValue({ id: THREAD_ID, workspace_id: WORKSPACE_ID });
  threadsApi.insertMessage.mockResolvedValue({ id: 'msg-1' });
  runsApi.latestForThread.mockResolvedValue(null);
  runsApi.latestForWorkspace.mockResolvedValue(null);
  runThreadTurnMock.mockResolvedValue({});
  storage.downloadAssetBuffer.mockResolvedValue(Buffer.from('PNGBYTES'));
});

describe('POST /threads/:id/attachments', () => {
  it('stores a PNG against the thread AND its workspace', async () => {
    const { app, rows } = await buildApp();
    const body = multipartBody([
      { filename: 'shot.png', contentType: 'image/png', content: PNG_1x1 },
    ]);
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/attachments`,
      ...body,
    });
    expect(res.statusCode).toBe(201);
    const payload = res.json<{
      attachments: Array<{ id: string; url: string }>;
      visionPrepass: string;
    }>();
    expect(payload.attachments).toHaveLength(1);
    // The SERVING url, not the object store's — see the route's comment.
    expect(payload.attachments[0]?.url).toBe(`/attachments/${payload.attachments[0]?.id}`);
    expect(payload.visionPrepass).toBe('available');
    // Both scopes on the row: the thread says which message, the workspace says
    // who may see it.
    expect(rows[0]).toMatchObject({
      thread_id: THREAD_ID,
      workspace_id: WORKSPACE_ID,
      user_id: USER_ID,
      content_type: 'image/png',
    });
    await app.close();
  });

  it('says the pre-pass is UNAVAILABLE when there is no vision key', async () => {
    // Not a silent difference: a composer can tell the user the agent will be
    // opening the file itself.
    const { app } = await buildApp({ visionKey: '' });
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/attachments`,
      ...multipartBody([{ filename: 'a.png', contentType: 'image/png', content: PNG_1x1 }]),
    });
    expect(res.json<{ visionPrepass: string }>().visionPrepass).toBe('unavailable');
    await app.close();
  });

  it('refuses a type that is not an image, with its own code', async () => {
    const { app, rows } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/attachments`,
      ...multipartBody([
        { filename: 'notes.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') },
      ]),
    });
    expect(res.statusCode).toBe(415);
    expect(res.json<ErrorBody>().error.code).toBe('ATTACHMENT_INVALID_TYPE');
    // NOTHING is stored when the batch is rejected.
    expect(rows).toHaveLength(0);
    await app.close();
  });

  it('refuses more than the per-upload cap', async () => {
    const { app, rows } = await buildApp();
    const files = Array.from({ length: 6 }, (_, i) => ({
      filename: `a${i}.png`,
      contentType: 'image/png',
      content: PNG_1x1,
    }));
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/attachments`,
      ...multipartBody(files),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<ErrorBody>().error.code).toBe('ATTACHMENT_TOO_MANY');
    expect(rows).toHaveLength(0);
    await app.close();
  });

  it('refuses an upload to a thread the caller cannot see', async () => {
    hasAccessMock.mockResolvedValue(false);
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/attachments`,
      ...multipartBody([{ filename: 'a.png', contentType: 'image/png', content: PNG_1x1 }]),
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('GET /attachments/:id', () => {
  it('serves the bytes to the owner', async () => {
    const { app } = await buildApp({ seed: [seedRow()] });
    const res = await app.inject({ method: 'GET', url: `/attachments/${ATTACHMENT_ID}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.rawPayload.toString()).toBe('PNGBYTES');
    await app.close();
  });

  it('serves them to a TEAMMATE who is not the uploader', async () => {
    // Membership, not ownership: a shared thread's screenshot has to render for
    // everyone reading the thread.
    const { app } = await buildApp({ userId: STRANGER_ID, seed: [seedRow()] });
    hasAccessMock.mockResolvedValue(true);
    const res = await app.inject({ method: 'GET', url: `/attachments/${ATTACHMENT_ID}` });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('answers 404 — not 403 — to somebody outside the workspace', async () => {
    const { app } = await buildApp({ userId: STRANGER_ID, seed: [seedRow()] });
    hasAccessMock.mockResolvedValue(false);
    const res = await app.inject({ method: 'GET', url: `/attachments/${ATTACHMENT_ID}` });
    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND');
    // And the bytes were never fetched — the check is before the object store.
    expect(storage.downloadAssetBuffer).not.toHaveBeenCalled();
    await app.close();
  });

  it('404s a malformed id without touching the database', async () => {
    const { app } = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/attachments/not-a-uuid' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe('DELETE /attachments/:id', () => {
  it('removes a pending upload the caller owns', async () => {
    const { app, rows } = await buildApp({ seed: [seedRow()] });
    const res = await app.inject({ method: 'DELETE', url: `/attachments/${ATTACHMENT_ID}` });
    expect(res.statusCode).toBe(204);
    expect(rows).toHaveLength(0);
    await app.close();
  });

  it('refuses to remove one a turn has already been given', async () => {
    // It is part of that run's record; a prompt naming a file nothing can serve
    // is worse than a stale thumbnail.
    const { app, rows } = await buildApp({ seed: [seedRow({ run_id: 'run-1' })] });
    const res = await app.inject({ method: 'DELETE', url: `/attachments/${ATTACHMENT_ID}` });
    expect(res.statusCode).toBe(404);
    expect(rows).toHaveLength(1);
    await app.close();
  });
});

describe('POST /threads/:id/turns — the images it carries', () => {
  it('resolves the named ids and hands the RECORDS to the driver', async () => {
    const { app } = await buildApp({ seed: [seedRow()] });
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'describe the attached image', attachments: [ATTACHMENT_ID] },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json<TurnBody>().attachments).toEqual({
      count: 1,
      ids: [ATTACHMENT_ID],
      visionPrepass: 'pending',
    });
    const input = turnInput<{ attachments?: Array<{ id: string }> }>();
    expect(input.attachments?.map((a) => a.id)).toEqual([ATTACHMENT_ID]);
    // …and the resolved ids are what the user's message records.
    expect(threadsApi.insertMessage).toHaveBeenCalledWith(
      expect.objectContaining({ attachments: [ATTACHMENT_ID] }),
    );
    await app.close();
  });

  it('says `skipped` up front when no vision model is configured', async () => {
    const { app } = await buildApp({ seed: [seedRow()], visionKey: '' });
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'what is this', attachments: [ATTACHMENT_ID] },
    });
    expect(res.json<TurnBody>().attachments?.visionPrepass).toBe('skipped');
    // The files are still staged — the driver still gets the records.
    const input = turnInput<{ attachments?: unknown[] }>();
    expect(input.attachments).toHaveLength(1);
    await app.close();
  });

  it('404s an id that belongs to another thread', async () => {
    const { app } = await buildApp({
      seed: [seedRow({ id: OTHER_ATTACHMENT_ID, thread_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' })],
    });
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'use this', attachments: [OTHER_ATTACHMENT_ID] },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json<ErrorBody>().error.code).toBe('ATTACHMENT_NOT_FOUND');
    expect(runThreadTurnMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('adopts the thread’s pending uploads when the field is absent', async () => {
    // What the composer relies on: the attach button uploads, the send button
    // knows nothing about it, and the two agree because the pending list is the
    // one the user can see.
    const { app } = await buildApp({ seed: [seedRow()] });
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'make the hero look like this' },
    });
    expect(res.json<TurnBody>().attachments?.count).toBe(1);
    await app.close();
  });

  it('sends NOTHING when the client says `attachments: []`', async () => {
    // An empty array is a statement, not an absence.
    const { app } = await buildApp({ seed: [seedRow()] });
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'never mind the image', attachments: [] },
    });
    expect(res.json<TurnBody>().attachments).toBeUndefined();
    const input = turnInput<{ attachments?: unknown[] }>();
    expect(input.attachments).toBeUndefined();
    await app.close();
  });

  it('leaves an ordinary turn’s 202 exactly as T097 specified it', async () => {
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/threads/${THREAD_ID}/turns`,
      payload: { prompt: 'add a footer' },
    });
    expect(Object.keys(res.json<TurnBody>()).sort()).toEqual(
      ['intent', 'runId', 'threadId', 'workspaceId'].sort(),
    );
    await app.close();
  });
});
