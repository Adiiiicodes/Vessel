// Comprehensive unit tests for VercelService
// All external I/O (fetch, DB, Redis, S3) is mocked — no network calls.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomBytes, createCipheriv } from 'node:crypto';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { S3Client } from '@aws-sdk/client-s3';
import { VercelService } from '../../../src/services/vercel/vercel.service.js';
import {
  VercelNotConnectedError,
  VercelApiError,
  VercelNoGitHubRepoError,
} from '../../../src/services/vercel/utils/vercel-errors.js';
import type { AppConfig } from '../../../src/config/index.js';

// ── Constants ─────────────────────────────────────────────────────────────────

const ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Encrypt a token the same way VercelService does internally. */
function encrypt(token: string, keyBase64 = ENCRYPTION_KEY): string {
  const key = Buffer.from(keyBase64, 'base64');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(token, 'utf-8'), cipher.final()]);
  return iv.toString('hex') + ':' + cipher.getAuthTag().toString('hex') + ':' + enc.toString('hex');
}

/** Minimal installation DB row. */
function installationRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'inst-1',
    user_id: 'user-1',
    vercel_user_id: 'vuid-1',
    vercel_username: 'alice',
    vercel_email: 'alice@example.com',
    team_id: null,
    access_token_encrypted: encrypt('real-vercel-token'),
    status: 'active',
    connected_at: new Date('2024-01-01'),
    updated_at: new Date('2024-01-01'),
    ...overrides,
  };
}

/** Minimal vercel project DB row. */
function projectRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'vp-1',
    user_id: 'user-1',
    project_id: 'proj-1',
    vercel_project_id: 'prj_abc',
    vercel_project_name: 'my-app',
    github_repo_full_name: 'alice/my-app',
    framework: null,
    root_directory: 'frontend',
    created_at: new Date('2024-01-01'),
    ...overrides,
  };
}

/** Minimal deployment DB row. */
function deploymentRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'dep-1',
    user_id: 'user-1',
    project_id: 'proj-1',
    vercel_project_id: 'prj_abc',
    vercel_deployment_id: 'dpl_1',
    deployment_url: 'https://my-app.vercel.app',
    git_commit_sha: 'abc123',
    git_branch: 'main',
    status: 'BUILDING',
    error_message: null,
    created_at: new Date('2024-01-01'),
    updated_at: new Date('2024-01-01'),
    ...overrides,
  };
}

/** Build a DB mock whose query() responds with rows in sequence. */
function makeSequentialDb(...rowSets: (Record<string, unknown> | Record<string, unknown>[])[]) {
  let call = 0;
  return {
    query: vi.fn().mockImplementation(() => {
      const set = rowSets[call] ?? [];
      call++;
      const rows = Array.isArray(set) ? set : [set];
      return Promise.resolve({ rows });
    }),
  } as unknown as Pool;
}

function makeRedis(overrides: Partial<Record<string, ReturnType<typeof vi.fn>>> = {}): Redis {
  return {
    setex: vi.fn().mockResolvedValue('OK'),
    get: vi.fn().mockResolvedValue(null),
    del: vi.fn().mockResolvedValue(1),
    ...overrides,
  } as unknown as Redis;
}

function makeConfig(vercelOverrides: Partial<AppConfig['vercel']> = {}): AppConfig {
  return {
    vercel: {
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      tokenEncryptionKey: ENCRYPTION_KEY,
      backendUrl: 'http://localhost:3000',
      callbackUrl: 'http://localhost:3000/vercel/callback',
      ...vercelOverrides,
    },
    github: { frontendUrl: 'http://localhost:5173' },
    supabase: { bucket: 'test-bucket' },
  } as unknown as AppConfig;
}

function makeLog(): FastifyBaseLogger {
  return {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(),
    debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
    child: vi.fn(), level: 'silent',
  } as unknown as FastifyBaseLogger;
}

function makeS3(): S3Client {
  return { send: vi.fn() } as unknown as S3Client;
}

/** Vercel API deployment response shape. */
function apiDeployment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uid: 'dpl_1',
    url: 'my-app.vercel.app',
    state: 'QUEUED',
    meta: { githubCommitSha: 'abc123', githubCommitRef: 'main' },
    ...overrides,
  };
}

// ── Test setup ────────────────────────────────────────────────────────────────

let mockFetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockFetch = vi.fn();
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// ═══════════════════════════════════════════════════════════════════════════════
// initiateConnection
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelService.initiateConnection()', () => {
  it('stores state in Redis under vercel:oauth:state: prefix with 600s TTL and userId as value', async () => {
    const redis = makeRedis();
    const service = new VercelService(makeSequentialDb(), redis, makeConfig(), makeLog(), makeS3());

    await service.initiateConnection('user-uuid-42');

    expect(redis.setex).toHaveBeenCalledOnce();
    const [key, ttl, value] = (redis.setex as ReturnType<typeof vi.fn>).mock.calls[0] as [string, number, string];
    expect(key).toMatch(/^vercel:oauth:state:[0-9a-f]{64}$/);
    expect(ttl).toBe(600);
    expect(value).toBe('user-uuid-42');
  });

  it('returns a URL pointing to vercel.com/oauth/authorize', async () => {
    const service = new VercelService(makeSequentialDb(), makeRedis(), makeConfig(), makeLog(), makeS3());
    const url = await service.initiateConnection('user-1');
    const parsed = new URL(url);
    expect(parsed.hostname).toBe('vercel.com');
    expect(parsed.pathname).toBe('/oauth/authorize');
  });

  it('includes client_id matching config', async () => {
    const service = new VercelService(makeSequentialDb(), makeRedis(), makeConfig(), makeLog(), makeS3());
    const url = await service.initiateConnection('user-1');
    expect(new URL(url).searchParams.get('client_id')).toBe('test-client-id');
  });

  it('state in URL matches the key stored in Redis', async () => {
    const redis = makeRedis();
    const service = new VercelService(makeSequentialDb(), redis, makeConfig(), makeLog(), makeS3());
    const url = await service.initiateConnection('user-1');

    const urlState = new URL(url).searchParams.get('state');
    const [redisKey] = (redis.setex as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
    const storedState = redisKey.replace('vercel:oauth:state:', '');

    expect(urlState).toBe(storedState);
  });

  it('generates a unique state on every call', async () => {
    const service = new VercelService(makeSequentialDb(), makeRedis(), makeConfig(), makeLog(), makeS3());
    const urls = await Promise.all([1, 2, 3].map(() => service.initiateConnection('user-1')));
    const states = urls.map(u => new URL(u).searchParams.get('state'));
    expect(new Set(states).size).toBe(3);
  });

  it('does not include a scope param (Vercel grants all scopes by default)', async () => {
    const service = new VercelService(makeSequentialDb(), makeRedis(), makeConfig(), makeLog(), makeS3());
    const url = await service.initiateConnection('user-1');
    expect(new URL(url).searchParams.has('scope')).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// handleCallback
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelService.handleCallback()', () => {
  it('throws VercelApiError when state is not found in Redis', async () => {
    const redis = makeRedis({ get: vi.fn().mockResolvedValue(null) });
    const service = new VercelService(makeSequentialDb(), redis, makeConfig(), makeLog(), makeS3());
    await expect(service.handleCallback('code', 'stale-state')).rejects.toThrow(VercelApiError);
    await expect(service.handleCallback('code', 'stale-state')).rejects.toThrow('Invalid or expired OAuth state');
  });

  it('deletes the state key from Redis immediately after lookup', async () => {
    const redis = makeRedis({ get: vi.fn().mockResolvedValue('user-1') });
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ access_token: 'tok', user_id: 'vuid-1' }) })
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ user: { uid: 'vuid-1', username: 'alice', email: 'alice@test.com' } }) });

    const service = new VercelService(makeSequentialDb(), redis, makeConfig(), makeLog(), makeS3());
    await service.handleCallback('code', 'my-state');

    expect(redis.del).toHaveBeenCalledWith('vercel:oauth:state:my-state');
  });

  it('POSTs to the token endpoint with form-encoded body', async () => {
    const redis = makeRedis({ get: vi.fn().mockResolvedValue('user-1') });
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ access_token: 'tok', user_id: 'vuid-1' }) })
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ user: { uid: 'vuid-1', username: 'alice', email: 'alice@test.com' } }) });

    const service = new VercelService(makeSequentialDb(), redis, makeConfig(), makeLog(), makeS3());
    await service.handleCallback('mycode', 'my-state');

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v2/oauth/access_token');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');
    const body = init.body as string;
    expect(body).toContain('code=mycode');
    expect(body).toContain('client_id=test-client-id');
    expect(body).toContain('client_secret=test-client-secret');
    expect(body).toContain('redirect_uri=');
  });

  it('throws VercelApiError when token exchange returns non-2xx', async () => {
    const redis = makeRedis({ get: vi.fn().mockResolvedValue('user-1') });
    mockFetch.mockResolvedValueOnce({ ok: false, status: 400, statusText: 'Bad Request', text: vi.fn().mockResolvedValue('invalid_code') });

    const service = new VercelService(makeSequentialDb(), redis, makeConfig(), makeLog(), makeS3());
    await expect(service.handleCallback('bad-code', 'my-state')).rejects.toThrow(VercelApiError);
  });

  it('fetches user profile with Bearer token from the exchange response', async () => {
    const redis = makeRedis({ get: vi.fn().mockResolvedValue('user-1') });
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ access_token: 'secret-token', user_id: 'vuid-1' }) })
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ user: { uid: 'vuid-1', username: 'alice', email: 'a@b.com' } }) });

    const service = new VercelService(makeSequentialDb(), redis, makeConfig(), makeLog(), makeS3());
    await service.handleCallback('code', 'my-state');

    const [profileUrl, profileInit] = mockFetch.mock.calls[1] as [string, RequestInit];
    expect(profileUrl).toContain('/v2/user');
    expect((profileInit.headers as Record<string, string>)['Authorization']).toBe('Bearer secret-token');
  });

  it('stores an encrypted (non-plaintext) token in the DB', async () => {
    const redis = makeRedis({ get: vi.fn().mockResolvedValue('user-1') });
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ access_token: 'plaintext-token', user_id: 'vuid-1' }) })
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ user: { uid: 'vuid-1', username: 'alice', email: 'a@b.com' } }) });

    const db = makeSequentialDb(); // all queries return []
    const service = new VercelService(db, redis, makeConfig(), makeLog(), makeS3());
    await service.handleCallback('code', 'my-state');

    const upsertCall = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    const params = upsertCall[1];
    // 6th param is the encrypted token
    const storedToken = params[5] as string;
    expect(storedToken).not.toBe('plaintext-token');
    expect(storedToken).toMatch(/^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
  });

  it('saves team_id when present in token response', async () => {
    const redis = makeRedis({ get: vi.fn().mockResolvedValue('user-1') });
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ access_token: 'tok', user_id: 'vuid-1', team_id: 'team_xyz' }) })
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ user: { uid: 'vuid-1', username: 'alice', email: 'a@b.com' } }) });

    const db = makeSequentialDb();
    const service = new VercelService(db, redis, makeConfig(), makeLog(), makeS3());
    await service.handleCallback('code', 'my-state');

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[4]).toBe('team_xyz');
  });

  it('saves null team_id when not in token response', async () => {
    const redis = makeRedis({ get: vi.fn().mockResolvedValue('user-1') });
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ access_token: 'tok', user_id: 'vuid-1' }) })
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ user: { uid: 'vuid-1', username: 'alice', email: 'a@b.com' } }) });

    const db = makeSequentialDb();
    const service = new VercelService(db, redis, makeConfig(), makeLog(), makeS3());
    await service.handleCallback('code', 'my-state');

    const params = ((db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]])[1];
    expect(params[4]).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// getStatus
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelService.getStatus()', () => {
  it('returns { connected: false } when no installation exists', async () => {
    const service = new VercelService(makeSequentialDb([]), makeRedis(), makeConfig(), makeLog(), makeS3());
    const result = await service.getStatus('user-1');
    expect(result).toEqual({ connected: false });
  });

  it('returns connected=true with all fields when installation exists', async () => {
    const db = makeSequentialDb([installationRow()]);
    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    const result = await service.getStatus('user-1');

    expect(result.connected).toBe(true);
    expect(result.username).toBe('alice');
    expect(result.email).toBe('alice@example.com');
    expect(result.teamId).toBeNull();
    expect(result.connectedAt).toBeInstanceOf(Date);
  });

  it('omits email field when installation email is null', async () => {
    const db = makeSequentialDb([installationRow({ vercel_email: null })]);
    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    const result = await service.getStatus('user-1');

    expect(result.connected).toBe(true);
    expect('email' in result).toBe(false);
  });

  it('includes teamId when installation has a team', async () => {
    const db = makeSequentialDb([installationRow({ team_id: 'team_abc' })]);
    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    const result = await service.getStatus('user-1');

    expect(result.teamId).toBe('team_abc');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// disconnect
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelService.disconnect()', () => {
  it('calls deleteInstallationByUserId with the correct userId', async () => {
    // First query: findInstallationByUserId (returns a row); second: DELETE
    const db = makeSequentialDb([installationRow()], []);
    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    await service.disconnect('user-42');

    expect(db.query).toHaveBeenCalledTimes(2);
    const [sql, params] = (db.query as ReturnType<typeof vi.fn>).mock.calls[1] as [string, unknown[]];
    expect(sql).toMatch(/DELETE/i);
    expect(params[0]).toBe('user-42');
  });

  it('throws VercelNotConnectedError when no installation exists', async () => {
    const service = new VercelService(makeSequentialDb([]), makeRedis(), makeConfig(), makeLog(), makeS3());
    await expect(service.disconnect('ghost-user')).rejects.toThrow('Vercel account not connected');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// deployProject
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelService.deployProject()', () => {
  it('throws VercelNotConnectedError when no installation found', async () => {
    const db = makeSequentialDb([]);
    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    await expect(service.deployProject('user-1', 'proj-1')).rejects.toThrow(VercelNotConnectedError);
  });

  it('throws VercelNoGitHubRepoError when no GitHub repo linked', async () => {
    const db = makeSequentialDb([installationRow()], []);
    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    await expect(service.deployProject('user-1', 'proj-1')).rejects.toThrow(VercelNoGitHubRepoError);
  });

  it('creates a new Vercel project when none exists, with correct payload', async () => {
    const db = makeSequentialDb(
      [installationRow()],                                    // findInstallationByUserId
      [{ repo_full_name: 'alice/my-app', default_branch: 'main' }], // findGitHubRepoByProjectId
      [],                                                     // findVercelProjectByProjectId → none
      [],                                                     // upsertVercelProject
      [projectRow()],                                         // findVercelProjectByProjectId (re-fetch)
      [],                                                     // insertDeployment
    );
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ id: 'prj_abc', name: 'my-app', framework: null }) })
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ deployments: [apiDeployment()] }) });

    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    await service.deployProject('user-1', 'proj-1');

    const [createUrl, createInit] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(createUrl).toContain('/v9/projects');
    expect(createInit.method).toBe('POST');
    const body = JSON.parse(createInit.body as string);
    expect(body.gitRepository.repo).toBe('alice/my-app');
    expect(body.gitRepository.type).toBe('github');
    expect(body.rootDirectory).toBe('frontend');
  });

  it('sets framework in project creation payload when detected', async () => {
    const containerState = JSON.stringify({ projectId: 'proj-1', zipKey: 'proj-1.zip', generationId: 'g1', userId: 'user-1', status: 'running' });
    const redis = makeRedis({ get: vi.fn().mockResolvedValue(containerState) });

    // S3 returns a zip with a vite.config.ts entry
    const AdmZip = (await import('adm-zip')).default;
    const zip = new AdmZip();
    zip.addFile('frontend/vite.config.ts', Buffer.from('export default {}'));
    const zipBuffer = zip.toBuffer();

    const s3 = {
      send: vi.fn().mockResolvedValue({
        Body: (async function* () { yield zipBuffer; })(),
      }),
    } as unknown as S3Client;

    const db = makeSequentialDb(
      [installationRow()],
      [{ repo_full_name: 'alice/my-app', default_branch: 'main' }],
      [],
      [],
      [projectRow()],
      [],
    );
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ id: 'prj_abc', name: 'my-app', framework: null }) })
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ deployments: [apiDeployment()] }) });

    const service = new VercelService(db, redis, makeConfig(), makeLog(), s3);
    await service.deployProject('user-1', 'proj-1');

    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.framework).toBe('vite');
  });

  it('omits framework from project payload when detection returns null', async () => {
    const db = makeSequentialDb(
      [installationRow()],
      [{ repo_full_name: 'alice/my-app', default_branch: 'main' }],
      [], [], [projectRow()], [],
    );
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ id: 'prj_abc', name: 'my-app', framework: null }) })
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ deployments: [apiDeployment()] }) });

    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    await service.deployProject('user-1', 'proj-1');

    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.framework).toBeUndefined();
  });

  it('skips project creation when Vercel project already exists', async () => {
    const db = makeSequentialDb(
      [installationRow()],
      [{ repo_full_name: 'alice/my-app', default_branch: 'main' }],
      [projectRow()],    // findVercelProjectByProjectId → already exists
      [],                // insertDeployment
    );
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: vi.fn().mockResolvedValue({ deployments: [apiDeployment()] }),
    });

    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    await service.deployProject('user-1', 'proj-1');

    // Only one fetch call — the poll, not a POST /v9/projects
    expect(mockFetch).toHaveBeenCalledOnce();
    const [url] = mockFetch.mock.calls[0] as [string];
    expect(url).toContain('/v6/deployments');
  });

  it('falls back to manual trigger when poll returns no deployments', async () => {
    vi.useFakeTimers();
    try {
      const db = makeSequentialDb(
        [installationRow()],
        [{ repo_full_name: 'alice/my-app', default_branch: 'main' }],
        [], [], [projectRow()], [],
      );

      const emptyPoll = { ok: true, json: vi.fn().mockResolvedValue({ deployments: [] }) };
      const manualDeploy = { ok: true, json: vi.fn().mockResolvedValue(apiDeployment({ uid: 'dpl_manual' })) };

      mockFetch
        // POST /v9/projects — create project
        .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ id: 'prj_abc', name: 'my-app', framework: null }) })
        // GET /v6/deployments × 5 — all empty
        .mockResolvedValueOnce(emptyPoll)
        .mockResolvedValueOnce(emptyPoll)
        .mockResolvedValueOnce(emptyPoll)
        .mockResolvedValueOnce(emptyPoll)
        .mockResolvedValueOnce(emptyPoll)
        // POST /v13/deployments — manual trigger
        .mockResolvedValueOnce(manualDeploy);

      const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
      const resultPromise = service.deployProject('user-1', 'proj-1');

      // Advance through all 5 × 2s poll delays
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      const lastCall = mockFetch.mock.calls.at(-1) as [string, RequestInit];
      expect(lastCall[0]).toContain('/v13/deployments');
      expect(lastCall[1].method).toBe('POST');
      expect(result.vercelDeploymentId).toBe('dpl_manual');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stores deployment record with correct data including https:// prefix on URL', async () => {
    const db = makeSequentialDb(
      [installationRow()],
      [{ repo_full_name: 'alice/my-app', default_branch: 'main' }],
      [projectRow()],
      [],
    );
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: vi.fn().mockResolvedValue({ deployments: [apiDeployment({ url: 'my-app-xyz.vercel.app', state: 'BUILDING', meta: { githubCommitSha: 'sha999', githubCommitRef: 'main' } })] }),
    });

    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    await service.deployProject('user-1', 'proj-1');

    const insertCall = (db.query as ReturnType<typeof vi.fn>).mock.calls.at(-1) as [string, unknown[]];
    const params = insertCall[1];
    expect(params[4]).toBe('https://my-app-xyz.vercel.app'); // deploymentUrl
    expect(params[5]).toBe('sha999');                         // gitCommitSha
    expect(params[6]).toBe('main');                           // gitBranch
    expect(params[7]).toBe('BUILDING');                       // status
    expect(params[8]).toBeNull();                             // errorMessage
  });

  it('returns the correct DeployResult shape', async () => {
    const db = makeSequentialDb(
      [installationRow()],
      [{ repo_full_name: 'alice/my-app', default_branch: 'main' }],
      [projectRow()],
      [],
    );
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: vi.fn().mockResolvedValue({ deployments: [apiDeployment({ state: 'READY', url: 'live.vercel.app' })] }),
    });

    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    const result = await service.deployProject('user-1', 'proj-1');

    expect(result).toMatchObject({
      vercelProjectId: 'prj_abc',
      vercelDeploymentId: 'dpl_1',
      deploymentUrl: 'https://live.vercel.app',
      status: 'READY',
    });
  });

  it('throws VercelApiError when Vercel project creation returns non-2xx', async () => {
    const db = makeSequentialDb(
      [installationRow()],
      [{ repo_full_name: 'alice/my-app', default_branch: 'main' }],
      [],
    );
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 409,
      statusText: 'Conflict',
      text: vi.fn().mockResolvedValue('name already taken'),
    });

    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    await expect(service.deployProject('user-1', 'proj-1')).rejects.toThrow(VercelApiError);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// getDeploymentStatus
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelService.getDeploymentStatus()', () => {
  it('returns null when no deployment exists in DB', async () => {
    const service = new VercelService(makeSequentialDb([]), makeRedis(), makeConfig(), makeLog(), makeS3());
    expect(await service.getDeploymentStatus('user-1', 'proj-1')).toBeNull();
  });

  it.each(['READY', 'ERROR', 'CANCELED'] as const)(
    'returns DB record directly for terminal status %s without calling Vercel API',
    async (status) => {
      const db = makeSequentialDb([deploymentRow({ status })]);
      const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
      const result = await service.getDeploymentStatus('user-1', 'proj-1');

      expect(result?.status).toBe(status);
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it.each(['QUEUED', 'BUILDING'] as const)(
    'refreshes status from Vercel API for non-terminal status %s',
    async (status) => {
      const db = makeSequentialDb(
        [deploymentRow({ status })],   // findLatestDeploymentByProjectId
        [installationRow()],           // findInstallationByUserId
        [],                            // updateDeploymentStatus (if changed)
      );
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: vi.fn().mockResolvedValue({ uid: 'dpl_1', url: 'my-app.vercel.app', state: 'READY' }),
      });

      const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
      const result = await service.getDeploymentStatus('user-1', 'proj-1');

      expect(mockFetch).toHaveBeenCalledOnce();
      expect(result?.status).toBe('READY');
    },
  );

  it('updates DB when Vercel API returns a changed status', async () => {
    const db = makeSequentialDb(
      [deploymentRow({ status: 'BUILDING' })],
      [installationRow()],
      [],
    );
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: vi.fn().mockResolvedValue({ uid: 'dpl_1', url: 'my-app.vercel.app', state: 'READY' }),
    });

    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    await service.getDeploymentStatus('user-1', 'proj-1');

    const calls = (db.query as ReturnType<typeof vi.fn>).mock.calls;
    const updateCall = calls.find(([sql]) => /UPDATE/i.test(sql as string));
    expect(updateCall).toBeTruthy();
    expect(updateCall![1][1]).toBe('READY');
  });

  it('does not update DB when status is unchanged', async () => {
    const db = makeSequentialDb(
      [deploymentRow({ status: 'BUILDING' })],
      [installationRow()],
    );
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: vi.fn().mockResolvedValue({ uid: 'dpl_1', url: 'my-app.vercel.app', state: 'BUILDING' }),
    });

    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    await service.getDeploymentStatus('user-1', 'proj-1');

    const calls = (db.query as ReturnType<typeof vi.fn>).mock.calls;
    const updateCall = calls.find(([sql]) => /UPDATE/i.test(sql as string));
    expect(updateCall).toBeUndefined();
  });

  it('returns DB record without refreshing when no installation found', async () => {
    const db = makeSequentialDb(
      [deploymentRow({ status: 'BUILDING' })],
      [],  // no installation
    );

    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    const result = await service.getDeploymentStatus('user-1', 'proj-1');

    expect(result?.status).toBe('BUILDING');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns DB record and does not throw when Vercel API call fails', async () => {
    const db = makeSequentialDb(
      [deploymentRow({ status: 'QUEUED' })],
      [installationRow()],
    );
    mockFetch.mockRejectedValueOnce(new Error('network error'));

    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    const result = await service.getDeploymentStatus('user-1', 'proj-1');

    expect(result?.status).toBe('QUEUED');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// listDeployments
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelService.listDeployments()', () => {
  it('returns an empty array when no deployments exist', async () => {
    const service = new VercelService(makeSequentialDb([]), makeRedis(), makeConfig(), makeLog(), makeS3());
    expect(await service.listDeployments('user-1', 'proj-1')).toEqual([]);
  });

  it('returns mapped deployment objects from the DB', async () => {
    const db = makeSequentialDb([deploymentRow(), deploymentRow({ vercel_deployment_id: 'dpl_2' })]);
    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    const result = await service.listDeployments('user-1', 'proj-1');

    expect(result).toHaveLength(2);
    expect(result[0]?.vercelDeploymentId).toBe('dpl_1');
    expect(result[1]?.vercelDeploymentId).toBe('dpl_2');
  });

  it('queries with limit=10', async () => {
    const db = makeSequentialDb([]);
    const service = new VercelService(db, makeRedis(), makeConfig(), makeLog(), makeS3());
    await service.listDeployments('user-1', 'proj-1');

    const [, params] = (db.query as ReturnType<typeof vi.fn>).mock.calls[0] as [string, unknown[]];
    expect(params[2]).toBe(10);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// detectFramework (via deployProject)
// ═══════════════════════════════════════════════════════════════════════════════

describe('VercelService framework detection (via deployProject)', () => {
  async function deployWithContainerState(
    containerState: object | null,
    s3Body: AsyncIterable<Uint8Array> | null = null,
  ) {
    const redis = makeRedis({
      get: vi.fn().mockResolvedValue(containerState ? JSON.stringify(containerState) : null),
    });
    const s3 = {
      send: vi.fn().mockResolvedValue(s3Body ? { Body: s3Body } : { Body: null }),
    } as unknown as S3Client;

    const db = makeSequentialDb(
      [installationRow()],
      [{ repo_full_name: 'alice/my-app', default_branch: 'main' }],
      [], [], [projectRow()], [],
    );
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ id: 'prj_abc', name: 'my-app', framework: null }) })
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ deployments: [apiDeployment()] }) });

    const service = new VercelService(db, redis, makeConfig(), makeLog(), s3);
    await service.deployProject('user-1', 'proj-1');

    return JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
  }

  async function makeZipBody(entries: { path: string; content: string }[]): Promise<AsyncIterable<Uint8Array>> {
    const AdmZip = (await import('adm-zip')).default;
    const zip = new AdmZip();
    for (const e of entries) zip.addFile(e.path, Buffer.from(e.content));
    const buf = zip.toBuffer();
    return (async function* () { yield buf; })();
  }

  it('sets framework=nextjs when frontend/next.config.js is in the zip', async () => {
    const body = await deployWithContainerState(
      { projectId: 'proj-1', zipKey: 'k.zip', generationId: 'g', userId: 'u', status: 'running' },
      await makeZipBody([{ path: 'frontend/next.config.js', content: 'module.exports={}' }]),
    );
    expect(body.framework).toBe('nextjs');
  });

  it('sets framework=vite when frontend/vite.config.ts is in the zip', async () => {
    const body = await deployWithContainerState(
      { projectId: 'proj-1', zipKey: 'k.zip', generationId: 'g', userId: 'u', status: 'running' },
      await makeZipBody([{ path: 'frontend/vite.config.ts', content: 'export default {}' }]),
    );
    expect(body.framework).toBe('vite');
  });

  it('omits framework when no config file found', async () => {
    const body = await deployWithContainerState(
      { projectId: 'proj-1', zipKey: 'k.zip', generationId: 'g', userId: 'u', status: 'running' },
      await makeZipBody([{ path: 'frontend/src/index.tsx', content: '' }]),
    );
    expect(body.framework).toBeUndefined();
  });

  it('omits framework gracefully when Redis has no container state', async () => {
    const body = await deployWithContainerState(null);
    expect(body.framework).toBeUndefined();
  });

  it('omits framework gracefully when container state has no zipKey', async () => {
    const body = await deployWithContainerState({ projectId: 'proj-1', generationId: 'g', userId: 'u', status: 'running' });
    expect(body.framework).toBeUndefined();
  });

  it('omits framework gracefully when S3 download fails', async () => {
    const redis = makeRedis({
      get: vi.fn().mockResolvedValue(JSON.stringify({ projectId: 'proj-1', zipKey: 'k.zip', generationId: 'g', userId: 'u', status: 'running' })),
    });
    const s3 = { send: vi.fn().mockRejectedValue(new Error('S3 error')) } as unknown as S3Client;
    const db = makeSequentialDb(
      [installationRow()],
      [{ repo_full_name: 'alice/my-app', default_branch: 'main' }],
      [], [], [projectRow()], [],
    );
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ id: 'prj_abc', name: 'my-app', framework: null }) })
      .mockResolvedValueOnce({ ok: true, json: vi.fn().mockResolvedValue({ deployments: [apiDeployment()] }) });

    const service = new VercelService(db, redis, makeConfig(), makeLog(), s3);
    await expect(service.deployProject('user-1', 'proj-1')).resolves.not.toThrow();

    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.framework).toBeUndefined();
  });
});
