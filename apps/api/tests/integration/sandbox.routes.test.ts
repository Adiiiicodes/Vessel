import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import websocketPlugin from '@fastify/websocket';
import cookiePlugin from '@fastify/cookie';
import WebSocket from 'ws';
import type { Redis } from 'ioredis';
import type { ContainerState, BuildProgress } from '../../src/services/sandbox/sandbox.types.js';
import { sandboxRoutes } from '../../src/services/sandbox/routes/sandbox.routes.js';
import { signPreviewToken, previewCookieName } from '../../src/utils/preview-token.util.js';

// ── Fixtures ───────────────────────────────────────────────────────────────────

const TEST_PREVIEW_SECRET = 'integration-test-secret-32bytes!!';

function makeValidToken(projectId: string, userId = 'user-abc'): string {
  return signPreviewToken(projectId, userId, Date.now() + 60_000, TEST_PREVIEW_SECRET);
}

// ── Test app factory ───────────────────────────────────────────────────────────

function makeContainerState(overrides?: Partial<ContainerState>): ContainerState {
  return {
    projectId: 'proj-abc',
    generationId: 'gen-abc',
    userId: 'user-abc',
    status: 'running',
    containerId: 'cid',
    imageId: 'runner-proj-abc:latest',
    port: 8100,
    previewUrl: 'http://localhost:8100',
    zipKey: 'user-abc/proj-abc/gen-abc.zip',
    startedAt: Date.now() - 1000,
    ...overrides,
  };
}

async function buildTestApp(overrides?: {
  getState?: ReturnType<typeof vi.fn>;
  stopContainer?: ReturnType<typeof vi.fn>;
  streamLogs?: ReturnType<typeof vi.fn>;
  getPresignedDownloadUrl?: ReturnType<typeof vi.fn>;
  redisKeys?: ReturnType<typeof vi.fn>;
  redisMget?: ReturnType<typeof vi.fn>;
  redisLrange?: ReturnType<typeof vi.fn>;
  redisGet?: ReturnType<typeof vi.fn>;
  resumeContainer?: ReturnType<typeof vi.fn>;
  resumeServiceResume?: ReturnType<typeof vi.fn>;
  touchActivity?: ReturnType<typeof vi.fn>;
  listTree?: ReturnType<typeof vi.fn>;
  readContent?: ReturnType<typeof vi.fn>;
  getProjectContainerRow?: ReturnType<typeof vi.fn>;
  authenticate?: ReturnType<typeof vi.fn>;
  serverEnv?: 'development' | 'test' | 'production';
}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  const mockGetState = overrides?.getState ?? vi.fn().mockResolvedValue(null);
  const mockStop = overrides?.stopContainer ?? vi.fn().mockResolvedValue(undefined);

  async function* emptyGenerator() {}
  const mockStreamLogs = overrides?.streamLogs ?? vi.fn().mockReturnValue(emptyGenerator());
  const mockPresigned = overrides?.getPresignedDownloadUrl ?? vi.fn().mockResolvedValue('https://signed.url');
  const mockKeys = overrides?.redisKeys ?? vi.fn().mockResolvedValue([]);
  const mockMget = overrides?.redisMget ?? vi.fn().mockResolvedValue([]);
  const mockLrange = overrides?.redisLrange ?? vi.fn().mockResolvedValue([]);
  const mockGet = overrides?.redisGet ?? vi.fn().mockResolvedValue(null);
  const mockResume = overrides?.resumeContainer ?? vi.fn().mockResolvedValue({});
  const mockTouch = overrides?.touchActivity ?? vi.fn().mockResolvedValue(undefined);
  const mockListTree = overrides?.listTree ?? vi.fn().mockResolvedValue({ root: '/app', tree: [], truncated: false });
  const mockReadContent = overrides?.readContent ?? vi.fn().mockResolvedValue({ path: 'x', kind: 'text', size: 0, content: '', truncated: false });
  const mockGetRow = overrides?.getProjectContainerRow ?? vi.fn().mockResolvedValue({ container_id: 'cid', status: 'running' });

  app.decorate('config', {
    docker: { previewTokenSecret: TEST_PREVIEW_SECRET },
    internal: { sharedSecret: 'test-secret' },
    server: { env: overrides?.serverEnv ?? 'test' },
  });

  app.decorate('redis', {
    keys: mockKeys,
    mget: mockMget,
    lrange: mockLrange,
    get: mockGet,
  } as unknown as Redis);

  app.decorate('containerService', {
    getState: mockGetState,
    stopContainer: mockStop,
    streamLogs: mockStreamLogs,
    resumeContainer: mockResume,
    touchActivity: mockTouch,
    getProjectContainerRow: mockGetRow,
  });

  // B4 — ResumeService is a separate decorator now; default resolves cleanly,
  // tests override via the resumeServiceResume option.
  const mockResumeSvc = overrides?.resumeServiceResume ?? vi.fn().mockResolvedValue({
    previewPort: 8100,
    backendPort: 9100,
    alreadyRunning: false,
  });
  app.decorate('resumeService', { resume: mockResumeSvc });

  app.decorate('storageService', {
    getPresignedDownloadUrl: mockPresigned,
  });

  app.decorate('filesService', {
    listTree: mockListTree,
    readContent: mockReadContent,
  });

  // Stub fastify.authenticate — production wires this in via the auth plugin.
  // The default rejects all requests; tests that exercise the JWT-fallback
  // path supply their own mock that sets request.userId.
  const mockAuth = overrides?.authenticate ?? vi.fn().mockImplementation(() => {
    throw new Error('Missing or invalid authorization header');
  });
  app.decorate('authenticate', mockAuth);

  await app.register(cookiePlugin);
  await app.register(websocketPlugin);
  await app.register(sandboxRoutes, { prefix: '/sandbox' });
  await app.ready();

  return app;
}

// ── GET /sandbox/containers ────────────────────────────────────────────────────

