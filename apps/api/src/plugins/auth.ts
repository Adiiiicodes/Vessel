// JWT auth plugin — exposed via fp() (practice #64)
// Decorates request.userId — verifies Bearer token in onRequest hook (practice #25)

import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { UnauthorizedError, createUserId } from '@vessel/shared';
import { verifyAccessToken } from '../services/auth/utils/jwt.util.js';
import {
  isTokenIssuedBeforeEpoch,
  userEpochKey,
} from '../services/auth/utils/token-epoch.util.js';

async function authPlugin(fastify: FastifyInstance): Promise<void> {
  /**
   * Authentication decorator — can be used in route preHandler
   * Verifies JWT and decorates request.userId
   */
  const authenticate = async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const authHeader = request.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedError('Missing or invalid authorization header');
    }

    const token = authHeader.slice(7); // Remove 'Bearer '

    try {
      const payload = await verifyAccessToken(token);

      // Two revocation checks, fetched in ONE round trip so this stays as cheap
      // as the single GET it replaced:
      //   1. per-jti blocklist  — kills the one token used to log out
      //   2. per-user epoch     — kills EVERY token minted before the user's
      //                           last credential change (password reset or
      //                           change). Without this, access tokens outlive
      //                           a password reset by up to JWT_ACCESS_EXPIRY.
      const [isRevoked, epoch] = await fastify.redis.mget(
        `revoked:${payload.jti ?? ''}`,
        userEpochKey(payload.sub),
      );

      if (payload.jti && isRevoked) {
        throw new UnauthorizedError('Token has been revoked');
      }

      if (isTokenIssuedBeforeEpoch(payload.iat, epoch ?? null)) {
        throw new UnauthorizedError('Token has been revoked');
      }

      request.userId = createUserId(payload.sub);
      request.jti = payload.jti;
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        throw err;
      }
      request.log.warn({ err }, 'JWT verification failed');
      throw new UnauthorizedError('Invalid or expired token');
    }
  };

  fastify.decorate('authenticate', authenticate);
}

export default fp(authPlugin, {
  name: 'auth',
  dependencies: ['redis'],
});
