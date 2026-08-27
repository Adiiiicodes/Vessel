// HTTP-level tests for /internal/workspaces/* — the hub's lifecycle surface (T073).
//
// This route is the one place in the API where a caller is trusted by a SHARED
// SECRET and then names, in a header, the user whose authority it is borrowing.
// Both halves of that can fail open and neither failure is visible from a
// working system: a broken secret check means anyone on the network drives
// anyone's container, and a skipped membership check means the hub can be talked
// into holding a stranger's workspace awake or putting it to sleep. So the tests
// here are mostly about what does NOT happen — 401 before anything is read, 404
// before any service method is touched.
//
// The app built below has NO `authenticate` decorator at all. That is
// deliberate: if any route on this surface ever reached for a Bearer, these
// tests would fail on a missing decorator rather than silently start demanding
// a token the hub does not have.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { AppConfig } from '../../../src/config/index.js';

import {
  workspaceInternalRoutes,
  HEADER_ACTING_USER,
} from '../../../src/services/workspace/routes/workspace-internal.routes.js';

const SECRET = 'internal-secret-for-tests';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const STRANGER_ID = '99999999-9999-4999-8999-999999999999';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';

const LAST_ACTIVE = new Date('2026-08-28T10:00:00.000Z');

const RUNNING_ROW = {
  project_id: WORKSPACE_ID,
  container_id: 'abc123',
  preview_port: 3000,
  backend_port: null,
  host: '172.31.0.7',
  username: 'vessel',
  status: 'running',
  image_id: null,
  last_started_at: LAST_ACTIVE,
  last_stopped_at: null,
  created_at: LAST_ACTIVE,
  last_active_at: LAST_ACTIVE,
  user_id: USER_ID,
};

const getProjectContainerRow = vi.fn();
const getState = vi.fn();
const stopProjectContainer = vi.fn();
const touchActivityThrottled = vi.fn();
const resume = vi.fn();

function serviceCallCount(): number {
  return (
    getProjectContainerRow.mock.calls.length +
    getState.mock.calls.length +
    stopProjectContainer.mock.calls.length +
    touchActivityThrottled.mock.calls.length +
    resume.mock.calls.length
  );
}

/** `member` decides what the membership SELECT in hasWorkspaceAccess returns. */
async function buildApp(opts: { member: boolean } = { member: true }): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate('db', {
    query: vi.fn().mockImplementation(() =>
      Promise.resolve({ rows: opts.member ? [{ one: 1 }] : [], rowCount: opts.member ? 1 : 0 }),
    ),
  } as unknown as Pool);
  app.decorate('config', {
    internal: {
      sharedSecret: SECRET,
      mtlsEnabled: false,
      mtlsCaPath: '',
      mtlsClientCertPath: '',
      mtlsClientKeyPath: '',
    },
    preview: {
      hostSuffix: '.live.vessel.localhost',
      publicScheme: 'https',
    },
  } as unknown as AppConfig);
  app.decorate('containerService', {
    getProjectContainerRow,
    getState,
    stopProjectContainer,
    touchActivityThrottled,
  } as never);
  app.decorate('resumeService', { resume } as never);
  await app.register(workspaceInternalRoutes, { prefix: '/internal/workspaces' });
  await app.ready();
  return app;
}

interface CallOpts {
  secret?: string | null;
  actor?: string | null;
  id?: string;
}

function call(
  app: FastifyInstance,
  method: 'GET' | 'POST',
  action: string,
  opts: CallOpts = {},
): ReturnType<FastifyInstance['inject']> {
  const headers: Record<string, string> = {};
  const secret = opts.secret === undefined ? SECRET : opts.secret;
  if (secret !== null) headers['x-internal-token'] = secret;
  const actor = opts.actor === undefined ? USER_ID : opts.actor;
  if (actor !== null) headers[HEADER_ACTING_USER] = actor;
  return app.inject({
    method,
    url: `/internal/workspaces/${opts.id ?? WORKSPACE_ID}/${action}`,
    headers,
  });
}

const ACTIONS: ReadonlyArray<['GET' | 'POST', string]> = [
  ['GET', 'status'],
  ['POST', 'status'],
  ['POST', 'stop'],
  ['POST', 'resume'],
  ['POST', 'heartbeat'],
];

