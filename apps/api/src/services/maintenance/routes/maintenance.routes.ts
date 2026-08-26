// Maintenance route handlers — list / enable / disable app maintenance.
// All endpoints require authentication (PM6 requirement — every plan,
// including Free, can buy maintenance for its own apps only).
//
// Registered under `/maintenance` by billing/routes/index.ts (this domain
// has no billing.service.ts/wallet.service.ts dependency, but shares the
// same route-registration barrel per the task's scope boundary).

import type { FastifyInstance } from 'fastify';
import { MaintenanceService } from '../maintenance.service.js';
import {
  EnableMaintenanceBodySchema,
  EnableMaintenanceResponseSchema,
  DisableMaintenanceParamsSchema,
  DisableMaintenanceResponseSchema,
  MaintenanceListResponseSchema,
} from '../types/maintenance.dto.js';
import type { EnableMaintenanceBody, DisableMaintenanceParams } from '../types/maintenance.dto.js';

export async function maintenanceRoutes(fastify: FastifyInstance): Promise<void> {
  const maintenanceSvc = new MaintenanceService(fastify.db, fastify.log);

  // ─── GET /maintenance (auth required) ─────────────────────────────────────
  fastify.get(
    '/',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: MaintenanceListResponseSchema } },
    },
    async (request, reply) => {
      const result = await maintenanceSvc.listForUser(request.userId!);
      return reply.send(result);
    },
  );

  // ─── POST /maintenance (auth required) ────────────────────────────────────
  fastify.post<{ Body: EnableMaintenanceBody }>(
    '/',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: EnableMaintenanceBodySchema,
        response: { 200: EnableMaintenanceResponseSchema },
      },
    },
    async (request, reply) => {
      const result = await maintenanceSvc.enableForApp(request.userId!, request.body.project_id);
      return reply.send(result);
    },
  );

  // ─── DELETE /maintenance/:projectId (auth required) ───────────────────────
  fastify.delete<{ Params: DisableMaintenanceParams }>(
    '/:projectId',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: DisableMaintenanceParamsSchema,
        response: { 200: DisableMaintenanceResponseSchema },
      },
    },
    async (request, reply) => {
      const result = await maintenanceSvc.disableForApp(request.userId!, request.params.projectId);
      return reply.send(result);
    },
  );
}
