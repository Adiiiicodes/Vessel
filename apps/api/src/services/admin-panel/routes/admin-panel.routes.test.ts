// The gate matrix, end to end over a real Fastify instance.
//
// What must hold, in the order the plan states it:
//   flag off      ⇒ the routes do not exist (404)
//   no token      ⇒ 401
//   not the owner ⇒ 404, NEVER 403 (ids must not be probeable)
//   free plan     ⇒ 403 PLAN_FEATURE_REQUIRED
//   wrong project ⇒ 404 (an admin token is scoped to exactly one project)
//   unknown field ⇒ 400 VALIDATION_FAILED
// plus the happy path for content → publish → versions → rollback, so the wire
// shapes the built runtime expects are asserted against the real handlers.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';

import { createFakeAdminSql, emptyFakeState, type FakeAdminState } from '../__tests__/fake-admin-db.js';
import type { AppManifest, ContentDoc } from '../site-content.js';
import type { PlanFeatures, PlanTier } from '../../billing/plan-features.js';

// ── Module mocks ─────────────────────────────────────────────────────────────
// The app database is reached through the dbviewer seam; both halves are faked so
// the service, the repository and the SQL all run for real against memory.

const fake = { current: createFakeAdminSql(emptyFakeState()) };
const dsn = { value: 'postgres://user:pw@db.neon.tech/neondb' as string | null };

// A queryable stand-in for the `pg.Pool` the /admin/db/* routes read/write
// through (`AdminPanelService`'s own content path never touches this — it goes
// through `adminSqlFromPool`, faked separately below — so redirecting
// `PgPoolManager.get()` to this is safe for every OTHER test in this file).
interface FakeQueryCall {
  text: string;
  values: unknown[];
}
class FakePgPool {
  calls: FakeQueryCall[] = [];
  constructor(private handler: (text: string, values: unknown[]) => { rows: unknown[]; rowCount?: number }) {}
  query(text: string, values: unknown[] = []): Promise<{ rows: unknown[]; rowCount?: number }> {
    this.calls.push({ text, values });
    return Promise.resolve(this.handler(text, values));
  }
}
const dbPool = { current: new FakePgPool(() => ({ rows: [] })) };

vi.mock('../../dbviewer/neon-dsn.resolver.js', () => ({
  NeonDsnResolver: class {
    resolve(): Promise<string | null> {
      return Promise.resolve(dsn.value);
    }
    invalidate(): void {
      /* no cache in the fake */
    }
  },
}));

vi.mock('../../dbviewer/pg-pool.manager.js', () => ({
  PgPoolManager: class {
    get(): unknown {
      return dbPool.current;
    }
    closeAll(): Promise<void> {
      return Promise.resolve();
    }
  },
}));

vi.mock('../admin-sql.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  adminSqlFromPool: () => fake.current.sql,
}));

// The full-schema introspection this API's SQL-building/validation is proven
// against separately in db/__tests__/admin-db.service.test.ts — faked here too,
// so these route tests stay focused on the wiring (auth → capability gate →
// response shape), not information_schema.
const TABLES = { current: [] as import('../db/types.js').TableIntrospection[] };
vi.mock('../db/introspection.js', () => ({
  introspectPublicSchema: () => Promise.resolve(TABLES.current),
}));