describe('/internal/workspaces/* — the shared-secret guard', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await buildApp();
  });
  afterEach(async () => {
    await app.close();
    vi.clearAllMocks();
  });

  it.each(ACTIONS)('401s %s /:id/%s with NO secret header, touching nothing', async (m, a) => {
    const res = await call(app, m, a, { secret: null });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'Invalid internal credentials' });
    // The guard is an onRequest hook, so the rejection lands before the
    // membership SELECT as well as before any container work.
    expect((app.db.query as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect(serviceCallCount()).toBe(0);
  });

  it.each(ACTIONS)('401s %s /:id/%s with the WRONG secret', async (m, a) => {
    const res = await call(app, m, a, { secret: 'not-the-secret-at-all-x' });

    expect(res.statusCode).toBe(401);
    expect(serviceCallCount()).toBe(0);
  });

  it('401s on a secret of a DIFFERENT LENGTH', async () => {
    // timingSafeEqual throws on unequal buffer lengths rather than returning
    // false, so the length pre-check in validateIncomingInternal is load-bearing:
    // without it this request is a 500, and a 500 is a signal a prober can use.
    const res = await call(app, 'GET', 'status', { secret: 'short' });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'Invalid internal credentials' });
  });

  it('never asks for a Bearer — the app under test has no authenticate decorator', async () => {
    expect(app.hasDecorator('authenticate')).toBe(false);
    const res = await call(app, 'POST', 'heartbeat');
    expect(res.statusCode).toBe(204);
  });
});

describe('/internal/workspaces/* — the acting user', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
    vi.clearAllMocks();
  });

  it.each(ACTIONS)('400s %s /:id/%s when no actor is named', async (m, a) => {
    app = await buildApp();
    const res = await call(app, m, a, { actor: null });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'missing_acting_user' });
    expect(serviceCallCount()).toBe(0);
  });

  it.each(ACTIONS)('404s %s /:id/%s for a NON-MEMBER, and calls nothing', async (m, a) => {
    // The whole point of naming an actor. A trusted transport is not an
    // authorisation decision: without this the hub could be asked to stop or
    // hold awake any workspace by id, on behalf of somebody with no access to it.
    app = await buildApp({ member: false });
    const res = await call(app, m, a, { actor: STRANGER_ID });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found' });
    expect(serviceCallCount()).toBe(0);
  });

  it('binds the actor as $1 and the workspace as $2 in the membership query', async () => {
    app = await buildApp();
    getProjectContainerRow.mockResolvedValue(null);
    await call(app, 'GET', 'status');

    const query = app.db.query as ReturnType<typeof vi.fn>;
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[1]).toEqual([USER_ID, WORKSPACE_ID]);
    expect(String(query.mock.calls[0]?.[0])).toContain('team_members');
  });

  it('404s a non-uuid actor without going to the database', async () => {
    // A non-uuid reaching a `uuid` bind parameter is a Postgres 22P02, which
    // this route would have to report as a 500 — "the caller sent nonsense"
    // rendered as "the server is broken" — and it puts the caller's string in
    // the database log on the way.
    app = await buildApp();
    const res = await call(app, 'GET', 'status', { actor: 'not-a-uuid' });

    expect(res.statusCode).toBe(404);
    expect((app.db.query as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });
});

describe('/internal/workspaces/:id/status', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await buildApp();
  });
  afterEach(async () => {
    await app.close();
    vi.clearAllMocks();
  });

  it('reports the row status, the cached bridge IP and the preview URL', async () => {
    getProjectContainerRow.mockResolvedValue(RUNNING_ROW);
    getState.mockResolvedValue({ containerIp: '172.31.0.7', status: 'running' });

    const res = await call(app, 'GET', 'status');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      workspaceId: WORKSPACE_ID,
      status: 'running',
      containerIp: '172.31.0.7',
      previewPort: 3000,
      previewUrl: `https://3000-${WORKSPACE_ID}.live.vessel.localhost/`,
      lastActiveAt: '2026-08-28T10:00:00.000Z',
    });
  });

  it('answers POST identically to GET', async () => {
    // The hub sends every lifecycle verb the same way; making the read the one
    // exception is how a client ends up with two code paths for one call.
    getProjectContainerRow.mockResolvedValue(RUNNING_ROW);
    getState.mockResolvedValue({ containerIp: '172.31.0.7' });

    const [get, post] = await Promise.all([
      call(app, 'GET', 'status'),
      call(app, 'POST', 'status'),
    ]);

    expect(post.statusCode).toBe(200);
    expect(post.json()).toEqual(get.json());
  });

  it("reports a workspace with no container row as 'unassigned', not 'stopped'", async () => {
    // `stopped` would have the hub offer a resume for a filesystem that has
    // never existed.
    getProjectContainerRow.mockResolvedValue(null);

    const res = await call(app, 'GET', 'status');

    expect(res.json()).toEqual({
      workspaceId: WORKSPACE_ID,
      status: 'unassigned',
      lastActiveAt: null,
    });
    expect(getState).not.toHaveBeenCalled();
  });

  it('still answers when the Redis state cache is down — minus containerIp', async () => {
    getProjectContainerRow.mockResolvedValue(RUNNING_ROW);
    getState.mockRejectedValue(new Error('redis down'));

    const res = await call(app, 'GET', 'status');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'running', previewPort: 3000 });
    expect(res.json()).not.toHaveProperty('containerIp');
  });
});

