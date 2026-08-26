// CORS plugin — deny by default, explicit allowlist (practice #66)
// Implemented with onRequest hook to avoid depending on @fastify/cors being installed.
// Origins are read from config.cors.origins (comma-separated in env CORS_ORIGINS).

import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { config } from '../config/index.js';

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

const ALLOWED_ORIGINS = new Set(
  config.server.corsOrigins
    .split(',')
    .map((o: string) => normalizeOrigin(o))
    .filter(Boolean),
);

// Headers allowed in preflight responses.
//
// `Last-Event-ID` is load-bearing, not decorative. The SSE *replay* endpoints
// (GET /generate/plan/events/:projectId, GET /projects/:id/prompt/events, GET
// /generate/partial/{analyze,generate}/events/:sessionId) are consumed with
// `fetch`, not `EventSource`, so the browser treats `Last-Event-ID` as an
// author-supplied request header and preflights it. Omitting it here made the
// preflight *succeed* (204, with a header list that simply lacked the field),
// and the browser then failed the request itself with "Request header field
// last-event-id is not allowed by Access-Control-Allow-Headers in preflight
// response" + net::ERR_FAILED.
//
// The user-visible symptom was subtle: opening /projects/<id> mid-generation
// worked on the FIRST connect (the client has no cursor yet, so it sends no
// `Last-Event-ID`), then every auto-reconnect after the first event — which
// DOES carry the cursor — was blocked. The live agent feed died on the first
// transient drop and could never re-attach for the rest of the run.
//
// `Cache-Control` is allowed for the same family of clients (EventSource
// polyfills and some fetch wrappers send `Cache-Control: no-cache` on SSE GETs).
const ALLOWED_HEADERS =
  'Origin, X-Requested-With, Content-Type, Accept, Authorization, Cache-Control, Last-Event-ID, X-Request-Id, X-Lab-Token';
const EXPOSED_HEADERS = 'X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset';
const ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';

async function corsPlugin(fastify: FastifyInstance): Promise<void> {
  // Preflight (OPTIONS) MUST be handled as a real registered route, not just a hook.
  // Fastify's not-found handler runs even when reply.send() is called inside onRequest,
  // so hook-only approaches produce 404 for unregistered OPTIONS paths.
  fastify.options('/*', async (request, reply) => {
    const origin = request.headers.origin;
    const normalizedOrigin = origin ? normalizeOrigin(origin) : '';

    if (!origin || !ALLOWED_ORIGINS.has(normalizedOrigin)) {
      return reply.status(403).send({ error: 'Origin not allowed' });
    }

    return reply
      .header('Access-Control-Allow-Origin', normalizedOrigin)
      .header('Access-Control-Allow-Credentials', 'true')
      .header('Access-Control-Allow-Methods', ALLOWED_METHODS)
      .header('Access-Control-Allow-Headers', ALLOWED_HEADERS)
      .header('Access-Control-Max-Age', '86400') // 24 h preflight cache
      .header('Vary', 'Origin')
      .status(204)
      .send();
  });

  // For all non-preflight requests: attach CORS headers when origin is in allowlist
  fastify.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin;
    const normalizedOrigin = origin ? normalizeOrigin(origin) : '';

    if (!origin) {
      // Same-origin requests and server-to-server calls — allow through
      return;
    }

    if (!ALLOWED_ORIGINS.has(normalizedOrigin)) {
      // Unknown origin — omit CORS headers so browser blocks the response
      return;
    }

    void reply.header('Access-Control-Allow-Origin', normalizedOrigin);
    void reply.header('Access-Control-Allow-Credentials', 'true');
    void reply.header('Access-Control-Expose-Headers', EXPOSED_HEADERS);
    void reply.header('Vary', 'Origin');
  });

  fastify.log.info({ origins: [...ALLOWED_ORIGINS] }, 'CORS configured');
}

export default fp(corsPlugin, {
  name: 'cors',
  dependencies: [],
});
