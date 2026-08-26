// Unit tests for the CORS plugin.
//
// Regression focus: the SSE *replay* endpoints are consumed with `fetch` (not
// `EventSource`), so the browser preflights `Last-Event-ID` as an
// author-supplied request header. The allow-list used to omit it, which made
// every reconnect-with-cursor fail with "Request header field last-event-id is
// not allowed by Access-Control-Allow-Headers in preflight response" — the
// project page's live agent feed died on the first transient drop and never
// re-attached. Note the preflight itself still returned 204 with a valid header
// list, which is exactly why this looked like "CORS is configured for most
// routes" from the outside.
//
// The other two assertions guard the paths that bypass Fastify's normal send:
// error replies (a 404 from the replay endpoint) and the raw SSE write
// (writeSseHeaders copies reply.getHeaders() onto reply.raw before writeHead).

import { describe, it, expect, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import type { OutgoingHttpHeaders } from 'node:http';

// NOTE: this factory is hoisted above the module body, so it cannot reference
// the ALLOWED_ORIGIN const below — the origin is inlined here on purpose.
vi.mock('../../src/config/index.js', () => ({
  config: {
    server: {
      corsOrigins: 'http://localhost:3000,https://microdolphinapp.vercel.app',
    },
  },
}));

const ALLOWED_ORIGIN = 'https://microdolphinapp.vercel.app';

// eslint-disable-next-line import/first
import corsPlugin from '../../src/plugins/cors.js';

/** Mirror of generation.routes.ts::writeSseHeaders — the raw-write path. */
function writeSseHeaders(reply: FastifyReply): void {
  const existing = reply.getHeaders() as OutgoingHttpHeaders;
  for (const [name, value] of Object.entries(existing)) {
    if (value !== undefined) reply.raw.setHeader(name, value);
  }
  reply.raw.setHeader('Content-Type', 'text/event-stream');
  reply.raw.setHeader('Cache-Control', 'no-cache');
  reply.raw.writeHead(200);
}

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(corsPlugin);

  // Stand-in for GET /generate/plan/events/:projectId — the two shapes it can
  // return: a 404 JSON when no buffer exists, and a raw SSE stream when it does.
  app.get('/generate/plan/events/:projectId', async (request, reply) => {
    if (request.headers['x-simulate'] === 'no-buffer') {
      return reply.status(404).send({ detail: 'No buffered events found for this project' });
    }
    writeSseHeaders(reply);
    reply.raw.write('id: 1\nevent: agent_start\ndata: {}\n\n');
    reply.raw.end();
    return reply;
  });

  await app.ready();
  return app;
}

function parseAllowedHeaders(value: string | undefined): string[] {
  return (value ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
}

describe('cors plugin — preflight allow-list', () => {
  it('allows Last-Event-ID on the SSE replay route preflight (the reported CORS block)', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/generate/plan/events/00000000-0000-4000-8000-000000000000',
      headers: {
        origin: ALLOWED_ORIGIN,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization,last-event-id',
      },
    });

    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
    expect(parseAllowedHeaders(res.headers['access-control-allow-headers'] as string)).toContain(
      'last-event-id',
    );
    await app.close();
  });

  it('allow-list covers every header the replay clients actually send', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/generate/plan/events/abc',
      headers: {
        origin: ALLOWED_ORIGIN,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization,accept,last-event-id',
      },
    });

    const allowed = parseAllowedHeaders(res.headers['access-control-allow-headers'] as string);
    // A browser fails the request when ANY requested header is absent here, so
    // assert the full set the frontend SSE clients send.
    for (const required of ['authorization', 'accept', 'last-event-id', 'content-type']) {
      expect(allowed).toContain(required);
    }
    await app.close();
  });

  it('GET is allowed for the replay route', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/generate/plan/events/abc',
      headers: { origin: ALLOWED_ORIGIN, 'access-control-request-method': 'GET' },
    });
    expect(res.headers['access-control-allow-methods']).toContain('GET');
    await app.close();
  });

  it('still denies an origin outside the allow-list (deny-by-default preserved)', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/generate/plan/events/abc',
      headers: {
        origin: 'https://evil.example.com',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'last-event-id',
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    await app.close();
  });
});

describe('cors plugin — actual responses on the SSE replay route', () => {
  it('the 404 "no buffered events" error reply carries CORS headers', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/generate/plan/events/abc',
      headers: { origin: ALLOWED_ORIGIN, 'x-simulate': 'no-buffer' },
    });

    expect(res.statusCode).toBe(404);
    // Without this the browser reports a CORS failure instead of the 404, and
    // the client can never see the "buffer is gone" signal it branches on.
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
    await app.close();
  });

  it('the raw SSE 200 keeps CORS headers through writeHead', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/generate/plan/events/abc',
      headers: { origin: ALLOWED_ORIGIN },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    // reply.raw.writeHead() bypasses Fastify's header pipeline, so the CORS
    // headers only survive because writeSseHeaders copies reply.getHeaders().
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    await app.close();
  });

  it('omits CORS headers for a disallowed origin on the real response', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/generate/plan/events/abc',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    await app.close();
  });
});