describe('/internal/workspaces/:id/stop', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await buildApp();
  });
  afterEach(async () => {
    await app.close();
    vi.clearAllMocks();
  });

  it('calls stopProjectContainer and reports the status READ BACK afterwards', async () => {
    stopProjectContainer.mockResolvedValue(undefined);
    getProjectContainerRow.mockResolvedValue({ ...RUNNING_ROW, status: 'stopped' });

    const res = await call(app, 'POST', 'stop');

    expect(res.statusCode).toBe(200);
    expect(stopProjectContainer).toHaveBeenCalledOnce();
    expect(stopProjectContainer).toHaveBeenCalledWith(WORKSPACE_ID);
    expect(res.json()).toMatchObject({ workspaceId: WORKSPACE_ID, status: 'stopped' });
    expect(res.json()).toHaveProperty('stoppedInMs');
  });

  it('is idempotent: a second stop on an already-stopped workspace is a 200', async () => {
    // stopProjectContainer returns silently when the row is not running, so a
    // double-send is not an error and must not be reported as one — a hub that
    // retries a dropped response would otherwise see a failure.
    stopProjectContainer.mockResolvedValue(undefined);
    getProjectContainerRow.mockResolvedValue({ ...RUNNING_ROW, status: 'stopped' });

    const first = await call(app, 'POST', 'stop');
    const second = await call(app, 'POST', 'stop');

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ status: 'stopped' });
  });
});

describe('/internal/workspaces/:id/resume', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await buildApp();
  });
  afterEach(async () => {
    await app.close();
    vi.clearAllMocks();
  });

  it('goes through ResumeService and returns the port plus the preview URL', async () => {
    resume.mockResolvedValue({ previewPort: 3000, backendPort: 5000, alreadyRunning: false });
    getProjectContainerRow.mockResolvedValue(RUNNING_ROW);

    const res = await call(app, 'POST', 'resume');

    expect(res.statusCode).toBe(200);
    expect(resume).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledWith(WORKSPACE_ID);
    expect(res.json()).toMatchObject({
      workspaceId: WORKSPACE_ID,
      status: 'running',
      previewPort: 3000,
      previewUrl: `https://3000-${WORKSPACE_ID}.live.vessel.localhost/`,
      alreadyRunning: false,
    });
    expect(res.json()).toHaveProperty('wakeMs');
  });

  it("passes the FSM's short-circuit through as alreadyRunning", async () => {
    // A hub that resumes on every join needs to tell "I woke it" from "it was
    // already up" without racing another client's resume to find out.
    resume.mockResolvedValue({ previewPort: 3000, backendPort: 5000, alreadyRunning: true });
    getProjectContainerRow.mockResolvedValue(RUNNING_ROW);

    const res = await call(app, 'POST', 'resume');

    expect(res.json()).toMatchObject({ alreadyRunning: true, status: 'running' });
  });

  it('500s with a typed error when resume throws', async () => {
    resume.mockRejectedValue(new Error('no warm container'));

    const res = await call(app, 'POST', 'resume');

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({
      error: 'resume_failed',
      workspaceId: WORKSPACE_ID,
      message: 'no warm container',
    });
  });
});

describe('/internal/workspaces/:id/heartbeat', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = await buildApp();
  });
  afterEach(async () => {
    await app.close();
    vi.clearAllMocks();
  });

  it('answers 204 with no body and goes through the THROTTLED bump', async () => {
    touchActivityThrottled.mockResolvedValue(undefined);

    const res = await call(app, 'POST', 'heartbeat');

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(touchActivityThrottled).toHaveBeenCalledOnce();
    expect(touchActivityThrottled).toHaveBeenCalledWith(WORKSPACE_ID);
    // Same gate the public heartbeat and the preview proxy share: one Postgres
    // write per minute per workspace BETWEEN all of them, not one each.
    const svc = app.containerService as unknown as Record<string, unknown>;
    expect(svc.touchActivity).toBeUndefined();
  });
});
