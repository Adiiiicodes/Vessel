// Source-control routes barrel (T109).
//
// Two surfaces, two audiences, one service. `/workspaces/:id/scm*` is the
// browser's (Bearer, `request.userId`); `/internal/workspaces/:id/scm/push` is
// the Go realtime hub's (the shared internal secret plus `x-acting-user-id`).
// Both run the SAME membership check and the SAME owner check, in that order,
// so a caller cannot get a different answer by choosing a door.

import type { FastifyInstance } from 'fastify';
import { scmRoutes } from './scm.routes.js';
import { scmInternalRoutes } from './scm-internal.routes.js';

export async function registerScmRoutes(fastify: FastifyInstance): Promise<void> {
  // NO PREFIX: the public routes register their absolute `/workspaces/*` paths,
  // the same shape `figma-import.routes.ts` uses for the same reason — they are
  // `/workspaces` URLs and the workspace routes are somebody else's file.
  await fastify.register(scmRoutes);
  // The `/internal/` prefix is what the deny-by-default route guard matches on
  // to skip the Bearer check (SELF_AUTH_PREFIXES in plugins/route-guard.ts), so
  // it is load-bearing rather than cosmetic: registering this handler anywhere
  // else would put it behind a token the hub does not hold.
  await fastify.register(scmInternalRoutes, { prefix: '/internal/workspaces' });
}

export { scmRoutes, scmInternalRoutes };
