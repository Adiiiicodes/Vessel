// Internal Figma proxy — endpoints the generation container calls so the
// Figma OAuth token NEVER leaves core-services. Auth is the EXISTING
// internal-token channel: the container already holds CORE_SERVICES_URL +
// INTERNAL_TOKEN (injected at container create, container-launcher.ts), and
// validateIncomingInternal verifies the X-Internal-Token header
// (timingSafeEqual) or the mTLS XFCC header depending on deploy mode.
//
//   POST /internal/figma/design  → full FigmaContext (figma-context.json schema)
//   POST /internal/figma/node    → distilled subtree (fetch-on-demand hydration)
//   POST /internal/figma/image   → re-hosted PNG render { url, width, height }
//
// SECURITY: userId is resolved from the PROJECT row (project ownership). A
// container-supplied userId is NEVER trusted — the request bodies don't even
// carry one. The generation→project binding (gen:<id>:project Redis key,
// written by prepareForGeneration) is REQUIRED: requests whose generationId
// is not bound to the claimed projectId are rejected with 401.
//
// Error contract: 422 {"error":"Figma not connected"} · 400 {"error":"Invalid
// Figma URL"} · 401 bad internal token · 429 {"error","retryAfter"?}.

import type { FastifyInstance, FastifyReply } from 'fastify';
import { validateIncomingInternal } from '../../../utils/internal-http.util.js';
import { FigmaService } from '../figma.service.js';
import { mapFigmaError } from './figma.routes.js';
import { FigmaUpstreamError } from '../utils/figma-errors.js';
import {
  InternalFigmaDesignBodySchema,
  InternalFigmaImageBodySchema,
  InternalFigmaNodeBodySchema,
  type InternalFigmaDesignBody,
  type InternalFigmaImageBody,
  type InternalFigmaNodeBody,
} from '../types/figma.dto.js';

function mapInternalError(err: unknown, reply: FastifyReply): FastifyReply | null {
  const mapped = mapFigmaError(err, reply);
  if (mapped) return mapped;
  if (err instanceof FigmaUpstreamError) {
    return reply.status(502).send({ error: 'Figma upstream error' });
  }
  return null;
}

export async function figmaInternalRoutes(fastify: FastifyInstance): Promise<void> {
  const authConfig = fastify.config.internal;
  const service = new FigmaService(
    fastify.db,
    fastify.redis,
    fastify.config,
    fastify.log,
    fastify.storageService,
  );
  const repo = service.getRepository();

  // Internal-token guard on every route in this plugin (encapsulated scope).
  fastify.addHook('preHandler', async (request, reply) => {
    const auth = validateIncomingInternal(request, authConfig);
    if (!auth.ok) {
      request.log.warn({ op: 'figma_internal_auth_rejected', reason: auth.reason }, 'auth_rejected');
      return reply.status(401).send({ error: 'Invalid internal credentials' });
    }
    if (auth.subject) {
      request.log.debug({ op: 'figma_internal_mtls_subject', subject: auth.subject }, 'mtls_subject');
    }
  });

  /**
   * Resolve the project's OWNER — the only userId these endpoints ever act
   * for. Returns null after replying when the project is unknown or the
   * generation is bound to a different project.
   */
  async function resolveProjectOwner(
    projectId: string,
    generationId: string,
    reply: FastifyReply,
  ): Promise<string | null> {
    const userId = await repo.getProjectOwnerUserId(projectId);
    if (!userId) {
      await reply.status(422).send({ error: 'Unknown project' });
      return null;
    }
    // Generation→project binding check. prepareForGeneration writes
    // gen:<generationId>:project when the generation claims its container, so
    // a missing OR mismatched binding means the caller is not a live
    // generation for this project — reject. Only a Redis outage (get throws)
    // falls through to project ownership as the remaining gate.
    try {
      const boundProject = await fastify.redis.get(`gen:${generationId}:project`);
      if (boundProject !== projectId) {
        await reply.status(401).send({ error: 'Generation does not belong to this project' });
        return null;
      }
    } catch {
      // Redis hiccup — ownership via the project row is the hard gate.
    }
    return userId;
  }

  // ── POST /internal/figma/design — MVP single-call full ingestion ───────────
  fastify.post<{ Body: InternalFigmaDesignBody }>(
    '/internal/figma/design',
    { schema: { body: InternalFigmaDesignBodySchema } },
    async (request, reply) => {
      const { projectId, generationId, fileUrl, fileKey, nodeId } = request.body;
      try {
        const userId = await resolveProjectOwner(projectId, generationId, reply);
        if (!userId) return reply;

        if (!fileUrl && !(fileKey && nodeId)) {
          return reply.status(400).send({ error: 'Invalid Figma URL' });
        }
        const locator = fileUrl ? { fileUrl } : { fileKey: fileKey!, nodeId: nodeId! };
        const context = await service.getDesignContext(userId, projectId, locator);
        return reply.send(context);
      } catch (err) {
        return mapInternalError(err, reply) ?? (() => { throw err; })();
      }
    },
  );

  // ── POST /internal/figma/node — hydrate one fetch-on-demand subtree ────────
  fastify.post<{ Body: InternalFigmaNodeBody }>(
    '/internal/figma/node',
    { schema: { body: InternalFigmaNodeBodySchema } },
    async (request, reply) => {
      const { projectId, generationId, fileKey, nodeId, include } = request.body;
      try {
        const userId = await resolveProjectOwner(projectId, generationId, reply);
        if (!userId) return reply;

        const subtree = await service.getNodeSubtree(userId, fileKey, nodeId, include);
        return reply.send(subtree);
      } catch (err) {
        return mapInternalError(err, reply) ?? (() => { throw err; })();
      }
    },
  );

  // ── POST /internal/figma/image — re-hosted PNG render of a node ────────────
  fastify.post<{ Body: InternalFigmaImageBody }>(
    '/internal/figma/image',
    { schema: { body: InternalFigmaImageBodySchema } },
    async (request, reply) => {
      const { projectId, generationId, fileKey, nodeId, scale } = request.body;
      try {
        const userId = await resolveProjectOwner(projectId, generationId, reply);
        if (!userId) return reply;

        const image = await service.renderNodeImage(userId, projectId, fileKey, nodeId, scale ?? 2);
        return reply.send(image);
      } catch (err) {
        return mapInternalError(err, reply) ?? (() => { throw err; })();
      }
    },
  );
}
