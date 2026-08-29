// The two push doors — the browser's and the hub's — and the rule they must
// agree on: membership, then ownership. (T109.)

import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { createUserId } from '@vessel/shared';

const OWNER = '11111111-1111-4111-8111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';
const WORKSPACE = '33333333-3333-4333-8333-333333333333';
const SECRET = 'internal-shared-secret-for-the-test';

const hasAccessMock = vi.fn<[unknown, string, string], Promise<boolean>>();
vi.mock('../../team/membership.js', () => ({
  hasWorkspaceAccess: (db: unknown, ws: string, user: string) => hasAccessMock(db, ws, user),
}));

// The SERVICE is faked and the ERROR CLASS is real: every branch of the route's
// mapper is `instanceof ScmPushError`, so a fake throwing plain Errors would
// prove nothing about the mapping.
const pushMock = vi.fn<[Record<string, unknown>], Promise<unknown>>();
const configuredMock = vi.fn<[], boolean>(() => true);
vi.mock('../scm.service.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../scm.service.js');
  return {
    ...actual,
    ScmService: vi.fn().mockImplementation(() => ({
      push: pushMock,
      isGitHubConfigured: configuredMock,
    })),
  };
});

const { scmRoutes } = await import('../routes/scm.routes.js');
const { scmInternalRoutes } = await import('../routes/scm-internal.routes.js');
const { ScmPushError } = await import('../scm.service.js');

/** The error envelope these routes send, so a test reads it without `any`. */
interface ErrorBody {
  error: {
    code: string;
    message: string;
    findings?: { path: string; line: number; rule: string; preview: string }[];
  };
}

const errorBody = (res: { payload: string }): ErrorBody => JSON.parse(res.payload) as ErrorBody;

/** `workspaces.user_id = $2` is the ownership rule; the fake answers it for
 *  OWNER and for nobody else. */
function fakeDb(owner = OWNER): never {
  return {
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('user_id = $2')) {
        return { rows: params[1] === owner ? [{ one: 1 }] : [], rowCount: params[1] === owner ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    }),
  } as never;
}

async function buildPublic(userId = OWNER): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate('db', fakeDb());
  app.decorate('redis', {} as never);
  app.decorate('docker', {} as never);
  app.decorate('config', { github: { appId: 'x', privateKey: 'y' }, internal: {} } as never);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    request.userId = createUserId(userId);
  });
  await app.register(scmRoutes);
  await app.ready();
  return app;
}

async function buildInternal(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate('db', fakeDb());
  app.decorate('redis', {} as never);
  app.decorate('docker', {} as never);
  app.decorate('config', {
    github: { appId: 'x', privateKey: 'y' },
    internal: { sharedSecret: SECRET, mtlsEnabled: false },
  } as never);
  await app.register(scmInternalRoutes, { prefix: '/internal/workspaces' });
  await app.ready();
  return app;
}

beforeEach(() => {
  hasAccessMock.mockReset().mockResolvedValue(true);
  pushMock.mockReset().mockResolvedValue({
    workspaceId: WORKSPACE,
    remote: 'origin',
    branch: 'main',
    remoteRef: 'refs/heads/main',
    sha: 'abc1234',
    forced: false,
    scanned: 3,
  });
  configuredMock.mockReset().mockReturnValue(true);
});

// ─── the browser's door ──────────────────────────────────────────────────────

