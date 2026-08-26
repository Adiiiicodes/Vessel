// Figma public route handlers — OAuth connect/callback/status/disconnect.
// Mirrors github.routes conventions (JWT user auth via fastify.authenticate,
// typed error → status mapping).

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { UserId } from '@vessel/shared';
import { UnauthorizedError } from '@vessel/shared';
import { FigmaService } from '../figma.service.js';
import {
  FigmaInvalidUrlError,
  FigmaNotConfiguredError,
  FigmaNotConnectedError,
  FigmaOAuthStateError,
  FigmaRateLimitError,
} from '../utils/figma-errors.js';
import type { FigmaCallbackQuery } from '../types/figma.dto.js';

/** Asserts that the userId is set by the auth preHandler. */
function requireUserId(request: FastifyRequest): UserId {
  if (!request.userId) {
    throw new UnauthorizedError('Authentication required');
  }
  return request.userId;
}

export function mapFigmaError(err: unknown, reply: FastifyReply): FastifyReply | null {
  if (err instanceof FigmaNotConnectedError) {
    return reply.status(422).send({ error: 'Figma not connected' });
  }
  if (err instanceof FigmaInvalidUrlError) {
    return reply.status(400).send({ error: err.message });
  }
  if (err instanceof FigmaRateLimitError) {
    return reply.status(429).send({
      error: err.message,
      ...(err.retryAfter !== undefined ? { retryAfter: err.retryAfter } : {}),
    });
  }
  if (err instanceof FigmaNotConfiguredError) {
    return reply.status(503).send({ error: 'Figma integration not configured' });
  }
  if (err instanceof FigmaOAuthStateError) {
    return reply.status(401).send({ error: err.message });
  }
  return null;
}

/**
 * Machine code only (no reply side-effects), for the /callback browser-
 * navigation redirect below — mirrors github.routes.ts::githubErrorCode and
 * reuses its code vocabulary so the shared frontend failure card (which reads
 * the same `?error=<code>` set for both providers) renders a sensible message.
 */
function figmaErrorCode(err: unknown): string {
  if (err instanceof FigmaOAuthStateError) return 'oauth_expired';
  if (err instanceof FigmaNotConnectedError) return 'install_incomplete';
  if (err instanceof FigmaRateLimitError) return 'rate_limited';
  return 'unknown';
}

export async function figmaRoutes(fastify: FastifyInstance): Promise<void> {
  const service = new FigmaService(fastify.db, fastify.redis, fastify.config, fastify.log);

  // GET /connect — begins the Figma OAuth flow, requires auth.
  // Returns { url } JSON so the frontend can call this with a Bearer token
  // (window.location.href cannot send auth headers) and then redirect.
  // 503 when FIGMA_CLIENT_ID/SECRET are not configured.
  fastify.get('/connect', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    if (!service.isConfigured()) {
      return reply.status(503).send({ error: 'Figma integration not configured' });
    }
    try {
      const url = await service.initiateConnection(requireUserId(request));
      return reply.send({ url });
    } catch (err) {
      return mapFigmaError(err, reply) ?? (() => { throw err; })();
    }
  });

  // GET /callback — Figma redirects here after authorization (no auth
  // required; the trust anchor is the single-use state token, like github).
  fastify.get<{ Querystring: FigmaCallbackQuery & { error?: string } }>(
    '/callback',
    {},
    async (request, reply) => {
      const { code, state, error } = request.query;
      // Figma sends `?error=access_denied` (no code/state) when the user
      // cancels on the authorize screen — a mid-navigation browser, not an
      // XHR caller, so this must land on the frontend's failure card, not JSON.
      if (error) {
        const deniedCode = error === 'access_denied' ? 'denied' : 'unknown';
        return reply.redirect(`${fastify.config.figma.frontendUrl}/figma/connected?error=${deniedCode}`);
      }
      try {
        await service.handleCallback(code, state);
        return reply.redirect(`${fastify.config.figma.frontendUrl}/figma/connected`);
      } catch (err) {
        request.log.error({ err }, 'figma_oauth_callback_error');
        return reply.redirect(
          `${fastify.config.figma.frontendUrl}/figma/connected?error=${encodeURIComponent(figmaErrorCode(err))}`,
        );
      }
    },
  );

  // GET /status — { connected, figmaHandle }, requires auth.
  fastify.get('/status', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      const status = await service.getStatus(requireUserId(request));
      return reply.send(status);
    } catch (err) {
      return mapFigmaError(err, reply) ?? (() => { throw err; })();
    }
  });

  // GET /verify?url=... — validate a Figma node URL for the composer's
  // "Figma → website" flow. Returns { valid, fileKey, nodeId, frameName,
  // thumbnailUrl } on success; 400 (bad URL) / 422 (not connected) / 404-shaped
  // (node not accessible) via mapFigmaError. Requires auth.
  fastify.get<{ Querystring: { url?: string } }>(
    '/verify',
    { preHandler: [fastify.authenticate] },
    async (request, reply) => {
      const url = (request.query.url ?? '').trim();
      if (!url) {
        return reply.status(400).send({ error: 'Missing "url" query parameter' });
      }
      try {
        const result = await service.verifyNodeUrl(requireUserId(request), url);
        return reply.send({ valid: true, ...result });
      } catch (err) {
        return mapFigmaError(err, reply) ?? (() => { throw err; })();
      }
    },
  );

  // DELETE /connection — removes the Figma connection, requires auth. 204.
  fastify.delete('/connection', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      await service.disconnect(requireUserId(request));
      return reply.status(204).send();
    } catch (err) {
      return mapFigmaError(err, reply) ?? (() => { throw err; })();
    }
  });
}
