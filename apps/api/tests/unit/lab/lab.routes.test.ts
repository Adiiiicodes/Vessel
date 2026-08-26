// Unit tests for the /lab/* test-mode-only routes.
//
// Key behaviours covered:
//  - Every route is invisible (404) unless process.env.TEST_MODE === 'true'.
//  - /auth/token issues a real RS256 JWT for a DB-resolved test user.
//  - /projects/:id/download returns a JSON { url, filename } payload (not a
//    redirect — see comment in lab.routes.ts on why a 302 can't be used).
//  - /projects/:id/preview resolves status via previewRegistry then
//    containerService, in that order.
//  - /usage/llm-calls aggregates per-call rows into totals, including
//    string → micros cost rounding.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt, { type JwtPayload } from 'jsonwebtoken';

// The /download route resolves presigned URLs through the decorated
// storageService (mocked per-test in buildApp), so it never talks to S3.
import { labRoutes } from '../../../src/services/lab/lab.routes.js';

// ── Throwaway RSA keypair for RS256 signing/verification ──────────────────────

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const JWT_ISSUER = 'microdolphin-lab-test';

// ── env var save/restore — the TEST_MODE guard reads process.env at request
// time, so every test must start from (and return to) a clean slate. ─────────

const ENV_KEYS = ['TEST_MODE', 'TEST_USER_EMAIL', 'TEST_USER_PASSWORD'] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) savedEnv[key] = value;
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

// ── Test app factory ───────────────────────────────────────────────────────────

interface AppMocks {
  app: FastifyInstance;
  db: { query: ReturnType<typeof vi.fn> };
  s3: { send: ReturnType<typeof vi.fn> };
  previewRegistry: { get: ReturnType<typeof vi.fn> };
  containerService: { getProjectContainerRow: ReturnType<typeof vi.fn> };
  storageService: {
    getPresignedDownloadUrl: ReturnType<typeof vi.fn>;
    readArtifactBuffer: ReturnType<typeof vi.fn>;
  };
}

async function buildApp(): Promise<AppMocks> {
  const app = Fastify({ logger: false });

  const db = { query: vi.fn() };
  const s3 = { send: vi.fn() };
  const previewRegistry = { get: vi.fn() };
  const containerService = { getProjectContainerRow: vi.fn() };
  const storageService = { getPresignedDownloadUrl: vi.fn(), readArtifactBuffer: vi.fn() };

  const config = {
    jwt: {
      privateKey,
      issuer: JWT_ISSUER,
    },
    supabase: {
      bucket: 'test-bucket',
      presignedUrlExpires: 3600,
    },
    preview: {
      hostSuffix: '.preview.test',
      publicScheme: 'https',
    },
    docker: {
      previewBaseUrl: '',
      previewHost: 'localhost',
    },
  };

  app.decorate('db', db as any);
  app.decorate('s3', s3 as any);
  app.decorate('config', config as any);
  app.decorate('authenticate', (async (request: any, _reply: any) => {
    request.userId = 'user-1';
  }) as any);
  app.decorate('previewRegistry', previewRegistry as any);
  app.decorate('containerService', containerService as any);
  app.decorate('storageService', storageService as any);

  await app.register(labRoutes, { prefix: '/lab' });
  await app.ready();

  return { app, db, s3, previewRegistry, containerService, storageService };
}

function rows<T>(data: T[]) {
  return { rows: data, rowCount: data.length, command: '', oid: 0, fields: [] };
}

// ── TEST_MODE guard ─────────────────────────────────────────────────────────────

describe('TEST_MODE guard', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    ({ app } = await buildApp());
  });

  afterEach(async () => {
    await app?.close();
  });

  const guardedRequests = [
    { method: 'POST' as const, url: '/lab/auth/token' },
    { method: 'GET' as const, url: '/lab/usage/llm-calls' },
    { method: 'GET' as const, url: '/lab/projects/x/download' },
  ];

  it('returns 404 for every route when TEST_MODE is unset', async () => {
    delete process.env.TEST_MODE;

    for (const req of guardedRequests) {
      const res = await app.inject(req);
      expect(res.statusCode).toBe(404);
    }
  });

  it('returns 404 for every route when TEST_MODE is "false"', async () => {
    process.env.TEST_MODE = 'false';

    for (const req of guardedRequests) {
      const res = await app.inject(req);
      expect(res.statusCode).toBe(404);
    }
  });
});

