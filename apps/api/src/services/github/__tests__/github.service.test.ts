// Unit tests for GitHubService
// Uses vi.fn() mocks for Pool, Redis, and fetch

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../../config/index.js';
import { GitHubService } from '../github.service.js';
import {
  GitHubInstallStateError,
  GitHubNotConnectedError,
  GitHubWebhookSignatureError,
} from '../utils/github-errors.js';

// ─── Generate a test RSA key pair ────────────────────────────────────────────

const { privateKey: TEST_PRIVATE_KEY_OBJ, publicKey: TEST_PUBLIC_KEY_OBJ } =
  generateKeyPairSync('rsa', { modulusLength: 2048 });

const TEST_PRIVATE_KEY_PEM = TEST_PRIVATE_KEY_OBJ.export({
  type: 'pkcs8',
  format: 'pem',
}) as string;

const TEST_PUBLIC_KEY_PEM = TEST_PUBLIC_KEY_OBJ.export({
  type: 'spki',
  format: 'pem',
}) as string;

// ─── Mock builders ────────────────────────────────────────────────────────────

function makeConfig(overrides: Partial<AppConfig['github']> = {}): AppConfig {
  return {
    server: { port: 3000, host: '0.0.0.0', env: 'test', corsOrigins: 'http://localhost:5173', proxyHops: 1 },
    database: { url: 'postgres://localhost/test' },
    redis: { url: 'redis://localhost' },
    jwt: { publicKey: '', accessExpiryMs: 0, issuer: 'test' },
    rateLimit: { max: 100, windowMs: 60000 },
    logging: { level: 'silent' },
    minio: { endpoint: '', accessKey: '', secretKey: '', bucket: '' },
    supabase: {
      s3Endpoint: '',
      s3Region: '',
      s3AccessKeyId: '',
      s3SecretAccessKey: '',
      bucket: '',
      presignedUrlExpires: 3600,
    },
    docker: {
      socketPath: '',
      memoryLimit: 0,
      cpuQuota: 0,
      containerTtlMinutes: 0,
      previewPortMin: 0,
      previewPortMax: 0,
      previewHost: '',
      previewBaseUrl: '',
      maxConcurrency: 1,
      buildTimeoutSeconds: 60,
      cleanupIntervalSeconds: 60,
      previewTokenSecret: '',
      sandboxNetworkName: 'vessel_sandbox',
      egressProxy: '',
      egressProxyEnforced: false,
      gvisorRuntimeName: '',
      seccompProfilePath: '',
      apparmorProfileName: '',
      coreServicesUrl: '',
      backendPortMin: 9100,
      backendPortMax: 9999,
      warmPoolTargetSize: 0,
      warmPoolRefillPolicy: 'on_demand',
      maxConcurrentRefills: 10,
      poolSafetyCheckIntervalS: 30,
      coldStartFallback: true,
      coldStartMaxWaitMs: 15000,
      inactivityStopMinutes: 15,
    },
    billing: {
      pricing: {
        marginBps: 3000,
        costCentsPerCredit: 4,
        minCredits: 1,
        maxCredits: 100,
        antonFallbackCostCents: 5,
        meteredMode: 'full',
      },
    },
    github: {
      appId: 'test-app-id',
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      privateKey: TEST_PRIVATE_KEY_PEM,
      webhookSecret: 'test-webhook-secret',
      appSlug: 'microdolphin-dev',
      tokenEncryptionKey: Buffer.alloc(32).toString('base64'),
      callbackUrl: 'https://api.test.local/github/callback',
      frontendUrl: 'https://app.test.local',
      ...overrides,
    },
    openrouter: {
      apiKey: '',
      model: '',
      classifierModel: '',
      url: '',
      timeoutMs: 0,
    },
  } as AppConfig;
}

type QueryResult = { rows: unknown[]; rowCount: number; command: string; oid: number; fields: unknown[] };

function makeDb(): Pool {
  return {
    query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0, command: '', oid: 0, fields: [] } as QueryResult),
  } as unknown as Pool;
}

function makeRedis(): Redis {
  return {
    get: vi.fn(),
    set: vi.fn(),
    setex: vi.fn(),
    del: vi.fn(),
  } as unknown as Redis;
}

