// `/projects/*` and `/workspaces/*` are the same routes (T096).
//
// The property under test is IDENTITY, not equivalence: an alias implemented as
// a second set of handlers is a second set of handlers to fix, and the first bug
// that lands in one and not the other is the whole reason this is written as one
// plugin registered twice. So the barrel tests assert that each barrel registers
// the SAME plugin object under both prefixes, and the wrapper tests assert that
// the alias adds headers and changes nothing else.
//
// The three route plugins are mocked because importing them for real drags in
// `config/env`, which validates a production environment at module load and has
// nothing to do with what is being tested here. The mock is what makes the
// identity assertion sharp: `toBe` on a function object cannot pass by accident.

import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';

import { deprecatedAlias } from '../../src/plugins/deprecated-alias.js';

vi.mock('../../src/services/project/routes/project.routes.js', () => ({
  projectRoutes: vi.fn(async () => undefined),
}));
vi.mock('../../src/services/apk/routes/apk-build.routes.js', () => ({
  apkBuildRoutes: vi.fn(async () => undefined),
}));
vi.mock('../../src/services/dbviewer/routes/dbviewer.routes.js', () => ({
  dbViewerRoutes: vi.fn(async () => undefined),
}));

const { registerProjectRoutes, projectRoutes } = await import(
  '../../src/services/project/routes/index.js'
);
const { registerApkBuildRoutes, apkBuildRoutes } = await import(
  '../../src/services/apk/routes/index.js'
);
const { registerDbViewerRoutes, dbViewerRoutes } = await import(
  '../../src/services/dbviewer/routes/index.js'
);

// ─── the wrapper ─────────────────────────────────────────────────────────────
describe('deprecatedAlias', () => {
  /** A stand-in for a route plugin: one handler, reachable under any prefix. */
  const probe = async (fastify: FastifyInstance): Promise<void> => {
    fastify.get('/:id/thing', async (request) => ({
      seen: (request.params as { id: string }).id,
    }));
  };

  async function buildApp(): Promise<FastifyInstance> {
    const app = Fastify();
    await app.register(probe, { prefix: '/workspaces' });
    await app.register(deprecatedAlias(probe, '/projects', '/workspaces'), { prefix: '/projects' });
    await app.ready();
    return app;
  }

  it('answers identically under both prefixes', async () => {
    const app = await buildApp();
    const canonical = await app.inject({ method: 'GET', url: '/workspaces/w1/thing' });
    const alias = await app.inject({ method: 'GET', url: '/projects/w1/thing' });
    expect(canonical.statusCode).toBe(200);
    expect(alias.statusCode).toBe(200);
    expect(alias.json()).toEqual(canonical.json());
    await app.close();
  });

  it('marks only the alias deprecated, and names its successor', async () => {
    const app = await buildApp();
    const canonical = await app.inject({ method: 'GET', url: '/workspaces/w1/thing' });
    expect(canonical.headers['deprecation']).toBeUndefined();
    expect(canonical.headers['link']).toBeUndefined();

    const alias = await app.inject({ method: 'GET', url: '/projects/w1/thing' });
    expect(alias.headers['deprecation']).toBe('true');
    expect(alias.headers['link']).toBe('</workspaces/w1/thing>; rel="successor-version"');
    await app.close();
  });

  it('carries the query string into the successor link', async () => {
    const app = await buildApp();
    const alias = await app.inject({ method: 'GET', url: '/projects/w1/thing?limit=5' });
    expect(alias.headers['link']).toBe('</workspaces/w1/thing?limit=5>; rel="successor-version"');
    await app.close();
  });

  it('forwards its options to the wrapped plugin', async () => {
    const spy = vi.fn(async (fastify: FastifyInstance) => {
      fastify.get('/x', async () => ({ ok: true }));
    });
    const app = Fastify();
    await app.register(deprecatedAlias(spy, '/a', '/b', { flavour: 'alias' }), { prefix: '/a' });
    await app.ready();
    expect(spy.mock.calls[0]?.[1]).toMatchObject({ flavour: 'alias' });
    await app.close();
  });

  // FOUND BY SMOKING THE EDGE, not by a test: every deprecated route answered
  // with a successor link, including the paginated list, whose named successor
  // returns a different shape entirely. A client that follows that link gets a
  // bare array where it expected `{items, nextCursor}`.
  it('leaves a route with no real successor unmarked', async () => {
    const two = async (fastify: FastifyInstance): Promise<void> => {
      fastify.get('/', async () => ({ list: true }));
      fastify.get('/:id', async () => ({ one: true }));
    };
    const app = Fastify();
    await app.register(
      deprecatedAlias(two, '/projects', '/workspaces', undefined,
        (url) => url.replace(/\/$/, '') === '/projects'),
      { prefix: '/projects' },
    );
    await app.ready();

    const list = await app.inject({ method: 'GET', url: '/projects' });
    expect(list.statusCode).toBe(200);
    expect(list.headers['deprecation']).toBeUndefined();
    expect(list.headers['link']).toBeUndefined();

    const one = await app.inject({ method: 'GET', url: '/projects/w1' });
    expect(one.headers['deprecation']).toBe('true');
    await app.close();
  });

  // Two of the nineteen aliased routes are SSE: they write their own status line
  // to `reply.raw` and stream for minutes afterwards. Setting a header on a
  // response that has already begun throws, and an alias that 500s the
  // refinement stream would be a worse bug than the one this exists to prevent.
  it('does not touch a response that has already started', async () => {
    const streaming = async (fastify: FastifyInstance): Promise<void> => {
      fastify.get('/stream', async (_request, reply) => {
        reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
        reply.raw.write('data: hi\n\n');
        reply.raw.end();
        return reply;
      });
    };
    const app = Fastify();
    await app.register(deprecatedAlias(streaming, '/projects', '/workspaces'), {
      prefix: '/projects',
    });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/projects/stream' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('data: hi');
    await app.close();
  });
});