// ── POST /lab/auth/token ─────────────────────────────────────────────────────────

describe('POST /lab/auth/token', () => {
  let app: FastifyInstance;
  let db: AppMocks['db'];

  beforeEach(async () => {
    process.env.TEST_MODE = 'true';
    process.env.TEST_USER_EMAIL = 'lab-test@example.com';
    process.env.TEST_USER_PASSWORD = 'correct-horse-battery-staple';
    ({ app, db } = await buildApp());
  });

  afterEach(async () => {
    await app?.close();
  });

  it('returns 401 on wrong credentials', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/lab/auth/token',
      payload: { email: 'lab-test@example.com', password: 'wrong-password' },
    });

    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Invalid credentials' });
    expect(db.query).not.toHaveBeenCalled();
  });

  it('returns 401 with "Test user not found" message when the DB returns no rows', async () => {
    db.query.mockResolvedValueOnce(rows([]));

    const res = await app.inject({
      method: 'POST',
      url: '/lab/auth/token',
      payload: { email: 'lab-test@example.com', password: 'correct-horse-battery-staple' },
    });

    expect(res.statusCode).toBe(401);
    const body = JSON.parse(res.body) as { error: string };
    expect(body.error).toMatch(/Test user not found/);
  });

  it('returns 200 with an accessToken that decodes with the public key and has sub = db row id', async () => {
    db.query.mockResolvedValueOnce(rows([{ id: 'user-db-id-123' }]));

    const res = await app.inject({
      method: 'POST',
      url: '/lab/auth/token',
      payload: { email: 'lab-test@example.com', password: 'correct-horse-battery-staple' },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { accessToken: string };
    expect(typeof body.accessToken).toBe('string');

    const decoded = jwt.verify(body.accessToken, publicKey, {
      algorithms: ['RS256'],
      issuer: JWT_ISSUER,
    }) as JwtPayload;
    expect(decoded.sub).toBe('user-db-id-123');
  });
});

// ── POST /lab/projects ───────────────────────────────────────────────────────────

describe('POST /lab/projects', () => {
  let app: FastifyInstance;
  let db: AppMocks['db'];

  beforeEach(async () => {
    process.env.TEST_MODE = 'true';
    ({ app, db } = await buildApp());
  });

  afterEach(async () => {
    await app?.close();
  });

  it('returns 201 { id } from the db INSERT mock', async () => {
    db.query.mockResolvedValueOnce(rows([{ id: 'proj-abc' }]));

    const res = await app.inject({
      method: 'POST',
      url: '/lab/projects',
      payload: { name: 'My App' },
    });

    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ id: 'proj-abc' });
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO projects'),
      ['user-1', 'My App'],
    );
  });

  it('defaults name to "Untitled" when the body has no name', async () => {
    db.query.mockResolvedValueOnce(rows([{ id: 'proj-def' }]));

    const res = await app.inject({
      method: 'POST',
      url: '/lab/projects',
      payload: {},
    });

    expect(res.statusCode).toBe(201);
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO projects'),
      ['user-1', 'Untitled'],
    );
  });
});

// ── GET /lab/projects/:id/download ────────────────────────────────────────────────

