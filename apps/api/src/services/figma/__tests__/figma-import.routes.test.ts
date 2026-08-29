// POST /workspaces/:id/import/figma — the four answers it can give. (T107.)
//
// THE ONE THAT MATTERS IS THE 503. A deployment with no Figma OAuth app must
// say so in a way a client can branch on, keep serving everything else, and
// never pretend the import happened. That is the difference between "recorded
// as deferred" and "stubbed", and it is the reason this file exists rather than
// a comment saying the route degrades.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { createUserId } from '@vessel/shared';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '33333333-3333-4333-8333-333333333333';
const FRAME_URL = 'https://www.figma.com/design/AbC123XyZ/Marketing?node-id=12-345';

const hasAccessMock = vi.fn<[unknown, string, string], Promise<boolean>>();
vi.mock('../../team/membership.js', () => ({
  hasWorkspaceAccess: (db: unknown, ws: string, user: string) => hasAccessMock(db, ws, user),
}));

// The service is faked, the ERRORS are real — every branch of the route's
// mapper is `instanceof` against the classes in figma-errors.ts, so a fake that
// threw plain Errors would prove nothing about the mapping.
const serviceApi = {
  isConfigured: vi.fn(() => true),
  getStatus: vi.fn(async () => ({ connected: true, figmaHandle: 'someone' })),
  fetchAndStageContext: vi.fn(async () => ({
    spec: { pages: [{}, {}], layout: [{}, {}, {}] },
    promptBlock: '## DESIGN\nA dark marketing page.',
  })),
};
vi.mock('../figma.service.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../figma.service.js');
  return {
    ...actual,
    FigmaService: vi.fn().mockImplementation(() => serviceApi),
  };
});

const { figmaImportRoutes } = await import('../routes/figma-import.routes.js');
const { takeDesignBrief } = await import('../design-brief.store.js');
const { FigmaNotConnectedError, FigmaRateLimitError } = await import('../utils/figma-errors.js');

function fakeRedis(): Redis {
  const kv = new Map<string, string>();
  return {
    async get(key: string) {
      return kv.get(key) ?? null;
    },
    async setex(key: string, _ttl: number, value: string) {
      kv.set(key, value);
      return 'OK';
    },
    async del(key: string) {
      kv.delete(key);
      return 1;
    },
    async exists(key: string) {
      return kv.has(key) ? 1 : 0;
    },
  } as unknown as Redis;
}

async function buildApp(over: { containerId?: string | null } = {}): Promise<{
  app: FastifyInstance;
  redis: Redis;
}> {
  const redis = fakeRedis();
  const app = Fastify({ logger: false });
  app.decorate('db', { query: async () => ({ rows: [], rowCount: 0 }) } as never);
  app.decorate('redis', redis);
  app.decorate('config', { figma: {} } as never);
  app.decorate('docker', {} as never);
  app.decorate('storageService', {} as never);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.userId = createUserId(USER_ID);
  });
  app.decorate('containerService', {
    getProjectContainerRow: async () =>
      over.containerId === null ? null : { container_id: over.containerId ?? 'ctr-1', status: 'running' },
  } as never);
  app.decorate('resumeService', { resume: async () => ({}) } as never);
  await app.register(figmaImportRoutes);
  await app.ready();
  return { app, redis };
}

beforeEach(() => {
  vi.clearAllMocks();
  hasAccessMock.mockResolvedValue(true);
  serviceApi.isConfigured.mockReturnValue(true);
  serviceApi.getStatus.mockResolvedValue({ connected: true, figmaHandle: 'someone' });
  serviceApi.fetchAndStageContext.mockResolvedValue({
    spec: { pages: [{}, {}], layout: [{}, {}, {}] },
    promptBlock: '## DESIGN\nA dark marketing page.',
  });
});

