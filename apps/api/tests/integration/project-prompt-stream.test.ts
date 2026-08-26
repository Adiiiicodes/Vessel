// Regression test for the refine stream's time-to-first-byte.
//
// POST /projects/:id/prompt used to call startSse() only AFTER `svc.resume()` and
// `waitForEngineServices()` had returned. On a project whose container had been
// reaped that is a cold resume — hydrate + engine boot, measured at ~153s on
// 2026-08-03 (Test 3b) — and for that entire window the response wrote ZERO
// bytes. Cloudflare severs an origin that has been idle ~100s: nginx logged the
// POST as 499 at +125s (28s BEFORE refine_session_start), the browser got
// Cloudflare's own error page, which carries no CORS headers, so the tab saw
// `No 'Access-Control-Allow-Origin'` + net::ERR_FAILED and showed no progress
// and no completion card for 891s. The refine itself had completed fine — a
// reload rendered everything — and the backend never noticed, logging
// clientDisconnected:false.
//
// So what is asserted here is a TIMING property, not a body: bytes must be on
// the socket while the resume is still pending.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from 'fastify';
import type { Pool } from 'pg';

// ── Module mocks ───────────────────────────────────────────────────────────────
// Everything projectRoutes() constructs internally. Only the resume/engine
// timing is under test, so the persistence + billing collaborators are inert.

const resumeGate = {
  started: null as null | (() => void),
  release: null as null | (() => void),
  waited: Promise.resolve(),
};

vi.mock('../../src/services/project/project.service.js', () => ({
  ProjectsService: vi.fn().mockImplementation(() => ({
    resume: vi.fn().mockImplementation(async () => {
      resumeGate.started?.();
      await resumeGate.waited;
    }),
  })),
}));

vi.mock('../../src/services/project/project.repository.js', () => ({
  ProjectsRepository: vi.fn().mockImplementation(() => ({
    findByIdForUser: vi.fn().mockResolvedValue({ id: 'proj-1', engine: 'anton' }),
    insertMessage: vi.fn().mockResolvedValue({ id: 'msg-1' }),
  })),
}));

vi.mock('../../src/services/billing/billing.service.js', () => ({
  BillingService: vi.fn().mockImplementation(() => ({})),
}));
vi.mock('../../src/services/project/utils/cost-buffer.util.js', () => ({
  CostBuffer: vi.fn().mockImplementation(() => ({})),
}));
vi.mock('../../src/services/project/utils/title-generator.util.js', () => ({
  TitleGenerator: vi.fn().mockImplementation(() => ({})),
}));
vi.mock('../../src/services/usage/llm-usage.repository.js', () => ({
  LlmUsageRepository: vi.fn().mockImplementation(() => ({})),
}));
vi.mock('../../src/services/project/onStreamEnd.js', () => ({
  OnStreamEnd: vi.fn().mockImplementation(() => ({
    handle: vi.fn().mockResolvedValue(undefined),
  })),
}));
vi.mock('../../src/services/generation/utils/generation-event-store.js', () => ({
  GenerationEventStore: vi.fn().mockImplementation(() => ({})),
}));
vi.mock('../../src/services/generation/utils/generation-replay-buffer.util.js', () => ({
  GenerationReplayBuffer: vi.fn().mockImplementation(() => ({
    begin: vi.fn().mockResolvedValue(undefined),
    append: vi.fn().mockResolvedValue(undefined),
  })),
}));
// The clarifying-questions gate is a paid model call; resolve it to "clear".
vi.mock('../../src/services/generation/questions/pre-build-gate.js', () => ({
  runPreBuildQuestionGate: vi.fn().mockResolvedValue({ promptSuffix: '' }),
}));

const { projectRoutes } = await import('../../src/services/project/routes/project.routes.js');

// ── Harness ────────────────────────────────────────────────────────────────────

/** Chunks written to reply.raw, captured in order as the handler produces them. */
let writes: string[];

