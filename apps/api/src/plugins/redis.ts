// Redis client plugin — exposed via fp() (practice #24)
// Decorates fastify.redis — with health monitoring (practice #57)

import fp from 'fastify-plugin';
import { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import { config } from '../config/index.js';

async function redisPlugin(fastify: FastifyInstance): Promise<void> {
  const redis = new Redis(config.redis.url, {
    maxRetriesPerRequest: 3,
    retryStrategy(times: number) {
      const delay = Math.min(times * 50, 2000);
      return delay;
    },
    enableReadyCheck: true,
    lazyConnect: false,
  });

  // Handle connection events
  redis.on('connect', () => {
    fastify.log.info('Redis connection established');
  });

  redis.on('error', (err: Error) => {
    fastify.log.error({ err }, 'Redis connection error');
  });

  // Wait for ready state
  await new Promise<void>((resolve, reject) => {
    redis.once('ready', resolve);
    redis.once('error', reject);
  });

  // Decorate fastify instance
  fastify.decorate('redis', redis);

  // Graceful shutdown
  fastify.addHook('onClose', async () => {
    fastify.log.info('Closing Redis connection...');
    await redis.quit();
  });
}

export default fp(redisPlugin, {
  name: 'redis',
  dependencies: [],
});
