// Integration tests for GitHub App routes
//
// Focused on the install/setup auth-state flow that previously allowed an
// attacker to plant an installation_id and have it linked to whichever
// authenticated user happened to follow the redirect next. The fix:
//   1. /install issues a single-use state token bound to the initiating user
//   2. /setup REQUIRES that state to upsert anything

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';

// ── Module mocks ──────────────────────────────────────────────────────────────

vi.mock('../../src/services/github/github.service.js', () => ({
  GitHubService: vi.fn().mockImplementation(() => ({
    initiateConnection:    vi.fn(),
    handleCallback:        vi.fn(),
    initiateAppInstall:    vi.fn(),
    handleSetupRedirect:   vi.fn(),
    handleWebhook:         vi.fn(),
    createRepository:      vi.fn(),
    pushCode:              vi.fn(),
    getStatus:             vi.fn(),
    disconnect:            vi.fn(),
  })),
}));

// ── Imports after mocks ───────────────────────────────────────────────────────

import { githubRoutes } from '../../src/services/github/routes/github.routes.js';
import { GitHubService } from '../../src/services/github/github.service.js';
import { GitHubInstallStateError } from '../../src/services/github/utils/github-errors.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

type MockGitHubService = {
  initiateConnection:  ReturnType<typeof vi.fn>;
  handleCallback:      ReturnType<typeof vi.fn>;
  initiateAppInstall:  ReturnType<typeof vi.fn>;
  handleSetupRedirect: ReturnType<typeof vi.fn>;
  handleWebhook:       ReturnType<typeof vi.fn>;
  createRepository:    ReturnType<typeof vi.fn>;
  pushCode:            ReturnType<typeof vi.fn>;
  getStatus:           ReturnType<typeof vi.fn>;
  disconnect:          ReturnType<typeof vi.fn>;
};

function getMockGitHubSvc(): MockGitHubService {
  const Mock = vi.mocked(GitHubService);
  const result = Mock.mock.results[Mock.mock.results.length - 1];
  return result.value as unknown as MockGitHubService;
}

async function buildApp(opts: { authenticated?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  app.decorate('db', {} as Pool);
  app.decorate('redis', {} as Redis);
  app.decorate('config', {
    github: {
      frontendUrl: 'https://app.test.local',
      appSlug: 'microdolphin-dev',
    },
  });

  // Map domain errors to status codes (mirrors the production error plugin's
  // contract: 400 for install-state errors).
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof GitHubInstallStateError) {
      return reply.status(400).send({ error: err.message });
    }
    const withStatus = err as { statusCode?: number };
    return reply.status(withStatus.statusCode ?? 500).send({ error: err.message });
  });

  app.decorate('authenticate', async (request: FastifyRequest, reply) => {
    if (opts.authenticated === false) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (request as any).userId = 'user-test-id';
  });

  await app.register(githubRoutes, { prefix: '/github' });
  await app.ready();
  return app;
}

// ═════════════════════════════════════════════════════════════════════════════
// GET /github/install
// ═════════════════════════════════════════════════════════════════════════════

describe('GET /github/install', () => {
  let app: FastifyInstance;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await app?.close();
  });

  it('returns 401 without auth', async () => {
    app = await buildApp({ authenticated: false });

    const res = await app.inject({ method: 'GET', url: '/github/install' });

    expect(res.statusCode).toBe(401);
  });

  it('returns { url } JSON with state when authenticated', async () => {
    app = await buildApp({ authenticated: true });
    const svc = getMockGitHubSvc();
    svc.initiateAppInstall.mockResolvedValue(
      'https://github.com/apps/microdolphin-dev/installations/new?state=abc123',
    );

    const res = await app.inject({ method: 'GET', url: '/github/install' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ url: 'https://github.com/apps/microdolphin-dev/installations/new?state=abc123' });
    // /install now accepts optional projectId + session query params. When both
    // are absent the route forwards `undefined` for each so the service applies
    // its no-return-trip default.
    expect(svc.initiateAppInstall).toHaveBeenCalledWith('user-test-id', undefined, undefined);
  });

  it('forwards ?projectId and ?session through to the service', async () => {
    app = await buildApp({ authenticated: true });
    const svc = getMockGitHubSvc();
    svc.initiateAppInstall.mockResolvedValue('https://github.com/apps/x/installations/new?state=s');

    const res = await app.inject({ method: 'GET', url: '/github/install?projectId=proj-1&session=sess-9' });

    expect(res.statusCode).toBe(200);
    expect(svc.initiateAppInstall).toHaveBeenCalledWith('user-test-id', 'proj-1', 'sess-9');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// GET /github/setup
// ═════════════════════════════════════════════════════════════════════════════

describe('GET /github/setup', () => {
  let app: FastifyInstance;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await app?.close();
  });

  // P1-27 (Phase 2, entry 13): /setup is a browser-navigation redirect target,
  // not an XHR endpoint — a raw JSON 400 mid-navigation is a dead end. Install-
  // state errors now redirect to the frontend's failure card instead.
  it('redirects to the failure card when state query param is missing', async () => {
    app = await buildApp();
    const svc = getMockGitHubSvc();
    svc.handleSetupRedirect.mockRejectedValue(
      new GitHubInstallStateError('Missing install state token.'),
    );

    const res = await app.inject({
      method: 'GET',
      url: '/github/setup?installation_id=12345&setup_action=install',
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers['location']).toBe('https://app.test.local/github/connected?error=install_incomplete');
    // Service is invoked with state=undefined, and should reject — never silently upsert.
    expect(svc.handleSetupRedirect).toHaveBeenCalledWith(12345, 'install', undefined);
  });

  it('redirects to the failure card when state is invalid / unknown', async () => {
    app = await buildApp();
    const svc = getMockGitHubSvc();
    svc.handleSetupRedirect.mockRejectedValue(
      new GitHubInstallStateError('Install state expired or invalid.'),
    );

    const res = await app.inject({
      method: 'GET',
      url: '/github/setup?installation_id=12345&setup_action=install&state=forged',
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers['location']).toBe('https://app.test.local/github/connected?error=install_incomplete');
  });

  it('passes state through to the service and redirects on success', async () => {
    app = await buildApp();
    const svc = getMockGitHubSvc();
    svc.handleSetupRedirect.mockResolvedValue(
      'https://app.test.local/dashboard?github=connected',
    );

    const res = await app.inject({
      method: 'GET',
      url: '/github/setup?installation_id=42&setup_action=update&state=valid-state',
    });

    expect(res.statusCode).toBe(302);
    expect(res.headers['location']).toBe('https://app.test.local/dashboard?github=connected');
    expect(svc.handleSetupRedirect).toHaveBeenCalledWith(42, 'update', 'valid-state');
  });

  it('does NOT use request.userId as the trust anchor — only the state', async () => {
    // Even if a user happens to be authenticated when GitHub redirects back,
    // the route must pass `state` (not the cookie userId) to the service.
    app = await buildApp({ authenticated: true });
    const svc = getMockGitHubSvc();
    svc.handleSetupRedirect.mockResolvedValue(
      'https://app.test.local/github/connect',
    );

    await app.inject({
      method: 'GET',
      url: '/github/setup?installation_id=99&setup_action=install&state=the-real-state',
    });

    const calledWith = svc.handleSetupRedirect.mock.calls[0];
    expect(calledWith?.[2]).toBe('the-real-state');
    // The third positional arg must NOT be a userId — it's the state token.
    expect(calledWith?.[2]).not.toBe('user-test-id');
  });
});