describe('GET /sandbox/containers', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  it('returns 401 without x-internal-secret', async () => {
    app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/sandbox/containers' });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Unauthorized' });
  });

  it('returns 401 with wrong secret', async () => {
    app = await buildTestApp();
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/containers',
      headers: { 'x-internal-secret': 'wrong' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns empty array when no containers exist', async () => {
    app = await buildTestApp({
      redisKeys: vi.fn().mockResolvedValue([]),
    });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/containers',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it('returns all containers from Redis', async () => {
    const state1 = makeContainerState({ projectId: 'p1' });
    const state2 = makeContainerState({ projectId: 'p2' });

    app = await buildTestApp({
      redisKeys: vi.fn().mockResolvedValue(['container:p1', 'container:p2']),
      redisMget: vi.fn().mockResolvedValue([JSON.stringify(state1), JSON.stringify(state2)]),
    });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/containers',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as ContainerState[];
    expect(body).toHaveLength(2);
    expect(body.map((s) => s.projectId).sort()).toEqual(['p1', 'p2']);
  });

  it('filters out null values from mget response', async () => {
    const state = makeContainerState({ projectId: 'p1' });
    app = await buildTestApp({
      redisKeys: vi.fn().mockResolvedValue(['container:p1', 'container:ghost']),
      redisMget: vi.fn().mockResolvedValue([JSON.stringify(state), null]),
    });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/containers',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    expect(res.statusCode).toBe(200);
    expect((JSON.parse(res.body) as ContainerState[]).length).toBe(1);
  });

  it('drops a corrupt Redis value instead of 500-ing the whole list', async () => {
    const good1 = makeContainerState({ projectId: 'p1' });
    const good2 = makeContainerState({ projectId: 'p2' });
    app = await buildTestApp({
      redisKeys: vi.fn().mockResolvedValue([
        'container:p1',
        'container:bad',
        'container:p2',
      ]),
      // The middle value is corrupt/legacy and not valid JSON.
      redisMget: vi
        .fn()
        .mockResolvedValue([JSON.stringify(good1), '{not json', JSON.stringify(good2)]),
    });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/containers',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    // Still 200 — the corrupt element is skipped, the good ones are returned.
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as ContainerState[];
    expect(body.map((s) => s.projectId).sort()).toEqual(['p1', 'p2']);
  });
});

// ── GET /sandbox/containers/:projectId ────────────────────────────────────────

describe('GET /sandbox/containers/:projectId', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  it('returns 401 without x-internal-secret', async () => {
    app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/sandbox/containers/proj-1' });
    expect(res.statusCode).toBe(401);
  });

  it('returns 404 when container not found', async () => {
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(null) });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/containers/proj-1',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toMatchObject({ error: expect.stringContaining('proj-1') });
  });

  it('returns 200 with container state', async () => {
    const state = makeContainerState({ projectId: 'proj-1' });
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(state) });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/containers/proj-1',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ projectId: 'proj-1', status: 'running' });
  });
});

// ── DELETE /sandbox/containers/:projectId ─────────────────────────────────────

describe('DELETE /sandbox/containers/:projectId', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  it('returns 401 without x-internal-secret', async () => {
    app = await buildTestApp();
    const res = await app.inject({ method: 'DELETE', url: '/sandbox/containers/proj-1' });
    expect(res.statusCode).toBe(401);
  });

  it('returns 404 when container not found', async () => {
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(null) });
    const res = await app.inject({
      method: 'DELETE',
      url: '/sandbox/containers/proj-1',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns 204 and stops container when found', async () => {
    const state = makeContainerState();
    const mockStop = vi.fn().mockResolvedValue(undefined);
    app = await buildTestApp({
      getState: vi.fn().mockResolvedValue(state),
      stopContainer: mockStop,
    });
    const res = await app.inject({
      method: 'DELETE',
      url: '/sandbox/containers/proj-abc',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    expect(res.statusCode).toBe(204);
    expect(mockStop).toHaveBeenCalledWith('proj-abc');
  });
});

// ── GET /sandbox/containers/:projectId/logs ───────────────────────────────────

describe('GET /sandbox/containers/:projectId/logs', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  it('returns 401 without x-internal-secret', async () => {
    app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/sandbox/containers/proj-1/logs' });
    expect(res.statusCode).toBe(401);
  });

  it('returns 200 with empty lines array when no logs', async () => {
    app = await buildTestApp({ redisLrange: vi.fn().mockResolvedValue([]) });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/containers/proj-1/logs',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { projectId: string; lines: unknown[] };
    expect(body.projectId).toBe('proj-1');
    expect(body.lines).toEqual([]);
  });

  it('returns parsed log lines', async () => {
    const line1 = JSON.stringify({ type: 'build', message: 'Step 1/3', timestamp: 1000 });
    const line2 = JSON.stringify({ type: 'log', message: 'Server up', timestamp: 2000 });
    app = await buildTestApp({ redisLrange: vi.fn().mockResolvedValue([line1, line2]) });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/containers/proj-1/logs',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { lines: { type: string; message: string }[] };
    expect(body.lines).toHaveLength(2);
    expect(body.lines[0]).toMatchObject({ type: 'build', message: 'Step 1/3' });
    expect(body.lines[1]).toMatchObject({ type: 'log', message: 'Server up' });
  });

  it('queries the correct Redis key', async () => {
    const mockLrange = vi.fn().mockResolvedValue([]);
    app = await buildTestApp({ redisLrange: mockLrange });
    await app.inject({
      method: 'GET',
      url: '/sandbox/containers/my-project/logs',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    expect(mockLrange).toHaveBeenCalledWith('log:my-project', 0, -1);
  });

  it('skips a corrupt log line instead of 500-ing the logs endpoint', async () => {
    const good1 = JSON.stringify({ type: 'build', message: 'Step 1/3', timestamp: 1000 });
    const good2 = JSON.stringify({ type: 'log', message: 'Server up', timestamp: 2000 });
    app = await buildTestApp({
      // The middle entry is corrupt/legacy and not valid JSON.
      redisLrange: vi.fn().mockResolvedValue([good1, 'NOT_JSON', good2]),
    });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/containers/proj-1/logs',
      headers: { 'x-internal-secret': 'test-secret' },
    });
    // Still 200 — the bad line is dropped, the good ones survive.
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { lines: { message: string }[] };
    expect(body.lines.map((l) => l.message)).toEqual(['Step 1/3', 'Server up']);
  });
});

