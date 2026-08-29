// figma-import.routes.ts — bring a Figma frame into a workspace. (T107.)
//
//   GET  /workspaces/:workspaceId/import/figma   is this even available?
//   POST /workspaces/:workspaceId/import/figma   { url } → ingest + stage + brief
//
// WHY THESE PATHS LIVE IN THE FIGMA MODULE. They are `/workspaces/*` URLs and
// the workspace routes are somebody else's file; more to the point, everything
// this handler does is Figma's — parse the link, check the connection, ingest
// the node, stage the assets, render the brief — and the only thing it borrows
// from the workspace domain is `hasWorkspaceAccess`, which is a shared rule and
// not a module. Registering absolute paths from here is the same shape
// `figma-internal.routes.ts` already uses.
//
// WHAT AN IMPORT IS, AND WHAT IT IS NOT. It is a staging operation, not a
// generation: it puts `/app/.figma/figma-context.json`, `/app/.figma/DESIGN.md`,
// the reference render and the exported assets into the workspace and returns.
// It does NOT start a run, and that is deliberate — the user has not said what
// they want built yet, and a route that silently spent a dollar on a design
// import would be a route nobody clicks twice. The brief is left in the
// one-shot store (`design-brief.store.ts`) and the user's next message picks it
// up.
//
// THREE FAILURES, THREE DIFFERENT ANSWERS, and none of them is a stub:
//
//   503 FIGMA_NOT_CONFIGURED — this deployment has no Figma OAuth app. Nobody
//       can connect, so this is about the platform and not about the caller.
//       The service answers it from its own `isConfigured()`; nothing here
//       reads an environment variable to find out.
//   422 FIGMA_NOT_CONNECTED — the platform is configured and THIS USER has not
//       authorised it. `GET /figma/connect` is the fix, and the message says so.
//   400 FIGMA_INVALID_URL — the link is not a figma.com frame link. The
//       parser's own message is passed through, because "no node-id — paste a
//       link to a specific frame" is the sentence that actually unblocks
//       somebody.
//
// The service stays HEALTHY in all three. An unconfigured integration is a
// missing capability, not an outage, and `/status` is not told about it.

import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { hasWorkspaceAccess } from '../../team/membership.js';
import { FigmaService, FIGMA_DESIGN_DOC_CONTAINER_PATH } from '../figma.service.js';
import { parseFigmaUrl } from '../utils/figma-client.util.js';
import {
  FigmaInvalidUrlError,
  FigmaNotConfiguredError,
  FigmaNotConnectedError,
  FigmaRateLimitError,
  FigmaUpstreamError,
} from '../utils/figma-errors.js';
import { peekDesignBrief, putDesignBrief } from '../design-brief.store.js';

/** A Figma URL is long — frame links carry a title slug and several params. */
const ImportBody = Type.Object({
  url: Type.String({ minLength: 1, maxLength: 2_048 }),
});

interface ErrorShape {
  error: { code: string; message: string };
}

function fail(reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return reply.status(status).send({ error: { code, message } } satisfies ErrorShape);
}

/**
 * Map an ingestion failure onto the vocabulary above.
 *
 * Returns null for anything unrecognised, which the caller rethrows — a 500
 * from the global handler is the honest answer to a fault nobody anticipated,
 * and inventing a 4xx for it would tell the user to fix something that is not
 * theirs.
 */
function mapImportError(err: unknown, reply: FastifyReply): FastifyReply | null {
  if (err instanceof FigmaNotConfiguredError) {
    return fail(
      reply,
      503,
      'FIGMA_NOT_CONFIGURED',
      'Figma import is not configured on this deployment.',
    );
  }
  if (err instanceof FigmaNotConnectedError) {
    return fail(
      reply,
      422,
      'FIGMA_NOT_CONNECTED',
      'Connect your Figma account first — GET /figma/connect returns the authorize URL.',
    );
  }
  if (err instanceof FigmaInvalidUrlError) {
    return fail(reply, 400, 'FIGMA_INVALID_URL', err.message);
  }
  if (err instanceof FigmaRateLimitError) {
    return fail(reply, 429, 'FIGMA_RATE_LIMITED', err.message);
  }
  if (err instanceof FigmaUpstreamError) {
    return fail(reply, 502, 'FIGMA_UPSTREAM_ERROR', 'Figma could not be reached.');
  }
  return null;
}

