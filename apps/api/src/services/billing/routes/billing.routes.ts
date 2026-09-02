// Billing route handlers — plans, wallet, subscription (read), deduct, ledger.
//
// WHAT IS NOT HERE ANY MORE, AND WHY (ADR-0008). Checkout, the customer portal,
// top-up purchase, plan changes, the PAYG cap and gateway resolution all lived
// on this router and are gone with the payment gateway itself: this deployment
// accepts no money, so every one of them was a route that could only fail. What
// stays is the metering surface — the wallet, what a run costs, what it charged,
// and the ledger that reconciles the two.
//
// `GET /subscription` stays and reads the database only. `subscriptions` and
// `plans` are still in the schema (they are 0001 baseline tables) and both are
// empty here, so it answers 404 for everyone — which is the honest answer and
// the one the day something sells a plan again.
//
// All user-facing billing endpoints require authentication, except /plans.

import type { FastifyInstance } from 'fastify';
import { BillingService } from '../billing.service.js';
import {
  DeductCreditsBodySchema,
  PlansListResponseSchema,
  WalletDtoSchema,
  SubscriptionDtoSchema,
  DeductCreditsResponseSchema,
  LedgerListResponseSchema,
  LedgerQuerySchema,
  InsufficientCreditsErrorSchema,
  WalletCheckQuerySchema,
  WalletCheckResponseSchema,
} from '../types/billing.dto.js';
import type {
  DeductCreditsBody,
  LedgerQuery,
  WalletCheckQuery,
} from '../types/billing.dto.js';

const CREDIT_ERROR_MESSAGES: Record<string, string> = {
  // No top-up to point at any more (ADR-0008): credit enters a wallet exactly
  // once, as the starter grant, and there is nothing to sell somebody who has
  // spent it. The message says so rather than offering a purchase that 404s.
  NOT_ENOUGH_CREDITS:   'Not enough credits. This deployment issues a one-time starter grant and sells no top-ups.',
  PAYG_CAP_EXCEEDED:    'You have reached your monthly spending cap.',
  PAYG_NOT_AVAILABLE:   'Not enough credits.',
  WALLET_FROZEN:        'Your wallet is frozen. Please contact support.',
  SUBSCRIPTION_PAST_DUE:'Your subscription is not active.',
};

export async function billingRoutes(fastify: FastifyInstance): Promise<void> {
  const billingSvc = new BillingService(fastify.db, fastify.log, fastify.redis);

  // ─── GET /billing/plans ────────────────────────────────────────────────────
  fastify.get(
    '/plans',
    { schema: { response: { 200: PlansListResponseSchema } } },
    async (_req, reply) => {
      const plans = await billingSvc.listPlans();
      return reply.send({ plans });
    },
  );

  // ─── GET /billing/wallet (auth required) ──────────────────────────────────
  // Also the route that OPENS a wallet: a user who has never been charged has
  // no `wallets` row until something asks for one, and this is one of the two
  // things that ask (the other is the charge itself). See
  // `WalletService.ensureWallet`.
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