describe('POST /workspaces/:id/scm/push', () => {
  it('pushes for the owner', async () => {
    const app = await buildPublic(OWNER);
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE}/scm/push`,
      payload: {},
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ remoteRef: 'refs/heads/main', sha: 'abc1234', scanned: 3 });
    expect(pushMock).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: WORKSPACE, actingUserId: OWNER }),
    );
    await app.close();
  });

  it('404s a non-member, who must not learn the workspace exists', async () => {
    hasAccessMock.mockResolvedValue(false);
    const app = await buildPublic(MEMBER);
    const res = await app.inject({ method: 'POST', url: `/workspaces/${WORKSPACE}/scm/push`, payload: {} });

    expect(res.statusCode).toBe(404);
    expect(pushMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('403s a member who is not the owner — they already know it exists', async () => {
    // The one place this file departs from "404, never 403". A member can open,
    // read and edit this workspace; answering their push with "not found" would
    // send them looking for a workspace they are looking at.
    const app = await buildPublic(MEMBER);
    const res = await app.inject({ method: 'POST', url: `/workspaces/${WORKSPACE}/scm/push`, payload: {} });

    expect(res.statusCode).toBe(403);
    expect(errorBody(res).error.code).toBe('NOT_WORKSPACE_OWNER');
    expect(pushMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('renders SECRET_DETECTED as a 409 with the findings beside the code', async () => {
    pushMock.mockRejectedValue(
      new ScmPushError(409, 'SECRET_DETECTED', 'blocked', [
        { path: 'src/keys.ts', line: 12, rule: 'private_key', preview: 'const K = [REDACTED]' },
        { path: '.env', line: 3, rule: 'env_assignment', preview: 'AUTH_SECRET=[REDACTED]' },
      ]),
    );
    const app = await buildPublic(OWNER);
    const res = await app.inject({ method: 'POST', url: `/workspaces/${WORKSPACE}/scm/push`, payload: {} });

    expect(res.statusCode).toBe(409);
    const body = errorBody(res);
    expect(body.error.code).toBe('SECRET_DETECTED');
    // `error.findings`, NOT `error.details.errors` — the web client flattens the
    // latter into strings, which would turn a structured blocking list into prose.
    expect(body.error.findings).toHaveLength(2);
    expect(body.error.findings![0]).toEqual({
      path: 'src/keys.ts',
      line: 12,
      rule: 'private_key',
      preview: 'const K = [REDACTED]',
    });
    await app.close();
  });

  it('renders a missing GitHub App as 503 GITHUB_NOT_CONFIGURED with no findings key', async () => {
    pushMock.mockRejectedValue(
      new ScmPushError(503, 'GITHUB_NOT_CONFIGURED', 'no GitHub App on this deployment'),
    );
    const app = await buildPublic(OWNER);
    const res = await app.inject({ method: 'POST', url: `/workspaces/${WORKSPACE}/scm/push`, payload: {} });

    expect(res.statusCode).toBe(503);
    expect(errorBody(res).error.code).toBe('GITHUB_NOT_CONFIGURED');
    expect(errorBody(res).error).not.toHaveProperty('findings');
    await app.close();
  });

  it('drops a field it does not know rather than acting on it', async () => {
    // MEASURED, NOT ASSUMED. `additionalProperties: false` under Fastify's
    // default ajv (`removeAdditional`) STRIPS the field rather than answering
    // 400 — this test first asserted the 400 and was wrong. The property worth
    // pinning is the one that survives either behaviour: an invented
    // `force: true` cannot reach the service and turn a push into a force-push.
    const app = await buildPublic(OWNER);
    const res = await app.inject({
      method: 'POST',
      url: `/workspaces/${WORKSPACE}/scm/push`,
      payload: { remote: 'origin', force: true },
    });

    expect(res.statusCode).toBe(200);
    const sent = pushMock.mock.calls[0]![0];
    expect(sent).not.toHaveProperty('force');
    expect(sent.remote).toBe('origin');
    await app.close();
  });
});

describe('GET /workspaces/:id/scm', () => {
  it('says what the deployment can do without attempting a push', async () => {
    // A Push button that is always enabled and always answers 503 teaches
    // people to ignore it.
    configuredMock.mockReturnValue(false);
    const app = await buildPublic(OWNER);
    const res = await app.inject({ method: 'GET', url: `/workspaces/${WORKSPACE}/scm` });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ pushConfigured: false, canPush: true, secretScan: 'pre-push' });
    expect(pushMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('reports canPush:false for a member who is not the owner', async () => {
    const app = await buildPublic(MEMBER);
    const res = await app.inject({ method: 'GET', url: `/workspaces/${WORKSPACE}/scm` });
    expect(res.json()).toMatchObject({ canPush: false });
    await app.close();
  });
});

// ─── the hub's door ──────────────────────────────────────────────────────────

describe('POST /internal/workspaces/:id/scm/push', () => {
  it('401s without the internal secret, before the body schema is consulted', async () => {
    const app = await buildInternal();
    const res = await app.inject({
      method: 'POST',
      url: `/internal/workspaces/${WORKSPACE}/scm/push`,
      payload: { nonsense: true },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('400s when the hub forgot to name an actor', async () => {
    const app = await buildInternal();
    const res = await app.inject({
      method: 'POST',
      url: `/internal/workspaces/${WORKSPACE}/scm/push`,
      headers: { 'x-internal-token': SECRET },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'missing_acting_user' });
    await app.close();
  });

  it('pushes on behalf of the named owner', async () => {
    const app = await buildInternal();
    const res = await app.inject({
      method: 'POST',
      url: `/internal/workspaces/${WORKSPACE}/scm/push`,
      headers: { 'x-internal-token': SECRET, 'x-acting-user-id': OWNER },
      payload: { branch: 'main' },
    });

    expect(res.statusCode).toBe(200);
    expect(pushMock).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: WORKSPACE, actingUserId: OWNER, branch: 'main' }),
    );
    await app.close();
  });

  it('does NOT widen to membership — a room is not consent to spend the owner’s token', async () => {
    // Its sibling `workspace-internal.routes.ts` DOES widen stop/resume from
    // owner-only to membership. This one must not: the push writes to a
    // repository that is the owner's, under their installation.
    const app = await buildInternal();
    const res = await app.inject({
      method: 'POST',
      url: `/internal/workspaces/${WORKSPACE}/scm/push`,
      headers: { 'x-internal-token': SECRET, 'x-acting-user-id': MEMBER },
      payload: {},
    });
    expect(res.statusCode).toBe(403);
    expect(pushMock).not.toHaveBeenCalled();
    await app.close();
  });

  it('404s an actor with no access, exactly as the public door does', async () => {
    hasAccessMock.mockResolvedValue(false);
    const app = await buildInternal();
    const res = await app.inject({
      method: 'POST',
      url: `/internal/workspaces/${WORKSPACE}/scm/push`,
      headers: { 'x-internal-token': SECRET, 'x-acting-user-id': MEMBER },
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });

  it('relays the findings so the hub can put them on the socket', async () => {
    pushMock.mockRejectedValue(
      new ScmPushError(409, 'SECRET_DETECTED', 'blocked', [
        { path: '.env', line: 1, rule: 'env_assignment', preview: 'AUTH_SECRET=[REDACTED]' },
      ]),
    );
    const app = await buildInternal();
    const res = await app.inject({
      method: 'POST',
      url: `/internal/workspaces/${WORKSPACE}/scm/push`,
      headers: { 'x-internal-token': SECRET, 'x-acting-user-id': OWNER },
      payload: {},
    });

    expect(res.statusCode).toBe(409);
    const finding = errorBody(res).error.findings![0]!;
    // Relayed REDACTED. A scan whose report is itself a leak is worse than none.
    expect(finding.preview).not.toMatch(/[A-Za-z0-9]{24,}/);
    expect(finding).toMatchObject({ path: '.env', line: 1 });
    await app.close();
  });
});