describe('GET /lab/projects/:id/download', () => {
  let app: FastifyInstance;
  let db: AppMocks['db'];
  let storageService: AppMocks['storageService'];

  beforeEach(async () => {
    process.env.TEST_MODE = 'true';
    ({ app, db, storageService } = await buildApp());
  });

  afterEach(async () => {
    await app?.close();
  });

  it('returns 404 when the project is not found', async () => {
    db.query.mockResolvedValueOnce(rows([]));

    const res = await app.inject({ method: 'GET', url: '/lab/projects/proj-1/download' });

    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'Project not found' });
  });

  it('returns 404 "No artifact yet" when artifact_url is null', async () => {
    db.query.mockResolvedValueOnce(rows([{ artifact_url: null, title: 'My Project' }]));

    const res = await app.inject({ method: 'GET', url: '/lab/projects/proj-1/download' });

    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'No artifact yet' });
  });

  it('returns 200 JSON { url, filename } (not a redirect) when the artifact exists', async () => {
    db.query.mockResolvedValueOnce(
      rows([{ artifact_url: 'projects/proj-1/artifact.zip', title: 'My Project' }]),
    );
    storageService.getPresignedDownloadUrl.mockResolvedValueOnce('https://signed.example.com/artifact.zip');

    const res = await app.inject({ method: 'GET', url: '/lab/projects/proj-1/download' });

    expect(res.statusCode).toBe(200);
    expect(res.headers.location).toBeUndefined();

    const body = JSON.parse(res.body) as { url: string; filename: string };
    expect(body.url).toBe('https://signed.example.com/artifact.zip');
    expect(body.filename).toBe('My Project.zip');
    expect(body.filename.endsWith('.zip')).toBe(true);
  });
});

// ── GET /lab/projects/:id/preview ─────────────────────────────────────────────────

describe('GET /lab/projects/:id/preview', () => {
  let app: FastifyInstance;
  let db: AppMocks['db'];
  let previewRegistry: AppMocks['previewRegistry'];
  let containerService: AppMocks['containerService'];

  beforeEach(async () => {
    process.env.TEST_MODE = 'true';
    ({ app, db, previewRegistry, containerService } = await buildApp());
  });

  afterEach(async () => {
    await app?.close();
  });

  it('returns 200 { url, status: "ready" } when previewRegistry returns a target with webUrl', async () => {
    db.query.mockResolvedValueOnce(rows([{ id: 'proj-1' }]));
    previewRegistry.get.mockResolvedValueOnce({ webUrl: 'https://proj-1.preview.test' });

    const res = await app.inject({ method: 'GET', url: '/lab/projects/proj-1/preview' });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ url: 'https://proj-1.preview.test', status: 'ready' });
  });

  it('returns { url: null, status: "none" } when registry is empty and containerService returns null', async () => {
    db.query.mockResolvedValueOnce(rows([{ id: 'proj-1' }]));
    previewRegistry.get.mockResolvedValueOnce(null);
    containerService.getProjectContainerRow.mockResolvedValueOnce(null);

    const res = await app.inject({ method: 'GET', url: '/lab/projects/proj-1/preview' });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ url: null, status: 'none' });
  });

  it('returns { url: null, status: "stopped" } when the container row has status "stopped"', async () => {
    db.query.mockResolvedValueOnce(rows([{ id: 'proj-1' }]));
    previewRegistry.get.mockResolvedValueOnce(null);
    containerService.getProjectContainerRow.mockResolvedValueOnce({
      preview_port: null,
      status: 'stopped',
    });

    const res = await app.inject({ method: 'GET', url: '/lab/projects/proj-1/preview' });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ url: null, status: 'stopped' });
  });
});

// ── GET /lab/usage/llm-calls ──────────────────────────────────────────────────────