async function buildApp(
  runRefinementAstra: (spec: {
    onEvent: (name: string, data: string) => void;
  }) => Promise<{ outcome: string }>,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  app.decorate('config', {
    docker: { containerTtlMinutes: 30, previewTokenSecret: 'secret' },
    openrouter: {
      apiKey: 'k',
      model: 'deepseek/deepseek-v4-pro',
      questionsModel: 'deepseek/deepseek-v4-flash',
      timeoutMs: 1000,
      questionsTimeoutMs: 1000,
    },
    github: { frontendUrl: 'https://app.test.local' },
    // Read at plugin REGISTRATION time (OnStreamEnd's `creditsMetered`), so an
    // absent block fails the whole file at boot rather than at an assertion.
    // `false` is the production default.
    billing: { creditsMetered: false },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.decorate('db', {} as unknown as Pool);
  app.decorate('redis', {
    // Concurrency lock: acquired, then released via eval.
    set: vi.fn().mockResolvedValue('OK'),
    eval: vi.fn().mockResolvedValue(1),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.decorate('storageService', {} as any);
  app.decorate('containerService', {
    getProjectContainerRow: vi.fn().mockResolvedValue({ container_id: 'c1', preview_port: 3000 }),
    getContainerEndpoints: vi.fn().mockResolvedValue({ host: '10.0.0.2', ports: { astra: 8000 } }),
    touchActivity: vi.fn().mockResolvedValue(undefined),
    getState: vi.fn().mockResolvedValue(null),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.decorate('resumeService', {} as any);
  app.decorate('sandboxPipeline', {
    waitForEngineServices: vi.fn().mockResolvedValue(undefined),
    runRefinementAstra: vi.fn().mockImplementation(runRefinementAstra),
    // The cancel registry + the terminal-event safety net. The refine route
    // calls all three unconditionally — register before the turn, release and
    // ensure in its `finally` — so a stub missing them 500s the whole route.
    registerInFlightGeneration: vi.fn(),
    releaseInFlightGeneration: vi.fn(),
    ensureGenerationTerminal: vi.fn().mockResolvedValue(undefined),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.decorate('attachmentService', {} as any);
  app.decorate('authenticate', async (request: FastifyRequest) => {
    (request as FastifyRequest & { userId?: string }).userId = 'user-1';
  });

  // Capture raw writes so the stream can be inspected WHILE the handler runs —
  // inject() only hands back a body once the response has ended, which is
  // exactly the information this test must not depend on.
  app.addHook('onRequest', async (_req, reply: FastifyReply) => {
    const raw = reply.raw as unknown as { write: (c: unknown) => boolean };
    const original = raw.write.bind(raw);
    raw.write = (chunk: unknown): boolean => {
      writes.push(String(chunk));
      return original(chunk);
    };
  });

  await app.register(projectRoutes, { prefix: '/projects' });
  await app.ready();
  return app;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  writes = [];
  resumeGate.started = null;
  resumeGate.release = null;
  resumeGate.waited = Promise.resolve();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('POST /projects/:id/prompt — first byte precedes the container resume', () => {
  it('has already streamed the intro + a keepalive while resume is still pending', async () => {
    // Hold the resume open, standing in for the ~153s cold hydrate + engine boot.
    const resumeBlocked = deferred();
    const resumeEntered = deferred();
    resumeGate.waited = resumeBlocked.promise;
    resumeGate.started = () => resumeEntered.resolve();

    const app = await buildApp(async (spec) => {
      spec.onEvent('agent_start', '{"agent":"astra"}');
      return { outcome: 'completed' };
    });

    const injection = app.inject({
      method: 'POST',
      url: '/projects/proj-1/prompt',
      payload: { prompt: 'make the hero blue' },
    });

    // The handler is now parked inside svc.resume().
    await resumeEntered.promise;

    const soFar = writes.join('');
    // THE REGRESSION. Before the fix this was the empty string for ~153s, which
    // is what Cloudflare turned into a 499 + a CORS-less error page.
    expect(soFar).not.toBe('');
    // A comment frame alone would keep the connection alive but leave the UI
    // blank, which was the other half of the reported symptom — so the intro
    // frames go out too, and the user sees the turn start.
    expect(soFar).toContain('event: project');
    expect(soFar).toContain('event: pipeline_start');
    expect(soFar).toContain('Preparing your project');
    // ...and the keep-alive is armed from t=0, so a resume longer than
    // Cloudflare's ~100s idle window still never idles.
    expect(soFar).toContain(': keepalive');
    // No terminal event has been invented while the work is still running.
    expect(soFar).not.toContain('event: done');

    resumeBlocked.resolve();
    const res = await injection;

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const body = res.body;
    // Real engine output flowed after the resume, and the turn terminated.
    expect(body).toContain('event: agent_start');
    expect(body).toContain('event: pipeline_complete');
    expect(body).toContain('event: done');

    await app.close();
  });

  it('stops the keepalive at the terminal event — none written after `done`', async () => {
    const app = await buildApp(async (spec) => {
      spec.onEvent('agent_complete', '{}');
      return { outcome: 'completed' };
    });

    const res = await app.inject({
      method: 'POST',
      url: '/projects/proj-1/prompt',
      payload: { prompt: 'tweak the copy' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.body;
    const afterDone = body.slice(body.lastIndexOf('event: done'));
    expect(afterDone).not.toContain(': keepalive');

    await app.close();
  });

  it('still reports a resume failure as a terminal SSE error, not a dead socket', async () => {
    // The stream is open before the resume now, so a resume that throws can no
    // longer answer with a JSON error — it must terminate the stream cleanly.
    resumeGate.started = () => {
      throw new Error('warm pool exhausted');
    };

    const app = await buildApp(async () => ({ outcome: 'completed' }));

    const res = await app.inject({
      method: 'POST',
      url: '/projects/proj-1/prompt',
      payload: { prompt: 'anything' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('event: pipeline_error');
    expect(res.body).toContain('warm pool exhausted');
    expect(res.body).toContain('event: done');

    await app.close();
  });
});
