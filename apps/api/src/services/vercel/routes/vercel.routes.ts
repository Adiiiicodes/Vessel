// Vercel route handlers

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { UserId } from '@vessel/shared';
import { UnauthorizedError } from '@vessel/shared';
import { VercelService } from '../vercel.service.js';
import type { DeployBodyType } from '../types/vercel.dto.js';
import { DeployBodySchema } from '../types/vercel.dto.js';
import { VercelNotConnectedError, VercelApiError, VercelNoGitHubRepoError } from '../utils/vercel-errors.js';

function requireUserId(request: FastifyRequest): UserId {
  if (!request.userId) {
    throw new UnauthorizedError('Authentication required');
  }
  return request.userId;
}

function mapVercelError(err: unknown, reply: FastifyReply): FastifyReply | null {
  if (err instanceof VercelNotConnectedError) return reply.status(422).send({ error: err.message });
  if (err instanceof VercelNoGitHubRepoError) return reply.status(409).send({ error: err.message });
  if (err instanceof VercelApiError) return reply.status(502).send({ error: err.message });
  return null;
}

export async function vercelRoutes(fastify: FastifyInstance): Promise<void> {
  const service = new VercelService(
    fastify.db,
    fastify.redis,
    fastify.config,
    fastify.log,
    fastify.s3,
  );

  // GET /vercel/connect — start OAuth (requires auth)
  // Returns {url} JSON so the frontend can redirect with its auth header attached
  // (matches GitHub's /connect pattern; reply.redirect drops Bearer tokens).
  fastify.get('/connect', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      const url = await service.initiateConnection(requireUserId(request));
      return reply.send({ url });
    } catch (err) {
      return mapVercelError(err, reply) ?? (() => { throw err; })();
    }
  });

  // GET /vercel/callback — Vercel redirects here (no auth — CSRF state validates identity)
  fastify.get<{ Querystring: { code: string; state: string } }>('/callback', {}, async (request, reply) => {
    try {
      const { code, state } = request.query;
      await service.handleCallback(code, state);
      return reply.redirect(`${fastify.config.github.frontendUrl}/vercel/connected`);
    } catch (err) {
      return mapVercelError(err, reply) ?? (() => { throw err; })();
    }
  });

  // GET /vercel/status — is user connected? (requires auth)
  fastify.get('/status', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      const status = await service.getStatus(requireUserId(request));
      return reply.send(status);
    } catch (err) {
      return mapVercelError(err, reply) ?? (() => { throw err; })();
    }
  });

  // DELETE /vercel/disconnect (requires auth)
  fastify.delete('/disconnect', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      await service.disconnect(requireUserId(request));
      return reply.send({ message: 'Vercel disconnected successfully' });
    } catch (err) {
      return mapVercelError(err, reply) ?? (() => { throw err; })();
    }
  });

  // POST /vercel/deploy — create project + trigger first deployment (requires auth)
  fastify.post<{ Body: DeployBodyType }>('/deploy', {
    preHandler: [fastify.authenticate],
    schema: { body: DeployBodySchema },
  }, async (request, reply) => {
    try {
      const result = await service.deployProject(requireUserId(request), request.body.projectId);
      return reply.status(201).send(result);
    } catch (err) {
      return mapVercelError(err, reply) ?? (() => { throw err; })();
    }
  });

  // GET /vercel/deployments/:projectId — get latest deployment status (requires auth)
  fastify.get<{ Params: { projectId: string } }>('/deployments/:projectId', {
    preHandler: [fastify.authenticate],
  }, async (request, reply) => {
    try {
      const deployment = await service.getDeploymentStatus(requireUserId(request), request.params.projectId);
      if (!deployment) return reply.status(404).send({ error: 'No deployment found for this project' });
      return reply.send(deployment);
    } catch (err) {
      return mapVercelError(err, reply) ?? (() => { throw err; })();
    }
  });

  // GET /vercel/deployments/:projectId/history — last 10 deployments (requires auth)
  fastify.get<{ Params: { projectId: string } }>('/deployments/:projectId/history', {
    preHandler: [fastify.authenticate],
  }, async (request, reply) => {
    try {
      const deployments = await service.listDeployments(requireUserId(request), request.params.projectId);
      return reply.send(deployments);
    } catch (err) {
      return mapVercelError(err, reply) ?? (() => { throw err; })();
    }
  });
}