describe('GET /lab/usage/llm-calls', () => {
  let app: FastifyInstance;
  let db: AppMocks['db'];

  beforeEach(async () => {
    process.env.TEST_MODE = 'true';
    ({ app, db } = await buildApp());
  });

  afterEach(async () => {
    await app?.close();
  });

  it('returns 400 without projectId', async () => {
    const res = await app.inject({ method: 'GET', url: '/lab/usage/llm-calls' });

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: 'projectId is required' });
    expect(db.query).not.toHaveBeenCalled();
  });

  it('returns 200 with calls + totals aggregation, including costUsdMicros rounding', async () => {
    db.query.mockResolvedValueOnce(
      rows([
        {
          id: 'call-1',
          agent: 'planner',
          model: 'gpt-4',
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          cost_usd: '0.000045',
          latency_ms: 200,
          call_ts: '2026-01-01T00:00:00Z',
          created_at: '2026-01-01T00:00:00Z',
        },
        {
          id: 'call-2',
          agent: null,
          model: 'gpt-3.5',
          prompt_tokens: 200,
          completion_tokens: 100,
          total_tokens: 300,
          cost_usd: '0.0001234',
          latency_ms: null,
          call_ts: null,
          created_at: '2026-01-01T00:01:00Z',
        },
      ]),
    );

    const res = await app.inject({ method: 'GET', url: '/lab/usage/llm-calls?projectId=proj-1' });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as {
      calls: Array<Record<string, unknown>>;
      totals: Record<string, number>;
    };

    expect(body.calls).toEqual([
      {
        id: 'call-1',
        stage: 'planner',
        model: 'gpt-4',
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        costUsdMicros: 45, // Math.round(0.000045 * 1_000_000)
        durationMs: 200,
        createdAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'call-2',
        stage: 'unknown', // agent was null
        model: 'gpt-3.5',
        promptTokens: 200,
        completionTokens: 100,
        totalTokens: 300,
        costUsdMicros: 123, // Math.round(0.0001234 * 1_000_000) = round(123.4)
        durationMs: 0, // latency_ms was null
        createdAt: '2026-01-01T00:01:00Z', // call_ts was null, fell back to created_at
      },
    ]);

    expect(body.totals).toEqual({
      promptTokens: 300,
      completionTokens: 150,
      totalTokens: 450,
      costUsdMicros: 168, // 45 + 123
      calls: 2,
    });
  });
});

// ── GET /lab/events/raw ────────────────────────────────────────────────────────

describe('GET /lab/events/raw', () => {
  let mocks: AppMocks;

  beforeEach(async () => {
    process.env.TEST_MODE = 'true';
    mocks = await buildApp();
  });

  afterEach(async () => {
    await mocks.app?.close();
  });

  it('returns 400 without projectId', async () => {
    const res = await mocks.app.inject({ method: 'GET', url: '/lab/events/raw' });
    expect(res.statusCode).toBe(400);
  });

  it('flattens persisted StreamEvent rows ({ type, ...payload, ts }) into { id, type, data }', async () => {
    mocks.db.query.mockResolvedValueOnce(
      rows([
        {
          stream_events: [
            { type: 'status', value: 'pipeline_start', ts: '2026-01-01T00:00:00Z' },
            { type: 'file_write', path: 'src/App.tsx', ts: '2026-01-01T00:00:01Z' },
          ],
        },
        {
          stream_events: [{ type: 'error', message: 'boom', ts: '2026-01-01T00:00:02Z' }],
        },
      ]),
    );

    const res = await mocks.app.inject({ method: 'GET', url: '/lab/events/raw?projectId=p1' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.events).toEqual([
      { id: '0', type: 'status', data: { value: 'pipeline_start', ts: '2026-01-01T00:00:00Z' } },
      { id: '1', type: 'file_write', data: { path: 'src/App.tsx', ts: '2026-01-01T00:00:01Z' } },
      { id: '2', type: 'error', data: { message: 'boom', ts: '2026-01-01T00:00:02Z' } },
    ]);
  });

  it('tolerates the legacy { event, data } row shape, JSON-parsing string data', async () => {
    mocks.db.query.mockResolvedValueOnce(
      rows([
        {
          stream_events: [
            { event: 'stage_start', data: '{"stage":"planner"}' },
            { event: 'log', data: 'plain text' },
          ],
        },
      ]),
    );

    const res = await mocks.app.inject({ method: 'GET', url: '/lab/events/raw?projectId=p1' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.events).toEqual([
      { id: '0', type: 'stage_start', data: { stage: 'planner' } },
      { id: '1', type: 'log', data: 'plain text' },
    ]);
  });
});
