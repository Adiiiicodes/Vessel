// Assist routes barrel.
//
// ONE surface, and it is internal. There is no browser-facing `/assist/*` twin:
// the editor talks to the hub over the socket, and the hub talks here. Adding a
// public mirror later would mean two authorisation paths onto the same spend,
// which is the arrangement T075 exists to replace.

import type { FastifyInstance } from 'fastify';
import { assistInternalRoutes } from './assist-internal.routes.js';

export async function registerAssistRoutes(fastify: FastifyInstance): Promise<void> {
  // The `/internal/` prefix is what the deny-by-default route guard matches on
  // to skip the Bearer check (SELF_AUTH_PREFIXES in plugins/route-guard.ts), so
  // the prefix here is load-bearing, not cosmetic: registered anywhere else
  // these handlers would sit behind a token the hub does not hold.
  await fastify.register(assistInternalRoutes, { prefix: '/internal/assist' });
}

export { assistInternalRoutes };
