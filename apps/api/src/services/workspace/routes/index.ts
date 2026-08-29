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
import { threadRoutes } from './thread.routes.js';

export async function registerWorkspaceRoutes(fastify: FastifyInstance): Promise<void> {
  await fastify.register(workspaceRoutes, { prefix: '/workspaces' });
  // NO PREFIX, and that is the point: this one plugin owns three URL families
  // that belong to one another —
  //   /workspaces/:workspaceId/threads   a workspace's conversations
  //   /threads/:id, /threads/:id/turns   one conversation, and asking it something
  //   /runs/:id, /runs/:id/events        one turn, and watching it
  // Splitting them across three registrations to earn three prefixes would put
  // the repositories, the replay TTL and the event store in three closures that
  // then have to agree, to save nothing: a prefix is not the boundary here, the
  // resource is. The paths are absolute and the deny-by-default route guard
  // matches on the full registered pattern either way.
  await fastify.register(threadRoutes);
  // The `/internal/` prefix is what the deny-by-default route guard matches on
  // to skip the Bearer check (SELF_AUTH_PREFIXES in plugins/route-guard.ts), so
  // the prefix here is load-bearing, not cosmetic: registering these handlers
  // anywhere else would put them behind a token the hub does not hold.
  await fastify.register(workspaceInternalRoutes, { prefix: '/internal/workspaces' });
}

export { workspaceRoutes, workspaceInternalRoutes, threadRoutes };
