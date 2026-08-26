// Billing route handlers — plans, wallet, subscription, topup, ledger, gateway
// All user-facing billing endpoints require authentication

import type { FastifyInstance } from 'fastify';
import { BillingService } from '../billing.service.js';
import { GatewayService } from '../gateway.service.js';
import {
  ResolveGatewayBodySchema,
  CreateSubscriptionBodySchema,
  DeductCreditsBodySchema,
  InitiateTopupBodySchema,
  UpdatePaygCapBodySchema,
  PlansListResponseSchema,
  WalletDtoSchema,
  SubscriptionDtoSchema,
  CancelPlanChangeResponseSchema,
  ReconcileSubscriptionResponseSchema,
  ResolveGatewayResponseSchema,
  DeductCreditsResponseSchema,
  TopupResponseSchema,
  TopupStatusResponseSchema,
  LedgerListResponseSchema,
  LedgerQuerySchema,
  MessageResponseSchema,
  InsufficientCreditsErrorSchema,
  WalletCheckQuerySchema,
  WalletCheckResponseSchema,
  PlanChangePreviewQuerySchema,
  PlanChangePreviewResponseSchema,
  PortalUrlResponseSchema,
} from '../types/billing.dto.js';
import type {
  ResolveGatewayBody,
  CreateSubscriptionBody,
  DeductCreditsBody,
  InitiateTopupBody,
  UpdatePaygCapBody,
  LedgerQuery,
  WalletCheckQuery,
  PlanChangePreviewQuery,
} from '../types/billing.dto.js';

const CREDIT_ERROR_MESSAGES: Record<string, string> = {
  NOT_ENOUGH_CREDITS:   'Not enough credits. Please buy a top-up to continue.',
  PAYG_CAP_EXCEEDED:    'You have reached your monthly spending cap. Increase your cap or wait until next billing cycle.',
  PAYG_NOT_AVAILABLE:   'Not enough credits. Buy a top-up pack or upgrade to Pro for more credits.',
  WALLET_FROZEN:        'Your wallet is temporarily frozen due to a payment dispute. Please contact support.',
  SUBSCRIPTION_PAST_DUE:'Your subscription renewal payment failed. Update your payment method to continue.',
};

