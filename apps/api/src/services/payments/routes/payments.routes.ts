// Payment connector endpoints — account-level, not per project.
//
// A user connects Stripe and/or Razorpay ONCE in settings, and every app they
// generate afterwards charges through it. That is why these live on the user and
// not on a project: `payment_connect_accounts` is keyed by (user, provider, mode)
// and a project merely points at one.
//
// Mounted under /payments by the domain barrel.

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { PaymentsService } from '../payments.service.js';
import { PaymentDomainError } from '../payments.errors.js';
import {
  ListAccountsResponseSchema,
  ConnectByoBodySchema,
  ConnectByoResponseSchema,
  AccountIdParamsSchema,
  DisconnectResponseSchema,
} from '../types/payments.dto.js';
import type { ConnectByoBody, AccountIdParams, ConnectAccountDto } from '../types/payments.dto.js';
import type { PaymentConnectAccountRow } from '../types/payments.types.js';

/**
 * Row -> wire.
 *
 * Explicitly field-by-field rather than a spread: the row carries
 * `merchant_secret_encrypted` and `oauth_token_encrypted`, and a spread would put
 * both on the wire the moment someone adds a column.
 */
function toDto(row: PaymentConnectAccountRow): ConnectAccountDto {
  return {
    id: row.id,
    provider: row.provider === 'razorpay' ? 'razorpay' : 'stripe',
    mode: row.mode,
    status: row.status,
    charges_enabled: row.charges_enabled,
    country: row.country,
    default_currency: row.default_currency,
    disabled_reason: row.disabled_reason,
    credential_kind: row.credential_kind,
    merchant_key_id: row.merchant_key_id,
    credential_last4: row.credential_last4,
    connected_at: (row.credential_set_at ?? row.created_at).toISOString(),
  };
}

/** Domain errors carry their own status and machine code; anything else rethrows. */
function mapPaymentError(err: unknown, reply: FastifyReply): FastifyReply | null {
  if (err instanceof PaymentDomainError) {
    return reply.status(err.status).send({
      error: err.message,
      message: err.message,
      code: err.code,
      ...(err.details !== undefined ? { details: err.details } : {}),
    });
  }
  return null;
}

export async function paymentsRoutes(fastify: FastifyInstance): Promise<void> {
  const service = new PaymentsService(fastify.db, fastify.config, fastify.log);

  // --- GET /payments/accounts ------------------------------------------------
  fastify.get(
    '/accounts',
    {
      preHandler: [fastify.authenticate],
      schema: { response: { 200: ListAccountsResponseSchema } },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const rows = await service.listAccounts(request.userId!);
      return reply.send({ accounts: rows.map(toDto) });
    },
  );

  // --- POST /payments/accounts ----------------------------------------------
  // Connect by the merchant's own API credentials. Needs no relationship with
  // the provider, which is the point: the account belongs to the user.
  fastify.post<{ Body: ConnectByoBody }>(
    '/accounts',
    {
      preHandler: [fastify.authenticate],
      schema: {
        body: ConnectByoBodySchema,
        response: { 200: ConnectByoResponseSchema },
      },
      // A paste-a-key endpoint is a credential-stuffing surface, and every call
      // costs an outbound provider request. Nobody connects an account 10 times
      // a minute legitimately.
      config: { rateLimit: { max: 10, timeWindow: '1m' } },
    },
    async (request, reply) => {
      try {
        const account = await service.connectByoCredential({
          userId: request.userId!,
          provider: request.body.provider,
          secret: request.body.secret,
          ...(request.body.key_id !== undefined ? { keyId: request.body.key_id } : {}),
          ip: request.ip,
        });
        return reply.send({ account: toDto(account) });
      } catch (err) {
        return mapPaymentError(err, reply) ?? (() => { throw err; })();
      }
    },
  );

  // --- DELETE /payments/accounts/:accountId ---------------------------------
  fastify.delete<{ Params: AccountIdParams }>(
    '/accounts/:accountId',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: AccountIdParamsSchema,
        response: { 200: DisconnectResponseSchema },
      },
    },
    async (request, reply) => {
      try {
        await service.disconnectAccount(request.userId!, request.params.accountId, request.ip);
        return reply.send({ disconnected: true });
      } catch (err) {
        return mapPaymentError(err, reply) ?? (() => { throw err; })();
      }
    },
  );

  // --- POST /payments/accounts/:accountId/refresh ---------------------------
  // Re-read the provider's own view. `charges_enabled` can change without us
  // doing anything — an account gets restricted, or KYC completes.
  fastify.post<{ Params: AccountIdParams }>(
    '/accounts/:accountId/refresh',
    {
      preHandler: [fastify.authenticate],
      schema: {
        params: AccountIdParamsSchema,
        response: { 200: ConnectByoResponseSchema },
      },
    },
    async (request, reply) => {
      try {
        const account = await service.syncAccount(request.userId!, request.params.accountId);
        return reply.send({ account: toDto(account) });
      } catch (err) {
        return mapPaymentError(err, reply) ?? (() => { throw err; })();
      }
    },
  );
}
