// scm.routes.ts (T109) — the browser's source-control surface.
//
//   GET  /workspaces/:workspaceId/scm      is a push even possible here?
//   POST /workspaces/:workspaceId/scm/push {remote?, branch?}
//
// STATUS, DIFF, STAGING, COMMITS AND BRANCHES ARE NOT HERE, and their absence is
// deliberate. They are `vcs:*` events on the workspace socket, served by the Go
// hub, because they are things a ROOM does: a commit changes what four other
// people's panels are showing, and a REST route has nobody to tell. The push is
// HTTP because it is the one operation that needs a credential this platform
// holds and the hub does not, and because it is a request with one answer.
//
// MEMBERSHIP, THEN OWNERSHIP. Reading a workspace is a team-wide right (T077);
// pushing to somebody's GitHub repository under their installation token is not.
// `services/team/membership.ts` states the rule this follows in as many words —
// "PATCH (rename/star), resume and stop stay owner-only … lifecycle and cost
// decisions about someone else's resource" — and a push is further along that
// same axis than any of them: it is a permanent, externally-visible act
// performed with a credential belonging to the owner.
//
// 404 FOR A NON-MEMBER AND 403 FOR A NON-OWNER MEMBER, which is the one place
// this file deviates from "404, never 403". A non-member must not learn that the
// workspace exists. A member already knows: they can open it, read it and edit
// it, and answering their push with "not found" would send them looking for a
// workspace they are looking at.

import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { hasWorkspaceAccess } from '../../team/membership.js';
import { ScmService, ScmPushError } from '../scm.service.js';

const PushBody = Type.Object(
  {
    /** A remote NAME (`origin`). A URL is resolved server-side from the
     *  workspace's source repository when there is no remote at all. */
    remote: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    branch: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
  },
  { additionalProperties: false },
);

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * The error envelope, in the house shape, with `findings` alongside `code`
 * rather than buried in `details`.
 *
 * `error.findings` is where it is because that is the ONE field a client renders
 * differently from every other refusal: a blocking list of file:line rows with a
 * "reveal in editor" action on each. Putting it under `details` would make the
 * web's generic error handler — which flattens `details.errors[]` into strings
 * — turn a structured list into prose.
 */
export function sendScmError(reply: FastifyReply, err: ScmPushError): FastifyReply {
  return reply.status(err.status).send({
    error: {
      code: err.code,
      message: err.message,
      ...(err.findings ? { findings: err.findings } : {}),
    },
  });
}

/** Is this user the workspace's owner? Separate from `hasWorkspaceAccess`
 *  because the two answers are different rights and both are needed here. */
export async function isWorkspaceOwner(
  fastify: FastifyInstance,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  const { rows } = await fastify.db.query<{ one: number }>(
    `SELECT 1 AS one FROM workspaces WHERE id = $1::uuid AND user_id = $2::uuid`,
    [workspaceId, userId],
  );
  return rows.length > 0;
}

export async function scmRoutes(fastify: FastifyInstance): Promise<void> {
  const service = new ScmService({
    db: fastify.db,
    redis: fastify.redis,
    docker: fastify.docker,
    config: fastify.config,
    log: fastify.log,
  });

  // ─── GET /workspaces/:workspaceId/scm ─────────────────────────────────────
  //
  // A PRECONDITION ENDPOINT, exactly like `GET /workspaces/:id/import/figma`'s,
  // and it exists for the same reason: a UI must be able to say "this deployment
  // cannot push" WITHOUT attempting a push to find out. A Push button that is
  // always enabled and always answers 503 teaches people to ignore it.
  fastify.get<{ Params: { workspaceId: string } }>(
    '/workspaces/:workspaceId/scm',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const { workspaceId } = request.params;
      const userId = request.userId!;
      if (!UUID_RE.test(workspaceId) || !(await hasWorkspaceAccess(fastify.db, workspaceId, userId))) {
        return reply.status(404).send({ error: 'not_found' });
      }
      return reply.send({
        /** Whether this DEPLOYMENT has a GitHub App at all. */
        pushConfigured: service.isGitHubConfigured(),
        /** Whether THIS caller may push, having established they may look. */
        canPush: await isWorkspaceOwner(fastify, workspaceId, userId),
        /** Named so a client can say what it is protected by rather than
         *  discovering it from a 409. */
        secretScan: 'pre-push',
      });
    },
  );

  // ─── POST /workspaces/:workspaceId/scm/push ───────────────────────────────
  fastify.post<{ Params: { workspaceId: string }; Body: { remote?: string; branch?: string } }>(
    '/workspaces/:workspaceId/scm/push',
    { preHandler: [fastify.authenticate], schema: { body: PushBody } },
    async (request, reply) => {
      const { workspaceId } = request.params;
      const userId = request.userId!;

      if (!UUID_RE.test(workspaceId) || !(await hasWorkspaceAccess(fastify.db, workspaceId, userId))) {
        return reply.status(404).send({ error: 'not_found' });
      }
      if (!(await isWorkspaceOwner(fastify, workspaceId, userId))) {
        return reply.status(403).send({
          error: {
            code: 'NOT_WORKSPACE_OWNER',
            message:
              'Only the owner of this workspace can push it: the push authenticates as ' +
              "their GitHub installation, not yours.",
          },
        });
      }

      try {
        const result = await service.push({
          workspaceId,
          actingUserId: userId,
          // Spread rather than assigned: `exactOptionalPropertyTypes` makes
          // `remote: undefined` a different type from an absent `remote`, and
          // the service reads absence as "use the default".
          ...(request.body?.remote ? { remote: request.body.remote } : {}),
          ...(request.body?.branch ? { branch: request.body.branch } : {}),
        });
        return reply.send(result);
      } catch (err) {
        if (err instanceof ScmPushError) return sendScmError(reply, err);
        throw err;
      }
    },
  );
}
