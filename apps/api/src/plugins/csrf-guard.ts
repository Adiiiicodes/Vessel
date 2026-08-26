// CSRF defense-in-depth (BE-9) — Origin / Sec-Fetch-Site validation.
//
// The app is already CSRF-safe by design: state-changing APIs require an
// `Authorization: Bearer` header (which a cross-site form/img can't set). The
// cookie surface (refresh token; preview tokens) is SameSite=None so it works
// for the cross-site SPA (the frontend — e.g. the Vercel app — is on a
// different registrable domain than the API), which is exactly the surface a
// forged cross-site request could ride along. This plugin is the hardening that
// covers it: a cross-site cookie-bearing request is trusted ONLY when it comes
// from an allow-listed Origin.
//
// Strategy (fail-safe, never breaks legit traffic):
//   - Only inspect state-changing methods (POST/PUT/PATCH/DELETE).
//   - Only act when the request actually carries a Cookie (nothing to forge
//     against otherwise).
//   - When an `Origin` is present, the CORS allow-list is authoritative: an
//     allow-listed origin is trusted EVEN when cross-site (our intended Vercel
//     ↔ API deployment); a non-allow-listed origin is rejected.
//   - With no `Origin`, fall back to Fetch-Metadata: reject only when the
//     browser explicitly marks the request `cross-site`.
//   - Everything else (no cookie, no Origin + not cross-site, server-to-server,
//     same-origin, same-site) passes untouched — so webhooks / internal
//     callbacks / Bearer API calls are unaffected.

import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { ForbiddenError } from '@vessel/shared';
import { config } from '../config/index.js';

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '');
}

const ALLOWED_ORIGINS = new Set(
  config.server.corsOrigins
    .split(',')
    .map((o) => normalizeOrigin(o))
    .filter(Boolean),
);

const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

async function csrfGuardPlugin(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('onRequest', async (request: FastifyRequest, _reply: FastifyReply) => {
    if (!STATE_CHANGING.has(request.method)) return;

    // No cookie → nothing for a forged request to ride on (Bearer-only call,
    // webhook, internal callback). Leave it alone.
    if (!request.headers.cookie) return;

    // Origin is authoritative when present. A forged cross-site request comes
    // from an attacker's page whose Origin is NOT on the allow-list; the legit
    // cross-site SPA (e.g. the Vercel app) IS. So an allow-listed Origin is
    // trusted even when the browser marks the request cross-site — that's our
    // intended deployment — and a non-allow-listed Origin is rejected outright.
    const origin = request.headers.origin;
    if (origin) {
      if (!ALLOWED_ORIGINS.has(normalizeOrigin(origin))) {
        throw new ForbiddenError('Origin not allowed');
      }
      return;
    }

    // No Origin header. Fall back to Fetch-Metadata: a browser that stamps the
    // request `cross-site` while carrying a cookie (and sends no Origin) is a
    // CSRF vector. Its absence means a non-browser client (curl, server-to-
    // server) — not a CSRF vector — so only `cross-site` is rejected.
    const secFetchSite = request.headers['sec-fetch-site'];
    if (typeof secFetchSite === 'string' && secFetchSite === 'cross-site') {
      throw new ForbiddenError('Cross-site request rejected');
    }
  });
}

export default fp(csrfGuardPlugin, {
  name: 'csrf-guard',
  dependencies: [],
});