export async function figmaImportRoutes(fastify: FastifyInstance): Promise<void> {
  // Storage AND docker, unlike the OAuth routes' service: this one ingests
  // (re-hosts assets through storage) and stages (putArchive into the running
  // container). A service missing either throws a plain Error from inside
  // `ingestDesign`, which is why both are passed here rather than assumed.
  const service = new FigmaService(
    fastify.db,
    fastify.redis,
    fastify.config,
    fastify.log,
    fastify.storageService,
    fastify.docker,
  );

  // ─── GET /workspaces/:workspaceId/import/figma ────────────────────────────
  //
  // Booleans only, and it exists so a client (or an operator) can find out
  // whether the feature is available WITHOUT attempting an import and reading
  // the failure. `configured` is the platform's answer and `connected` is this
  // user's; they fail differently and a UI that cannot tell them apart shows
  // "connect your account" to somebody whose deployment has no Figma app.
  fastify.get<{ Params: { workspaceId: string } }>(
    '/workspaces/:workspaceId/import/figma',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const { workspaceId } = request.params;
      if (!(await hasWorkspaceAccess(fastify.db, workspaceId, request.userId!))) {
        return reply.status(404).send({ error: 'not_found' });
      }
      const configured = service.isConfigured();
      // Asking Figma whether a token works costs a round trip and this endpoint
      // is a precondition check; `getStatus` reads the stored connection row.
      const connected = configured
        ? await service.getStatus(request.userId!).then((s) => s.connected).catch(() => false)
        : false;
      return reply.send({
        configured,
        connected,
        /** A brief already waiting for the next turn of this workspace. */
        pendingBrief: await peekDesignBrief(fastify.redis, workspaceId).catch(() => false),
        designDoc: FIGMA_DESIGN_DOC_CONTAINER_PATH,
      });
    },
  );

  // ─── POST /workspaces/:workspaceId/import/figma ───────────────────────────
  fastify.post<{ Params: { workspaceId: string }; Body: { url: string } }>(
    '/workspaces/:workspaceId/import/figma',
    { preHandler: [fastify.authenticate], schema: { body: ImportBody } },
    async (request, reply) => {
      const { workspaceId } = request.params;
      const userId = request.userId!;

      // MEMBERSHIP FIRST, before anything that could distinguish a real
      // workspace from a made-up one. 404 and never 403, matching every sibling.
      if (!(await hasWorkspaceAccess(fastify.db, workspaceId, userId))) {
        return reply.status(404).send({ error: 'not_found' });
      }

      // THE PLATFORM'S ANSWER, ASKED OF THE SERVICE. `isConfigured()` is
      // `FIGMA_CLIENT_ID && FIGMA_CLIENT_SECRET`, evaluated where the config is
      // already loaded. Nothing on this path reads an env file.
      if (!service.isConfigured()) {
        return fail(
          reply,
          503,
          'FIGMA_NOT_CONFIGURED',
          'Figma import is not configured on this deployment. Set the Figma OAuth ' +
            'credentials to enable it; everything else about this workspace is unaffected.',
        );
      }

      // THE URL, BEFORE THE CONTAINER. Waking a workspace to discover the link
      // was a dashboard URL is a minute of somebody's time and a container
      // start, for an answer that was available from a regex.
      let fileKey: string;
      let nodeId: string;
      try {
        const parsed = parseFigmaUrl(request.body.url.trim());
        if (!parsed.fileKey || !parsed.nodeId) throw new FigmaInvalidUrlError();
        fileKey = parsed.fileKey;
        nodeId = parsed.nodeId;
      } catch (err) {
        return mapImportError(err, reply) ?? fail(reply, 400, 'FIGMA_INVALID_URL', 'Invalid Figma URL.');
      }

      // THE CONTAINER. Staging is a putArchive into a live container, so a
      // sleeping workspace has to be woken — the same idempotent `resume` a
      // turn uses, and for the same reason it is only called when the row does
      // not already say `running`.
      let row = await fastify.containerService.getProjectContainerRow(workspaceId);
      if (!row || row.status !== 'running') {
        await fastify.resumeService.resume(workspaceId).catch((err: unknown) => {
          request.log.warn({ err, workspaceId }, 'figma_import_resume_failed');
        });
        row = await fastify.containerService.getProjectContainerRow(workspaceId);
      }
      if (!row?.container_id) {
        return fail(
          reply,
          409,
          'WORKSPACE_NOT_RUNNING',
          'This workspace has no running container to stage the design into.',
        );
      }

      try {
        const { spec, promptBlock } = await service.fetchAndStageContext(
          row.container_id,
          workspaceId,
          userId,
          fileKey,
          nodeId,
        );

        // THE HANDOFF. Stored before the response, so a client that immediately
        // sends a turn cannot beat the write.
        await putDesignBrief(fastify.redis, workspaceId, promptBlock);

        request.log.info(
          {
            workspaceId,
            userId,
            fileKey,
            nodeId,
            containerId: row.container_id,
            pages: spec.pages.length,
            sections: spec.layout.length,
            briefChars: promptBlock.length,
          },
          'figma_import_staged',
        );

        return reply.send({
          imported: true,
          workspaceId,
          fileKey,
          nodeId,
          pages: spec.pages.length,
          sections: spec.layout.length,
          designDoc: FIGMA_DESIGN_DOC_CONTAINER_PATH,
          contextFile: '/app/.figma/figma-context.json',
          // Named rather than implied: the design does NOT reach the model until
          // the user asks for something. A client that showed "imported" and
          // then a silent workspace would be describing half of what happened.
          brief: 'queued_for_next_turn',
        });
      } catch (err) {
        const mapped = mapImportError(err, reply);
        if (mapped) {
          request.log.warn({ err, workspaceId, fileKey, nodeId }, 'figma_import_failed');
          return mapped;
        }
        throw err;
      }
    },
  );
}
