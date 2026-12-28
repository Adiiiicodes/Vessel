// Deny-by-default route authorization guard (BE-4)
//
// Auth in this app is per-route (`preHandler: [fastify.authenticate]`). That is
// fail-OPEN: a newly added protected route is public until someone remembers to
// add the preHandler. This plugin flips the default — every route now requires a
// valid Bearer token UNLESS its registered URL is on the explicit allow-list
// below.
//
// The guard runs as a global `onRequest` hook. For allow-listed routes it does
// nothing (they are public, or they self-authenticate via a shared secret /
// HMAC / signed preview token). For everything else it runs `fastify.authenticate`,
// which verifies the JWT and decorates `request.userId`. Routes that ALSO declare
// `preHandler: [fastify.authenticate]` keep working — authenticate is idempotent.

import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';

/**
 * Exact route URLs (Fastify route patterns) that are intentionally PUBLIC —
 * no authentication of any kind. Matched against `request.routeOptions.url`,
 * which is the registered pattern (params still as `:name`), so the comparison
 * is exact and not spoofable via the raw URL.
 */
const PUBLIC_ROUTES: ReadonlySet<string> = new Set([
  // NO /auth/* ENTRIES, and their absence is deliberate rather than an
  // oversight. This service stopped implementing those routes in T059 — the
  // edge sends /auth/* to the Go auth service — and an allow-list entry for a
  // route that does not exist is worse than useless: it is a standing
  // permission that silently applies to whatever is registered at that URL
  // next. The guard matches `request.routeOptions.url`, so an unmatched path
  // is a 404 and never reaches this list anyway.

  // Billing — public catalogue + gateway resolution (no user context).
  '/billing/plans',
  '/billing/gateway/resolve',

  // Public status page (reads a cached Redis snapshot).
  '/status',
  '/status/summary',

  // Liveness / readiness / metrics probes. /metrics IS restricted at the network
  // edge, and until T115 that parenthetical was aspirational: the Caddyfile had
  // no /metrics route, so the catch-all handed it to this API and the whole
  // Prometheus registry was served unauthenticated to anyone who could reach
  // https://api.vessel.localhost. infra/edge/Caddyfile now answers /metrics and
  // /metrics/* with a bare 404 ahead of that catch-all. It stays PUBLIC here on
  // purpose — a future Prometheus scrapes it from inside the compose network,
  // where the edge is not in the path and there is no bearer token to give it.
  '/health/live',
  '/health/ready',
  '/metrics',

  // Usage dashboard shell — static HTML; it fetches JSON client-side with a Bearer.
  '/usage/view',

  // DEV-ONLY workspace provisioning (T045). app.ts registers these routes only
  // outside production, so this entry is unreachable there. Listing it here
  // rather than weakening the guard keeps "what is public" in one place.
  '/dev/workspaces',
  '/dev/workspaces/:id/stop',
  '/dev/workspaces/:id/resume',
  '/dev/workspaces/:id',

  // OAuth provider redirects — identity is carried by a single-use `state`
  // token, not a Bearer (the browser redirect can't attach an Authorization
  // header). The handlers validate `state` themselves.
  '/github/callback',
  '/github/setup',
  '/vercel/callback',
  '/figma/callback',

  // Lab test-mode login — public by definition (issues the test token).

  // Hosted privacy policy for a published app. MUST be public: Google Play
  // requires a live, publicly accessible privacy-policy URL with no login wall
  // (and rejects PDFs), and an App Review reviewer opens it in a plain browser
  // with no credentials. The handler renders only generated policy text derived
  // from the app's own shape — it exposes no project data and takes no input
  // beyond the id in the path.
  '/store/p/:projectId/privacy',
]);

/**
 * URL prefixes that self-authenticate (shared-secret header, HMAC webhook
 * signature, or a signed preview token bound to the projectId). The global
 * Bearer guard must let these through so their own validation runs.
 */
const SELF_AUTH_PREFIXES: readonly string[] = [
  // Internal service-to-service callbacks — guarded by `validateIncomingInternal`
  // (X-Internal-Secret / mTLS) inside an onRequest hook on every `/internal/*` route.
  //
  // ONE EXCEPTION, covered by this same prefix on purpose rather than by an entry
  // of its own: `/internal/agent-llm/:provider/*` (services/llm-gateway) is called
  // by workspace containers, which hold neither the shared secret nor a user
  // token. It authenticates a per-container HMAC token AND requires the TCP peer
  // to be that container. A separate prefix would have had to be added to the
  // rate-limit bypass as well, and the agent makes hundreds of calls a turn.
  '/internal/',
  // GitHub App webhook — verifies the x-hub-signature-256 HMAC.
  '/github/webhook',
  // Sandbox internal container management — guarded by an x-internal-secret header.
  '/sandbox/containers',
  // Sandbox preview surfaces — auth is a signed HMAC preview token (cookie/query),
  // NOT a Bearer. These are reachable from the user's browser inside the preview iframe.
  '/sandbox/preview/',
  '/sandbox/ws/logs/',
  '/sandbox/files/',
  '/sandbox/proxy/',
  // DAX Expo preview info / QR — same preview-token mechanism (or Bearer fallback).
  '/preview/',
];

/**
 * Registered route PATTERNS (not raw URLs) that self-authenticate but cannot be
 * expressed as a prefix. Matched against `request.routeOptions.url`, so a caller
 * cannot reach one by crafting a path.
 */
const SELF_AUTH_PATTERNS: readonly RegExp[] = [
];

function isAllowListed(routeUrl: string): boolean {
  if (PUBLIC_ROUTES.has(routeUrl)) return true;
  if (SELF_AUTH_PREFIXES.some((p) => routeUrl.startsWith(p))) return true;
  return SELF_AUTH_PATTERNS.some((pattern) => pattern.test(routeUrl));
}

async function routeGuardPlugin(fastify: FastifyInstance): Promise<void> {
  fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    // CORS preflight (OPTIONS) is NEVER authenticated. It carries no credentials
    // or body — it's a policy probe the browser sends before the real request, and
    // the browser cannot attach an Authorization header to it. The cors plugin
    // answers it via its `OPTIONS /*` route (cors.ts). Without this skip the
    // preflight matches that catch-all (routeOptions.url === '/*', not on the
    // allow-list), the Bearer check 401s it before the CORS 204 can be sent, and
    // the browser blocks the real request — surfacing on the client as the
    // misleading "cannot reach localhost:3000" on login.
    if (request.method === 'OPTIONS') return;

    const routeUrl = request.routeOptions?.url;

    // No matched route (404) — nothing to guard; let Fastify's 404 handler run.
    if (!routeUrl) return;

    // Allow-listed → public or self-authenticating; skip the Bearer check.
    if (isAllowListed(routeUrl)) return;

    // Deny-by-default: every other route requires a valid access token.
    // authenticate throws UnauthorizedError on failure (handled globally).
    await fastify.authenticate(request, reply);
  });
}

export default fp(routeGuardPlugin, {
  name: 'route-guard',
  dependencies: ['auth'],
});
