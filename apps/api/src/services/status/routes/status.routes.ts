// Status route handlers — public, no auth. Both endpoints read the snapshot
// the poller already wrote to Redis (StatusService.getSnapshot).
//
//   GET /status          — full component list for the status page
//   GET /status/summary  — lightweight overall badge

import type { FastifyInstance } from 'fastify';
import type { StatusService } from '../status.service.js';
import { StatusSnapshotSchema, StatusSummarySchema } from '../types/status.dto.js';

export function statusRoutes(fastify: FastifyInstance, service: StatusService): void {
  fastify.get(
    '/status',
    {
      schema: {
        response: {
          200: StatusSnapshotSchema,
        },
      },
    },
    async (_request, reply) => {
      const snapshot = await service.getSnapshot();
      return reply.send(snapshot);
    },
  );

  fastify.get(
    '/status/summary',
    {
      schema: {
        response: {
          200: StatusSummarySchema,
        },
      },
    },
    async (_request, reply) => {
      const { overall, checkedAt } = await service.getSnapshot();
      return reply.send({ overall, checkedAt });
    },
  );
}
