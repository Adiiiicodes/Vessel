// The deny-by-default guard, focused on the admin-panel exception.
//
// WHY THIS TEST EXISTS. The guard runs `fastify.authenticate` on every route that
// is not allow-listed, and `authenticate` accepts ONLY a platform access token. The
// hosted admin runtime authenticates with a SCOPED admin token, which that verifier
// deliberately rejects — so without the `/projects/:id/admin/*` pattern every admin
// call would 401 before its own identity check ran. The pattern is matched against
// the REGISTERED route (params still as `:id`), so it cannot be reached by crafting
// a path; the ordinary project routes must stay guarded.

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

  app.get('/projects/:id', async () => ({ guarded: true }));
  app.get('/projects/:id/admin/entitlement', async () => ({ selfAuth: true }));
  app.put('/projects/:id/admin/content', async () => ({ selfAuth: true }));
  app.post('/projects/:id/admin/auth/verify', async () => ({ selfAuth: true }));
  app.get('/projects/:id/database/tables', async () => ({ guarded: true }));
  app.get('/health/live', async () => ({ ok: true }));
  await app.ready();
  return { app, authenticate };
}

describe('route guard', () => {
  it('does NOT run the platform authenticator on admin-panel routes', async () => {
    const { app, authenticate } = await buildApp();
    for (const call of [
      { method: 'GET' as const, url: '/projects/p1/admin/entitlement' },
      { method: 'PUT' as const, url: '/projects/p1/admin/content' },
      { method: 'POST' as const, url: '/projects/p1/admin/auth/verify' },
    ]) {
      const res = await app.inject(call);
      expect(res.statusCode).toBe(200);
    }
    expect(authenticate).not.toHaveBeenCalled();
    await app.close();
  });

  it('still guards the ordinary project routes, including the Database tab', async () => {
    const { app, authenticate } = await buildApp();
    await app.inject({ method: 'GET', url: '/projects/p1' });
    await app.inject({ method: 'GET', url: '/projects/p1/database/tables' });
    expect(authenticate).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it('leaves the public allow-list public', async () => {
    const { app, authenticate } = await buildApp();
    expect((await app.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
    expect(authenticate).not.toHaveBeenCalled();
    await app.close();
  });

  it('does not guard-exempt a path that merely CONTAINS "admin"', async () => {
    const { app, authenticate } = await buildApp();
    // `/projects/:id` with an id that looks like an admin path is still one route:
    // matching happens on the registered pattern, not the raw URL.
    const res = await app.inject({ method: 'GET', url: '/projects/admin' });
    expect(res.statusCode).toBe(200);
    expect(authenticate).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