// ── GET /sandbox/preview/:projectId ──────────────────────────────────────────
// AUDIT-004 fix: route requires a signed preview token bound to :projectId,
// accepted via the previewCookieName(projectId) cookie or `preview_token`
// query param. Mirrors the auth gate on /sandbox/proxy/:projectId/*.

describe('GET /sandbox/preview/:projectId — auth gate (AUDIT-004)', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  // ── Missing token → 401 ───────────────────────────────────────────────────

  it('returns 401 when no preview_token query param or cookie is present', async () => {
    const state = makeContainerState();
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(state) });
    const res = await app.inject({ method: 'GET', url: '/sandbox/preview/proj-abc' });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Missing preview token' });
  });

  it('does NOT leak container state when token is missing (auth check happens before getState)', async () => {
    const mockGetState = vi.fn().mockResolvedValue(makeContainerState());
    app = await buildTestApp({ getState: mockGetState });
    const res = await app.inject({ method: 'GET', url: '/sandbox/preview/proj-abc' });
    expect(res.statusCode).toBe(401);
    // body must not contain previewUrl / port / zipKey / downloadUrl
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body).not.toHaveProperty('previewUrl');
    expect(body).not.toHaveProperty('port');
    expect(body).not.toHaveProperty('zipKey');
    expect(body).not.toHaveProperty('downloadUrl');
  });

  it('does NOT call storageService.getPresignedDownloadUrl when token is missing', async () => {
    const state = makeContainerState({ zipKey: 'user/proj/gen.zip' });
    const mockPresigned = vi.fn().mockResolvedValue('https://leaked.url');
    app = await buildTestApp({
      getState: vi.fn().mockResolvedValue(state),
      getPresignedDownloadUrl: mockPresigned,
    });
    const res = await app.inject({ method: 'GET', url: '/sandbox/preview/proj-abc' });
    expect(res.statusCode).toBe(401);
    expect(mockPresigned).not.toHaveBeenCalled();
  });

  // ── Invalid / tampered token → 403 ───────────────────────────────────────

  it('returns 403 for a completely invalid token string', async () => {
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(makeContainerState()) });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/preview/proj-abc?preview_token=garbage',
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Invalid or expired preview token' });
  });

  it('returns 403 for a token signed with a different secret', async () => {
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(makeContainerState()) });
    const wrongToken = signPreviewToken('proj-abc', 'user-1', Date.now() + 60_000, 'wrong-secret');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/preview/proj-abc?preview_token=${wrongToken}`,
    });
    expect(res.statusCode).toBe(403);
  });

  it('returns 403 for a token issued for a different project (cross-project IDOR defense)', async () => {
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(makeContainerState()) });
    const tokenForOtherProject = makeValidToken('proj-OTHER');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/preview/proj-abc?preview_token=${tokenForOtherProject}`,
    });
    expect(res.statusCode).toBe(403);
  });

  it('returns 403 for an expired token', async () => {
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(makeContainerState()) });
    const expiredToken = signPreviewToken('proj-abc', 'user-1', Date.now() - 1, TEST_PREVIEW_SECRET);
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/preview/proj-abc?preview_token=${expiredToken}`,
    });
    expect(res.statusCode).toBe(403);
  });

  it('returns 403 for a token with tampered signature', async () => {
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(makeContainerState()) });
    const token = makeValidToken('proj-abc');
    const dotIdx = token.lastIndexOf('.');
    const tamperedToken = token.slice(0, dotIdx + 1) + 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/preview/proj-abc?preview_token=${tamperedToken}`,
    });
    expect(res.statusCode).toBe(403);
  });

  it('returns 403 for a token with tampered payload (extended expiry)', async () => {
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(makeContainerState()) });
    const token = makeValidToken('proj-abc');
    const dotIdx = token.lastIndexOf('.');
    const sig = token.slice(dotIdx + 1);
    const forgedPayload = Buffer.from(`proj-abc.user-abc.${Date.now() + 999_999_999}`).toString('base64url');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/preview/proj-abc?preview_token=${forgedPayload}.${sig}`,
    });
    expect(res.statusCode).toBe(403);
  });

  it('does NOT call storageService.getPresignedDownloadUrl when token is invalid', async () => {
    const state = makeContainerState({ zipKey: 'user/proj/gen.zip' });
    const mockPresigned = vi.fn().mockResolvedValue('https://leaked.url');
    app = await buildTestApp({
      getState: vi.fn().mockResolvedValue(state),
      getPresignedDownloadUrl: mockPresigned,
    });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/preview/proj-abc?preview_token=garbage',
    });
    expect(res.statusCode).toBe(403);
    expect(mockPresigned).not.toHaveBeenCalled();
  });
});

describe('GET /sandbox/preview/:projectId — happy path with valid token', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  it('returns 404 when container not found (after token passes)', async () => {
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(null) });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/preview/proj-abc?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns preview info with downloadUrl when zipKey exists', async () => {
    const state = makeContainerState({ zipKey: 'user/proj/gen.zip', status: 'running' });
    const mockPresigned = vi.fn().mockResolvedValue('https://presigned.url/file.zip');
    app = await buildTestApp({
      getState: vi.fn().mockResolvedValue(state),
      getPresignedDownloadUrl: mockPresigned,
    });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/preview/proj-abc?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as {
      projectId: string;
      previewUrl: string;
      port: number;
      status: string;
      zipKey: string;
      downloadUrl: string;
    };
    expect(body.projectId).toBe('proj-abc');
    expect(body.previewUrl).toBe('http://localhost:8100');
    expect(body.port).toBe(8100);
    expect(body.status).toBe('running');
    expect(body.zipKey).toBe('user/proj/gen.zip');
    expect(body.downloadUrl).toBe('https://presigned.url/file.zip');
  });

  it('returns preview without downloadUrl when zipKey is absent', async () => {
    const state = makeContainerState({ zipKey: undefined });
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(state) });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/preview/proj-abc?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { downloadUrl?: string };
    expect(body.downloadUrl).toBeUndefined();
  });

  it('returns preview without downloadUrl when presigned URL generation fails', async () => {
    const state = makeContainerState({ zipKey: 'some/key.zip' });
    app = await buildTestApp({
      getState: vi.fn().mockResolvedValue(state),
      getPresignedDownloadUrl: vi.fn().mockRejectedValue(new Error('S3 error')),
    });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/preview/proj-abc?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(200); // still 200 — downloadUrl is best-effort
    const body = JSON.parse(res.body) as { downloadUrl?: string };
    expect(body.downloadUrl).toBeUndefined();
  });
});

// ── ALL /sandbox/proxy/:projectId/* ──────────────────────────────────────────

describe('ALL /sandbox/proxy/:projectId/* — token auth', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  // ── Missing token → 401 ───────────────────────────────────────────────────

  it('returns 401 when no preview_token query param is present', async () => {
    app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/sandbox/proxy/proj-1/' });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Missing preview token' });
  });

  it('returns 401 for GET, POST, PUT, DELETE — all methods enforce auth', async () => {
    app = await buildTestApp();
    for (const method of ['GET', 'POST', 'PUT', 'DELETE'] as const) {
      const res = await app.inject({ method, url: '/sandbox/proxy/proj-1/' });
      expect(res.statusCode).toBe(401);
    }
  });

  // ── Invalid / tampered token → 403 ───────────────────────────────────────

  it('returns 403 for a completely invalid token string', async () => {
    app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/sandbox/proxy/proj-1/?preview_token=garbage' });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Invalid or expired preview token' });
  });

  it('returns 403 for a token signed with a different secret', async () => {
    app = await buildTestApp();
    const wrongToken = signPreviewToken('proj-1', 'user-1', Date.now() + 60_000, 'wrong-secret');
    const res = await app.inject({ method: 'GET', url: `/sandbox/proxy/proj-1/?preview_token=${wrongToken}` });
    expect(res.statusCode).toBe(403);
  });

  it('returns 403 for a token issued for a different project', async () => {
    app = await buildTestApp();
    const tokenForOtherProject = makeValidToken('proj-OTHER');
    const res = await app.inject({ method: 'GET', url: `/sandbox/proxy/proj-1/?preview_token=${tokenForOtherProject}` });
    expect(res.statusCode).toBe(403);
  });

  it('returns 403 for an expired token', async () => {
    app = await buildTestApp();
    const expiredToken = signPreviewToken('proj-1', 'user-1', Date.now() - 1, TEST_PREVIEW_SECRET);
    const res = await app.inject({ method: 'GET', url: `/sandbox/proxy/proj-1/?preview_token=${expiredToken}` });
    expect(res.statusCode).toBe(403);
  });

  it('returns 403 for a token with tampered signature', async () => {
    app = await buildTestApp();
    const token = makeValidToken('proj-1');
    const dotIdx = token.lastIndexOf('.');
    const tamperedToken = token.slice(0, dotIdx + 1) + 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const res = await app.inject({ method: 'GET', url: `/sandbox/proxy/proj-1/?preview_token=${tamperedToken}` });
    expect(res.statusCode).toBe(403);
  });

  it('returns 403 for a token with tampered payload (extended expiry)', async () => {
    app = await buildTestApp();
    const token = makeValidToken('proj-1');
    const dotIdx = token.lastIndexOf('.');
    const sig = token.slice(dotIdx + 1);
    const forgedPayload = Buffer.from(`proj-1.user-abc.${Date.now() + 999_999_999}`).toString('base64url');
    const res = await app.inject({ method: 'GET', url: `/sandbox/proxy/proj-1/?preview_token=${forgedPayload}.${sig}` });
    expect(res.statusCode).toBe(403);
  });

  // ── Valid token → passes auth gate ───────────────────────────────────────

  it('returns 503 (not 401/403) when token is valid but container is not running', async () => {
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(null) });
    const token = makeValidToken('proj-1');
    const res = await app.inject({ method: 'GET', url: `/sandbox/proxy/proj-1/?preview_token=${token}` });
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Preview not ready' });
  });

  it('returns 503 when token is valid but container status is not running', async () => {
    const state = makeContainerState({ projectId: 'proj-1', status: 'building', port: undefined });
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(state) });
    const token = makeValidToken('proj-1');
    const res = await app.inject({ method: 'GET', url: `/sandbox/proxy/proj-1/?preview_token=${token}` });
    expect(res.statusCode).toBe(503);
  });

  it('returns 503 when token is valid but container has no port', async () => {
    const state = makeContainerState({ projectId: 'proj-1', port: undefined });
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(state) });
    const token = makeValidToken('proj-1');
    const res = await app.inject({ method: 'GET', url: `/sandbox/proxy/proj-1/?preview_token=${token}` });
    expect(res.statusCode).toBe(503);
  });

  it('does not require x-internal-secret — auth is via preview_token only', async () => {
    // Valid token with no internal-secret header → auth passes, container not running → 503
    app = await buildTestApp({ getState: vi.fn().mockResolvedValue(null) });
    const token = makeValidToken('proj-1');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/proxy/proj-1/?preview_token=${token}`,
      // explicitly omit x-internal-secret
    });
    expect(res.statusCode).toBe(503); // auth passed, container missing
  });

  // ── 503 body carries readiness diagnostics from Redis ──────────────────────
  // The dev-server publisher (ContainerService.resumeContainer) writes the
  // strategy outcome to `sandbox:ready:<projectId>`. The proxy 503 echoes it so
  // the client sees the actual failure reason instead of a bare error string.

  it('503 body includes state="failed" + reason + devLogTail when publisher reported failure', async () => {
    app = await buildTestApp({
      getState: vi.fn().mockResolvedValue(null), // container not running
      redisGet: vi.fn().mockImplementation((key: string) => {
        if (key === 'sandbox:ready:proj-1') {
          return Promise.resolve(JSON.stringify({
            state: 'failed',
            strategyLabel: 'npm-dev',
            previewPort: 34567,
            reason: 'waitForHealthy timed out after 120000ms',
            devLogTail: 'npm error Missing script: "dev"',
          }));
        }
        return Promise.resolve(null);
      }),
    });
    const token = makeValidToken('proj-1');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/proxy/proj-1/?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual({
      error: 'Preview not ready',
      state: 'failed',
      reason: 'waitForHealthy timed out after 120000ms',
      devLogTail: 'npm error Missing script: "dev"',
      strategy: 'npm-dev',
    });
  });

  it('503 body shows state="none" when no strategy matched', async () => {
    app = await buildTestApp({
      getState: vi.fn().mockResolvedValue(null),
      redisGet: vi.fn().mockResolvedValue(JSON.stringify({
        state: 'none',
        strategyLabel: 'none',
        previewPort: 34567,
      })),
    });
    const token = makeValidToken('proj-1');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/proxy/proj-1/?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({
      error: 'Preview not ready',
      state: 'none',
      reason: null,
      devLogTail: null,
      strategy: 'none',
    });
  });

  it('503 body shows state="unknown" when no readiness key exists', async () => {
    app = await buildTestApp({
      getState: vi.fn().mockResolvedValue(null),
      redisGet: vi.fn().mockResolvedValue(null),
    });
    const token = makeValidToken('proj-1');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/proxy/proj-1/?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({
      error: 'Preview not ready',
      state: 'unknown',
      reason: null,
      devLogTail: null,
      strategy: null,
    });
  });

  it('503 body falls back to state="unknown" on malformed JSON in Redis (never throws)', async () => {
    app = await buildTestApp({
      getState: vi.fn().mockResolvedValue(null),
      redisGet: vi.fn().mockResolvedValue('{not valid json'),
    });
    const token = makeValidToken('proj-1');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/proxy/proj-1/?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({
      error: 'Preview not ready',
      state: 'unknown',
    });
  });
});

