// The deny-by-default route guard.
//
// WHY THIS TEST EXISTS. The guard runs `fastify.authenticate` on every route that is
// not explicitly allow-listed. Getting that inverted — allow-by-default with a deny
// list — is the kind of mistake that ships silently: every existing test still passes
// because every tested route happens to be listed. These cases pin the DEFAULT, the
// public allow-list, and the self-authenticating prefixes, so a future edit that
// widens the guard fails here rather than in production.
//
// Matching is against the REGISTERED route pattern (params still as `:id`), not the
// concrete URL, so an exemption cannot be reached by crafting a path.

import { describe, it, expect, vi, type Mock } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

import routeGuardPlugin from './route-guard.js';

async function buildApp(): Promise<{ app: FastifyInstance; authenticate: Mock }> {
  const authenticate: Mock = vi.fn(() => Promise.resolve());
  const app = Fastify({ logger: false });
  await app.register(
    fp(
      async (instance) => {
        instance.decorate('authenticate', authenticate);
      },
      { name: 'auth' },
    ),
  );
  await app.register(routeGuardPlugin);

  // Ordinary, guarded surfaces. T096 moved these to `/workspaces/*` and left
  // `/projects/*` as a deprecated alias, so BOTH prefixes are registered here:
  // the guard matches the registered pattern, and a prefix that moved without a
  // matching entry crosses the Bearer gate in silence.
  app.get('/workspaces/:id', async () => ({ guarded: true }));
  app.get('/workspaces/:id/database/tables', async () => ({ guarded: true }));
  app.get('/workspaces/:id/apk', async () => ({ guarded: true }));
  app.get('/usage/workspaces/:workspaceId', async () => ({ guarded: true }));
  app.get('/projects/:id', async () => ({ guarded: true }));
  app.get('/projects/:id/database/tables', async () => ({ guarded: true }));
  app.post('/generate/plan/stream', async () => ({ guarded: true }));
  app.get('/users/me', async () => ({ guarded: true }));
  // T097. These need no allow-list entry — the guard is deny-by-default, so
  // they are gated the moment they exist. They are pinned here anyway, because
  // if that were ever wrong the failure is somebody else's conversation and
  // somebody else's spend readable by id, and nothing else in the suite would
  // notice. `/runs/:id/events` is the one worth naming twice: it is an SSE
  // route, and an SSE route that answers before the guard runs streams its
  // whole payload to whoever asked.
  app.get('/workspaces/:workspaceId/threads', async () => ({ guarded: true }));
  app.post('/workspaces/:workspaceId/threads', async () => ({ guarded: true }));
  app.get('/threads/:id', async () => ({ guarded: true }));
  app.post('/threads/:id/turns', async () => ({ guarded: true }));
  app.get('/runs/:id', async () => ({ guarded: true }));
  app.get('/runs/:id/events', async () => ({ guarded: true }));
  app.post('/runs/:id/cancel', async () => ({ guarded: true }));
  // T098/T099. Same argument, and it applies harder: these four do not merely
  // READ somebody else's conversation, they act on their workspace — approving a
  // file write, answering a question in their name, or rewriting their files.
  app.post('/runs/:id/permissions/:permissionId', async () => ({ guarded: true }));
  app.post('/runs/:id/questions/:questionId', async () => ({ guarded: true }));
  app.post('/runs/:id/undo', async () => ({ guarded: true }));
  app.post('/runs/:id/redo', async () => ({ guarded: true }));

  // Public allow-list.
  app.get('/health/live', async () => ({ ok: true }));
  app.get('/health/ready', async () => ({ ok: true }));
  app.get('/status', async () => ({ ok: true }));
  app.get('/metrics', async () => 'metrics');
  app.get('/billing/plans', async () => ({ plans: [] }));

  // Self-authenticating prefixes (they verify their own credential). The
  // `/webhooks/` prefix went with the payment gateway (ADR-0008); the GitHub
  // App webhook is a different mount and still verifies its own HMAC.
  app.post('/github/webhook', async () => ({ selfAuth: true }));
  app.get('/preview/:projectId/info', async () => ({ selfAuth: true }));
  app.get('/sandbox/files/:projectId/tree', async () => ({ selfAuth: true }));

  await app.ready();
  return { app, authenticate };
}

describe('route guard — the default is DENY', () => {
  it('runs the platform authenticator on every route that is not allow-listed', async () => {
    const { app, authenticate } = await buildApp();
    for (const url of [
      '/workspaces/p1',
      '/workspaces/p1/database/tables',
      '/workspaces/p1/apk',
      '/usage/workspaces/p1',
      '/projects/p1',
      '/projects/p1/database/tables',
      '/users/me',
      '/workspaces/p1/threads',
      '/threads/t1',
      '/runs/r1',
      '/runs/r1/events',
    ]) {
      await app.inject({ method: 'GET', url });
    }
    for (const url of [
      '/generate/plan/stream',
      '/workspaces/p1/threads',
      '/threads/t1/turns',
      '/runs/r1/cancel',
      '/runs/r1/permissions/per_1',
      '/runs/r1/questions/que_1',
      '/runs/r1/undo',
      '/runs/r1/redo',
    ]) {
      await app.inject({ method: 'POST', url });
    }
    expect(authenticate).toHaveBeenCalledTimes(19);
    await app.close();
  });

  it('an unregistered route falls through to 404 without invoking the authenticator', async () => {
    const { app, authenticate } = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/no/such/route' });
    expect(res.statusCode).toBe(404);
    expect(authenticate).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('route guard — public allow-list', () => {
  it('serves health, status, metrics and the public billing catalogue unauthenticated', async () => {
    const { app, authenticate } = await buildApp();
    for (const url of ['/health/live', '/health/ready', '/status', '/metrics', '/billing/plans']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
    }
    expect(authenticate).not.toHaveBeenCalled();
    await app.close();
  });
});

describe('route guard — self-authenticating prefixes', () => {
  it('lets webhook and preview-token surfaces verify their own credential', async () => {
    const { app, authenticate } = await buildApp();
    await app.inject({ method: 'POST', url: '/github/webhook' });
    await app.inject({ method: 'GET', url: '/preview/p1/info' });
    await app.inject({ method: 'GET', url: '/sandbox/files/p1/tree' });
    expect(authenticate).not.toHaveBeenCalled();
    await app.close();
  });

  it('does not exempt a guarded route that merely resembles a self-auth prefix', async () => {
    const { app, authenticate } = await buildApp();
    // `/projects/:id` is guarded even though `/preview/` and `/sandbox/` are not.
    await app.inject({ method: 'GET', url: '/projects/preview' });
    expect(authenticate).toHaveBeenCalled();
    await app.close();
  });
});

describe('route guard — preflight', () => {
  it('never authenticates an OPTIONS preflight', async () => {
    const { app, authenticate } = await buildApp();
    await app.inject({ method: 'OPTIONS', url: '/projects/p1' });
    expect(authenticate).not.toHaveBeenCalled();
    await app.close();
  });
});
