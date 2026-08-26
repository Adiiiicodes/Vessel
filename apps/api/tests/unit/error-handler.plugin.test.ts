// Unit tests for the error-handler plugin.
//
// Key security assertion: stack traces must NEVER appear in HTTP responses
// for any environment — they are written to the logger only.
// Previously the handler leaked stacks in 'development' and 'test' envs.

import { describe, it, expect, vi, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

// ── Mutable env ref — must be created with vi.hoisted so it's available
// inside the vi.mock factory (which is hoisted before imports) ─────────────

const configState = vi.hoisted(() => ({ env: 'development' as string }));

vi.mock('../../src/config/index.js', () => ({
  get config() {
    return { server: { env: configState.env } };
  },
}));

// ── Import plugin AFTER mock setup ────────────────────────────────────────

// eslint-disable-next-line import/first
import errorHandlerPlugin from '../../src/plugins/error-handler.js';

// ── Helpers ───────────────────────────────────────────────────────────────

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(errorHandlerPlugin);

  // Throws a plain Error with a recognisable stack — exercises the
  // unknown-error branch (not AppError, not Fastify validation error)
  app.get('/throw', async () => {
    const err = new Error('something broke internally');
    err.stack = 'Error: something broke internally\n    at /app/src/service.ts:42:7\n    at /app/src/handler.ts:10:3';
    throw err;
  });

  // Throws an error that carries a non-500 statusCode
  app.get('/throw-404', async () => {
    const err = Object.assign(new Error('not found'), { statusCode: 404 });
    throw err;
  });

  await app.ready();
  return app;
}

// ── Tests — stack trace leakage ───────────────────────────────────────────

describe('error-handler plugin — stack trace never in HTTP response', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
    vi.clearAllMocks();
  });

  it('omits stack trace from response in development', async () => {
    configState.env = 'development';
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/throw' });

    expect(res.statusCode).toBe(500);
    const body = JSON.parse(res.body) as { error: { code: string; details?: unknown } };
    expect(body.error.details).toBeUndefined();
  });

  it('omits stack trace from response in test', async () => {
    configState.env = 'test';
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/throw' });

    expect(res.statusCode).toBe(500);
    const body = JSON.parse(res.body) as { error: { code: string; details?: unknown } };
    expect(body.error.details).toBeUndefined();
  });

  it('omits stack trace from response in production', async () => {
    configState.env = 'production';
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/throw' });

    expect(res.statusCode).toBe(500);
    const body = JSON.parse(res.body) as { error: { code: string; details?: unknown } };
    expect(body.error.details).toBeUndefined();
  });
});

// ── Tests — error message and code behaviour ──────────────────────────────

describe('error-handler plugin — message and code', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
    vi.clearAllMocks();
  });

  it('exposes the raw error message in non-production environments', async () => {
    configState.env = 'development';
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/throw' });

    const body = JSON.parse(res.body) as { error: { message: string } };
    expect(body.error.message).toBe('something broke internally');
  });

  it('uses a generic message in production to prevent leaking internals', async () => {
    configState.env = 'production';
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/throw' });

    const body = JSON.parse(res.body) as { error: { message: string } };
    expect(body.error.message).toBe('An unexpected error occurred');
  });

  it('always returns INTERNAL_ERROR code for unknown errors', async () => {
    configState.env = 'development';
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/throw' });

    const body = JSON.parse(res.body) as { error: { code: string } };
    expect(body.error.code).toBe('INTERNAL_ERROR');
  });

  it('preserves the statusCode carried on the error object', async () => {
    configState.env = 'development';
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/throw-404' });

    expect(res.statusCode).toBe(404);
  });

  it('defaults to 500 when the error carries no statusCode', async () => {
    configState.env = 'development';
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/throw' });

    expect(res.statusCode).toBe(500);
  });
});