// ── WS /sandbox/ws/logs/:projectId — auth gate (AUDIT-005) ───────────────────
// AUDIT-005 fix: WS handler requires a signed preview-token bound to :projectId,
// accepted via the previewCookieName(projectId) cookie or `preview_token` query
// param. On auth failure, the socket is closed with code 1008 (policy violation)
// BEFORE any redis read or live-stream open occurs.

interface WsCloseEvent {
  code: number;
  reason: string;
}

async function listenOnRandomPort(app: FastifyInstance): Promise<{ port: number; url: (path: string) => string }> {
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  // address looks like "http://127.0.0.1:<port>"
  const port = Number(new URL(address).port);
  return {
    port,
    url: (path: string) => `ws://127.0.0.1:${port}${path}`,
  };
}

async function openWsAndCollect(
  url: string,
  opts?: { closeAfterMs?: number },
): Promise<{ close: WsCloseEvent; messages: string[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: string[] = [];
    let closeEvt: WsCloseEvent | undefined;

    const safety = setTimeout(() => {
      reject(new Error(`ws test timeout: ${url}`));
      try { ws.close(); } catch { /* noop */ }
    }, 5000);

    ws.on('message', (data: WebSocket.RawData) => {
      messages.push(data.toString());
    });
    ws.on('close', (code, reason) => {
      closeEvt = { code, reason: reason.toString() };
      clearTimeout(safety);
      resolve({ close: closeEvt, messages });
    });
    ws.on('error', () => { /* swallow — close will fire next */ });

    if (opts?.closeAfterMs) {
      setTimeout(() => { try { ws.close(); } catch { /* noop */ } }, opts.closeAfterMs);
    }
  });
}

