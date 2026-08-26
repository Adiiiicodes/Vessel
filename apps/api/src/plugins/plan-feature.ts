// Plan-feature authorization — `fastify.requirePlanFeature('has_admin_panel')`.
//
// Spec §2.6 requires permissions to be enforced server-side on every write, "not
// just hidden buttons". This is the choke point: one preHandler, applied per route,
// that resolves the caller's plan flags (cached ~60s) and 403s with the shape the
// APK feature already established (apk-build.service.ts) so the frontend can hide a
// control by reading a status code rather than guessing at entitlements.
//
// `fastify.planFeatures` is the same resolver exposed directly, for handlers that
// need the TIER (not just a yes/no) — the admin panel's entitlement endpoint has to
// tell the panel which capabilities to unlock.

import fp from 'fastify-plugin';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError, UnauthorizedError } from '@vessel/shared';
import { BillingRepository } from '../services/billing/billing.repository.js';
import {
  PlanFeatureService,
  type PlanFeatureFlag,
} from '../services/billing/plan-features.js';

/** The error code the frontend keys on to unmount a gated control. */
export const PLAN_FEATURE_REQUIRED = 'PLAN_FEATURE_REQUIRED';

async function planFeaturePlugin(fastify: FastifyInstance): Promise<void> {
  const service = new PlanFeatureService(
    new BillingRepository(fastify.db),
    fastify.log,
    fastify.redis,
  );

  fastify.decorate('planFeatures', service);

  fastify.decorate(
    'requirePlanFeature',
    (flag: PlanFeatureFlag) =>
      async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
        // Identity first: this guard authorizes, it never authenticates.
        if (!request.userId) throw new UnauthorizedError('Authentication required');
        const plan = await service.forUser(request.userId);
        if (plan.features[flag]) return;
        throw new AppError('This feature is not available on your plan', {
          code: PLAN_FEATURE_REQUIRED,
          statusCode: 403,
          details: { feature: flag, tier: plan.tier },
        });
      },
  );
}

export default fp(planFeaturePlugin, {
  name: 'plan-feature',
  dependencies: ['database', 'redis'],
});
