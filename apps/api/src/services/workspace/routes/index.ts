// Workspace routes barrel.
//
// Two surfaces, two audiences, one access rule. `/workspaces/*` is the browser's
// (Bearer, `request.userId`); `/internal/workspaces/*` is the Go realtime hub's
// (the shared internal secret, plus an `x-acting-user-id` header naming whoever
// it is acting for). Both run `hasWorkspaceAccess` before touching a container —
// see the contract block at the top of workspace-internal.routes.ts.

import type { FastifyInstance } from 'fastify';
import { workspaceRoutes } from './workspace.routes.js';
import { workspaceInternalRoutes } from './workspace-internal.routes.js';

export async function registerWorkspaceRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(workspaceRoutes, { prefix: '/workspaces' });
  // The `/internal/` prefix is what the deny-by-default route guard matches on
  // to skip the Bearer check (SELF_AUTH_PREFIXES in plugins/route-guard.ts), so
  // the prefix here is load-bearing, not cosmetic: registering these handlers
  // anywhere else would put them behind a token the hub does not hold.
  await fastify.register(workspaceInternalRoutes, { prefix: '/internal/workspaces' });
}

export { workspaceRoutes, workspaceInternalRoutes };