describe('WS /sandbox/ws/logs/:projectId — auth gate (AUDIT-005)', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  // ── Missing token → close 1008 ────────────────────────────────────────────

  it('closes socket with code 1008 when no preview_token query param is present', async () => {
    app = await buildTestApp();
    const { url } = await listenOnRandomPort(app);
    const result = await openWsAndCollect(url('/sandbox/ws/logs/proj-abc'));
    expect(result.close.code).toBe(1008);
  });

  it('does NOT call redis.lrange when token is missing (no log leak)', async () => {
    const mockLrange = vi.fn().mockResolvedValue([JSON.stringify({ type: 'log', message: 'leak', timestamp: 1 })]);
    app = await buildTestApp({ redisLrange: mockLrange });
    const { url } = await listenOnRandomPort(app);
    const result = await openWsAndCollect(url('/sandbox/ws/logs/proj-abc'));
    expect(result.close.code).toBe(1008);
    expect(mockLrange).not.toHaveBeenCalled();
    expect(result.messages).toEqual([]);
  });

  it('does NOT call containerService.streamLogs when token is missing', async () => {
    async function* yielding(): AsyncGenerator<BuildProgress> {
      yield { type: 'log', message: 'leak', timestamp: 1 } as unknown as BuildProgress;
    }
    const mockStream = vi.fn().mockReturnValue(yielding());
    app = await buildTestApp({ streamLogs: mockStream });
    const { url } = await listenOnRandomPort(app);
    const result = await openWsAndCollect(url('/sandbox/ws/logs/proj-abc'));
    expect(result.close.code).toBe(1008);
    expect(mockStream).not.toHaveBeenCalled();
  });

  // ── Invalid / tampered token → close 1008 ────────────────────────────────

  it('closes socket with code 1008 for a completely invalid token string', async () => {
    app = await buildTestApp();
    const { url } = await listenOnRandomPort(app);
    const result = await openWsAndCollect(url('/sandbox/ws/logs/proj-abc?preview_token=garbage'));
    expect(result.close.code).toBe(1008);
  });

  it('closes socket with code 1008 for a token signed with a different secret', async () => {
    app = await buildTestApp();
    const { url } = await listenOnRandomPort(app);
    const wrongToken = signPreviewToken('proj-abc', 'user-1', Date.now() + 60_000, 'wrong-secret');
    const result = await openWsAndCollect(url(`/sandbox/ws/logs/proj-abc?preview_token=${wrongToken}`));
    expect(result.close.code).toBe(1008);
  });

  it('closes socket with code 1008 for a token issued for a different project (cross-project IDOR defense)', async () => {
    app = await buildTestApp();
    const { url } = await listenOnRandomPort(app);
    const tokenForOtherProject = makeValidToken('proj-OTHER');
    const result = await openWsAndCollect(url(`/sandbox/ws/logs/proj-abc?preview_token=${tokenForOtherProject}`));
    expect(result.close.code).toBe(1008);
  });

  it('closes socket with code 1008 for an expired token', async () => {
    app = await buildTestApp();
    const { url } = await listenOnRandomPort(app);
    const expiredToken = signPreviewToken('proj-abc', 'user-1', Date.now() - 1, TEST_PREVIEW_SECRET);
    const result = await openWsAndCollect(url(`/sandbox/ws/logs/proj-abc?preview_token=${expiredToken}`));
    expect(result.close.code).toBe(1008);
  });

  it('closes socket with code 1008 for a token with tampered signature', async () => {
    app = await buildTestApp();
    const { url } = await listenOnRandomPort(app);
    const token = makeValidToken('proj-abc');
    const dotIdx = token.lastIndexOf('.');
    const tamperedToken = token.slice(0, dotIdx + 1) + 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const result = await openWsAndCollect(url(`/sandbox/ws/logs/proj-abc?preview_token=${tamperedToken}`));
    expect(result.close.code).toBe(1008);
  });

  it('closes socket with code 1008 for a token with tampered payload (extended expiry)', async () => {
    app = await buildTestApp();
    const { url } = await listenOnRandomPort(app);
    const token = makeValidToken('proj-abc');
    const dotIdx = token.lastIndexOf('.');
    const sig = token.slice(dotIdx + 1);
    const forgedPayload = Buffer.from(`proj-abc.user-abc.${Date.now() + 999_999_999}`).toString('base64url');
    const result = await openWsAndCollect(
      url(`/sandbox/ws/logs/proj-abc?preview_token=${forgedPayload}.${sig}`),
    );
    expect(result.close.code).toBe(1008);
  });

  it('does NOT call redis.lrange or streamLogs when token is invalid', async () => {
    const mockLrange = vi.fn().mockResolvedValue([JSON.stringify({ type: 'log', message: 'leak', timestamp: 1 })]);
    async function* yielding(): AsyncGenerator<BuildProgress> {
      yield { type: 'log', message: 'leak', timestamp: 1 } as unknown as BuildProgress;
    }
    const mockStream = vi.fn().mockReturnValue(yielding());
    app = await buildTestApp({ redisLrange: mockLrange, streamLogs: mockStream });
    const { url } = await listenOnRandomPort(app);
    const result = await openWsAndCollect(url('/sandbox/ws/logs/proj-abc?preview_token=garbage'));
    expect(result.close.code).toBe(1008);
    expect(mockLrange).not.toHaveBeenCalled();
    expect(mockStream).not.toHaveBeenCalled();
    expect(result.messages).toEqual([]);
  });
});

