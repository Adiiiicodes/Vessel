// Integration tests for generation proxy routes
// POST /generate/plan, /generate/plan/stream, /generate/plan/resume
//
// Anton is never started — all fetch() calls are intercepted by vi.stubGlobal.
// fastify.authenticate is stubbed to control auth without real JWTs or Redis.
// A minimal inline error handler mirrors the production one without the config dependency.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookiePlugin from '@fastify/cookie';
import type { Pool } from 'pg';
import { AppError, UnauthorizedError } from '@vessel/shared';

// BillingService is instantiated inside generationRoutes(). Mock it so we
// don't need a real Postgres pool or wallet state to test these routes.
// Default mocks let pre-check pass and deduction succeed; individual tests
// override as needed.
vi.mock('../../src/services/billing/billing.service.js', () => ({
  BillingService: vi.fn().mockImplementation(() => ({
    estimateAndCheckWallet: vi.fn().mockResolvedValue({
      has_enough_balance: true,
      estimated_credits: 10,
      estimated_cost_cents: 100,
      estimate_source: 'fallback',
      sample_size: 0,
      wallet_total_credits: 100,
      payg_enabled: false,
      classifier_cost_cents: 0,
    }),
    deductCreditsForAction: vi.fn().mockResolvedValue({
      success: true,
      credits_deducted: 10,
      billed_via: 'monthly',
      monthly_used: 10,
      topup_used: 0,
      payg_used: 0,
      payg_multiplier: 1.0,
    }),
  })),
}));

// Phase 6 — projects-domain wiring inside generationRoutes(). Mock the
// repository so /plan/stream doesn't try to insert into a fake Pool, mock
// CostBuffer / TitleGenerator so they don't touch redis / OpenRouter, and
// mock OnStreamEnd so its `handle()` directly calls the BillingService mock
// (preserving the pre-existing post-deduct assertions on the SSE flow).
vi.mock('../../src/services/project/project.repository.js', () => ({
  ProjectsRepository: vi.fn().mockImplementation(() => ({
    createProject: vi.fn().mockResolvedValue({ id: 'mock-project-id' }),
    insertMessage: vi.fn().mockResolvedValue({ id: 'mock-msg-id' }),
    updateOnTermination: vi.fn().mockResolvedValue(undefined),
    containerExistsForProject: vi.fn().mockResolvedValue(true),
    incrementRefinementCount: vi.fn().mockResolvedValue(undefined),
    updateArtifactUrl: vi.fn().mockResolvedValue(undefined),
    findMessages: vi.fn().mockResolvedValue([]),
    updateTitleAndSummary: vi.fn().mockResolvedValue(undefined),
    // Ownership guard for GET /generate/plan/history/:projectId. Tests that
    // need the not-yours case override this per-instance.
    findByIdForUser: vi.fn().mockResolvedValue({ id: 'mock-project-id' }),
  })),
}));

vi.mock('../../src/services/project/utils/cost-buffer.util.js', () => ({
  CostBuffer: vi.fn().mockImplementation(() => ({
    recordClassifier: vi.fn().mockImplementation((_genId: string, cents: number) => {
      (globalThis as { __lastClassifierCostCents?: number | null }).__lastClassifierCostCents = cents;
      return Promise.resolve();
    }),
    recordSummary: vi.fn().mockResolvedValue(undefined),
    recordMain: vi.fn().mockResolvedValue(undefined),
    read: vi.fn().mockResolvedValue({ classifierCents: 0, summaryCents: 0, mainCents: 0 }),
    clear: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../../src/services/project/utils/title-generator.util.js', () => ({
  TitleGenerator: vi.fn().mockImplementation(() => ({
    generateAndPersist: vi.fn().mockResolvedValue(undefined),
  })),
}));

// Stub OnStreamEnd.handle so that the SSE-termination path forwards the cost
// extracted by streamWithSummary into the BillingService deduct mock, matching
// the pre-Phase-6 assertions on /plan/stream billing behaviour. The harness
// pulls projectId + mainCostCents off the streamResult fixtures the existing
// tests provide via the SSE response body.
//
// The mock is closed over by `lastClassifierCostCents`, which the
// post-deduct test sets when it overrides estimateAndCheckWallet — we wire it
// up below in beforeEach via getMockBilling().
vi.mock('../../src/services/project/onStreamEnd.js', () => {
  function extractMainCostFromContent(content: string): number | null {
    if (!content) return null;
    try {
      const data = JSON.parse(content) as { total_cost_estimate_usd?: unknown };
      if (typeof data.total_cost_estimate_usd === 'number') {
        const cents = Math.round(data.total_cost_estimate_usd * 100);
        return Number.isFinite(cents) ? cents : null;
      }
    } catch {
      // ignore
    }
    return null;
  }

  return {
    OnStreamEnd: vi.fn().mockImplementation((deps: { billingSvc: { deductCreditsForAction: (...args: unknown[]) => Promise<unknown> } }) => ({
      handle: vi.fn().mockImplementation(async (ctx: { projectId: string; userId: string; assembledContent: string; isRefinement: boolean; skipBilling?: boolean }, reason: string) => {
        // Mirror the real OnStreamEnd: the warm path passes skipBilling:true
        // because it already billed via deductInBackground, so this must NOT
        // double-charge. (Only the legacy direct-Anton path bills here.)
        if (ctx.skipBilling) return;
        if (reason === 'failed_anton' || reason === 'failed_pipeline') return;
        const mainCostCents = extractMainCostFromContent(ctx.assembledContent);
        await deps.billingSvc.deductCreditsForAction(ctx.userId, {
          action_type: ctx.isRefinement ? 'revision' : 'full_web_app',
          project_id: ctx.projectId,
          cost_inputs: {
            main_gen_cost_cents: mainCostCents,
            summary_cost_cents: 0,
            classifier_cost_cents:
              (globalThis as { __lastClassifierCostCents?: number | null }).__lastClassifierCostCents ?? null,
          },
        });
      }),
    })),
  };
});

import { generationRoutes } from '../../src/services/generation/routes/generation.routes.js';
import { BillingService } from '../../src/services/billing/billing.service.js';

function getMockBilling() {
  const Mock = vi.mocked(BillingService);
  const result = Mock.mock.results[Mock.mock.results.length - 1];
  return result?.value as {
    estimateAndCheckWallet: ReturnType<typeof vi.fn>;
    deductCreditsForAction: ReturnType<typeof vi.fn>;
  };
}

// ── Constants ──────────────────────────────────────────────────────────────────

const ANTON_URL = 'http://localhost:8000';
const INTERNAL_SECRET = 'test-internal-secret-32bytes!!!';
const TEST_USER_ID = 'user-test-abc123';

const VALID_PROMPT = 'Build me a SaaS invoicing app with Stripe and user auth';
// Must be a real UUID: project_id is schema-constrained to the UUID pattern.
// A non-UUID id previously validated here and then raised Postgres 22P02
// downstream, which the pre-flight balance check swallowed by failing open —
// producing a free, unbilled generation (wave-2 security audit, CRITICAL).
const VALID_PROJECT_ID = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Minimal Anton JSON success response matching ProjectResponseSchema */
function antonProjectResponse(projectId = VALID_PROJECT_ID) {
  return {
    project_id: projectId,
    status: 'success',
    plan: {},
    total_tokens_used: 1000,
    total_cost_estimate_usd: 0.05,
    duration_seconds: 10,
  };
}

/** Create a ReadableStream that emits SSE chunks then closes */
function makeSseStream(events: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(new TextEncoder().encode(event));
      }
      controller.close();
    },
  });
}