// Real RS256 keys are not configured in the test environment, so the token module
// is faked with the same CONTRACT: an opaque string that decodes to a user + a
// project scope, and which cannot be used against another project.
const HANDOFF_PREFIX = 'handoff.';
const SESSION_PREFIX = 'session.';
vi.mock('../admin-token.js', () => ({
  signAdminHandoffToken: (userId: string, projectId: string) => ({
    token: `${HANDOFF_PREFIX}${userId}.${projectId}`,
    jti: `jti-${userId}-${projectId}`,
    expiresAt: '2026-07-26T00:01:00.000Z',
  }),
  signAdminSessionToken: (userId: string, projectId: string) => ({
    token: `${SESSION_PREFIX}${userId}.${projectId}`,
    jti: `jti-s-${userId}-${projectId}`,
    expiresAt: '2026-07-26T08:00:00.000Z',
  }),
  verifyAdminToken: (token: string, kind: string, projectId?: string) => {
    const prefix = kind === 'admin' ? SESSION_PREFIX : HANDOFF_PREFIX;
    if (!token.startsWith(prefix)) return Promise.reject(new Error('wrong audience'));
    const [sub, scoped] = token.slice(prefix.length).split('.');
    if (projectId && scoped !== projectId) {
      return Promise.reject(new Error('scoped to a different project'));
    }
    return Promise.resolve({ sub, jti: `jti-${sub}-${scoped}`, type: kind, scope: `project:${scoped}` });
  },
}));

const PLATFORM_TOKEN = 'platform-token';
vi.mock('../../auth/utils/jwt.util.js', () => ({
  verifyAccessToken: (token: string) =>
    token === PLATFORM_TOKEN
      ? Promise.resolve({ sub: 'user-1', jti: 'jti-platform', type: 'access' })
      : Promise.reject(new Error('invalid token')),
}));

// ── Imports after the mocks ──────────────────────────────────────────────────

import { registerAdminPanelRoutes } from './index.js';

// ── Fixtures ─────────────────────────────────────────────────────────────────

const PROJECT_ID = 'proj-1';
const OTHER_PROJECT_ID = 'proj-2';

const MANIFEST: AppManifest = {
  manifest_version: 1,
  project_id: PROJECT_ID,
  output_type: 'web-db',
  capabilities: ['content', 'publish'],
  pages: [
    {
      route: '/',
      label: 'Home',
      sections: [
        {
          id: 'hero',
          label: 'Hero',
          fields: [
            { key: 'title', type: 'text', label: 'Headline', maxLength: 20 },
            { key: 'body', type: 'textarea', label: 'Body' },
            { key: 'story', type: 'richtext', label: 'Rich story' },
          ],
        },
      ],
    },
  ],
};

function seededState(): FakeAdminState {
  const state = emptyFakeState();
  const doc: ContentDoc = {
    content_version: 1,
    values: { '/::hero::title': 'One', '/::hero::body': 'Body', '/::hero::story': '<p>Hi</p>' },
  };
  state.manifest = MANIFEST;
  state.draft = doc;
  state.draftUpdatedAt = '2026-07-24T08:02:11.000Z';
  state.versions = [
    { version: 1, doc, label: 'Generated', published_at: '2026-07-24T08:00:00.000Z', published_by: 'user-1' },
  ];
  state.liveVersion = 1;
  return state;
}

function planFor(tier: PlanTier): PlanFeatures {
  const admin = tier !== 'free';
  return {
    tier,
    planCode: tier,
    planName: tier,
    features: {
      has_admin_panel: admin,
      has_advanced_admin_panel: tier === 'pro_max' || tier === 'business',
      has_rbac: tier === 'business',
      has_advanced_analytics: tier === 'business',
      supports_mobile: admin,
      supports_private_projects: admin,
      supports_payg: admin,
      has_store_publishing: admin,
    },
  };
}

interface BuildOptions {
  enabled?: boolean;
  tier?: PlanTier;
  /** Which project the caller owns. */
  ownedProjectId?: string | null;
}

function fakeDb(ownedProjectId: string | null): Pool {
  return {
    query: (text: string, params?: unknown[]): Promise<{ rows: unknown[] }> => {
      if (/FROM projects/.test(text)) {
        const [id, userId] = (params ?? []) as [string, string];
        const owned = id === ownedProjectId && userId === 'user-1';
        return Promise.resolve({
          rows: owned ? [{ id, user_id: userId, title: 'Northwind Ceramics' }] : [],
        });
      }
      if (/INSERT INTO admin_audit/.test(text)) return Promise.resolve({ rows: [] });
      throw new Error(`unexpected platform query: ${text}`);
    },
  } as unknown as Pool;
}