// ─── the barrels ─────────────────────────────────────────────────────────────
describe('route barrels register /workspaces and keep /projects', () => {
  /** Record what a barrel registers, without booting anything it needs. */
  function recorder(): {
    fastify: FastifyInstance;
    calls: Array<{ plugin: unknown; opts: Record<string, unknown> }>;
  } {
    const calls: Array<{ plugin: unknown; opts: Record<string, unknown> }> = [];
    const fastify = {
      addHook: () => undefined,
      register: async (plugin: unknown, opts: Record<string, unknown>) => {
        calls.push({ plugin, opts });
      },
    } as unknown as FastifyInstance;
    return { fastify, calls };
  }

  it('project routes: the canonical prefix takes the handlers, the alias keeps the list', async () => {
    const { fastify, calls } = recorder();
    await registerProjectRoutes(fastify);
    expect(calls).toHaveLength(2);

    // THE SAME function object, not a copy of the handlers.
    expect(calls[0]?.plugin).toBe(projectRoutes);
    expect(calls[0]?.opts).toEqual({ prefix: '/workspaces', includeList: false });

    // `GET /workspaces` already exists with different semantics — a bare array,
    // no pagination, no container state — so the paginated list stays on the old
    // prefix until that is reconciled, which is a pagination task, not a rename.
    expect(calls[1]?.opts).toEqual({ prefix: '/projects' });
    const wrapper = calls[1]?.plugin as (f: FastifyInstance) => Promise<void>;
    const inner = recorder();
    await wrapper(inner.fastify);
    expect(inner.calls[0]?.plugin).toBe(projectRoutes);
    expect(inner.calls[0]?.opts).toEqual({ includeList: true });
  });

  it('apk routes: both prefixes, and the startup reconcile runs once', async () => {
    const { fastify, calls } = recorder();
    await registerApkBuildRoutes(fastify);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.plugin).toBe(apkBuildRoutes);
    expect(calls[0]?.opts).toEqual({ prefix: '/workspaces' });
    expect(calls[1]?.opts).toEqual({ prefix: '/projects' });

    const wrapper = calls[1]?.plugin as (f: FastifyInstance) => Promise<void>;
    const inner = recorder();
    await wrapper(inner.fastify);
    expect(inner.calls[0]?.plugin).toBe(apkBuildRoutes);
    // The reconcile is a side effect of REGISTERING, not of a request, so the
    // second registration must not repeat it.
    expect(inner.calls[0]?.opts).toEqual({ reconcile: false });
  });

  it('dbviewer routes: both prefixes, same plugin', async () => {
    const { fastify, calls } = recorder();
    await registerDbViewerRoutes(fastify);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.plugin).toBe(dbViewerRoutes);
    expect(calls[0]?.opts).toEqual({ prefix: '/workspaces' });
    expect(calls[1]?.opts).toEqual({ prefix: '/projects' });

    const wrapper = calls[1]?.plugin as (f: FastifyInstance) => Promise<void>;
    const inner = recorder();
    await wrapper(inner.fastify);
    expect(inner.calls[0]?.plugin).toBe(dbViewerRoutes);
  });
});