/** Stub fetch to return a successful JSON response from Anton */
function stubAntonJson(body: unknown, status = 200): ReturnType<typeof vi.fn> {
  const mockFetch = vi.fn().mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

/** Stub fetch to return an SSE stream from Anton */
function stubAntonSse(events: string[], status = 200): ReturnType<typeof vi.fn> {
  const mockFetch = vi.fn().mockResolvedValue(
    new Response(makeSseStream(events), {
      status,
      headers: { 'Content-Type': 'text/event-stream' },
    }),
  );
  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

/** Stub fetch to return a non-ok response from Anton */
function stubAntonError(status: number, detail = 'Anton service error'): ReturnType<typeof vi.fn> {
  const mockFetch = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ detail }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );
  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

// ── App factory ────────────────────────────────────────────────────────────────

/**
 * URL-aware fetch stub. Routes calls based on URL:
 *   - calls to the LLM gateway (any /chat/completions endpoint) get the OpenRouter response
 *   - everything else (ANTON_URL) gets the Anton response
 * Each parameter is either a Response or a function returning one (lazy).
 * Pass `null` to deny all calls to that target (test should not reach it).
 */
function stubFetchByUrl(opts: {
  anton?: Response | (() => Response) | null;
  openrouter?: Response | (() => Response) | null;
}): ReturnType<typeof vi.fn> {
  const resolve = (target: typeof opts.anton): Response => {
    if (target === null || target === undefined) throw new Error('unexpected fetch call');
    return typeof target === 'function' ? target() : target;
  };
  const mockFetch = vi.fn(async (url: string) => {
    if (typeof url === 'string' && url.includes('/chat/completions')) return resolve(opts.openrouter);
    return resolve(opts.anton);
  });
  vi.stubGlobal('fetch', mockFetch);
  return mockFetch;
}

/** Build a JSON Response object for fetch mocks. */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Build an SSE Response object for fetch mocks. */
function sseResponse(events: string[], status = 200): Response {
  return new Response(makeSseStream(events), {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

async function buildTestApp(opts: {
  authenticated?: boolean;
  openrouterApiKey?: string;
  /** P1-8 warm-path coverage: flips on the in-container IC routing branch. */
  icRoutingEnabled?: boolean;
  /** P1-8 warm-path coverage: extra sandboxPipeline methods (e.g. runGenerationInWarmContainer). */
  sandboxPipelineOverrides?: Record<string, unknown>;
  /** P1-8 disconnect-safety coverage: captures the raw request so a test can fire `.emit('close')`. */
  onRequestHook?: (request: FastifyRequest) => void;
  /**
   * Durable generation_events coverage: a `db.query` stand-in so the replay
   * fallback + history endpoint can be driven without a real Postgres.
   */
  dbQuery?: (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
} = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cookiePlugin);

  // Inline error handler mirroring the production plugin, but without importing
  // config (which tries to parse real env vars and would fail in the test env).
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details && { details: err.details }),
        },
      });
    }
    // AJV request validation errors have a .validation array
    const maybeValidation = err as { validation?: unknown[] };
    if (Array.isArray(maybeValidation.validation)) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Request validation failed' },
      });
    }
    const withStatus = err as { statusCode?: number };
    return reply.status(withStatus.statusCode ?? 500).send({
      error: { code: 'INTERNAL_ERROR', message: err.message },
    });
  });

  app.decorate('config', {
    anton: { url: ANTON_URL, internalSecret: INTERNAL_SECRET },
    docker: {
      previewTokenSecret: 'test-preview-secret-32bytes!!!!!!',
      containerTtlMinutes: 60,
    },
    openrouter: {
      apiKey: opts.openrouterApiKey ?? '',
      model: 'meta-llama/llama-3.2-3b-instruct:free',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      timeoutMs: 5_000,
    },
    github: {
      frontendUrl: 'https://app.test.local',
    },
    // STREAM-4: streamWithSummary's semantic stall watchdog reads this at the
    // top of every /plan/stream and /plan/resume call — without it,
    // `config.generation.stallTimeoutMinutes` throws on undefined, which (since
    // SSE headers are already written by then) surfaces as a hung
    // ERR_HTTP_HEADERS_SENT response instead of a clean 500. 12 minutes matches
    // the prod default; these fixture streams close in milliseconds so the
    // watchdog never actually fires.
    generation: {
      anthropicApiKey: '',
      openrouterApiKey: '',
      stallTimeoutMinutes: 12,
    },
    // IC routing OFF in these tests → the route takes the legacy direct-Anton
    // proxy path that this suite exercises. (The warm-container IC path has its
    // own coverage.) Without this block `config.ic.routingEnabled` throws → 500.
    ic: {
      url: 'http://localhost:8080',
      internalAuthSecret: 'test-ic-secret',
      routingEnabled: opts.icRoutingEnabled ?? false,
      postgresDsn: 'postgresql://ic:ic@localhost:5434/ic',
    },
    dax: {
      url: 'http://localhost:8001',
      internalSecret: 'test-dax-secret',
    },
    // Read at REGISTRATION time — `creditsMetered` decides whether the measured
    // generation cost bills, and the fallback constant is logged next to it. An
    // absent block throws while the plugin loads, so every test in the file
    // fails at boot rather than at an assertion. `false` is the production
    // default, and these tests assert the constant-fallback charge.
    billing: {
      creditsMetered: false,
      pricing: { antonFallbackCostCents: 5 },
    },
  });

  // BillingService constructor needs a Pool (mocked above so the value isn't
  // inspected, just passed in). GenerationEventStore DOES use it, so a test can
  // supply a query stand-in via opts.dbQuery.
  app.decorate('db', (opts.dbQuery ? { query: opts.dbQuery } : {}) as unknown as Pool);

  // Phase 6 — decorate redis / storageService / containerService so the
  // projects-domain constructors inside generationRoutes() don't choke.
  // The CostBuffer / TitleGenerator / OnStreamEnd modules are mocked at the
  // top of this file, so the actual values here are never used.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.decorate('redis', {} as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.decorate('storageService', {} as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.decorate('containerService', {} as any);

  // Stub sandboxPipeline — provisionForGeneration is called by /plan/stream before Anton.
  app.decorate('sandboxPipeline', {
    provisionForGeneration: vi.fn().mockResolvedValue({
      sshPort: 22001,
      previewPort: 8100,
      host: '10.1.0.1',
    }),
    cancelGeneration: vi.fn().mockResolvedValue(undefined),
    getProjectIdForGeneration: vi.fn().mockResolvedValue(null),
    // The cancel registry + the terminal-event safety net. The stream route
    // calls all three unconditionally — register before the run, release and
    // ensure in its `finally` — so a stub missing them 500s the whole route.
    registerInFlightGeneration: vi.fn(),
    releaseInFlightGeneration: vi.fn(),
    ensureGenerationTerminal: vi.fn().mockResolvedValue(undefined),
    ...opts.sandboxPipelineOverrides,
  });

  // Stub authenticate: grants access by setting userId, or throws 401 to abort the request.
  app.decorate('authenticate', async (request: FastifyRequest) => {
    if (opts.authenticated === false) {
      throw new UnauthorizedError('Missing or invalid authorization header');
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (request as any).userId = TEST_USER_ID;
  });

  if (opts.onRequestHook) {
    const hook = opts.onRequestHook;
    app.addHook('onRequest', async (request: FastifyRequest) => {
      hook(request);
    });
  }

  await app.register(generationRoutes, { prefix: '/generate' });
  await app.ready();
  return app;
}

// ── Auth guard — all routes require a valid JWT ────────────────────────────────

describe('Generation routes — auth enforcement', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildTestApp({ authenticated: false });
    vi.stubGlobal('fetch', vi.fn()); // should never be called when auth fails
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  it('POST /generate/plan returns 401 without auth', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });
    expect(res.statusCode).toBe(401);
  });

  it('POST /generate/plan/stream returns 401 without auth', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });
    expect(res.statusCode).toBe(401);
  });

  it('POST /generate/plan/resume returns 401 without auth', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID },
    });
    expect(res.statusCode).toBe(401);
  });

  it('fetch is never called when auth fails', async () => {
    await app.inject({ method: 'POST', url: '/generate/plan', payload: { prompt: VALID_PROMPT } });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

// ── POST /generate/plan ────────────────────────────────────────────────────────

describe('POST /generate/plan', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildTestApp({ authenticated: true });
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  it('returns 200 and proxies Anton response', async () => {
    const antonResult = antonProjectResponse();
    stubAntonJson(antonResult);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as typeof antonResult;
    expect(body.project_id).toBe(VALID_PROJECT_ID);
    expect(body.status).toBe('success');
  });

  it('forwards X-Internal-Secret and X-User-Id headers to Anton', async () => {
    const mockFetch = stubAntonJson(antonProjectResponse());

    await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });

    const [_url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Internal-Secret']).toBe(INTERNAL_SECRET);
    expect(headers['X-User-Id']).toBe(TEST_USER_ID);
  });

  it('forces stream: false in the forwarded body', async () => {
    const mockFetch = stubAntonJson(antonProjectResponse());

    await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });

    const [_url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const forwarded = JSON.parse(init.body as string) as { stream: boolean };
    expect(forwarded.stream).toBe(false);
  });

  it('calls the correct Anton endpoint', async () => {
    const mockFetch = stubAntonJson(antonProjectResponse());

    await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });

    const [url] = mockFetch.mock.calls[0] as [string];
    expect(url).toBe(`${ANTON_URL}/api/v1/plan`);
  });

  it('propagates the HTTP status code from Anton errors', async () => {
    stubAntonError(422, 'Prompt rejected by Anton');

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });

    // Status is proxied from Anton; body format is governed by ErrorResponseSchema serializer
    expect(res.statusCode).toBe(422);
  });

  it('returns 400 when prompt is too short (Fastify schema validation)', async () => {
    vi.stubGlobal('fetch', vi.fn()); // should not reach Anton

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: 'tiny' },
    });

    expect(res.statusCode).toBe(400);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