describe('when Figma is not configured on this deployment', () => {
  it('answers 503 FIGMA_NOT_CONFIGURED and stages nothing', async () => {
    serviceApi.isConfigured.mockReturnValue(false);
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE_ID}/import/figma`,
      payload: { url: FRAME_URL },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('FIGMA_NOT_CONFIGURED');
    expect(res.json().error.message).toMatch(/not configured/i);
    expect(serviceApi.fetchAndStageContext).not.toHaveBeenCalled();
    await app.close();
  });

  it('says so on the precondition endpoint too, without an import attempt', async () => {
    // The reason this endpoint exists: a client can find out the feature is
    // unavailable without attempting it and reading the failure — and it can
    // tell "this deployment has no Figma app" from "you have not connected
    // yours", which need different words in the UI.
    serviceApi.isConfigured.mockReturnValue(false);
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: `/workspaces/${WORKSPACE_ID}/import/figma`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ configured: false, connected: false });
    expect(serviceApi.getStatus).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('access', () => {
  it('404s a workspace the caller is not a member of — never 403', async () => {
    hasAccessMock.mockResolvedValue(false);
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE_ID}/import/figma`,
      payload: { url: FRAME_URL },
    });
    expect(res.statusCode).toBe(404);
    // Membership is checked BEFORE anything that could distinguish a real
    // workspace from a made-up one.
    expect(serviceApi.isConfigured).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('the URL', () => {
  it('rejects a link that is not a frame, before waking anything', async () => {
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE_ID}/import/figma`,
      payload: { url: 'https://www.figma.com/files/recent' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('FIGMA_INVALID_URL');
    expect(serviceApi.fetchAndStageContext).not.toHaveBeenCalled();
    await app.close();
  });

  it('rejects a figma.com file URL with no node-id, and says which part is missing', async () => {
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE_ID}/import/figma`,
      payload: { url: 'https://www.figma.com/design/AbC123XyZ/Marketing' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/node-id/i);
    await app.close();
  });

  it('rejects a link to somewhere that is not Figma at all', async () => {
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE_ID}/import/figma`,
      payload: { url: 'https://example.com/design/AbC?node-id=1-2' },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

describe('a successful import', () => {
  it('stages the design and leaves the brief for the NEXT turn', async () => {
    const { app, redis } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE_ID}/import/figma`,
      payload: { url: FRAME_URL },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      imported: true,
      fileKey: 'AbC123XyZ',
      // Dash form in the URL, canonical colon form on the wire.
      nodeId: '12:345',
      pages: 2,
      sections: 3,
      designDoc: '/app/.figma/DESIGN.md',
      brief: 'queued_for_next_turn',
    });
    expect(serviceApi.fetchAndStageContext).toHaveBeenCalledWith(
      'ctr-1',
      WORKSPACE_ID,
      USER_ID,
      'AbC123XyZ',
      '12:345',
    );

    // The brief is CLAIMED ONCE. Re-injecting it into every later turn would
    // spend its tokens forever and keep telling a model that has already built
    // the design to build it.
    expect(await takeDesignBrief(redis, WORKSPACE_ID)).toContain('A dark marketing page.');
    expect(await takeDesignBrief(redis, WORKSPACE_ID)).toBeNull();
    await app.close();
  });

  it('does NOT start a run — an import is a staging operation', async () => {
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE_ID}/import/figma`,
      payload: { url: FRAME_URL },
    });
    expect(res.json()).not.toHaveProperty('runId');
    await app.close();
  });
});

describe('the other failures', () => {
  it('422s when the platform is configured and this user has not connected', async () => {
    serviceApi.fetchAndStageContext.mockRejectedValue(new FigmaNotConnectedError());
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE_ID}/import/figma`,
      payload: { url: FRAME_URL },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('FIGMA_NOT_CONNECTED');
    expect(res.json().error.message).toMatch(/figma\/connect/);
    await app.close();
  });

  it('passes a rate limit through as 429', async () => {
    serviceApi.fetchAndStageContext.mockRejectedValue(new FigmaRateLimitError(30));
    const { app } = await buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE_ID}/import/figma`,
      payload: { url: FRAME_URL },
    });
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('FIGMA_RATE_LIMITED');
    await app.close();
  });

  it('409s when the workspace has no container to stage into', async () => {
    const { app } = await buildApp({ containerId: null });
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE_ID}/import/figma`,
      payload: { url: FRAME_URL },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('WORKSPACE_NOT_RUNNING');
    await app.close();
  });
});