describe('WS /sandbox/ws/logs/:projectId — happy path with valid token', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  it('drains buffered logs from Redis when token is valid', async () => {
    const buffered = [
      JSON.stringify({ type: 'build', message: 'Step 1/3', timestamp: 1000 }),
      JSON.stringify({ type: 'log', message: 'Server up', timestamp: 2000 }),
    ];
    const mockLrange = vi.fn().mockResolvedValue(buffered);
    async function* emptyStream(): AsyncGenerator<BuildProgress> { /* no live frames */ }
    app = await buildTestApp({
      redisLrange: mockLrange,
      streamLogs: vi.fn().mockReturnValue(emptyStream()),
    });
    const { url } = await listenOnRandomPort(app);
    const token = makeValidToken('proj-abc');
    const result = await openWsAndCollect(url(`/sandbox/ws/logs/proj-abc?preview_token=${token}`));
    expect(mockLrange).toHaveBeenCalledWith('log:proj-abc', 0, -1);
    // The buffered history is delivered FIRST, in order — that is what this test
    // is about.
    //
    // It is a prefix assertion rather than a deep-equal because the live tailer
    // now also reports why it has nothing to follow. This fixture has no real
    // container, so it appends an `error: Container not found` frame. That frame
    // is wanted, not tolerated: a logs pane that sits silently empty is the exact
    // complaint the dev-log tailer was written to fix, and "there is no container
    // running" is the honest answer in that case.
    expect(result.messages.slice(0, buffered.length)).toEqual(buffered);
  });

  it('queries the correct Redis key derived from path :projectId (not from token)', async () => {
    const mockLrange = vi.fn().mockResolvedValue([]);
    async function* emptyStream(): AsyncGenerator<BuildProgress> {}
    app = await buildTestApp({
      redisLrange: mockLrange,
      streamLogs: vi.fn().mockReturnValue(emptyStream()),
    });
    const { url } = await listenOnRandomPort(app);
    const token = makeValidToken('my-project');
    await openWsAndCollect(url(`/sandbox/ws/logs/my-project?preview_token=${token}`));
    expect(mockLrange).toHaveBeenCalledWith('log:my-project', 0, -1);
  });
});