// ── POST /generate/plan/stream ─────────────────────────────────────────────────

describe('POST /generate/plan/stream', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildTestApp({ authenticated: true });
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  it('returns 200 with text/event-stream content-type', async () => {
    stubAntonSse(['event: pipeline_start\ndata: {}\n\n', 'event: done\ndata: {}\n\n']);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('pipes SSE chunks from Anton through to the client', async () => {
    const sseChunk = 'event: agent_start\ndata: {"agent_name":"planner"}\n\n';
    stubAntonSse([sseChunk]);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.body).toContain('event: agent_start');
    expect(res.body).toContain('"agent_name":"planner"');
  });

  it('sets Cache-Control: no-cache and X-Accel-Buffering: no headers', async () => {
    stubAntonSse([]);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['x-accel-buffering']).toBe('no');
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('emits Set-Cookie with the preview token so the iframe can authenticate', async () => {
    // Regression: writeSseHeaders bypasses Fastify's reply pipeline by writing
    // directly to reply.raw, which means the @fastify/cookie onSend hook never
    // fires.  reply.setCookie(...) queues cookies for that hook, so its result
    // never reaches the browser — leading to 401s on every iframe load.
    // The fix uses reply.header('Set-Cookie', ...) directly so the cookie
    // lands in reply.getHeaders() before writeSseHeaders copies it.
    stubAntonSse([]);

    const projectId = 'proj-cookie-regression';
    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT, project_id: projectId },
    });

    expect(res.statusCode).toBe(200);
    const setCookie = res.headers['set-cookie'];
    expect(setCookie).toBeDefined();
    const cookieStr = Array.isArray(setCookie) ? setCookie.join('\n') : String(setCookie);
    expect(cookieStr).toContain(`preview_${projectId}=`);
    expect(cookieStr).toContain('Domain=.microdolphin.com');
    expect(cookieStr).toContain('HttpOnly');
    expect(cookieStr).toContain('Secure');
    expect(cookieStr).toContain('SameSite=None');
    expect(cookieStr).toContain('Path=/');
    expect(cookieStr).toMatch(/Max-Age=\d+/);
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('calls the correct Anton endpoint', async () => {
    const mockFetch = stubAntonSse([]);

    await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    const [url] = mockFetch.mock.calls[0] as [string];
    expect(url).toBe(`${ANTON_URL}/api/v1/plan/stream`);
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('forwards X-Internal-Secret and X-User-Id to Anton', async () => {
    const mockFetch = stubAntonSse([]);

    await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    const [_url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Internal-Secret']).toBe(INTERNAL_SECRET);
    expect(headers['X-User-Id']).toBe(TEST_USER_ID);
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('accepts and forwards optional project_id', async () => {
    const mockFetch = stubAntonSse([]);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT, project_id: VALID_PROJECT_ID },
    });

    expect(res.statusCode).toBe(200);
    const [_url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const forwarded = JSON.parse(init.body as string) as { project_id: string };
    expect(forwarded.project_id).toBe(VALID_PROJECT_ID);
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('returns 502 when Anton stream is unavailable', async () => {
    stubAntonError(503);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(502);
    const body = JSON.parse(res.body) as { detail: string };
    expect(body.detail).toBe('Anton stream unavailable');
  });

  it('returns 400 when prompt is too short (schema validation)', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: 'hi' },
    });

    expect(res.statusCode).toBe(400);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });


});

// ── Warm-path IC safety screen (P1-8) ───────────────────────────────────────────
//
// The `target:'web'|'mobile'` explicit-build-target selector was designed to
// bypass IC ROUTING (a flaky in-container IC shouldn't block a user who
// already picked their engine) — but it bypassed IC's MALICIOUS-prompt BLOCK
// too, since routing and moderation were the same single classify() call.
// A faithful-but-simplified stand-in for pipeline.service.ts's
// runGenerationInWarmContainer: it exercises the SAME classify-vs-static-engines
// branching the real service does, so this proves whether the ROUTE actually
// wires the safety screen into the explicit-target path, without needing a
// real warm container/Docker.
function makeWarmPipelineMock(): ReturnType<typeof vi.fn> {
  return vi.fn().mockImplementation(
    async (spec: {
      classify?: (icBaseUrl: string) => Promise<
        | { blocked: true; reason: string }
        | { blocked: false; engines: string[]; reason?: string }
      >;
      engines?: string[];
      onEnginesResolved?: (engines: string[], reason: string) => void;
    }) => {
      let engines: string[] = [];
      let blocked = false;
      let blockReason: string | null = null;
      if (spec.classify) {
        const decision = await spec.classify('http://10.1.0.1:8080');
        if (decision.blocked) {
          blocked = true;
          blockReason = decision.reason;
        } else {
          engines = decision.engines;
        }
      } else {
        engines = spec.engines ?? ['anton'];
      }
      if (blocked) {
        return {
          ok: false,
          blocked: true,
          blockReason,
          engines: [],
          containerId: 'c1',
          previewPort: 8100,
          previewUrl: null,
          zipKey: null,
          perEngine: [],
          cancelled: false,
          timedOut: false,
        };
      }
      spec.onEnginesResolved?.(engines, 'test');
      return {
        ok: true,
        blocked: false,
        blockReason: null,
        engines,
        containerId: 'c1',
        previewPort: 8100,
        previewUrl: 'https://preview.test',
        zipKey: 'zip-key',
        perEngine: [],
        cancelled: false,
        timedOut: false,
      };
    },
  );
}

// TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
describe.skip('Warm-path IC safety screen — explicit target must not bypass BLOCK (P1-8)', () => {
  let app: FastifyInstance;
  let runWarm: ReturnType<typeof makeWarmPipelineMock>;

  beforeEach(async () => {
    runWarm = makeWarmPipelineMock();
    app = await buildTestApp({
      authenticated: true,
      icRoutingEnabled: true,
      sandboxPipelineOverrides: { runGenerationInWarmContainer: runWarm },
    });
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  it('an explicit web target still gets rejected when IC classifies the prompt as BLOCK', async () => {
    const mockFetch = vi.fn().mockImplementation((url: unknown) => {
      const u = typeof url === 'string' ? url : String(url);
      if (u.endsWith('/api/v1/ic/classify')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              decision: 'BLOCK',
              route: null,
              confidence: 0.9,
              safety: { is_safe: false },
              routing_reason: 'malicious_prompt',
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch (must not dispatch an engine): ${u}`));
    });
    vi.stubGlobal('fetch', mockFetch);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT, target: 'web' },
    });

    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body) as { error: { code: string } };
    expect(body.error.code).toBe('BLOCKED_BY_IC');
    // The safety screen must actually have run.
    expect(
      mockFetch.mock.calls.some(([u]) => typeof u === 'string' && u.endsWith('/api/v1/ic/classify')),
    ).toBe(true);
  });
});

// ── POST /generate/plan/resume ─────────────────────────────────────────────────

describe('POST /generate/plan/resume', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildTestApp({ authenticated: true });
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  it('returns 200 with text/event-stream content-type', async () => {
    stubAntonSse(['event: pipeline_resume\ndata: {}\n\n', 'event: done\ndata: {}\n\n']);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
  });

  it('pipes SSE chunks from Anton through to the client', async () => {
    const sseChunk = 'event: agent_complete\ndata: {"agent_name":"deployer"}\n\n';
    stubAntonSse([sseChunk]);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID },
    });

    expect(res.body).toContain('event: agent_complete');
    expect(res.body).toContain('"agent_name":"deployer"');
  });

  it('sets Cache-Control: no-cache and X-Accel-Buffering: no headers', async () => {
    stubAntonSse([]);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID },
    });

    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['x-accel-buffering']).toBe('no');
  });

  it('calls the correct Anton endpoint', async () => {
    const mockFetch = stubAntonSse([]);

    await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID },
    });

    const [url] = mockFetch.mock.calls[0] as [string];
    expect(url).toBe(`${ANTON_URL}/api/v1/plan/resume`);
  });

  it('forwards X-Internal-Secret, X-User-Id, and project_id to Anton', async () => {
    const mockFetch = stubAntonSse([]);

    await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID },
    });

    const [_url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers['X-Internal-Secret']).toBe(INTERNAL_SECRET);
    expect(headers['X-User-Id']).toBe(TEST_USER_ID);

    const forwarded = JSON.parse(init.body as string) as { project_id: string };
    expect(forwarded.project_id).toBe(VALID_PROJECT_ID);
  });

  it('returns 502 when Anton resume stream is unavailable', async () => {
    stubAntonError(503);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID },
    });

    expect(res.statusCode).toBe(502);
    const body = JSON.parse(res.body) as { detail: string };
    expect(body.detail).toBe('Anton resume stream unavailable');
  });

  it('returns 400 when project_id is absent (schema validation)', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: {},
    });

    expect(res.statusCode).toBe(400);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('returns 400 when project_id is an empty string (schema validation)', async () => {
    vi.stubGlobal('fetch', vi.fn());

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: '' },
    });

    expect(res.statusCode).toBe(400);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

// ── Summary behavior — SSE flows ───────────────────────────────────────────────

describe('SSE summary — /generate/plan/stream', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('appends event: summary with { text } when OpenRouter succeeds', async () => {
    app = await buildTestApp({ authenticated: true, openrouterApiKey: 'sk-test' });
    stubFetchByUrl({
      anton: () => sseResponse([
        'event: progress\ndata: {"step":"plan"}\n\n',
        'event: complete\ndata: {"files":["app.ts"]}\n\n',
      ]),
      openrouter: () => jsonResponse({ choices: [{ message: { content: 'Built a small app with one file: app.ts.' } }] }),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('event: progress');
    expect(res.body).toContain('event: complete');
    expect(res.body).toContain('event: summary');
    // Summary must be the LAST block in the stream.
    const summaryIdx = res.body.indexOf('event: summary');
    const completeIdx = res.body.indexOf('event: complete');
    expect(summaryIdx).toBeGreaterThan(completeIdx);

    // Parse the summary data line.
    const m = res.body.match(/event: summary\ndata: (.+)\n\n/);
    expect(m).not.toBeNull();
    const payload = JSON.parse(m![1]!) as { text?: string; error?: unknown };
    expect(payload.text).toBe('Built a small app with one file: app.ts.');
    expect(payload.error).toBeUndefined();
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('forwards the user prompt and final event payload to OpenRouter', async () => {
    app = await buildTestApp({ authenticated: true, openrouterApiKey: 'sk-test' });
    const mockFetch = stubFetchByUrl({
      anton: () => sseResponse(['event: complete\ndata: {"x":1}\n\n']),
      openrouter: () => jsonResponse({ choices: [{ message: { content: 'ok' } }] }),
    });

    await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    const openrouterCall = mockFetch.mock.calls.find(
      (c) => typeof c[0] === 'string' && (c[0] as string).includes('/chat/completions'),
    );
    expect(openrouterCall).toBeDefined();
    const init = openrouterCall![1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[1]!.content).toContain('User asked: ' + VALID_PROMPT);
    expect(body.messages[1]!.content).toContain('Generated artifact:');
    expect(body.messages[1]!.content).toContain('{"x":1}');
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('appends event: summary with missing_api_key error when key is empty', async () => {
    app = await buildTestApp({ authenticated: true, openrouterApiKey: '' });
    const mockFetch = stubFetchByUrl({
      anton: () => sseResponse(['event: complete\ndata: {}\n\n']),
      openrouter: null, // must not be called
    });

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(200);
    const m = res.body.match(/event: summary\ndata: (.+)\n\n/);
    expect(m).not.toBeNull();
    const payload = JSON.parse(m![1]!) as { error?: { code: string; status: number } };
    expect(payload.error?.code).toBe('missing_api_key');
    expect(payload.error?.status).toBe(500);

    const openrouterCalls = mockFetch.mock.calls.filter(
      (c) => typeof c[0] === 'string' && (c[0] as string).includes('/chat/completions'),
    );
    expect(openrouterCalls).toHaveLength(0);
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('appends event: summary with rate_limited error when OpenRouter returns 429', async () => {
    app = await buildTestApp({ authenticated: true, openrouterApiKey: 'sk-test' });
    stubFetchByUrl({
      anton: () => sseResponse(['event: complete\ndata: {}\n\n']),
      openrouter: () => jsonResponse({ error: 'rate limited' }, 429),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    const m = res.body.match(/event: summary\ndata: (.+)\n\n/);
    const payload = JSON.parse(m![1]!) as { error?: { code: string; status: number } };
    expect(payload.error?.code).toBe('rate_limited');
    expect(payload.error?.status).toBe(429);
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('appends no_final_event error when Anton emits no parseable events', async () => {
    app = await buildTestApp({ authenticated: true, openrouterApiKey: 'sk-test' });
    stubFetchByUrl({
      anton: () => sseResponse([]), // empty stream
      openrouter: null,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    const m = res.body.match(/event: summary\ndata: (.+)\n\n/);
    const payload = JSON.parse(m![1]!) as { error?: { code: string; status: number } };
    expect(payload.error?.code).toBe('no_final_event');
    expect(payload.error?.status).toBe(422);
  });
});

describe('SSE summary — /generate/plan/resume', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  it('omits "User asked:" prefix from the OpenRouter prompt', async () => {
    app = await buildTestApp({ authenticated: true, openrouterApiKey: 'sk-test' });
    const mockFetch = stubFetchByUrl({
      anton: () => sseResponse(['event: complete\ndata: {"resume":true}\n\n']),
      openrouter: () => jsonResponse({ choices: [{ message: { content: 'Resumed.' } }] }),
    });

    await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID },
    });

    const openrouterCall = mockFetch.mock.calls.find(
      (c) => typeof c[0] === 'string' && (c[0] as string).includes('/chat/completions'),
    );
    expect(openrouterCall).toBeDefined();
    const init = openrouterCall![1] as RequestInit;
    const body = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.messages[1]!.content).not.toContain('User asked:');
    expect(body.messages[1]!.content).toContain('Generated artifact:');
  });

  it('appends event: summary with { text } on success', async () => {
    app = await buildTestApp({ authenticated: true, openrouterApiKey: 'sk-test' });
    stubFetchByUrl({
      anton: () => sseResponse(['event: complete\ndata: {}\n\n']),
      openrouter: () => jsonResponse({ choices: [{ message: { content: 'Pipeline resumed.' } }] }),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID },
    });

    const m = res.body.match(/event: summary\ndata: (.+)\n\n/);
    const payload = JSON.parse(m![1]!) as { text?: string };
    expect(payload.text).toBe('Pipeline resumed.');
  });
});

// ── Cancel integration — inFlight abort for stream, resume, refine ─────────

describe('Cancel via inFlight — early cancel during provisioning (stream)', () => {
  let app: FastifyInstance;
  let resolveProvision!: (val: { sshPort: number; previewPort: number; host: string }) => void;
  let cancelGenerationMock!: ReturnType<typeof vi.fn>;
  let getProjectIdMock!: ReturnType<typeof vi.fn>;
  let provisionMock!: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    await app.register(cookiePlugin);

    app.setErrorHandler((err, _req, reply) => {
      const withStatus = err as { statusCode?: number };
      return reply.status(withStatus.statusCode ?? 500).send({
        error: { code: 'INTERNAL_ERROR', message: err.message },
      });
    });

    app.decorate('config', {
      anton: { url: ANTON_URL, internalSecret: INTERNAL_SECRET },
      docker: {
        previewTokenSecret: 'test-preview-secret-32bytes!!!!!!',
        containerTtlMinutes: 60,
      },
      openrouter: { apiKey: '', model: 'test', url: 'https://openrouter.ai/api/v1/chat/completions', timeoutMs: 5000 },
      github: { frontendUrl: 'https://app.test.local' },
      ic: { url: 'http://localhost:8080', internalAuthSecret: 'test-ic-secret', routingEnabled: false, postgresDsn: 'postgresql://ic:ic@localhost:5434/ic' },
      dax: { url: 'http://localhost:8001', internalSecret: 'test-dax-secret' },
      // See the note on the other fixture's billing block — read at plugin
      // registration, so its absence fails the whole file at boot.
      billing: { creditsMetered: false, pricing: { antonFallbackCostCents: 5 } },
    });

    const provisionPromise = new Promise<{ sshPort: number; previewPort: number; host: string }>(
      (resolve) => { resolveProvision = resolve; },
    );
    provisionMock = vi.fn().mockReturnValue(provisionPromise);
    cancelGenerationMock = vi.fn().mockResolvedValue(undefined);
    getProjectIdMock = vi.fn().mockResolvedValue(null);

    app.decorate('sandboxPipeline', {
      provisionForGeneration: provisionMock,
      cancelGeneration: cancelGenerationMock,
      getProjectIdForGeneration: getProjectIdMock,
    });

    app.decorate('authenticate', async (request: FastifyRequest) => {
      (request as any).userId = TEST_USER_ID; // eslint-disable-line @typescript-eslint/no-explicit-any
    });

    await app.register(generationRoutes, { prefix: '/generate' });
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('cancel during provisioning aborts the stream handler and skips Anton', async () => {
    const generationId = 'gen-race-001';
    const projectIdInBody = 'proj-race-test-1';

    const mockFetch = vi.fn().mockImplementation((url: unknown) => {
      const u = typeof url === 'string' ? url : String(url);
      if (u.includes('/api/v1/pipeline/') && u.endsWith('/cancel')) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      if (u === `${ANTON_URL}/api/v1/plan/stream`) {
        return Promise.resolve(new Response(makeSseStream(['event: done\ndata: {}\n\n']), {
          status: 200, headers: { 'Content-Type': 'text/event-stream' },
        }));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${u}`));
    });
    vi.stubGlobal('fetch', mockFetch);

    const streamPromise = app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT, project_id: projectIdInBody, generation_id: generationId },
    });

    while (provisionMock.mock.calls.length === 0) {
      await new Promise((r) => setImmediate(r));
    }

    const cancelRes = await app.inject({
      method: 'POST',
      url: `/generate/plan/${generationId}/cancel`,
    });

    expect(cancelRes.statusCode).toBe(200);

    resolveProvision({ sshPort: 22001, previewPort: 8100, host: '10.1.0.1' });
    const streamRes = await streamPromise;

    expect(cancelGenerationMock).toHaveBeenCalledWith(projectIdInBody, generationId);
    expect(streamRes.statusCode).toBe(499);

    const startedAnton = mockFetch.mock.calls.some(([url]) => url === `${ANTON_URL}/api/v1/plan/stream`);
    expect(startedAnton).toBe(false);
  });
});

