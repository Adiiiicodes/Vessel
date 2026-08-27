// Workspace lifecycle signals from the client.
//
// A workspace sleeps on an idle timer, and the timer's only input was PROXY
// TRAFFIC — a preview request bumping `last_active_at`. That is a good signal
// for a preview being watched and a poor one for a workspace being WORKED IN:
// an editor tab with no preview open generates none of it, so a user typing in
// the IDE for twenty minutes looked exactly like an abandoned tab and the
// container was stopped underneath them.
//
// The heartbeat is the client saying "someone is here". The hub will drive it
// once it exists (M3); the endpoint is here now so the reaper's contract is
// settled before anything depends on it.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

/**
 * Confirm this user owns this workspace.
 *
 * A heartbeat KEEPS A CONTAINER ALIVE, which costs memory and blocks the reaper.
 * Without the ownership check any authenticated user could hold any workspace
 * awake indefinitely by id — a cheap resource-exhaustion primitive against
 * someone else's account. 404 rather than 403, matching the sibling project
 * routes: whether a workspace exists is not something a non-owner learns.
 */
async function ownsWorkspace(db: Pool, workspaceId: string, userId: string): Promise<boolean> {
  const { rows } = await db.query<{ one: number }>(
    'SELECT 1 AS one FROM projects WHERE id = $1 AND user_id = $2',
    [workspaceId, userId],
  );
  return rows.length > 0;
}

export async function workspaceRoutes(fastify: FastifyInstance): Promise<void> {
  // ─── POST /workspaces/:id/heartbeat ──────────────────────────────────────
  //
  // 204, no body: this is a signal, not a query. A client sending one every
  // 30 s should not be made to parse a response, and there is nothing useful to
  // say — "your workspace is still awake" is exactly the state the caller just
  // asserted.
  fastify.post<{ Params: { id: string } }>(
    '/:id/heartbeat',
    { preHandler: [fastify.authenticate] },
    async (request: FastifyRequest<{ Params: { id: string } }>, reply) => {
      const workspaceId = request.params.id;
      if (!(await ownsWorkspace(fastify.db, workspaceId, request.userId!))) {
        return reply.code(404).send({ error: 'not_found' });
      }

      // THROTTLED, and the throttle is the point (T047 asks for one write per
      // minute per workspace). `touchActivityThrottled` is the same Redis
      // SET-NX-EX gate the preview proxy already uses for its own far noisier
      // traffic, so heartbeats and preview requests share one budget per
      // workspace rather than each getting their own — two sources of liveness
      // for one clock.
      //
      // Best-effort by construction: a Redis or Postgres hiccup skips this tick.
      // The cost of a missed heartbeat is one idle-window's worth of clock, and
      // the reaper's window is minutes; the cost of failing the request would be
      // a client retry loop against a struggling database.
      await fastify.containerService.touchActivityThrottled(workspaceId);
      return reply.code(204).send();
    },
  );
}
