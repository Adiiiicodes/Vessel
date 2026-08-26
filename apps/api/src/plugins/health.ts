// Health check endpoints — liveness vs readiness (practice #77)
// GET /health/live  — fast, no dependency checks
// GET /health/ready — checks database, redis

import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';

async function healthPlugin(fastify: FastifyInstance): Promise<void> {
  // Liveness probe — is the process running?
  fastify.get('/health/live', async (_request, reply) => {
    return reply.send({ status: 'ok' });
  });

  // Readiness probe — can we serve traffic?
  fastify.get('/health/ready', async (request, reply) => {
    const checks: Record<string, 'ok' | 'fail'> = {};

    // Check database
    try {
      await fastify.db.query('SELECT 1');
      checks.database = 'ok';
    } catch (err) {
      request.log.error({ err }, 'Database health check failed');
      checks.database = 'fail';
    }

    // Check Redis
    try {
      await fastify.redis.ping();
      checks.redis = 'ok';
    } catch (err) {
      request.log.error({ err }, 'Redis health check failed');
      checks.redis = 'fail';
    }

    const isHealthy = Object.values(checks).every((v) => v === 'ok');
    const statusCode = isHealthy ? 200 : 503;

    return reply.status(statusCode).send({
      status: isHealthy ? 'ready' : 'not_ready',
      checks,
    });
  });
}

export default fp(healthPlugin, {
  name: 'health',
  dependencies: ['database', 'redis'],
});