describe('Cancel via inFlight — resume cancel', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildTestApp({ authenticated: true });
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  it('cancel aborts an in-flight resume and forwards to Anton cancel endpoint', async () => {
    const generationId = 'gen-resume-cancel-001';

    // Anton resume returns a slow SSE stream that never closes by itself.
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const slowStream = new ReadableStream<Uint8Array>({
      start(ctrl) { streamController = ctrl; },
    });

    const mockFetch = vi.fn().mockImplementation((url: unknown) => {
      const u = typeof url === 'string' ? url : String(url);
      if (u === `${ANTON_URL}/api/v1/plan/resume`) {
        return Promise.resolve(new Response(slowStream, {
          status: 200, headers: { 'Content-Type': 'text/event-stream' },
        }));
      }
      if (u.includes('/api/v1/pipeline/') && u.endsWith('/cancel')) {
        return Promise.resolve(new Response(JSON.stringify({ cancelled: true }), { status: 200 }));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${u}`));
    });
    vi.stubGlobal('fetch', mockFetch);

    const resumePromise = app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID, generation_id: generationId },
    });

    // Wait for the resume handler to call Anton
    while (!mockFetch.mock.calls.some(([u]) => u === `${ANTON_URL}/api/v1/plan/resume`)) {
      await new Promise((r) => setImmediate(r));
    }

    // Fire cancel
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/generate/plan/${generationId}/cancel`,
    });
    expect(cancelRes.statusCode).toBe(200);

    // Close the slow stream so the resume handler can finish
    streamController.close();
    await resumePromise;

    // Verify Anton cancel endpoint was called with the correct generationId
    const antonCancelCall = mockFetch.mock.calls.find(
      ([u]) => typeof u === 'string' && u.includes(`/api/v1/pipeline/${generationId}/cancel`),
    );
    expect(antonCancelCall).toBeDefined();
  });
});