describe('GET /sandbox/files/:projectId/tree', () => {
  let app: FastifyInstance;
  afterEach(async () => { await app?.close(); });

  it('returns 401 with no preview token', async () => {
    app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/sandbox/files/proj-abc/tree' });
    expect(res.statusCode).toBe(401);
  });

  it('returns 401 with a bad preview token and no JWT (falls through to auth)', async () => {
    // Invalid preview token used to return 403 here; the JWT-fallback
    // contract now treats a stale cookie as a fall-through to JWT auth so a
    // logged-in user isn't locked out by a stale cookie. With neither valid
    // path token nor a Bearer header, the response is 401.
    app = await buildTestApp();
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/files/proj-abc/tree?preview_token=garbage',
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 404 if project has no container row', async () => {
    app = await buildTestApp({
      getProjectContainerRow: vi.fn().mockResolvedValue(null),
    });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/files/proj-abc/tree?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(404);
  });

  // ── JWT-fallback path (Code panel in main app) ──────────────────────────────

  it('returns 200 via JWT-fallback when preview cookie is absent and user owns project', async () => {
    const tree = [{ name: 'src', path: 'src', kind: 'dir', children: [] }];
    const authStub = vi.fn().mockImplementation((req: { userId?: string }) => {
      req.userId = 'user-xyz';
    });
    app = await buildTestApp({
      authenticate: authStub,
      listTree: vi.fn().mockResolvedValue({ root: '/app', tree, truncated: false }),
      touchActivity: vi.fn().mockResolvedValue(undefined),
      getProjectContainerRow: vi.fn().mockResolvedValue({
        container_id: 'cid',
        status: 'running',
        user_id: 'user-xyz',
      }),
    });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/files/proj-abc/tree',
      headers: { authorization: 'Bearer fake-but-stub-accepts' },
    });
    expect(res.statusCode).toBe(200);
    expect(authStub).toHaveBeenCalled();
  });

  it('returns 404 via JWT-fallback when authenticated user does not own project (no IDOR enumeration)', async () => {
    const authStub = vi.fn().mockImplementation((req: { userId?: string }) => {
      req.userId = 'attacker';
    });
    app = await buildTestApp({
      authenticate: authStub,
      getProjectContainerRow: vi.fn().mockResolvedValue({
        container_id: 'cid',
        status: 'running',
        user_id: 'real-owner',
      }),
    });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/files/proj-abc/tree',
      headers: { authorization: 'Bearer fake-but-stub-accepts' },
    });
    // Same response shape as no-row case → no enumeration of project existence
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 via JWT-fallback when row has null user_id (pre-migration row)', async () => {
    const authStub = vi.fn().mockImplementation((req: { userId?: string }) => {
      req.userId = 'user-xyz';
    });
    app = await buildTestApp({
      authenticate: authStub,
      getProjectContainerRow: vi.fn().mockResolvedValue({
        container_id: 'cid',
        status: 'running',
        user_id: null,
      }),
    });
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/files/proj-abc/tree',
      headers: { authorization: 'Bearer fake-but-stub-accepts' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns the tree with status 200 for a running container', async () => {
    const tree = [{ name: 'src', path: 'src', kind: 'dir', children: [{ name: 'index.ts', path: 'src/index.ts', kind: 'file' }] }];
    app = await buildTestApp({
      listTree: vi.fn().mockResolvedValue({ root: '/app', tree, truncated: false }),
      touchActivity: vi.fn().mockResolvedValue(undefined),
    });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/files/proj-abc/tree?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ root: '/app', tree, truncated: false });
  });

  // B4 restored auto-resume via ResumeService (was removed in demolition C5).
  it('auto-resumes a stopped container before listing', async () => {
    const resume = vi.fn().mockResolvedValue({ previewPort: 8100, backendPort: 9100, alreadyRunning: false });
    app = await buildTestApp({
      getProjectContainerRow: vi.fn().mockResolvedValue({ container_id: 'cid', status: 'stopped' }),
      resumeServiceResume: resume,
    });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/files/proj-abc/tree?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(200);
    expect(resume).toHaveBeenCalledWith('proj-abc');
  });

  it('returns 503 if resume fails', async () => {
    app = await buildTestApp({
      getProjectContainerRow: vi.fn().mockResolvedValue({ container_id: 'cid', status: 'stopped' }),
      resumeServiceResume: vi.fn().mockRejectedValue(new Error('docker error')),
    });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/files/proj-abc/tree?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(503);
  });

  it('calls touchActivity after a successful read', async () => {
    const touch = vi.fn().mockResolvedValue(undefined);
    app = await buildTestApp({ touchActivity: touch });
    const token = makeValidToken('proj-abc');
    await app.inject({
      method: 'GET',
      url: `/sandbox/files/proj-abc/tree?preview_token=${token}`,
    });
    expect(touch).toHaveBeenCalledWith('proj-abc');
  });
});

describe('GET /sandbox/files/:projectId/content', () => {
  let app: FastifyInstance;
  afterEach(async () => { await app?.close(); });

  it('returns 401 with no preview token', async () => {
    app = await buildTestApp();
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/files/proj-abc/content?path=src/index.ts',
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 400 if path query is missing', async () => {
    app = await buildTestApp();
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/files/proj-abc/content?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 if FilesService rejects with invalid_path', async () => {
    app = await buildTestApp({
      readContent: vi.fn().mockRejectedValue({ kind: 'invalid_path', reason: 'parent_traversal' }),
    });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/files/proj-abc/content?path=../etc/passwd&preview_token=${token}`,
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 404 if FilesService rejects with not_found', async () => {
    app = await buildTestApp({
      readContent: vi.fn().mockRejectedValue({ kind: 'not_found' }),
    });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/files/proj-abc/content?path=missing.ts&preview_token=${token}`,
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns 200 with text content', async () => {
    app = await buildTestApp({
      readContent: vi.fn().mockResolvedValue({
        path: 'src/index.ts', kind: 'text', size: 42, content: 'hello', truncated: false,
      }),
    });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/files/proj-abc/content?path=src/index.ts&preview_token=${token}`,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      path: 'src/index.ts', kind: 'text', size: 42, content: 'hello', truncated: false,
    });
  });

  it('passes the path query through to FilesService.readContent', async () => {
    const readContent = vi.fn().mockResolvedValue({
      path: 'a/b.ts', kind: 'text', size: 0, content: '', truncated: false,
    });
    app = await buildTestApp({ readContent });
    const token = makeValidToken('proj-abc');
    await app.inject({
      method: 'GET',
      url: `/sandbox/files/proj-abc/content?path=a/b.ts&preview_token=${token}`,
    });
    expect(readContent).toHaveBeenCalledWith('cid', 'a/b.ts');
  });

  it('returns 504 on container_error', async () => {
    app = await buildTestApp({
      readContent: vi.fn().mockRejectedValue({ kind: 'timeout' }),
    });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/files/proj-abc/content?path=x.ts&preview_token=${token}`,
    });
    expect(res.statusCode).toBe(504);
  });
});

