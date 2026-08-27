// Workspace lifecycle signals from the client, and the list of workspaces a
// caller can reach.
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
//
// T077 widened who "someone" may be. The gate was `projects.user_id = caller`;
// it is now the shared access rule in services/team/membership.ts — the owner,
// or a member of the team the workspace has been attached to. A workspace with
// `team_id IS NULL` (every workspace that existed before T077, and every one
// created since that has not been attached) resolves through the owner branch
// alone, so nothing about the old behaviour changed.

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { hasWorkspaceAccess } from '../../team/membership.js';
import { WorkspaceRepository } from '../workspace.repository.js';
import { WorkspaceListResponseSchema } from '../types/workspace.dto.js';

export async function workspaceRoutes(fastify: FastifyInstance): Promise<void> {
  const repo = new WorkspaceRepository(fastify.db);

  // ─── GET /workspaces ─────────────────────────────────────────────────────
  //
  // What can I reach? Owned workspaces and team-shared ones in one list, each
  // tagged with WHICH of the two it is (`access`), because the answer changes
  // what a client should offer to do with it.
  //
  // This is not a replacement for `GET /projects` — that one paginates, filters
  // and joins container state, and remains what a dashboard grows against. This
  // is the flat "what do I have access to" question, which the project list
  // could not answer at all before teams existed.
  fastify.get(
    '/',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: WorkspaceListResponseSchema } },
    },
    async (request, reply) => {
      const workspaces = await repo.listAccessible(request.userId!);
      return reply.send(workspaces);
    },
  );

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

      // A heartbeat KEEPS A CONTAINER ALIVE, which costs memory and blocks the
      // reaper. Without this check any authenticated user could hold any
      // workspace awake indefinitely by id — a cheap resource-exhaustion
      // primitive against someone else's account. 404 rather than 403, matching
      // the sibling project routes: whether a workspace exists is not something
      // a caller without access learns.
      //
      // Membership, not ownership (T077): keeping a SHARED workspace from being
      // reaped while a teammate is working in it is the entire purpose of the
      // signal, and an owner-only gate would put a collaborator's container to
      // sleep under them. The people who can send it are exactly the people who
      // can open it.
      if (!(await hasWorkspaceAccess(fastify.db, workspaceId, request.userId!))) {
        return reply.code(404).send({ error: 'not_found' });
      }

      // THROTTLED, and the throttle is the point (T047 asks for one write per
      // minute per workspace). `touchActivityThrottled` is the same Redis
      // SET-NX-EX gate the preview proxy already uses for its own far noisier
      // traffic, so heartbeats and preview requests share one budget per
      // workspace rather than each getting their own — two sources of liveness
      // for one clock. It also means two teammates beating on the same
      // workspace cost one write per minute between them, not one each.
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
