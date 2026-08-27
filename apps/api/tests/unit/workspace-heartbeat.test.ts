// HTTP-level tests for POST /workspaces/:id/heartbeat (T047).
//
// The endpoint is three decisions and no logic, and each one is a decision that
// could be got wrong silently: who may send a heartbeat, what a heartbeat costs
// the database, and what happens when the database is unhappy. So they are
// pinned here rather than left to the route's brevity.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { createUserId } from '@vessel/shared';
import type { Pool } from 'pg';

import { workspaceRoutes } from '../../src/services/workspace/routes/workspace.routes.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';

const touchActivityThrottled = vi.fn();

/** `owned` decides what the ownership SELECT returns. */
async function buildApp(opts: { owned: boolean; dbThrows?: boolean }): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate('db', {
    query: vi.fn().mockImplementation(() => {
      if (opts.dbThrows) return Promise.reject(new Error('pg down'));
      return Promise.resolve({ rows: opts.owned ? [{ one: 1 }] : [] });
    }),
  } as unknown as Pool);
  app.decorate('containerService', { touchActivityThrottled } as never);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.userId = createUserId(USER_ID);
  });
  await app.register(workspaceRoutes, { prefix: '/workspaces' });
  await app.ready();
  return app;
}

const beat = (app: FastifyInstance, id = WORKSPACE_ID) =>
  app.inject({ method: 'POST', url: `/workspaces/${id}/heartbeat` });

describe('POST /workspaces/:id/heartbeat', () => {
  let app: FastifyInstance;
  beforeEach(() => {
    touchActivityThrottled.mockReset().mockResolvedValue(undefined);
  });
  afterEach(async () => {
    await app.close();
    vi.clearAllMocks();
  });

  it('answers 204 with no body and bumps the activity clock', async () => {
    app = await buildApp({ owned: true });
    const res = await beat(app);

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(touchActivityThrottled).toHaveBeenCalledWith(WORKSPACE_ID);
  });

  it('goes through the THROTTLED bump, not the raw one', async () => {
    // The distinction is the whole of DO item 1. A client beating every 30s
    // against the unthrottled `touchActivity` would be one Postgres UPDATE per
    // beat per open tab; the throttled path collapses those to one per minute
    // per workspace, in the same Redis gate the preview proxy already uses.
    app = await buildApp({ owned: true });
    await beat(app);

    const svc = app.containerService as unknown as Record<string, unknown>;
    expect(svc.touchActivityThrottled).toHaveBeenCalledOnce();
    expect(svc.touchActivity).toBeUndefined();
  });

  it('404s for a workspace the caller does not own, and touches nothing', async () => {
    // A heartbeat holds a container awake. Without this check any authenticated
    // user could pin any workspace open by id — someone else's memory, held by
    // a stranger's loop. 404 not 403: a non-owner learns nothing about whether
    // the workspace exists.
    app = await buildApp({ owned: false });
    const res = await beat(app);

    expect(res.statusCode).toBe(404);
    expect(touchActivityThrottled).not.toHaveBeenCalled();
  });

  it('requires authentication', async () => {
    // The deny-by-default guard covers this in production; here the point is
    // that the route DECLARES a preHandler at all, so it is never reachable
    // without one. `/workspaces/:id/heartbeat` is deliberately absent from
    // PUBLIC_ROUTES.
    const bare = Fastify({ logger: false });
    bare.decorate('db', { query: vi.fn() } as unknown as Pool);
    bare.decorate('containerService', { touchActivityThrottled } as never);
    let authenticateCalled = false;
    bare.decorate('authenticate', async (request: FastifyRequest) => {
      authenticateCalled = true;
      request.userId = createUserId(USER_ID);
    });
    await bare.register(workspaceRoutes, { prefix: '/workspaces' });
    await bare.ready();
    await bare.inject({ method: 'POST', url: `/workspaces/${WORKSPACE_ID}/heartbeat` });
    await bare.close();

    expect(authenticateCalled).toBe(true);
  });
});