// ── Query-string token blocked in production ─────────────────────────────────
// AUDIT fix: ?preview_token leaks into server logs, proxy logs, and Referer
// headers. Production must require the cookie; the query-string fallback is
// only available in development/test.

describe('query-string preview_token blocked in production', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  it('GET /preview/:projectId — valid query-string token returns 401 in production', async () => {
    const state = makeContainerState();
    app = await buildTestApp({ serverEnv: 'production', getState: vi.fn().mockResolvedValue(state) });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/preview/proj-abc?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Missing preview token' });
  });

  it('GET /preview/:projectId — valid cookie token returns 200 in production', async () => {
    const state = makeContainerState();
    app = await buildTestApp({ serverEnv: 'production', getState: vi.fn().mockResolvedValue(state) });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: '/sandbox/preview/proj-abc',
      cookies: { [previewCookieName('proj-abc')]: token },
    });
    expect(res.statusCode).toBe(200);
  });

  it('GET /proxy/:projectId/* — valid query-string token returns 401 in production', async () => {
    app = await buildTestApp({ serverEnv: 'production' });
    const token = makeValidToken('proj-1');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/proxy/proj-1/?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Missing preview token' });
  });

  it('POST /proxy/:projectId/* — valid query-string token returns 401 in production', async () => {
    app = await buildTestApp({ serverEnv: 'production' });
    const token = makeValidToken('proj-1');
    const res = await app.inject({
      method: 'POST',
      url: `/sandbox/proxy/proj-1/?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('WS /ws/logs/:projectId — valid query-string token closes 1008 in production', async () => {
    app = await buildTestApp({ serverEnv: 'production' });
    const { url } = await listenOnRandomPort(app);
    const token = makeValidToken('proj-abc');
    const result = await openWsAndCollect(url(`/sandbox/ws/logs/proj-abc?preview_token=${token}`));
    expect(result.close.code).toBe(1008);
  });

  it('GET /preview/:projectId — query-string token still works in development', async () => {
    const state = makeContainerState();
    app = await buildTestApp({ serverEnv: 'development', getState: vi.fn().mockResolvedValue(state) });
    const token = makeValidToken('proj-abc');
    const res = await app.inject({
      method: 'GET',
      url: `/sandbox/preview/proj-abc?preview_token=${token}`,
    });
    expect(res.statusCode).toBe(200);
  });
});

// ── Proxy request header filtering ───────────────────────────────────────────
// AUDIT fix: the proxy was spreading all request.headers into the upstream
// http.request(), leaking Authorization, Cookie, and x-internal-secret to
// user-controlled containers. The fix allowlists safe headers only.

describe('proxy request header filtering', () => {
  let app: FastifyInstance;
  let upstream: http.Server;
  let upstreamPort: number;
  let lastRequestHeaders: http.IncomingHttpHeaders;

  beforeEach(async () => {
    // Spin up a real HTTP server that records the headers it receives.
    await new Promise<void>((resolve) => {
      upstream = http.createServer((req, res) => {
        lastRequestHeaders = req.headers;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
      });
      upstream.listen(0, '127.0.0.1', () => {
        upstreamPort = (upstream.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await app?.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  function buildProxyApp() {
    const state = makeContainerState({ projectId: 'proj-x', port: upstreamPort });
    return buildTestApp({ getState: vi.fn().mockResolvedValue(state) });
  }

  function proxyUrl(method: string, extraHeaders: Record<string, string>) {
    const token = makeValidToken('proj-x');
    return {
      method,
      url: `/sandbox/proxy/proj-x/?preview_token=${token}`,
      headers: extraHeaders,
    } as const;
  }

  // ── Auth-bearing headers must be stripped ─────────────────────────────────

  it('GET proxy — does not forward Authorization to upstream', async () => {
    app = await buildProxyApp();
    await app.inject(proxyUrl('GET', { authorization: 'Bearer super-secret-jwt' }));
    expect(lastRequestHeaders['authorization']).toBeUndefined();
  });

  it('GET proxy — does not forward Cookie to upstream', async () => {
    app = await buildProxyApp();
    await app.inject(proxyUrl('GET', { cookie: 'session=abc123; auth=xyz' }));
    expect(lastRequestHeaders['cookie']).toBeUndefined();
  });

  it('GET proxy — does not forward x-internal-secret to upstream', async () => {
    app = await buildProxyApp();
    await app.inject(proxyUrl('GET', { 'x-internal-secret': 'test-secret' }));
    expect(lastRequestHeaders['x-internal-secret']).toBeUndefined();
  });

  // ── Safe headers must pass through ────────────────────────────────────────

  it('GET proxy — forwards content-type to upstream', async () => {
    app = await buildProxyApp();
    await app.inject(proxyUrl('GET', { 'content-type': 'application/json' }));
    expect(lastRequestHeaders['content-type']).toBe('application/json');
  });

  // ── POST handler uses the same allowlist ──────────────────────────────────

  it('POST proxy — does not forward Authorization to upstream', async () => {
    app = await buildProxyApp();
    const token = makeValidToken('proj-x');
    await app.inject({
      method: 'POST',
      url: `/sandbox/proxy/proj-x/?preview_token=${token}`,
      headers: {
        authorization: 'Bearer super-secret-jwt',
        'content-type': 'application/json',
      },
      payload: '{}',
    });
    expect(lastRequestHeaders['authorization']).toBeUndefined();
  });

  it('POST proxy — does not forward Cookie to upstream', async () => {
    app = await buildProxyApp();
    const token = makeValidToken('proj-x');
    await app.inject({
      method: 'POST',
      url: `/sandbox/proxy/proj-x/?preview_token=${token}`,
      headers: { cookie: 'session=abc123' },
      payload: '{}',
    });
    expect(lastRequestHeaders['cookie']).toBeUndefined();
  });
});
