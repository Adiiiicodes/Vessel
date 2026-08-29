// scm-internal.routes.ts (T109) — the same push, for the Go realtime hub.
//
//   POST /internal/workspaces/:id/scm/push   {remote?, branch?}
//
//   Auth:  x-internal-token: <INTERNAL_SHARED_SECRET>  (or Envoy's validated
//          x-forwarded-client-cert when INTERNAL_MTLS_ENABLED). NEVER a Bearer.
//   Actor: x-acting-user-id: <uuid>, required.
//
// The same two headers, the same helper and the same rules as
// `workspace-internal.routes.ts` — see the contract block at the top of that
// file, which this deliberately does not repeat.
//
// WHY THE HUB CANNOT JUST CALL THE PUBLIC ROUTE. It has no user Bearer to call
// it with. T073 removed the hub's per-connection token hoard on purpose ("the
// credential is a stopgap"): a socket survives on its handshake's verification
// and an HTTP call does not, so the beat died the moment a user's access token
// expired mid-session. The hub authenticates as a SERVICE and names its actor.
//
// ONE DEVIATION FROM ITS SIBLING, AND IT IS THE OPPOSITE ONE.
// `workspace-internal.routes.ts` widens stop/resume from owner-only to
// membership, because a collaborator who can edit files but cannot wake the
// container is a half-open door. This route does NOT widen: the push spends the
// OWNER's GitHub installation token and writes to a repository that is theirs,
// and a room is not consent to do that. Owner-only here and owner-only on the
// public route, so a client cannot get a different answer by choosing a door.

import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { validateIncomingInternal } from '../../../utils/internal-http.util.js';
import { hasWorkspaceAccess } from '../../team/membership.js';
import { ScmService, ScmPushError } from '../scm.service.js';
import { sendScmError, isWorkspaceOwner } from './scm.routes.js';

const PushBody = Type.Object(
  {
    remote: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
    branch: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
  },
  { additionalProperties: false },
);

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** The header naming the user the hub is acting for. The same spelling
 *  `workspace-internal.routes.ts` exports; a second value is a 400 with no
 *  other symptom. */
export const HEADER_ACTING_USER = 'x-acting-user-id';

export async function scmInternalRoutes(fastify: FastifyInstance): Promise<void> {
  const internalAuth = fastify.config.internal;
  const service = new ScmService({
    db: fastify.db,
    redis: fastify.redis,
    docker: fastify.docker,
    config: fastify.config,
    log: fastify.log,
  });

  // onRequest, not preHandler: it is the earliest hook that can see headers, so
  // an unauthenticated caller learns "401" and not the body schema.
  fastify.addHook('onRequest', async (request, reply) => {
    const auth = validateIncomingInternal(request, internalAuth);
    if (!auth.ok) {
      request.log.warn(
        { op: 'scm_internal_auth_rejected', reason: auth.reason, url: request.url },
        'auth_rejected',
      );
      return reply.status(401).send({ error: 'Invalid internal credentials' });
    }
  });

  fastify.post<{ Params: { id: string }; Body: { remote?: string; branch?: string } }>(
    '/:id/scm/push',
    { schema: { body: PushBody } },
    async (request, reply) => {
      const raw = request.headers[HEADER_ACTING_USER];
      const userId = (Array.isArray(raw) ? raw[0] : raw)?.trim();
      if (!userId) {
        return reply.status(400).send({ error: 'missing_acting_user' });
      }
      const workspaceId = request.params.id;
      // Shape-checked before it reaches a `uuid` bind parameter: a non-uuid
      // there is a Postgres 22P02, which this route would have to report as a
      // 500 — "the caller sent nonsense" rendered as "the server is broken".
      if (!UUID_RE.test(userId) || !UUID_RE.test(workspaceId)) {
        return reply.status(404).send({ error: 'not_found' });
      }
      if (!(await hasWorkspaceAccess(fastify.db, workspaceId, userId))) {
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