async function buildApp(options: BuildOptions = {}): Promise<FastifyInstance> {
  const {
    enabled = true,
    tier = 'pro',
    ownedProjectId = PROJECT_ID,
  } = options;
  const app = Fastify({ logger: false });
  await app.register(
    fp(
      async (instance) => {
        instance.decorate('db', fakeDb(ownedProjectId));
        instance.decorate('redis', {
          get: () => Promise.resolve(null),
          set: () => Promise.resolve('OK'),
        } as unknown as Redis);
        instance.decorate('config', {
          adminPanel: { enabled, runtimeKey: '', runtimeUrl: 'https://admin.example.test', handoffTtlS: 60, sessionTtlS: 28800 },
          neon: { apiKey: '', projectId: '', orgId: '' },
          preview: { hostSuffix: '.preview.example.test', publicScheme: 'https' },
        } as unknown as FastifyInstance['config']);
        instance.decorate('planFeatures', {
          forUser: () => Promise.resolve(planFor(tier)),
        } as unknown as FastifyInstance['planFeatures']);
      },
      { name: 'test-context' },
    ),
  );
  await app.register(registerAdminPanelRoutes);
  await app.ready();
  return app;
}

function auth(token = `${SESSION_PREFIX}user-1.${PROJECT_ID}`): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('admin panel routes', () => {
  beforeEach(() => {
    fake.current = createFakeAdminSql(seededState());
    dsn.value = 'postgres://user:pw@db.neon.tech/neondb';
    TABLES.current = [];
    dbPool.current = new FakePgPool(() => ({ rows: [] }));
  });

  describe('the feature flag', () => {
    it('registers nothing at all when ADMIN_PANEL_ENABLED is off', async () => {
      const app = await buildApp({ enabled: false });
      for (const url of [
        `/projects/${PROJECT_ID}/admin/entitlement`,
        `/projects/${PROJECT_ID}/admin/manifest`,
        `/projects/${PROJECT_ID}/admin/content`,
        `/projects/${PROJECT_ID}/admin/versions`,
      ]) {
        expect((await app.inject({ method: 'GET', url, headers: auth() })).statusCode).toBe(404);
      }
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/projects/${PROJECT_ID}/admin/publish`,
            headers: auth(),
          })
        ).statusCode,
      ).toBe(404);
      await app.close();
    });

    // A flag-gated 404 looks exactly like a not-deployed 404, so the boot line is
    // the ONLY thing that tells the two apart in production. It must say which
    // raw value this worker saw: `undefined` means the worker booted before the
    // var existed (restart it) — a different fix from a genuine 'false'.
    describe('the boot diagnostic', () => {
      const original = process.env.ADMIN_PANEL_ENABLED;
      afterEach(() => {
        if (original === undefined) delete process.env.ADMIN_PANEL_ENABLED;
        else process.env.ADMIN_PANEL_ENABLED = original;
      });

      async function captureBootLog(
        enabled: boolean,
      ): Promise<Array<{ payload: unknown; msg: unknown }>> {
        const lines: Array<{ payload: unknown; msg: unknown }> = [];
        const stub = {
          config: {
            adminPanel: {
              enabled,
              runtimeKey: '',
              runtimeUrl: 'https://admin.example.test',
              handoffTtlS: 60,
              sessionTtlS: 28800,
            },
          },
          log: {
            info: (payload: unknown, msg?: unknown) => lines.push({ payload, msg }),
          },
          register: async () => undefined,
        } as unknown as FastifyInstance;
        await registerAdminPanelRoutes(stub);
        return lines;
      }

      it('reports an ABSENT env var as a boot-time snapshot problem', async () => {
        delete process.env.ADMIN_PANEL_ENABLED;
        const [line] = await captureBootLog(false);
        expect(line).toBeDefined();
        expect(line!.msg).toBe('admin_panel_disabled_routes_not_registered');
        const payload = line!.payload as { rawFlag?: string; reason: string };
        expect(payload.rawFlag).toBeUndefined();
        expect(payload.reason).toContain('restart');
      });

      it('reports a PRESENT but non-true env var as a value problem', async () => {
        process.env.ADMIN_PANEL_ENABLED = 'True';
        const [line] = await captureBootLog(false);
        const payload = line!.payload as { rawFlag?: string; reason: string };
        expect(payload.rawFlag).toBe('True');
        expect(payload.reason).toContain("'true'");
        expect(payload.reason).not.toContain('restart');
      });

      it('logs an explicit line on the enabled path too', async () => {
        process.env.ADMIN_PANEL_ENABLED = 'true';
        const [line] = await captureBootLog(true);
        expect(line).toBeDefined();
        expect(line!.msg).toBe('admin_panel_enabled_routes_registered');
        expect(line!.payload).toMatchObject({
          enabled: true,
          prefix: '/projects',
          runtimeUrlSet: true,
          // An unset ADMIN_RUNTIME_KEY is reported but must NOT block registration.
          runtimeKeySet: false,
        });
      });
    });
  });

  describe('authentication and ownership', () => {
    it('401s a request with no bearer token', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
      });
      expect(res.statusCode).toBe(401);
      await app.close();
    });

    it('401s a token that is neither a platform nor an admin token', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth('garbage'),
      });
      expect(res.statusCode).toBe(401);
      await app.close();
    });

    it('accepts a platform access token (the dashboard gating its button)', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(PLATFORM_TOKEN),
      });
      expect(res.statusCode).toBe(200);
      await app.close();
    });

    it('404s — never 403s — a project the caller does not own', async () => {
      const app = await buildApp({ ownedProjectId: null });
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(404);
      expect(res.json<{ code: string }>().code).toBe('NOT_FOUND');
      await app.close();
    });

    it('404s an admin token scoped to a different project', async () => {
      const app = await buildApp({ ownedProjectId: OTHER_PROJECT_ID });
      // A valid token for proj-1 must not work on proj-2, even though the caller
      // owns proj-2: the token is scoped, and the scope check runs first (401).
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${OTHER_PROJECT_ID}/admin/entitlement`,
        headers: auth(`${SESSION_PREFIX}user-1.${PROJECT_ID}`),
      });
      expect(res.statusCode).toBe(401);
      await app.close();
    });
  });

  describe('tier gating', () => {
    it('403s a free plan with PLAN_FEATURE_REQUIRED', async () => {
      const app = await buildApp({ tier: 'free' });
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json<{ code: string }>().code).toBe('PLAN_FEATURE_REQUIRED');
      await app.close();
    });

    it('returns the tier and its capabilities', async () => {
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(),
      });
      const body = res.json<{
        enabled: boolean;
        tier: string;
        capabilities: string[];
        project: { id: string; name: string; url: string | null };
      }>();
      expect(body.enabled).toBe(true);
      expect(body.tier).toBe('pro');
      expect(body.capabilities).toEqual(
        expect.arrayContaining(['content.edit', 'publish', 'versions.read', 'rollback']),
      );
      expect(body.capabilities).not.toContain('content.richtext');
      expect(body.project).toEqual({
        id: PROJECT_ID,
        name: 'Northwind Ceramics',
        url: `https://${PROJECT_ID}.preview.example.test/`,
      });
      await app.close();
    });

    it('reports provisioned:true when the project has a manifest', async () => {
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(),
      });
      expect(res.json<{ provisioned: boolean }>().provisioned).toBe(true);
      await app.close();
    });

    it('gives business the notes and richtext capabilities', async () => {
      const app = await buildApp({ tier: 'business' });
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(),
      });
      expect(res.json<{ capabilities: string[] }>().capabilities).toEqual(
        expect.arrayContaining(['content.richtext', 'versions.notes']),
      );
      await app.close();
    });

    it('403s a pro plan editing a richtext field, server-side', async () => {
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'PUT',
        url: `/projects/${PROJECT_ID}/admin/content`,
        headers: auth(),
        payload: { changes: [{ path: '/::hero::story', value: '<p>New</p>' }] },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json<{ code: string }>().code).toBe('PLAN_FEATURE_REQUIRED');
      await app.close();
    });

    it('drops a publish note the tier may not set, without failing the publish', async () => {
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/publish`,
        headers: auth(),
        payload: { label: 'Should be dropped' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ version: { label: string | null } }>().version.label).toBeNull();
      await app.close();
    });
  });

  describe('manifest and content', () => {
    it('serves the manifest', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/manifest`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<AppManifest>().manifest_version).toBe(1);
      await app.close();
    });

    it('404s the manifest for an app that was never provisioned', async () => {
      fake.current = createFakeAdminSql(emptyFakeState());
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/manifest`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(404);
      await app.close();
    });

    it('404s when the project has no database at all', async () => {
      dsn.value = null;
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/content`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(404);
      await app.close();
    });

    it('returns draft, live and the live version in the runtime shape', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/content`,
        headers: auth(),
      });
      const body = res.json<{
        draft: ContentDoc;
        live: ContentDoc | null;
        liveVersion: number | null;
        draftUpdatedAt: string | null;
      }>();
      expect(body.liveVersion).toBe(1);
      expect(body.draft.values['/::hero::title']).toBe('One');
      expect(body.live?.values['/::hero::title']).toBe('One');
      expect(body.draftUpdatedAt).toBe('2026-07-24T08:02:11.000Z');
      await app.close();
    });

    it('saves only the fields it was given', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'PUT',
        url: `/projects/${PROJECT_ID}/admin/content`,
        headers: auth(),
        payload: { changes: [{ path: '/::hero::title', value: 'Two' }] },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ ok: boolean; draft: ContentDoc; updatedAt: string }>();
      expect(body.ok).toBe(true);
      expect(body.draft.values['/::hero::title']).toBe('Two');
      expect(body.draft.values['/::hero::body']).toBe('Body');
      expect(typeof body.updatedAt).toBe('string');
      await app.close();
    });

    it('400s an unknown field path', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'PUT',
        url: `/projects/${PROJECT_ID}/admin/content`,
        headers: auth(),
        payload: { changes: [{ path: '/::nope::nope', value: 'x' }] },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('VALIDATION_FAILED');
      // Nothing was written.
      expect(fake.current.state.draft?.values['/::hero::title']).toBe('One');
      await app.close();
    });

    it('400s a non-string value and an over-long value', async () => {
      const app = await buildApp();
      const nonString = await app.inject({
        method: 'PUT',
        url: `/projects/${PROJECT_ID}/admin/content`,
        headers: auth(),
        payload: { changes: [{ path: '/::hero::title', value: 42 }] },
      });
      expect(nonString.statusCode).toBe(400);

      const tooLong = await app.inject({
        method: 'PUT',
        url: `/projects/${PROJECT_ID}/admin/content`,
        headers: auth(),
        payload: { changes: [{ path: '/::hero::title', value: 'x'.repeat(21) }] },
      });
      expect(tooLong.statusCode).toBe(400);
      expect(tooLong.json<{ message: string }>().message).toContain('at most 20');
      await app.close();
    });

    it('400s an empty or malformed changes list', async () => {
      const app = await buildApp();
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/projects/${PROJECT_ID}/admin/content`,
            headers: auth(),
            payload: { changes: [] },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/projects/${PROJECT_ID}/admin/content`,
            headers: auth(),
            payload: {},
          })
        ).statusCode,
      ).toBe(400);
      await app.close();
    });
  });

  describe('publish, versions and rollback', () => {
    it('publishes the draft, lists it, and rolls back to the previous version', async () => {
      const app = await buildApp({ tier: 'business' });

      await app.inject({
        method: 'PUT',
        url: `/projects/${PROJECT_ID}/admin/content`,
        headers: auth(),
        payload: { changes: [{ path: '/::hero::title', value: 'Two' }] },
      });

      const published = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/publish`,
        headers: auth(),
        payload: { label: 'Autumn copy' },
      });
      expect(published.statusCode).toBe(200);
      const version = published.json<{ ok: boolean; version: { version: number; label: string | null } }>();
      expect(version.ok).toBe(true);
      expect(version.version.version).toBe(2);
      expect(version.version.label).toBe('Autumn copy');

      const versions = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/versions`,
        headers: auth(),
      });
      const list = versions.json<{ versions: { version: number }[]; liveVersion: number }>();
      expect(list.versions.map((v) => v.version)).toEqual([2, 1]);
      expect(list.liveVersion).toBe(2);

      const rolled = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/rollback`,
        headers: auth(),
        payload: { version: 1 },
      });
      expect(rolled.statusCode).toBe(200);
      const rollback = rolled.json<{ ok: boolean; liveVersion: number; draft: ContentDoc }>();
      expect(rollback.liveVersion).toBe(1);
      expect(rollback.draft.values['/::hero::title']).toBe('One');

      // Rolling forward again still works — nothing was deleted.
      const forward = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/rollback`,
        headers: auth(),
        payload: { version: 2 },
      });
      expect(forward.json<{ liveVersion: number }>().liveVersion).toBe(2);
      await app.close();
    });

    it('404s a rollback to a version that does not exist', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/rollback`,
        headers: auth(),
        payload: { version: 99 },
      });
      expect(res.statusCode).toBe(404);
      await app.close();
    });

    it('400s a rollback with no usable version number', async () => {
      const app = await buildApp();
      for (const payload of [{}, { version: 'two' }, { version: 0 }, { version: 1.5 }]) {
        const res = await app.inject({
          method: 'POST',
          url: `/projects/${PROJECT_ID}/admin/rollback`,
          headers: auth(),
          payload,
        });
        expect(res.statusCode).toBe(400);
      }
      await app.close();
    });
  });

  describe('the per-project provisioning check', () => {
    it('reports provisioned:false on entitlement when the schema has no manifest row', async () => {
      fake.current = createFakeAdminSql(emptyFakeState());
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ enabled: boolean; provisioned: boolean }>();
      expect(body.enabled).toBe(true);
      expect(body.provisioned).toBe(false);
      await app.close();
    });

    it('reports provisioned:false on entitlement when md_admin does not exist at all', async () => {
      const state = emptyFakeState();
      state.provisioned = false;
      fake.current = createFakeAdminSql(state);
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ provisioned: boolean }>().provisioned).toBe(false);
      await app.close();
    });

    it('reports provisioned:false on entitlement when the project has no database', async () => {
      dsn.value = null;
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ provisioned: boolean }>().provisioned).toBe(false);
      await app.close();
    });

    it('409s a session mint with NOT_PROVISIONED instead of handing back a dead-end link', async () => {
      fake.current = createFakeAdminSql(emptyFakeState());
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/session`,
        headers: auth(PLATFORM_TOKEN),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('NOT_PROVISIONED');
      await app.close();
    });

    it('still mints a session when the project is provisioned', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/session`,
        headers: auth(PLATFORM_TOKEN),
      });
      expect(res.statusCode).toBe(200);
      await app.close();
    });
  });

  describe('the handoff handshake', () => {
    it('mints a single-use link the runtime can exchange', async () => {
      const app = await buildApp();
      const minted = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/session`,
        headers: auth(PLATFORM_TOKEN),
      });
      expect(minted.statusCode).toBe(200);
      const body = minted.json<{ url: string; panelUrl: string | null; expiresAt: string }>();
      // A preview suffix IS configured here, so the handoff rides the STABLE
      // per-project host — that is the URL the user ends up bookmarking once the
      // runtime strips `?token=`.
      expect(body.panelUrl).toBe(`https://admin-${PROJECT_ID}.preview.example.test`);
      expect(body.url).toContain(`${body.panelUrl}?token=`);

      const token = new URL(body.url).searchParams.get('token') ?? '';
      const verified = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/auth/verify`,
        headers: { authorization: `Bearer ${token}` },
        payload: { token },
      });
      expect(verified.statusCode).toBe(200);
      const result = verified.json<{
        ok: boolean;
        tier: string;
        userId: string;
        session: { token: string; expiresAt: string };
      }>();
      expect(result.ok).toBe(true);
      expect(result.tier).toBe('pro');
      expect(result.userId).toBe('user-1');
      expect(result.session.token).toContain(SESSION_PREFIX);
      await app.close();
    });

    it('exposes the stable panel URL on entitlement, so the dashboard can show it without spending a handoff', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(PLATFORM_TOKEN),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ panelUrl: string | null }>().panelUrl).toBe(
        `https://admin-${PROJECT_ID}.preview.example.test`,
      );
      await app.close();
    });

    it('401s a verify with no token in the body', async () => {
      const app = await buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/auth/verify`,
        headers: auth(),
        payload: {},
      });
      expect(res.statusCode).toBe(401);
      await app.close();
    });

    it('rejects a handoff token minted for another project', async () => {
      const app = await buildApp();
      const token = `${HANDOFF_PREFIX}user-1.${OTHER_PROJECT_ID}`;
      const res = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/auth/verify`,
        headers: { authorization: `Bearer ${token}` },
        payload: { token },
      });
      expect(res.statusCode).toBe(401);
      await app.close();
    });
  });

  it('emits errors as {code,message} at the top level for the runtime client', async () => {
    const app = await buildApp({ tier: 'free' });
    const res = await app.inject({
      method: 'GET',
      url: `/projects/${PROJECT_ID}/admin/entitlement`,
      headers: auth(),
    });
    const body = res.json<{ code: string; message: string; error: { code: string } }>();
    expect(body.code).toBe('PLAN_FEATURE_REQUIRED');
    expect(typeof body.message).toBe('string');
    // ...and nested, so the platform's own clients keep working.
    expect(body.error.code).toBe('PLAN_FEATURE_REQUIRED');
    await app.close();
  });

  describe('database management (/admin/db/*)', () => {
    const MENU_ITEMS = {
      name: 'menu_items',
      rowCount: 2,
      primaryKey: ['id'],
      columns: [
        {
          name: 'id',
          dataType: 'integer',
          isNullable: false,
          isPrimaryKey: true,
          hasDefault: true,
          isWritable: false,
          references: null,
        },
        {
          name: 'name',
          dataType: 'text',
          isNullable: false,
          isPrimaryKey: false,
          hasDefault: false,
          isWritable: true,
          references: null,
        },
      ],
    };

    it('exposes db.manage on entitlement only when the project has its own database', async () => {
      const app = await buildApp({ tier: 'pro' });
      const withDb = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(),
      });
      expect(withDb.json<{ capabilities: string[] }>().capabilities).toContain('db.manage');

      dsn.value = null;
      const withoutDb = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/entitlement`,
        headers: auth(),
      });
      expect(withoutDb.json<{ capabilities: string[] }>().capabilities).not.toContain('db.manage');
      await app.close();
    });

    it('403s a free plan before ever reaching the DB gate', async () => {
      const app = await buildApp({ tier: 'free' });
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/db/schema`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json<{ code: string }>().code).toBe('PLAN_FEATURE_REQUIRED');
      await app.close();
    });

    it('404s NOT_FOUND (never 403) for a paid-tier project with no database', async () => {
      dsn.value = null;
      const app = await buildApp({ tier: 'pro' });
      for (const req of [
        { method: 'GET' as const, url: `/projects/${PROJECT_ID}/admin/db/schema` },
        { method: 'GET' as const, url: `/projects/${PROJECT_ID}/admin/db/tables/menu_items/rows` },
        { method: 'POST' as const, url: `/projects/${PROJECT_ID}/admin/db/tables/menu_items/rows`, payload: { values: {} } },
        { method: 'PATCH' as const, url: `/projects/${PROJECT_ID}/admin/db/tables/menu_items/rows`, payload: { pk: {}, values: {} } },
        { method: 'DELETE' as const, url: `/projects/${PROJECT_ID}/admin/db/tables/menu_items/rows`, payload: { pk: {} } },
      ]) {
        const res = await app.inject({ ...req, headers: auth() });
        expect(res.statusCode).toBe(404);
        expect(res.json<{ code: string }>().code).toBe('NOT_FOUND');
      }
      await app.close();
    });

    it('serves the introspected schema in the wire shape', async () => {
      TABLES.current = [MENU_ITEMS] as never;
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/db/schema`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json<{ tables: Array<{ name: string; rowCount: number; columns: unknown[] }> }>();
      expect(body.tables).toHaveLength(1);
      expect(body.tables[0]).toMatchObject({ name: 'menu_items', rowCount: 2 });
      await app.close();
    });

    it('400s VALIDATION_FAILED for an unknown table', async () => {
      TABLES.current = [MENU_ITEMS] as never;
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/db/tables/not_a_table/rows`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('VALIDATION_FAILED');
      await app.close();
    });

    it('reads rows with the default PK order and pagination envelope', async () => {
      TABLES.current = [MENU_ITEMS] as never;
      dbPool.current = new FakePgPool((text) =>
        text.startsWith('SELECT * FROM')
          ? { rows: [{ id: 1, name: 'Margherita' }] }
          : { rows: [{ count: '2' }] },
      );
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'GET',
        url: `/projects/${PROJECT_ID}/admin/db/tables/menu_items/rows`,
        headers: auth(),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        rows: [{ id: 1, name: 'Margherita' }],
        total: 2,
        limit: 25,
        offset: 0,
      });
      await app.close();
    });

    it('inserts a row and returns {ok:true, row}', async () => {
      TABLES.current = [MENU_ITEMS] as never;
      dbPool.current = new FakePgPool(() => ({ rows: [{ id: 3, name: 'Salad' }], rowCount: 1 }));
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/db/tables/menu_items/rows`,
        headers: auth(),
        payload: { values: { name: 'Salad' } },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, row: { id: 3, name: 'Salad' } });
      await app.close();
    });

    it('400s VALIDATION_FAILED writing a generated/identity column', async () => {
      TABLES.current = [MENU_ITEMS] as never;
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'POST',
        url: `/projects/${PROJECT_ID}/admin/db/tables/menu_items/rows`,
        headers: auth(),
        payload: { values: { id: 99, name: 'Salad' } },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json<{ code: string }>().code).toBe('VALIDATION_FAILED');
      await app.close();
    });

    it('updates a row and returns {ok:true, row}', async () => {
      TABLES.current = [MENU_ITEMS] as never;
      dbPool.current = new FakePgPool(() => ({ rows: [{ id: 1, name: 'Renamed' }], rowCount: 1 }));
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'PATCH',
        url: `/projects/${PROJECT_ID}/admin/db/tables/menu_items/rows`,
        headers: auth(),
        payload: { pk: { id: 1 }, values: { name: 'Renamed' } },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, row: { id: 1, name: 'Renamed' } });
      await app.close();
    });

    it('404s NOT_FOUND when an update matches zero rows', async () => {
      TABLES.current = [MENU_ITEMS] as never;
      dbPool.current = new FakePgPool(() => ({ rows: [], rowCount: 0 }));
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'PATCH',
        url: `/projects/${PROJECT_ID}/admin/db/tables/menu_items/rows`,
        headers: auth(),
        payload: { pk: { id: 999 }, values: { name: 'Renamed' } },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json<{ code: string }>().code).toBe('NOT_FOUND');
      await app.close();
    });

    it('deletes a row and returns {ok:true}', async () => {
      TABLES.current = [MENU_ITEMS] as never;
      dbPool.current = new FakePgPool(() => ({ rows: [], rowCount: 1 }));
      const app = await buildApp({ tier: 'pro' });
      const res = await app.inject({
        method: 'DELETE',
        url: `/projects/${PROJECT_ID}/admin/db/tables/menu_items/rows`,
        headers: auth(),
        payload: { pk: { id: 1 } },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
      await app.close();
    });
  });
});