function makeLog(): FastifyBaseLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
    level: 'silent',
  } as unknown as FastifyBaseLogger;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('GitHubService', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  // ─── generateJWT ────────────────────────────────────────────────────────────

  describe('generateJWT()', () => {
    it('returns a valid RS256 JWT with correct claims', () => {
      const config = makeConfig();
      const service = new GitHubService(makeDb(), makeRedis(), config, makeLog());

      const token = service.generateJWT();
      expect(typeof token).toBe('string');

      const decoded = jwt.verify(token, TEST_PUBLIC_KEY_PEM, { algorithms: ['RS256'] }) as Record<string, unknown>;
      expect(decoded['iss']).toBe('test-app-id');
      expect(typeof decoded['iat']).toBe('number');
      expect(typeof decoded['exp']).toBe('number');

      const now = Math.floor(Date.now() / 1000);
      expect(decoded['iat'] as number).toBeLessThanOrEqual(now);
      expect(decoded['exp'] as number).toBeGreaterThan(now);
      // exp should be ~10 minutes from now
      expect((decoded['exp'] as number) - now).toBeLessThanOrEqual(600);
    });

    it('throws GitHubNotConnectedError when private key is empty', () => {
      const config = makeConfig({ privateKey: '' });
      const service = new GitHubService(makeDb(), makeRedis(), config, makeLog());

      expect(() => service.generateJWT()).toThrow(GitHubNotConnectedError);
    });
  });

  // ─── getInstallationToken ────────────────────────────────────────────────────

  describe('getInstallationToken()', () => {
    it('returns cached token from Redis when present', async () => {
      const redis = makeRedis();
      vi.mocked(redis.get).mockResolvedValue('cached-token-xyz');

      const service = new GitHubService(makeDb(), redis, makeConfig(), makeLog());
      const token = await service.getInstallationToken(12345);

      expect(token).toBe('cached-token-xyz');
      expect(redis.get).toHaveBeenCalledWith('github:token:12345');
      // fetch should not have been called
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('calls GitHub API when token is not in Redis cache', async () => {
      const redis = makeRedis();
      vi.mocked(redis.get).mockResolvedValue(null);
      vi.mocked(redis.setex).mockResolvedValue('OK');

      const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();
      fetchMock.mockResolvedValue({
        ok: true,
        headers: new Headers({
          'X-RateLimit-Remaining': '4999',
          'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 3600),
        }),
        json: async () => ({ token: 'fresh-installation-token', expires_at: expiresAt }),
      });

      const service = new GitHubService(makeDb(), redis, makeConfig(), makeLog());
      const token = await service.getInstallationToken(12345);

      expect(token).toBe('fresh-installation-token');
      expect(redis.setex).toHaveBeenCalled();
      const setexCall = vi.mocked(redis.setex).mock.calls[0];
      expect(setexCall?.[0]).toBe('github:token:12345');
      expect(setexCall?.[2]).toBe('fresh-installation-token');
    });

    it('does not cache (but still returns the token) when expires_at is garbage', async () => {
      const redis = makeRedis();
      vi.mocked(redis.get).mockResolvedValue(null);
      vi.mocked(redis.setex).mockResolvedValue('OK');
      const log = makeLog();

      // A missing/garbage expires_at makes the TTL NaN; the guard must skip the
      // setex (which would otherwise re-mint every call) and log the anomaly,
      // while still returning the freshly-minted token to the caller.
      fetchMock.mockResolvedValue({
        ok: true,
        headers: new Headers({
          'X-RateLimit-Remaining': '4999',
          'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 3600),
        }),
        json: async () => ({ token: 'fresh-token', expires_at: 'not-a-real-date' }),
      });

      const service = new GitHubService(makeDb(), redis, makeConfig(), log);
      const token = await service.getInstallationToken(12345);

      expect(token).toBe('fresh-token');
      expect(redis.setex).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ installationId: 12345 }),
        'installation_token_uncacheable_ttl',
      );
    });
  });

  // ─── initiateConnection ───────────────────────────────────────────────────

  describe('initiateConnection()', () => {
    it('stores a JSON state payload in Redis with 600s TTL and returns correct URL', async () => {
      const redis = makeRedis();
      vi.mocked(redis.setex).mockResolvedValue('OK');

      const service = new GitHubService(makeDb(), redis, makeConfig(), makeLog());
      const url = await service.initiateConnection('user-uuid-123');

      // initiateConnection now writes the same JSON payload shape as
      // initiateAppInstall (mirrors it) so an OAuth-only (re)connect can also
      // carry an optional return-trip target. handleCallback already parses
      // both this shape and the legacy plain-string form.
      expect(redis.setex).toHaveBeenCalledOnce();
      const setexCall = vi.mocked(redis.setex).mock.calls[0];
      expect(setexCall?.[0]).toMatch(/^github:oauth:state:/);
      expect(setexCall?.[1]).toBe(600);
      expect(JSON.parse(String(setexCall?.[2]))).toEqual({
        userId: 'user-uuid-123',
        returnProjectId: null,
        returnSessionId: null,
      });

      // Verify URL
      const parsed = new URL(url);
      expect(parsed.hostname).toBe('github.com');
      expect(parsed.pathname).toBe('/login/oauth/authorize');
      expect(parsed.searchParams.get('client_id')).toBe('test-client-id');
      expect(parsed.searchParams.get('state')).toBeTruthy();
      expect(parsed.searchParams.get('allow_signup')).toBe('false');
    });

    it('carries optional returnProjectId / returnSessionId through the state payload', async () => {
      const redis = makeRedis();
      vi.mocked(redis.setex).mockResolvedValue('OK');

      const service = new GitHubService(makeDb(), redis, makeConfig(), makeLog());
      await service.initiateConnection('user-uuid-123', 'proj-1', 'sess-9');

      const setexCall = vi.mocked(redis.setex).mock.calls[0];
      expect(JSON.parse(String(setexCall?.[2]))).toEqual({
        userId: 'user-uuid-123',
        returnProjectId: 'proj-1',
        returnSessionId: 'sess-9',
      });
    });
  });

  // ─── handleWebhook ────────────────────────────────────────────────────────

  describe('handleWebhook()', () => {
    it('throws GitHubWebhookSignatureError for invalid signature', async () => {
      const service = new GitHubService(makeDb(), makeRedis(), makeConfig(), makeLog());

      const payload = Buffer.from(JSON.stringify({ action: 'created' }));
      await expect(
        service.handleWebhook(payload, 'sha256=invalidsignature', 'installation'),
      ).rejects.toThrow(GitHubWebhookSignatureError);
    });

    it('processes valid webhook without throwing', async () => {
      const { createHmac } = await import('node:crypto');
      const webhookSecret = 'test-webhook-secret';
      const db = makeDb();
      const log = makeLog();

      // Mock DB to return null (installation not found — safe to skip)
      vi.mocked(db.query).mockResolvedValue({ rows: [], rowCount: 0, command: '', oid: 0, fields: [] } as unknown as never);

      const service = new GitHubService(db, makeRedis(), makeConfig({ webhookSecret }), log);

      const payloadObj = {
        action: 'deleted',
        installation: { id: 99999, account: { login: 'testuser', type: 'User' } },
      };
      const payloadBuffer = Buffer.from(JSON.stringify(payloadObj));
      const signature =
        'sha256=' +
        createHmac('sha256', webhookSecret).update(payloadBuffer).digest('hex');

      // Should not throw — just log
      await expect(
        service.handleWebhook(payloadBuffer, signature, 'installation'),
      ).resolves.toBeUndefined();
    });
  });

  // ─── getStatus ────────────────────────────────────────────────────────────

  describe('getStatus()', () => {
    it('returns connected=false when no installation found', async () => {
      const db = makeDb();
      vi.mocked(db.query).mockResolvedValue({ rows: [], rowCount: 0, command: '', oid: 0, fields: [] } as unknown as never);

      const service = new GitHubService(db, makeRedis(), makeConfig(), makeLog());
      const status = await service.getStatus('non-existent-user');

      expect(status.connected).toBe(false);
      expect(status.status).toBeNull();
      expect(status.githubUsername).toBeNull();
      expect(status.repoCount).toBe(0);
      expect(status.hasUserAccessToken).toBe(false);
    });
  });

  // ─── disconnect ───────────────────────────────────────────────────────────

  describe('disconnect()', () => {
    it('updates installation status and deletes Redis token', async () => {
      const db = makeDb();
      const redis = makeRedis();

      const fakeInstallation = {
        id: 'uuid-install-1',
        user_id: 'uuid-user-1',
        installation_id: '42',
        github_username: 'octocat',
        github_email: null,
        account_type: 'user',
        permissions: null,
        repository_selection: 'all',
        status: 'active',
        user_access_token_encrypted: null,
        installed_at: new Date(),
        updated_at: new Date(),
      };

      // First query: findInstallationByUserId
      vi.mocked(db.query)
        .mockResolvedValueOnce({ rows: [fakeInstallation], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as unknown as never)
        // Second query: updateInstallationStatus
        .mockResolvedValueOnce({ rows: [], rowCount: 1, command: 'UPDATE', oid: 0, fields: [] } as unknown as never);

      vi.mocked(redis.del).mockResolvedValue(1);

      const service = new GitHubService(db, redis, makeConfig(), makeLog());
      await service.disconnect('uuid-user-1');

      expect(db.query).toHaveBeenCalledTimes(2);
      expect(redis.del).toHaveBeenCalledWith('github:token:42');
    });

    it('throws GitHubNotConnectedError when no installation found', async () => {
      const db = makeDb();
      vi.mocked(db.query).mockResolvedValue({ rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as unknown as never);

      const service = new GitHubService(db, makeRedis(), makeConfig(), makeLog());
      await expect(service.disconnect('no-user')).rejects.toThrow(GitHubNotConnectedError);
    });
  });

  // ─── initiateAppInstall ──────────────────────────────────────────────────────

  describe('initiateAppInstall()', () => {
    it('stores state in Redis bound to userId and returns the GitHub install URL with state', async () => {
      const redis = makeRedis();
      vi.mocked(redis.setex).mockResolvedValue('OK');

      const service = new GitHubService(makeDb(), redis, makeConfig(), makeLog());
      const url = await service.initiateAppInstall('uuid-user-9');

      // initiateAppInstall now writes the same JSON payload to BOTH the
      // install:state and oauth:state Redis keys so either return-trip
      // (/setup or /callback) finds it. GitHub redirects to /callback when
      // the App is configured with "Request OAuth during install" — that's
      // the case the original single-key write missed.
      expect(redis.setex).toHaveBeenCalledTimes(2);
      const calls = vi.mocked(redis.setex).mock.calls;
      const installCall = calls.find((c) => String(c[0]).startsWith('github:install:state:'));
      const oauthCall = calls.find((c) => String(c[0]).startsWith('github:oauth:state:'));
      expect(installCall).toBeDefined();
      expect(oauthCall).toBeDefined();
      const expectedPayload = { userId: 'uuid-user-9', returnProjectId: null, returnSessionId: null };
      expect(installCall?.[1]).toBe(600);
      expect(JSON.parse(String(installCall?.[2]))).toEqual(expectedPayload);
      expect(oauthCall?.[1]).toBe(600);
      expect(JSON.parse(String(oauthCall?.[2]))).toEqual(expectedPayload);

      const parsed = new URL(url);
      expect(parsed.hostname).toBe('github.com');
      expect(parsed.pathname).toBe('/apps/microdolphin-dev/installations/new');
      const stateInUrl = parsed.searchParams.get('state');
      expect(stateInUrl).toBeTruthy();
      // The state in the URL must match the state stored under both Redis keys
      expect(installCall?.[0]).toBe(`github:install:state:${stateInUrl}`);
      expect(oauthCall?.[0]).toBe(`github:oauth:state:${stateInUrl}`);
    });

    it('rejects an empty userId', async () => {
      const service = new GitHubService(makeDb(), makeRedis(), makeConfig(), makeLog());
      await expect(service.initiateAppInstall('')).rejects.toThrow();
    });

    it('carries a partial-gen returnSessionId through the install state payload', async () => {
      const redis = makeRedis();
      vi.mocked(redis.setex).mockResolvedValue('OK');

      const service = new GitHubService(makeDb(), redis, makeConfig(), makeLog());
      await service.initiateAppInstall('uuid-user-9', undefined, 'sess-abc');

      const calls = vi.mocked(redis.setex).mock.calls;
      const installCall = calls.find((c) => String(c[0]).startsWith('github:install:state:'));
      expect(JSON.parse(String(installCall?.[2]))).toEqual({
        userId: 'uuid-user-9',
        returnProjectId: null,
        returnSessionId: 'sess-abc',
      });
    });
  });

  // ─── listBranches ─────────────────────────────────────────────────────────────

  describe('listBranches()', () => {
    const activeInstallationRow = {
      id: 'inst-1',
      user_id: 'u1',
      installation_id: '42',
      github_username: 'octo',
      github_email: null,
      account_type: 'user',
      permissions: null,
      repository_selection: 'all',
      status: 'active',
      user_access_token_encrypted: null,
      installed_at: new Date(),
      updated_at: new Date(),
    };

    it('maps the GitHub branches response and hits the branches endpoint', async () => {
      const db = makeDb();
      const redis = makeRedis();
      // getTokenForUser → findInstallationByUserId returns an active installation
      vi.mocked(db.query).mockResolvedValue({
        rows: [activeInstallationRow],
        rowCount: 1,
        command: 'SELECT',
        oid: 0,
        fields: [],
      } as unknown as never);
      // getInstallationToken → cached token (no token fetch)
      vi.mocked(redis.get).mockResolvedValue('cached-token');
      // the branches fetch
      fetchMock.mockResolvedValue({
        ok: true,
        headers: new Headers(),
        json: async () => [
          { name: 'main', commit: { sha: 'abc123', url: 'u1' }, protected: true },
          { name: 'dev', commit: { sha: 'def456', url: 'u2' }, protected: false },
        ],
      });

      const service = new GitHubService(db, redis, makeConfig(), makeLog());
      const branches = await service.listBranches('u1', 'octocat', 'hello-world');

      expect(branches).toEqual([
        { name: 'main', protected: true, commitSha: 'abc123' },
        { name: 'dev', protected: false, commitSha: 'def456' },
      ]);
      const calledUrl = String(fetchMock.mock.calls[0]?.[0]);
      expect(calledUrl).toContain('/repos/octocat/hello-world/branches');
    });

    it('does not 500 the list when a branch entry is missing commit/sha', async () => {
      const db = makeDb();
      const redis = makeRedis();
      vi.mocked(db.query).mockResolvedValue({
        rows: [activeInstallationRow],
        rowCount: 1,
        command: 'SELECT',
        oid: 0,
        fields: [],
      } as unknown as never);
      vi.mocked(redis.get).mockResolvedValue('cached-token');
      // The middle entry is malformed (no `commit`); the last has `commit` but no
      // `sha`. The old `branch.commit.sha` threw on the first bad element and
      // 500'd the whole branches response.
      fetchMock.mockResolvedValue({
        ok: true,
        headers: new Headers(),
        json: async () => [
          { name: 'main', commit: { sha: 'abc123', url: 'u1' }, protected: true },
          { name: 'broken', protected: false },
          { name: 'half', commit: { url: 'u3' }, protected: false },
        ],
      });

      const service = new GitHubService(db, redis, makeConfig(), makeLog());
      const branches = await service.listBranches('u1', 'octocat', 'hello-world');

      // Every branch survives; the malformed ones degrade to an empty commitSha.
      expect(branches).toEqual([
        { name: 'main', protected: true, commitSha: 'abc123' },
        { name: 'broken', protected: false, commitSha: '' },
        { name: 'half', protected: false, commitSha: '' },
      ]);
    });

    it('throws GitHubNotConnectedError when there is no active installation', async () => {
      const db = makeDb();
      vi.mocked(db.query).mockResolvedValue({
        rows: [],
        rowCount: 0,
        command: 'SELECT',
        oid: 0,
        fields: [],
      } as unknown as never);

      const service = new GitHubService(db, makeRedis(), makeConfig(), makeLog());
      await expect(service.listBranches('u1', 'o', 'r')).rejects.toThrow(
        GitHubNotConnectedError,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  // ─── handleCallback ──────────────────────────────────────────────────────────

  describe('handleCallback()', () => {
    function ghJsonRes(obj: unknown) {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers(),
        json: async () => obj,
        text: async () => JSON.stringify(obj),
      };
    }

    it('defaults a missing profile.type to "user" instead of throwing in the callback', async () => {
      const redis = makeRedis();
      // CSRF state resolves to a plain userId (legacy /connect flow).
      vi.mocked(redis.get).mockResolvedValue('uuid-user-1');
      vi.mocked(redis.del).mockResolvedValue(1);

      // Profile omits `type` entirely — the old profile.type.toLowerCase() threw
      // here and 500'd the whole OAuth callback.
      fetchMock.mockImplementation((url: string, init?: { method?: string }) => {
        const u = String(url);
        if (u.includes('/login/oauth/access_token')) {
          return Promise.resolve(ghJsonRes({ access_token: 'user-access-token' }));
        }
        if (u.endsWith('/user')) {
          return Promise.resolve(ghJsonRes({ id: 1, login: 'octocat', name: null, email: null }));
        }
        if (u.endsWith('/user/emails')) {
          return Promise.resolve(ghJsonRes([{ email: 'o@e.com', primary: true, verified: true }]));
        }
        if (u.includes('/installation')) {
          return Promise.resolve(ghJsonRes({ id: 555 }));
        }
        throw new Error(`unexpected fetch: ${init?.method ?? 'GET'} ${u}`);
      });

      const service = new GitHubService(makeDb(), redis, makeConfig(), makeLog());
      const upsertSpy = vi
        .spyOn(service['repo'], 'upsertInstallation')
        .mockResolvedValue(undefined as unknown as never);

      const result = await service.handleCallback('oauth-code', 'state-token');

      expect(result).toEqual({ returnProjectId: null, returnSessionId: null });
      // The installation is still upserted, with accountType defaulted to 'user'.
      expect(upsertSpy).toHaveBeenCalledWith(
        expect.objectContaining({ githubUsername: 'octocat', accountType: 'user' }),
      );
    });
  });

  // ─── handleSetupRedirect ─────────────────────────────────────────────────────

  describe('handleSetupRedirect()', () => {
    it('throws GitHubInstallStateError when state is missing', async () => {
      const service = new GitHubService(makeDb(), makeRedis(), makeConfig(), makeLog());
      await expect(
        service.handleSetupRedirect(12345, 'install', undefined),
      ).rejects.toThrow(GitHubInstallStateError);
    });

    it('throws GitHubInstallStateError when state is not in Redis', async () => {
      const redis = makeRedis();
      vi.mocked(redis.get).mockResolvedValue(null);

      const service = new GitHubService(makeDb(), redis, makeConfig(), makeLog());
      await expect(
        service.handleSetupRedirect(12345, 'install', 'unknown-state'),
      ).rejects.toThrow(GitHubInstallStateError);
    });

    it('throws GitHubInstallStateError when bound userId in Redis is empty', async () => {
      const redis = makeRedis();
      // State exists, but the value (userId) is an empty string — refuse to write
      vi.mocked(redis.get).mockResolvedValue('');

      const service = new GitHubService(makeDb(), redis, makeConfig(), makeLog());
      await expect(
        service.handleSetupRedirect(12345, 'install', 'state-with-empty-user'),
      ).rejects.toThrow(GitHubInstallStateError);
    });

    it('rejects non-positive installation_id', async () => {
      const redis = makeRedis();
      vi.mocked(redis.get).mockResolvedValue('uuid-user-1');

      const service = new GitHubService(makeDb(), redis, makeConfig(), makeLog());
      await expect(
        service.handleSetupRedirect(0, 'install', 'good-state'),
      ).rejects.toThrow(GitHubInstallStateError);
      await expect(
        service.handleSetupRedirect(Number.NaN, 'install', 'good-state'),
      ).rejects.toThrow(GitHubInstallStateError);
      await expect(
        service.handleSetupRedirect(-5, 'install', 'good-state'),
      ).rejects.toThrow(GitHubInstallStateError);
    });

    it('upserts installation linked to bound userId, deletes state, returns connect redirect for install', async () => {
      const redis = makeRedis();
      const db = makeDb();
      vi.mocked(redis.get).mockResolvedValue('uuid-user-7');
      vi.mocked(redis.del).mockResolvedValue(1);

      // findInstallationByInstallationId — return existing record so we exercise the link path
      const fakeRow = {
        id: 'uuid-install-x',
        user_id: 'attacker-or-bot',
        installation_id: '12345',
        github_username: 'octo',
        github_email: null,
        account_type: 'user',
        permissions: null,
        repository_selection: 'all',
        status: 'active',
        user_access_token_encrypted: null,
        installed_at: new Date(),
        updated_at: new Date(),
      };
      vi.mocked(db.query)
        // findInstallationByInstallationId
        .mockResolvedValueOnce({ rows: [fakeRow], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as unknown as never)
        // findInstallationByUserId — the caller's own OAuth row proves they are `octo`
        .mockResolvedValueOnce({ rows: [{ ...fakeRow, id: 'uuid-own', user_id: 'uuid-user-7', installation_id: '0', github_username: 'Octo' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as unknown as never)
        // upsertInstallation
        .mockResolvedValueOnce({ rows: [{ ...fakeRow, user_id: 'uuid-user-7' }], rowCount: 1, command: 'INSERT', oid: 0, fields: [] } as unknown as never);

      const service = new GitHubService(db, redis, makeConfig(), makeLog());
      const url = await service.handleSetupRedirect(12345, 'install', 'good-state');

      // State must have been consumed
      expect(redis.del).toHaveBeenCalledWith('github:install:state:good-state');

      // Upsert must use the bound userId, not the existing one
      const upsertCall = vi.mocked(db.query).mock.calls[2];
      expect(upsertCall).toBeDefined();
      const upsertParams = upsertCall?.[1] as unknown as unknown[];
      expect(upsertParams[0]).toBe('uuid-user-7');
      expect(upsertParams[1]).toBe(12345);

      // For setup_action=install, redirect to /github/connect
      expect(url).toBe('https://app.test.local/github/connect');
    });

    it("refuses to re-point somebody else's installation at a caller who is not that GitHub account", async () => {
      const redis = makeRedis();
      const db = makeDb();
      vi.mocked(redis.get).mockResolvedValue('uuid-attacker');
      vi.mocked(redis.del).mockResolvedValue(1);
      const victimRow = {
        id: 'uuid-install-v', user_id: 'uuid-victim', installation_id: '12345',
        github_username: 'victim', github_email: null, account_type: 'user',
        permissions: null, repository_selection: 'all', status: 'active',
        user_access_token_encrypted: null, installed_at: new Date(), updated_at: new Date(),
      };
      vi.mocked(db.query)
        .mockResolvedValueOnce({ rows: [victimRow], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as unknown as never)
        // the attacker's own row is a different GitHub account
        .mockResolvedValueOnce({ rows: [{ ...victimRow, user_id: 'uuid-attacker', installation_id: '777', github_username: 'attacker' }], rowCount: 1, command: 'SELECT', oid: 0, fields: [] } as unknown as never);

      const service = new GitHubService(db, redis, makeConfig(), makeLog());
      await expect(
        service.handleSetupRedirect(12345, 'install', 'attacker-state'),
      ).rejects.toThrow(GitHubInstallStateError);
      // two reads, and no write
      expect(vi.mocked(db.query).mock.calls).toHaveLength(2);
    });

    it('returns dashboard redirect for setup_action other than install', async () => {
      const redis = makeRedis();
      const db = makeDb();
      vi.mocked(redis.get).mockResolvedValue('uuid-user-8');
      vi.mocked(redis.del).mockResolvedValue(1);
      // findInstallationByInstallationId returns null — service skips the link branch
      vi.mocked(db.query).mockResolvedValue({ rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as unknown as never);

      const service = new GitHubService(db, redis, makeConfig(), makeLog());
      const url = await service.handleSetupRedirect(99, 'update', 'good-state-2');

      expect(url).toBe('https://app.test.local/dashboard?github=connected');
    });

    it('redirects into the import wizard when the state carries a returnSessionId', async () => {
      const redis = makeRedis();
      const db = makeDb();
      vi.mocked(redis.get).mockResolvedValue(
        JSON.stringify({ userId: 'uuid-user-5', returnProjectId: 'proj-1', returnSessionId: 'sess-xyz' }),
      );
      vi.mocked(redis.del).mockResolvedValue(1);
      // findInstallationByInstallationId returns null — skip the link branch.
      vi.mocked(db.query).mockResolvedValue({ rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as unknown as never);

      const service = new GitHubService(db, redis, makeConfig(), makeLog());
      const url = await service.handleSetupRedirect(777, 'install', 'state-with-session');

      // Session takes priority over projectId — resume the wizard at the session.
      expect(url).toBe('https://app.test.local/import?session=sess-xyz&gh=just-connected');
    });

    it('state is single-use — second call with same state fails', async () => {
      const redis = makeRedis();
      const db = makeDb();
      // First call: state present
      // Second call: state was consumed, get returns null
      vi.mocked(redis.get)
        .mockResolvedValueOnce('uuid-user-1')
        .mockResolvedValueOnce(null);
      vi.mocked(redis.del).mockResolvedValue(1);
      vi.mocked(db.query).mockResolvedValue({ rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as unknown as never);

      const service = new GitHubService(db, redis, makeConfig(), makeLog());
      await service.handleSetupRedirect(123, 'install', 'one-shot');
      await expect(
        service.handleSetupRedirect(123, 'install', 'one-shot'),
      ).rejects.toThrow(GitHubInstallStateError);
    });
  });

  describe('pushToBranch()', () => {
    function jsonRes(obj: unknown, opts: { ok?: boolean; status?: number } = {}) {
      return {
        ok: opts.ok ?? true,
        status: opts.status ?? 200,
        statusText: (opts.status ?? 200) === 422 ? 'Unprocessable Entity' : 'OK',
        headers: new Headers(),
        json: async () => obj,
        text: async () => JSON.stringify(obj),
      };
    }

    function wireService(): GitHubService {
      const service = new GitHubService(makeDb(), makeRedis(), makeConfig(), makeLog());
      vi.spyOn(service['repo'], 'findInstallationByUserId').mockResolvedValue({
        status: 'active',
        installationId: 99,
        githubUsername: 'alice',
        githubEmail: 'alice@example.com',
      } as unknown as never);
      vi.spyOn(service['repo'], 'findRepoByProjectId').mockResolvedValue({
        repoFullName: 'octo/app',
        defaultBranch: 'main',
      } as unknown as never);
      vi.spyOn(service as unknown as { getInstallationToken: () => Promise<string> }, 'getInstallationToken')
        .mockResolvedValue('tok-123');
      return service;
    }

    it('forks from the base sha, builds a tree with deletion entries, and creates the branch', async () => {
      const captured: { tree?: any; commit?: any; refs: any[] } = { refs: [] };
      let blobN = 0;
      fetchMock.mockImplementation((url: string, init?: any) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(init.body) : undefined;
        if (u.includes('/git/commits/') && method === 'GET') return Promise.resolve(jsonRes({ tree: { sha: 'base-tree-sha' } }));
        if (u.endsWith('/git/blobs') && method === 'POST') return Promise.resolve(jsonRes({ sha: `blob-${blobN++}` }));
        if (u.endsWith('/git/trees') && method === 'POST') { captured.tree = body; return Promise.resolve(jsonRes({ sha: 'new-tree-sha' })); }
        if (u.endsWith('/git/commits') && method === 'POST') { captured.commit = body; return Promise.resolve(jsonRes({ sha: 'new-commit-sha', html_url: 'https://github.com/octo/app/commit/new-commit-sha' })); }
        if (u.endsWith('/git/refs') && method === 'POST') { captured.refs.push(body); return Promise.resolve(jsonRes({})); }
        throw new Error(`unexpected fetch: ${method} ${u}`);
      });

      const service = wireService();
      const files = new Map([
        ['src/page.tsx', { content: 'export default 1' }],
        ['src/lib.ts', { content: 'x' }],
      ]);
      const result = await service.pushToBranch({
        userId: 'u1',
        projectId: 'p1',
        baseSha: '7fd1a60bdeadbeef',
        gap: 'web_frontend',
        slug: 'My App!',
        files,
        deletions: ['old/legacy.ts'],
        commitMessage: 'add frontend',
      });

      // Forks from the RECORDED base commit (not the live default tip).
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/git/commits/7fd1a60bdeadbeef'),
        expect.anything(),
      );
      // Tree: 2 blob additions + 1 deletion entry (sha:null), on the base tree.
      expect(captured.tree.base_tree).toBe('base-tree-sha');
      expect(captured.tree.tree.find((e: any) => e.path === 'old/legacy.ts').sha).toBeNull();
      expect(captured.tree.tree.filter((e: any) => e.sha !== null)).toHaveLength(2);
      // Commit forks from base; committer is the bot, author is the user.
      expect(captured.commit.parents).toEqual(['7fd1a60bdeadbeef']);
      expect(captured.commit.committer.name).toBe('microdolphin-dev[bot]');
      expect(captured.commit.author.name).toBe('alice');
      // Branch CREATE (not update) with the microdolphin/<gap>-<slug>-<8sha> name.
      expect(captured.refs[0].ref).toBe('refs/heads/microdolphin/web-frontend-my-app-7fd1a60b');
      expect(captured.refs[0].sha).toBe('new-commit-sha');
      expect(result).toMatchObject({
        sha: 'new-commit-sha',
        branch: 'microdolphin/web-frontend-my-app-7fd1a60b',
        filesChanged: 3,
        baseSha: '7fd1a60bdeadbeef',
      });
    });

    it('suffixes the branch name on collision (422 Reference already exists)', async () => {
      let refAttempt = 0;
      fetchMock.mockImplementation((url: string, init?: any) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/git/commits/') && method === 'GET') return Promise.resolve(jsonRes({ tree: { sha: 't' } }));
        if (u.endsWith('/git/blobs')) return Promise.resolve(jsonRes({ sha: 'b' }));
        if (u.endsWith('/git/trees')) return Promise.resolve(jsonRes({ sha: 'nt' }));
        if (u.endsWith('/git/commits') && method === 'POST') return Promise.resolve(jsonRes({ sha: 'nc', html_url: 'h' }));
        if (u.endsWith('/git/refs')) {
          refAttempt++;
          if (refAttempt === 1) return Promise.resolve(jsonRes({ message: 'Reference already exists' }, { ok: false, status: 422 }));
          return Promise.resolve(jsonRes({}));
        }
        throw new Error(`unexpected: ${method} ${u}`);
      });
      const service = wireService();
      const result = await service.pushToBranch({
        userId: 'u1',
        projectId: 'p1',
        baseSha: 'abcdef12',
        gap: 'web_backend',
        slug: 'app',
        files: new Map([['a.ts', { content: 'x' }]]),
        commitMessage: 'm',
      });
      expect(refAttempt).toBe(2);
      expect(result.branch).toBe('microdolphin/web-backend-app-abcdef12-2');
    });

    it('throws GitHubNotConnectedError when there is no active installation', async () => {
      const service = new GitHubService(makeDb(), makeRedis(), makeConfig(), makeLog());
      vi.spyOn(service['repo'], 'findInstallationByUserId').mockResolvedValue(null as unknown as never);
      await expect(
        service.pushToBranch({
          userId: 'u1',
          projectId: 'p1',
          baseSha: 'a',
          gap: 'web_frontend',
          slug: 'app',
          files: new Map(),
          commitMessage: 'm',
        }),
      ).rejects.toThrow(GitHubNotConnectedError);
    });

    // The pre-push gate blocked BEFORE any network call, but the error it threw
    // carried no statusCode — so Fastify's handler logged a 500 "Unhandled error"
    // and the /import session reported a retryable failure for something that can
    // never succeed on a retry.
    it('a secret-scan block is a 422 domain error, not a 500, and is NOT retryable', async () => {
      const service = wireService();
      await expect(
        service.pushToBranch({
          userId: 'u1',
          projectId: 'p1',
          baseSha: 'abcdef12',
          gap: 'web_backend',
          slug: 'app',
          files: new Map([['src/config.ts', { content: 'const k = "sk-or-v1-abcdef0123456789abcdef";' }]]),
          commitMessage: 'm',
        }),
      ).rejects.toMatchObject({
        name: 'GitHubSecretScanError',
        statusCode: 422,
        code: 'SECRET_DETECTED',
        details: { retryable: false },
      });
    });

    it('a lockfile full of npm integrity digests does NOT block the push', async () => {
      fetchMock.mockImplementation((url: string, init?: any) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/git/commits/') && method === 'GET') return Promise.resolve(jsonRes({ tree: { sha: 'bt' } }));
        if (u.endsWith('/git/blobs')) return Promise.resolve(jsonRes({ sha: 'b1' }));
        if (u.endsWith('/git/trees')) return Promise.resolve(jsonRes({ sha: 'nt' }));
        if (u.endsWith('/git/commits')) return Promise.resolve(jsonRes({ sha: 'nc', html_url: 'h' }));
        if (u.endsWith('/git/refs')) return Promise.resolve(jsonRes({}));
        throw new Error(`unexpected: ${method} ${u}`);
      });
      const service = wireService();
      const lock =
        '{"packages":{"node_modules/react":{"integrity":' +
        '"sha512-wS+hAgJShR0KhEvPJArfuPVN1+Hz1t0Y6n5jLrGQbkb4urgPE/0Rve+1kMB1v/oWgHgm4WIcV+i7F2pTVj+2iQ=="}}}';
      const result = await service.pushToBranch({
        userId: 'u1',
        projectId: 'p1',
        baseSha: 'abcdef12',
        gap: 'web_backend',
        slug: 'app',
        files: new Map([['mobile-app/package-lock.json', { content: lock }]]),
        commitMessage: 'm',
      });
      expect(result.branch).toContain('microdolphin/');
    });
  });

  describe('openPullRequest()', () => {
    function jsonRes(obj: unknown, opts: { ok?: boolean; status?: number } = {}) {
      return {
        ok: opts.ok ?? true,
        status: opts.status ?? 200,
        statusText: (opts.status ?? 200) === 403 ? 'Forbidden' : 'OK',
        headers: new Headers(),
        json: async () => obj,
        text: async () => JSON.stringify(obj),
      };
    }

    function wireService(): GitHubService {
      const service = new GitHubService(makeDb(), makeRedis(), makeConfig(), makeLog());
      vi.spyOn(service['repo'], 'findInstallationByUserId').mockResolvedValue({
        status: 'active',
        installationId: 99,
        githubUsername: 'alice',
        githubEmail: 'alice@example.com',
      } as unknown as never);
      vi.spyOn(service['repo'], 'findRepoByProjectId').mockResolvedValue({
        repoFullName: 'octo/app',
        defaultBranch: 'main',
      } as unknown as never);
      vi.spyOn(service as unknown as { getInstallationToken: () => Promise<string> }, 'getInstallationToken')
        .mockResolvedValue('tok-123');
      return service;
    }

    const args = {
      userId: 'u1',
      projectId: 'p1',
      head: 'microdolphin/web-frontend-app-7fd1a60b',
      base: 'main',
      title: 'Add frontend',
      body: 'Builds the missing frontend.',
      commitSha: 'commit-sha-1',
      filesNew: 5,
      filesModified: 1,
      filesDeleted: 2,
    };

    it('opens a PR and returns a pull_request delivery', async () => {
      let prBody: any;
      fetchMock.mockImplementation((url: string, init?: any) => {
        const u = String(url);
        if (u.endsWith('/pulls') && (init?.method ?? 'GET') === 'POST') {
          prBody = JSON.parse(init.body);
          return Promise.resolve(jsonRes({ html_url: 'https://github.com/octo/app/pull/7', number: 7 }));
        }
        throw new Error(`unexpected fetch: ${u}`);
      });
      const delivery = await wireService().openPullRequest(args);
      expect(prBody).toMatchObject({ head: args.head, base: 'main', title: 'Add frontend' });
      expect(delivery).toEqual({
        mode: 'pull_request',
        branch: args.head,
        commit_sha: 'commit-sha-1',
        pr_url: 'https://github.com/octo/app/pull/7',
        pr_number: 7,
        compare_url: 'https://github.com/octo/app/compare/main...microdolphin%2Fweb-frontend-app-7fd1a60b',
        files_new: 5,
        files_modified: 1,
        files_deleted: 2,
      });
    });

    it('falls back to branch_only + compare link when the App lacks PR permission (403)', async () => {
      fetchMock.mockImplementation((url: string) => {
        const u = String(url);
        if (u.endsWith('/pulls')) {
          return Promise.resolve(jsonRes({ message: 'Resource not accessible by integration' }, { ok: false, status: 403 }));
        }
        throw new Error(`unexpected fetch: ${u}`);
      });
      const delivery = await wireService().openPullRequest(args);
      expect(delivery.mode).toBe('branch_only');
      expect(delivery.pr_url).toBeNull();
      expect(delivery.pr_number).toBeNull();
      expect(delivery.compare_url).toBe('https://github.com/octo/app/compare/main...microdolphin%2Fweb-frontend-app-7fd1a60b');
      expect(delivery.branch).toBe(args.head);
    });

    it('rethrows a non-permission error (e.g. 422 no commits between)', async () => {
      fetchMock.mockImplementation((url: string) => {
        const u = String(url);
        if (u.endsWith('/pulls')) {
          return Promise.resolve(jsonRes({ message: 'No commits between main and the branch' }, { ok: false, status: 422 }));
        }
        throw new Error(`unexpected fetch: ${u}`);
      });
      await expect(wireService().openPullRequest(args)).rejects.toThrow(/422/);
    });
  });
});