export async function billingRoutes(fastify: FastifyInstance): Promise<void> {
  const billingSvc = new BillingService(fastify.db, fastify.log, fastify.redis);
  const gatewaySvc = new GatewayService(fastify.db);

  // ─── GET /billing/plans ────────────────────────────────────────────────────
  fastify.get(
    '/plans',
    { schema: { response: { 200: PlansListResponseSchema } } },
    async (_req, reply) => {
      const plans = await billingSvc.listPlans();
      return reply.send({ plans });
    },
  );

  // ─── POST /billing/gateway/resolve ────────────────────────────────────────
  fastify.post<{ Body: ResolveGatewayBody }>(
    '/gateway/resolve',
    {
      schema: {
        body: ResolveGatewayBodySchema,
        response: { 200: ResolveGatewayResponseSchema },
      },
    },
    async (request, reply) => {
      const result = await gatewaySvc.resolveGateway(request.body.country_code);
      return reply.send(result);
    },
  );

  // ─── GET /billing/wallet (auth required) ──────────────────────────────────
  fastify.get(
    '/wallet',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: WalletDtoSchema } },
    },
    async (request, reply) => {
      const wallet = await billingSvc.getWallet(request.userId!);
      return reply.send(wallet);
    },
  );

  // ─── GET /billing/portal (auth required) ──────────────────────────────────
  // Dodo customer portal — payment-method updates, invoice history and
  // cancellation, all handled by Dodo (plan §7.11). `getCustomerPortalUrl`
  // throws NO_DODO_CUSTOMER (404) when the user has never checked out; the
  // global error handler (src/plugins/error-handler.ts) maps that
  // AppError/code+statusCode-carrying error to the right HTTP response, so
  // this route does no special-casing of its own.
  fastify.get(
    '/portal',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: PortalUrlResponseSchema } },
    },
    async (request, reply) => {
      const result = await billingSvc.getCustomerPortalUrl(request.userId!);
      return reply.send(result);
    },
  );

  // ─── GET /billing/subscription (auth required) ────────────────────────────
  fastify.get(
    '/subscription',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: SubscriptionDtoSchema } },
    },
    async (request, reply) => {
      const sub = await billingSvc.getActiveSubscription(request.userId!);
      if (!sub) return reply.status(404).send({ error: { code: 'NO_SUBSCRIPTION', message: 'No active subscription found' } });
      return reply.send(sub);
    },
  );

  // ─── POST /billing/subscription (auth required) ───────────────────────────
  fastify.post<{ Body: CreateSubscriptionBody }>(
    '/subscription',
    {
      preHandler: [fastify.authenticate],
      schema: { body: CreateSubscriptionBodySchema },
    },
    async (request, reply) => {
      const sub = await billingSvc.createSubscription(request.userId!, request.body);
      return reply.status(201).send(sub);
    },
  );

  // ─── PATCH /billing/subscription (auth required) ─────────────────────────
  fastify.patch<{ Body: CreateSubscriptionBody }>(
    '/subscription',
    {
      preHandler: [fastify.authenticate],
      schema: { body: CreateSubscriptionBodySchema },
    },
    async (request, reply) => {
      const result = await billingSvc.changePlan(request.userId!, request.body);
      const sub = await billingSvc.getActiveSubscription(request.userId!);
      return reply.send({
        ...sub,
        ...(result.payment_url ? { payment_url: result.payment_url } : {}),
      });
    },
  );

  // ─── POST /billing/subscription/reconcile (auth required) ─────────────────
  // Ask the gateway what became of a still-`pending` checkout, instead of
  // waiting on a webhook. The webhook remains the primary path; this is the
  // safety net under it, and it is what the subscribe-return page polls.
  //
  // POST rather than GET because it can mutate (activating a subscription and
  // granting credits), even though it is idempotent — repeated calls dedupe on
  // the synthesised event id and on the already-active guard in
  // handleSubscriptionActivated.
  fastify.post(
    '/subscription/reconcile',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: ReconcileSubscriptionResponseSchema } },
    },
    async (request, reply) => {
      const result = await billingSvc.reconcilePendingSubscription(request.userId!);
      return reply.send(result);
    },
  );

  // ─── DELETE /billing/subscription/plan-change (auth required) ───────────────
  fastify.delete(
    '/subscription/plan-change',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: CancelPlanChangeResponseSchema } },
    },
    async (request, reply) => {
      const result = await billingSvc.cancelPendingPlanChange(request.userId!);
      return reply.send(result);
    },
  );

  // ─── GET /billing/subscription/plan-change/preview (auth required) ───────
  // Exact proration amount before the user confirms an upgrade/downgrade/
  // cadence switch (plan §7.7). Dodo mutates the subscription in place via
  // PATCH .../change-plan instead of the Razorpay shadow-subscription
  // mechanism, so there is no checkout redirect to preview against — this
  // hits Dodo's preview-change-plan endpoint instead, via billingSvc.
  fastify.get<{ Querystring: PlanChangePreviewQuery }>(
    '/subscription/plan-change/preview',
    {
      preHandler: [fastify.authenticate],
      schema: {
        querystring: PlanChangePreviewQuerySchema,
        response: { 200: PlanChangePreviewResponseSchema },
      },
    },
    async (request, reply) => {
      const preview = await billingSvc.previewPlanChange(request.userId!, request.query);
      return reply.send(preview);
    },
  );

  // ─── GET /billing/wallet/check (auth required) ────────────────────────────
  // Pre-generation balance check. Frontend calls this before kicking off a
  // generation so a user who can't afford it sees a clear message up-front
  // instead of failing after the LLM bill is already incurred.
  fastify.get<{ Querystring: WalletCheckQuery }>(
    '/wallet/check',
    {
      preHandler: [fastify.authenticate],
      schema: {
        querystring: WalletCheckQuerySchema,
        response: { 200: WalletCheckResponseSchema },
      },
    },
    async (request, reply) => {
      const result = await billingSvc.estimateAndCheckWallet({
        userId: request.userId!,
        projectId: request.query.project_id ?? null,
        ...(request.query.prompt ? { prompt: request.query.prompt } : {}),
      });
      return reply.send(result);
    },
  );

  // ─── PATCH /billing/subscription/payg-cap (auth required) ────────────────
  fastify.patch<{ Body: UpdatePaygCapBody }>(
    '/subscription/payg-cap',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: UpdatePaygCapBodySchema,
        response: { 200: MessageResponseSchema },
      },
    },
    async (request, reply) => {
      await billingSvc.updatePaygCap(request.userId!, request.body.payg_monthly_cap_cents);
      return reply.send({ message: 'PAYG cap updated successfully' });
    },
  );

  // ─── POST /billing/deduct (auth required) ─────────────────────────────────
  // Called internally by generation service after action completes
  fastify.post<{ Body: DeductCreditsBody }>(
    '/deduct',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: DeductCreditsBodySchema,
        response: {
          200: DeductCreditsResponseSchema,
          402: InsufficientCreditsErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await billingSvc.deductCreditsForAction(request.userId!, request.body);

      if (!result.success) {
        const errorCode = result.error_code ?? 'NOT_ENOUGH_CREDITS';
        return reply.status(402).send({
          error: {
            code: errorCode,
            message: CREDIT_ERROR_MESSAGES[errorCode] ?? 'Insufficient credits.',
          },
        });
      }

      const wallet = await billingSvc.getWallet(request.userId!);
      return reply.send({
        credits_charged: result.credits_deducted,
        billed_via: result.billed_via,
        monthly_credits_remaining: wallet.monthly_credits_remaining,
        topup_credits_remaining: wallet.topup_credits_remaining,
      });
    },
  );

  // ─── POST /billing/topup (auth required) ──────────────────────────────────
  fastify.post<{ Body: InitiateTopupBody }>(
    '/topup',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: InitiateTopupBodySchema,
        response: { 200: TopupResponseSchema },
      },
    },
    async (request, reply) => {
      const result = await billingSvc.initiateTopup(request.userId!, request.body);
      return reply.send(result);
    },
  );

  // ─── GET /billing/topup/:topupId (auth required) ──────────────────────────
  fastify.get<{ Params: { topupId: string } }>(
    '/topup/:topupId',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: TopupStatusResponseSchema } },
    },
    async (request, reply) => {
      const result = await billingSvc.getTopupStatus(request.userId!, request.params.topupId);
      return reply.send(result);
    },
  );

  // ─── GET /billing/ledger (auth required) ──────────────────────────────────
  fastify.get<{ Querystring: LedgerQuery }>(
    '/ledger',
    {
      preHandler: [fastify.authenticate],
      schema: {
        querystring: LedgerQuerySchema,
        response: { 200: LedgerListResponseSchema },
      },
    },
    async (request, reply) => {
      const limit = request.query.limit ?? 50;
      const offset = request.query.offset ?? 0;
      const result = await billingSvc.getLedger(request.userId!, limit, offset);
      return reply.send(result);
    },
  );
}
