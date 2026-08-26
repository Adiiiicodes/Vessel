// Status routes barrel — wires the StatusService poller + public routes.

import type { FastifyInstance } from 'fastify';
import { StatusService } from '../status.service.js';
import { statusRoutes } from './status.routes.js';

export function registerStatusRoutes(fastify: FastifyInstance): Promise<void> {
  const service = new StatusService(fastify);
  // Background poller: refreshes Redis every 15s (skipped under tests).
  service.startPoller();
  // Routes read the cached snapshot from Redis.
  statusRoutes(fastify, service);
  return Promise.resolve();
}

export { statusRoutes };