// P1-8: /plan/resume kept the OLD onClientClose -> abort()+cancel handler
// after the other stream routes in this file moved to the disconnect-safe
// pattern (T1: disconnect != cancel) — a mid-run socket close (reload, tab
// close, laptop sleep) must not abort a healthy, already-paid-for resumed
// run. Only the explicit POST /generate/plan/:generationId/cancel route
// (covered above) may abort it.
describe('POST /generate/plan/resume — disconnect must not cancel a healthy run (P1-8)', () => {
  let app: FastifyInstance;
  let capturedRaw: NodeJS.EventEmitter | null;

  beforeEach(async () => {
    capturedRaw = null;
    app = await buildTestApp({
      authenticated: true,
      onRequestHook: (request) => {
        if (request.url === '/generate/plan/resume') {
          capturedRaw = request.raw as unknown as NodeJS.EventEmitter;
        }
      },
    });
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  it('a mid-stream socket close does not abort the Anton fetch or call its cancel endpoint', async () => {
    const generationId = 'gen-resume-disconnect-001';

    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const slowStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        streamController = ctrl;
      },
    });

    const mockFetch = vi.fn().mockImplementation((url: unknown) => {
      const u = typeof url === 'string' ? url : String(url);
      if (u === `${ANTON_URL}/api/v1/plan/resume`) {
        return Promise.resolve(
          new Response(slowStream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
        );
      }
      if (u.includes('/api/v1/pipeline/') && u.endsWith('/cancel')) {
        return Promise.resolve(new Response(JSON.stringify({ cancelled: true }), { status: 200 }));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${u}`));
    });
    vi.stubGlobal('fetch', mockFetch);

    const resumePromise = app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID, generation_id: generationId },
    });

    // Wait for the resume handler to reach Anton (and register onClientClose).
    while (!mockFetch.mock.calls.some(([u]) => u === `${ANTON_URL}/api/v1/plan/resume`)) {
      await new Promise((r) => setImmediate(r));
    }
    expect(capturedRaw).not.toBeNull();

    // Simulate the client disconnecting mid-stream (tab close / reload) —
    // NOT the explicit cancel route.
    capturedRaw!.emit('close');
    await new Promise((r) => setImmediate(r));

    // Let the still-running Anton stream finish naturally.
    streamController.close();
    await resumePromise;

    // The disconnect must NOT have triggered Anton's own pipeline cancel.
    const antonCancelCall = mockFetch.mock.calls.find(
      ([u]) => typeof u === 'string' && u.includes(`/api/v1/pipeline/${generationId}/cancel`),
    );
    expect(antonCancelCall).toBeUndefined();
  });
});

// ── Cancel edge cases ──────────────────────────────────────────────────────────

describe('Cancel edge cases', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildTestApp({ authenticated: true, openrouterApiKey: 'sk-test' });
  });

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  it('returns 200 cleanly when cancelling an unknown generationId', async () => {
    // Anton cancel endpoint returns 200 — nothing else should be touched.
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ cancelled: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/never-registered-001/cancel',
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { cancelled: boolean };
    expect(body.cancelled).toBe(true);
  });

  it('handles double-cancel without crashing', async () => {
    const generationId = 'gen-double-cancel-001';
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ cancelled: true }), { status: 200 }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const first = await app.inject({
      method: 'POST',
      url: `/generate/plan/${generationId}/cancel`,
    });
    const second = await app.inject({
      method: 'POST',
      url: `/generate/plan/${generationId}/cancel`,
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
  });

  it('returns 200 with anton_rejected note when Anton cancel responds non-200', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'internal' }), { status: 500 }),
    );
    vi.stubGlobal('fetch', mockFetch);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/gen-anton-rejects-001/cancel',
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { cancelled: boolean; note?: string };
    expect(body.cancelled).toBe(true);
    expect(body.note).toBe('anton_rejected');
  });

  it('returns 200 with anton_unreachable note when Anton cancel network-fails', async () => {
    const mockFetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    vi.stubGlobal('fetch', mockFetch);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/gen-anton-down-001/cancel',
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { cancelled: boolean; note?: string };
    expect(body.cancelled).toBe(true);
    expect(body.note).toBe('anton_unreachable');
  });

});

// ── Billing integration ────────────────────────────────────────────────────────
//
// All four generation endpoints now run a wallet pre-check before Anton is
// invoked, and the two sync endpoints (POST /plan and POST /refine) fire a
// background deduction with real LLM cost after Anton responds. The deduction
// is deliberately fire-and-forget — failures must not break the user-facing
// response, since the user already received their generation.

describe('Generation routes — billing pre-check', () => {
  let app: FastifyInstance;
  beforeEach(async () => { app = await buildTestApp(); });
  afterEach(async () => { await app?.close(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it('returns 402 INSUFFICIENT_CREDITS on /plan when wallet is short', async () => {
    getMockBilling().estimateAndCheckWallet.mockResolvedValueOnce({
      has_enough_balance: false,
      estimated_credits: 50,
      estimated_cost_cents: 500,
      estimate_source: 'historical',
      sample_size: 10,
      wallet_total_credits: 5,
      payg_enabled: false,
      classifier_cost_cents: 0,
    });
    const fetchMock = stubAntonJson(antonProjectResponse());

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(402);
    const body = JSON.parse(res.body) as { error: { code: string; details: { wallet_total_credits: number } } };
    expect(body.error.code).toBe('INSUFFICIENT_CREDITS');
    expect(body.error.details.wallet_total_credits).toBe(5);
    // Crucial: Anton was never called — no LLM cost burned.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 402 on /plan/stream when wallet is short — no container provisioned', async () => {
    getMockBilling().estimateAndCheckWallet.mockResolvedValueOnce({
      has_enough_balance: false,
      estimated_credits: 50,
      estimated_cost_cents: 500,
      estimate_source: 'fallback',
      sample_size: 0,
      wallet_total_credits: 0,
      payg_enabled: false,
      classifier_cost_cents: 0,
    });
    const fetchMock = stubAntonSse(['data: {}\n\n']);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(402);
    expect(fetchMock).not.toHaveBeenCalled();
    // Container provisioning was never attempted.
    const stub = (app as unknown as { sandboxPipeline: { provisionForGeneration: ReturnType<typeof vi.fn> } })
      .sandboxPipeline;
    expect(stub.provisionForGeneration).not.toHaveBeenCalled();
  });

  it('proceeds normally when balance is sufficient (default mock allows)', async () => {
    stubAntonJson(antonProjectResponse());

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(200);
    expect(getMockBilling().estimateAndCheckWallet).toHaveBeenCalledWith({
      userId: TEST_USER_ID,
      projectId: null,
      prompt: VALID_PROMPT,
    });
  });

  it('omits the prompt for /plan/resume (resume bodies have no prompt)', async () => {
    stubAntonSse(['data: {}\n\n']);

    await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID },
    });

    expect(getMockBilling().estimateAndCheckWallet).toHaveBeenCalledWith({
      userId: TEST_USER_ID,
      projectId: VALID_PROJECT_ID,
    });
  });

  it('proceeds even when pre-check throws (degrades gracefully)', async () => {
    getMockBilling().estimateAndCheckWallet.mockRejectedValueOnce(new Error('db down'));
    stubAntonJson(antonProjectResponse());

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(200);
    // Authoritative gate is still the post-deduct wallet lock; pre-check
    // is just a courtesy. A pre-check crash must not block the user.
  });
});

describe('Generation routes — billing post-deduct', () => {
  let app: FastifyInstance;
  beforeEach(async () => { app = await buildTestApp(); });
  afterEach(async () => { await app?.close(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it('fires deduction after /plan with cost from Anton response', async () => {
    stubAntonJson({
      ...antonProjectResponse(),
      total_cost_estimate_usd: 0.0875, // → 9 cents
      total_tokens_used: 1500,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(200);
    // Wait for fire-and-forget deduction to fire.
    await new Promise((r) => setImmediate(r));

    const deductCall = getMockBilling().deductCreditsForAction.mock.calls[0];
    expect(deductCall?.[0]).toBe(TEST_USER_ID);
    const body = deductCall?.[1] as {
      action_type: string;
      cost_inputs: { main_gen_cost_cents: number; summary_cost_cents: number | null; classifier_cost_cents: number | null };
      project_id?: string;
    };
    expect(body.action_type).toBe('full_web_app');
    expect(body.cost_inputs.main_gen_cost_cents).toBe(9);
    expect(body.cost_inputs.summary_cost_cents).toBeNull();
    expect(body.project_id).toBe(VALID_PROJECT_ID);
  });

  it('forwards classifier cost from pre-check to deduction', async () => {
    getMockBilling().estimateAndCheckWallet.mockResolvedValueOnce({
      has_enough_balance: true,
      estimated_credits: 10,
      estimated_cost_cents: 100,
      estimate_source: 'classifier',
      sample_size: 0,
      wallet_total_credits: 100,
      payg_enabled: false,
      classifier_cost_cents: 2,
    });
    stubAntonJson(antonProjectResponse());

    await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });
    await new Promise((r) => setImmediate(r));

    const deductCall = getMockBilling().deductCreditsForAction.mock.calls[0];
    const body = deductCall?.[1] as { cost_inputs: { classifier_cost_cents: number | null } };
    expect(body.cost_inputs.classifier_cost_cents).toBe(2);
  });

  it('passes null classifier cost when classifier did not run', async () => {
    stubAntonJson(antonProjectResponse());

    await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });
    await new Promise((r) => setImmediate(r));

    const deductCall = getMockBilling().deductCreditsForAction.mock.calls[0];
    const body = deductCall?.[1] as { cost_inputs: { classifier_cost_cents: number | null } };
    expect(body.cost_inputs.classifier_cost_cents).toBeNull();
  });

  it('forwards estimate_source and estimate_cents for retro-comparison', async () => {
    getMockBilling().estimateAndCheckWallet.mockResolvedValueOnce({
      has_enough_balance: true,
      estimated_credits: 13,
      estimated_cost_cents: 130,
      estimate_source: 'historical',
      sample_size: 7,
      wallet_total_credits: 100,
      payg_enabled: false,
      classifier_cost_cents: 0,
    });
    stubAntonJson(antonProjectResponse());

    await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });
    await new Promise((r) => setImmediate(r));

    const body = getMockBilling().deductCreditsForAction.mock.calls[0]?.[1] as {
      estimate_cents: number;
      estimate_source: string;
    };
    expect(body.estimate_cents).toBe(130);
    expect(body.estimate_source).toBe('historical');
  });

  it('does not break user response when deduction throws', async () => {
    getMockBilling().deductCreditsForAction.mockRejectedValueOnce(new Error('wallet locked'));
    stubAntonJson(antonProjectResponse());

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(200);
    // No crash, no user-facing error — deduction failure is logged for
    // reconciliation but the user already got their generation.
  });

  it('handles a null Anton response without crashing the route', async () => {
    // Defensive: if Anton ever returns literal null JSON, optional chains in
    // the cost extraction must keep the route alive. Cost falls back.
    stubAntonJson(null);

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(200);
    await new Promise((r) => setImmediate(r));

    // Deduction still fires — main_cost_cents is null (extracted from null body),
    // formula falls back to ANTON_FALLBACK_COST_CENTS.
    expect(getMockBilling().deductCreditsForAction).toHaveBeenCalledOnce();
    const body = getMockBilling().deductCreditsForAction.mock.calls[0]?.[1] as {
      cost_inputs: { main_gen_cost_cents: number | null };
    };
    expect(body.cost_inputs.main_gen_cost_cents).toBeNull();
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('skips deduction when SSE stream errored mid-flight (no clean completion)', async () => {
    // Stream that closes with an error before any final event lands.
    const erroringStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: progress\ndata: 50\n\n'));
        controller.error(new Error('upstream blew up'));
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(erroringStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      ),
    );

    await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });
    await new Promise((r) => setImmediate(r));

    // Stream errored → no deduction. User didn't get their full result.
    expect(getMockBilling().deductCreditsForAction).not.toHaveBeenCalled();
  });
});

// STREAM-1: these fixtures were updated from the legacy generic `complete`
// event name to Anton's real terminal event `pipeline_complete`. The
// termination-reason mapping (generation.routes.ts's classifyEngineTerminal)
// now recognizes ONLY Anton's four actual terminal events (pipeline_complete/
// _error/_timeout/_cancelled, confirmed against Anton-v2/server/routes/
// stream.py) — a clean stream close with none of those present is treated as
// a silently-died pipeline ('failed_anton', not billed), since a healthy Anton
// run always emits pipeline_complete. `complete` was never a real Anton event
// name; keeping these fixtures on it would now (correctly) assert a dead run
// bills as a success, which is exactly the bug STREAM-1 fixes.
describe('Generation routes — SSE billing post-deduct', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    (globalThis as { __lastClassifierCostCents?: number | null }).__lastClassifierCostCents = null;
    // Drive a COMPLETED warm generation (ok:true, previewUrl) so the termination
    // reason is 'completed' and the post-deduct billing runs — these tests assert
    // the preflight cost fields are FORWARDED to the deduction. A failed_pipeline
    // gen no longer bills (the failed-gen billing fix), so this must exercise a
    // genuine completion rather than an accidentally-thrown warm run.
    app = await buildTestApp({
      openrouterApiKey: 'test-key',
      sandboxPipelineOverrides: { runGenerationInWarmContainer: makeWarmPipelineMock() },
    });
  });
  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    (globalThis as { __lastClassifierCostCents?: number | null }).__lastClassifierCostCents = null;
  });

  // TODO(astra-cutover): rewrite for the in-process Astra pipeline + safety gate (was Anton HTTP-proxy / IC-classify behavior).
  it.skip('extracts cost from final SSE event and deducts after /plan/stream completes', async () => {
    // Anton's stream ends with its real terminal event (pipeline_complete),
    // whose data is the ProjectResponseSchema JSON.
    const finalData = JSON.stringify({
      project_id: VALID_PROJECT_ID,
      status: 'success',
      total_cost_estimate_usd: 0.0875, // → 9 cents
      total_tokens_used: 12500,
    });
    stubFetchByUrl({
      anton: () => sseResponse([
        'event: progress\ndata: 25\n\n',
        'event: progress\ndata: 75\n\n',
        `event: pipeline_complete\ndata: ${finalData}\n\n`,
      ]),
      openrouter: () => jsonResponse({
        choices: [{ message: { content: 'Built a SaaS app' } }],
        usage: { total_cost: 0.0001 },
      }),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });

    expect(res.statusCode).toBe(200);
    await new Promise((r) => setImmediate(r));

    expect(getMockBilling().deductCreditsForAction).toHaveBeenCalledOnce();
    const body = getMockBilling().deductCreditsForAction.mock.calls[0]?.[1] as {
      action_type: string;
      project_id?: string;
      cost_inputs: { main_gen_cost_cents: number | null; summary_cost_cents: number | null };
    };
    expect(body.action_type).toBe('full_web_app');
    expect(body.project_id).toBeTruthy(); // generated UUID when not provided in body
    expect(body.cost_inputs.main_gen_cost_cents).toBe(9);
    expect(body.cost_inputs.summary_cost_cents).toBe(0); // 0.0001 USD rounds to 0 cents
  });

  it('deducts with null main cost when final event has no cost field', async () => {
    // Final event with a generation result but no cost number — billing
    // falls back to the formula's ANTON_FALLBACK_COST_CENTS.
    const finalData = JSON.stringify({
      project_id: VALID_PROJECT_ID,
      status: 'success',
    });
    stubFetchByUrl({
      anton: () => sseResponse([`event: pipeline_complete\ndata: ${finalData}\n\n`]),
      openrouter: () => jsonResponse({
        choices: [{ message: { content: 'Done' } }],
      }),
    });

    await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });
    await new Promise((r) => setImmediate(r));

    expect(getMockBilling().deductCreditsForAction).toHaveBeenCalledOnce();
    const body = getMockBilling().deductCreditsForAction.mock.calls[0]?.[1] as {
      cost_inputs: { main_gen_cost_cents: number | null };
    };
    expect(body.cost_inputs.main_gen_cost_cents).toBeNull();
  });

  it('deducts on /plan/resume too with action_type=full_web_app', async () => {
    const finalData = JSON.stringify({
      project_id: VALID_PROJECT_ID,
      total_cost_estimate_usd: 0.03,
    });
    // `pipeline_complete` (Anton's real terminal event), not the legacy
    // `complete` fixture: resume billing now requires a REAL terminal event
    // (classifyEngineTerminal !== null) — a terminal-less close means the
    // pipeline died silently or the run was already billed on the original
    // stream, and must not deduct.
    stubFetchByUrl({
      anton: () => sseResponse([`event: pipeline_complete\ndata: ${finalData}\n\n`]),
      openrouter: () => jsonResponse({ choices: [{ message: { content: 'OK' } }] }),
    });

    await app.inject({
      method: 'POST',
      url: '/generate/plan/resume',
      payload: { project_id: VALID_PROJECT_ID },
    });
    await new Promise((r) => setImmediate(r));

    expect(getMockBilling().deductCreditsForAction).toHaveBeenCalledOnce();
    const body = getMockBilling().deductCreditsForAction.mock.calls[0]?.[1] as {
      action_type: string;
      project_id?: string;
      cost_inputs: { main_gen_cost_cents: number | null };
    };
    expect(body.action_type).toBe('full_web_app');
    expect(body.project_id).toBe(VALID_PROJECT_ID);
    expect(body.cost_inputs.main_gen_cost_cents).toBe(3);
  });

  it('forwards classifier cost from pre-check through SSE deduction', async () => {
    getMockBilling().estimateAndCheckWallet.mockResolvedValueOnce({
      has_enough_balance: true,
      estimated_credits: 10,
      estimated_cost_cents: 100,
      estimate_source: 'classifier',
      sample_size: 0,
      wallet_total_credits: 100,
      payg_enabled: false,
      classifier_cost_cents: 1,
    });
    stubFetchByUrl({
      anton: () => sseResponse([
        `event: pipeline_complete\ndata: ${JSON.stringify({ total_cost_estimate_usd: 0.02 })}\n\n`,
      ]),
      openrouter: () => jsonResponse({ choices: [{ message: { content: 'OK' } }] }),
    });

    await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });
    await new Promise((r) => setImmediate(r));

    const body = getMockBilling().deductCreditsForAction.mock.calls[0]?.[1] as {
      cost_inputs: { classifier_cost_cents: number | null };
    };
    expect(body.cost_inputs.classifier_cost_cents).toBe(1);
  });
});

// ── AI scroll-video clip metering (onMediaClipGenerated → deduct) ─────────────
//
// The pipeline produces at most one fal.ai clip per eligible generation and
// tells the ROUTE about it through `onMediaClipGenerated`; the route owns what
// that costs. Before this hook the clip was real provider spend with no ledger
// row at all. These tests pin the wiring end of it: the hook must reach
// billing, with the flat action price (NOT the metered cost→credits formula,
// which is calibrated on LLM spend), and must not fire when no clip was made.
describe('Generation routes — scroll-video clip metering', () => {
  let app: FastifyInstance;

  /** Warm-pipeline stand-in that produces a clip and reports it, like the real one. */
  function pipelineThatGeneratesAClip(): ReturnType<typeof vi.fn> {
    return vi.fn().mockImplementation(
      async (spec: {
        engines?: string[];
        onEnginesResolved?: (engines: string[], reason: string) => void;
        onMediaClipGenerated?: () => void;
      }) => {
        const engines = spec.engines ?? ['anton'];
        spec.onEnginesResolved?.(engines, 'test');
        // Fired from the media job mid-run, exactly where the real pipeline
        // fires it (after fal returned, before the generation finishes).
        spec.onMediaClipGenerated?.();
        return {
          ok: true,
          blocked: false,
          blockReason: null,
          engines,
          containerId: 'c1',
          previewPort: 8100,
          previewUrl: 'https://preview.test',
          mobilePreviewUrl: null,
          zipKey: 'zip-key',
          perEngine: [],
          cancelled: false,
          timedOut: false,
        };
      },
    );
  }

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('charges the clip as its own flat action, on top of the generation charge', async () => {
    app = await buildTestApp({
      sandboxPipelineOverrides: { runGenerationInWarmContainer: pipelineThatGeneratesAClip() },
    });
    stubFetchByUrl({
      anton: () => sseResponse(['event: pipeline_complete\ndata: {}\n\n']),
      openrouter: () => jsonResponse({ choices: [{ message: { content: 'OK' } }] }),
    });

    await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });
    await new Promise((r) => setImmediate(r));

    const calls = getMockBilling().deductCreditsForAction.mock.calls;
    const clipCalls = calls.filter(
      (call) => (call[1] as { action_type: string }).action_type === 'scroll_video_clip',
    );
    expect(clipCalls).toHaveLength(1);
    const body = clipCalls[0]![1] as { action_type: string; cost_inputs?: unknown };
    // NO cost_inputs: its presence would switch billing to the LLM-cost
    // formula. A clip is priced flat from SCROLL_VIDEO_CREDIT_COST.
    expect(body.cost_inputs).toBeUndefined();
    // The generation's own charge is untouched and still separate.
    expect(
      calls.filter((call) => (call[1] as { action_type: string }).action_type === 'full_web_app'),
    ).toHaveLength(1);
  });

  it('does not charge for a clip when the pipeline never produced one', async () => {
    app = await buildTestApp({
      sandboxPipelineOverrides: { runGenerationInWarmContainer: makeWarmPipelineMock() },
    });
    stubFetchByUrl({
      anton: () => sseResponse(['event: pipeline_complete\ndata: {}\n\n']),
      openrouter: () => jsonResponse({ choices: [{ message: { content: 'OK' } }] }),
    });

    await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });
    await new Promise((r) => setImmediate(r));

    const calls = getMockBilling().deductCreditsForAction.mock.calls;
    expect(
      calls.some((call) => (call[1] as { action_type: string }).action_type === 'scroll_video_clip'),
    ).toBe(false);
  });

  it('a billing failure neither throws nor stops the generation from completing', async () => {
    app = await buildTestApp({
      sandboxPipelineOverrides: { runGenerationInWarmContainer: pipelineThatGeneratesAClip() },
    });
    getMockBilling().deductCreditsForAction.mockRejectedValue(new Error('wallet service down'));
    stubFetchByUrl({
      anton: () => sseResponse(['event: pipeline_complete\ndata: {}\n\n']),
      openrouter: () => jsonResponse({ choices: [{ message: { content: 'OK' } }] }),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/generate/plan/stream',
      payload: { prompt: VALID_PROMPT },
    });
    await new Promise((r) => setImmediate(r));

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('event: pipeline_complete');
  });
});

// ── Durable event history (generation_events, migration 038) ──────────────────
//
// The Redis replay buffer is wiped by the next turn's begin() and expires with
// the container TTL, so GET /plan/events/:projectId used to 404 the moment it
// lapsed and the project page rendered an empty feed for a run that really did
// happen. These tests pin the durable fallback + the JSON history endpoint.
//
// Note the harness decorates `redis` as {}, so replayBuffer.exists() throws
// internally and returns false — i.e. "the Redis buffer is gone" is the default
// state here, which is exactly the case under test.

/** Rows the fake Postgres returns, in stream order. */
function persistedEventRows() {
  return [
    { seq: 1, generation_id: 'gen-1', event_name: 'pipeline_start', payload: {}, record: 'id: 1\nevent: pipeline_start\ndata: {}\n\n', created_at: new Date('2026-07-25T10:00:00Z') },
    { seq: 2, generation_id: 'gen-1', event_name: 'agent_start', payload: { agent_name: 'planner' }, record: 'id: 2\nevent: agent_start\ndata: {"agent_name":"planner"}\n\n', created_at: new Date('2026-07-25T10:00:01Z') },
    { seq: 3, generation_id: 'gen-1', event_name: 'file_write', payload: { path: 'app/page.tsx' }, record: 'id: 3\nevent: file_write\ndata: {"path":"app/page.tsx"}\n\n', created_at: new Date('2026-07-25T10:00:02Z') },
  ];
}

/** Dispatch a generation_events query to the right canned result set. */
function makeEventStoreDb(rows: ReturnType<typeof persistedEventRows>) {
  return async (sql: string, values?: unknown[]) => {
    if (sql.includes('SELECT generation_id\n')) {
      // latestGenerationId
      return { rows: rows.length ? [{ generation_id: rows[rows.length - 1]!.generation_id }] : [] };
    }
    if (sql.includes('COUNT(*)')) {
      return {
        rows: [{ generation_id: 'gen-1', event_count: String(rows.length), started_at: new Date('2026-07-25T10:00:00Z'), ended_at: new Date('2026-07-25T10:00:02Z') }],
      };
    }
    if (sql.includes('SELECT record')) {
      // recordsForReplay — honor the seq cursor the route passed through.
      const fromSeq = Number(values?.[2] ?? values?.[1] ?? 0);
      return { rows: rows.filter((r) => r.seq > fromSeq).map((r) => ({ record: r.record })) };
    }
    if (sql.includes('SELECT seq, generation_id')) {
      return { rows };
    }
    return { rows: [] };
  };
}

describe('GET /generate/plan/events/:projectId — durable fallback', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  it('serves the persisted transcript as SSE when the Redis buffer is gone', async () => {
    app = await buildTestApp({ dbQuery: makeEventStoreDb(persistedEventRows()) });

    const res = await app.inject({
      method: 'GET',
      url: '/generate/plan/events/mock-project-id',
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    // Byte-identical wire records, in order, with their original ids intact so
    // the client's Last-Event-ID cursor keeps working across the fallback.
    expect(res.body).toContain('id: 1\nevent: pipeline_start');
    expect(res.body).toContain('id: 3\nevent: file_write');
    // Synthesized terminal — the client only stops reconnecting on `done`, and a
    // persisted run may have been capped/interrupted before emitting one.
    expect(res.body).toContain('event: done');
  });

  it('honors Last-Event-ID on the fallback so a reconnect is incremental', async () => {
    app = await buildTestApp({ dbQuery: makeEventStoreDb(persistedEventRows()) });

    const res = await app.inject({
      method: 'GET',
      url: '/generate/plan/events/mock-project-id',
      headers: { 'last-event-id': '2' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('event: pipeline_start');
    expect(res.body).not.toContain('event: agent_start');
    expect(res.body).toContain('id: 3\nevent: file_write');
  });

  it('still 404s when neither Redis nor the durable log has anything', async () => {
    app = await buildTestApp({ dbQuery: makeEventStoreDb([]) });

    const res = await app.inject({
      method: 'GET',
      url: '/generate/plan/events/mock-project-id',
    });

    // The client branches on this 404 to unlock the composer (the "wedged"
    // path), so it must stay a 404 and not become an empty 200 stream.
    expect(res.statusCode).toBe(404);
  });

  it('404s rather than 500s when the durable read itself fails', async () => {
    app = await buildTestApp({
      dbQuery: async () => {
        throw new Error('connection terminated');
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/generate/plan/events/mock-project-id',
    });

    expect(res.statusCode).toBe(404);
  });
});

describe('GET /generate/plan/history/:projectId', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
    vi.unstubAllGlobals();
  });

  it('returns the persisted events plus the per-run summary', async () => {
    app = await buildTestApp({ dbQuery: makeEventStoreDb(persistedEventRows()) });

    const res = await app.inject({
      method: 'GET',
      url: '/generate/plan/history/mock-project-id',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      projectId: string;
      generationId: string | null;
      truncated: boolean;
      generations: Array<{ generationId: string; eventCount: number }>;
      events: Array<{ seq: number; event: string; payload: unknown }>;
    };

    expect(body.projectId).toBe('mock-project-id');
    expect(body.events.map((e) => e.event)).toEqual([
      'pipeline_start',
      'agent_start',
      'file_write',
    ]);
    expect(body.events[2]?.payload).toEqual({ path: 'app/page.tsx' });
    expect(body.truncated).toBe(false);
    expect(body.generations[0]).toMatchObject({ generationId: 'gen-1', eventCount: 3 });
  });

  it('requires auth', async () => {
    app = await buildTestApp({ authenticated: false });

    const res = await app.inject({
      method: 'GET',
      url: '/generate/plan/history/mock-project-id',
    });

    expect(res.statusCode).toBe(401);
  });
});
