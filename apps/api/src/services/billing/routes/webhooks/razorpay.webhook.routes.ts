// Razorpay webhook handler — validates HMAC SHA256 signature, processes event directly
// POST /webhooks/razorpay

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { config } from '../../../../config/index.js';
import { BillingService } from '../../billing.service.js';
import type { PaymentGateway } from '../../types/billing.types.js';

/**
 * Razorpay webhook signature verification.
 * Razorpay signs with HMAC SHA256 over the raw body.
 * Header: x-razorpay-signature (hex digest)
 */
export function verifyRazorpaySignature(
  rawBody: Buffer,
  signature: string,
  secret?: string,
): boolean {
  const webhookSecret = secret ?? config.billing.razorpay.webhookSecret;
  if (!webhookSecret || !signature) return false;

  try {
    const expectedSig = createHmac('sha256', webhookSecret)
      .update(rawBody as unknown as Uint8Array)
      .digest('hex');

    const expected = Buffer.from(expectedSig, 'hex');
    const received = Buffer.from(signature, 'hex');

    if (expected.length !== received.length) return false;
    return timingSafeEqual(expected as unknown as Uint8Array, received as unknown as Uint8Array);
  } catch {
    return false;
  }
}

/**
 * Stable idempotency key for Razorpay events. Razorpay retries the same event
 * multiple times — hash the raw body as a stable fallback when no entity ID
 * is available in the payload.
 */
export function buildIdempotencyKey(
  eventType: string,
  payload: Record<string, unknown>,
  rawBody: Buffer,
): string {
  const entity = payload['payload'] as Record<string, Record<string, unknown>> | undefined;
  const paymentEntity = entity?.['payment']?.['entity'] as Record<string, unknown> | undefined;
  const paymentId = paymentEntity?.['id'] as string | undefined;
  if (paymentId) return `${eventType}:${paymentId}`;
  const subscriptionEntity = entity?.['subscription']?.['entity'] as Record<string, unknown> | undefined;
  const subscriptionId = subscriptionEntity?.['id'] as string | undefined;
  if (subscriptionId) return `${eventType}:${subscriptionId}`;
  const hash = createHash('sha256').update(rawBody as unknown as Uint8Array).digest('hex').slice(0, 32);
  return `${eventType}:${hash}`;
}

export async function razorpayWebhookRoutes(fastify: FastifyInstance): Promise<void> {
  const billingSvc = new BillingService(fastify.db, fastify.log);

  // Razorpay requires raw body for signature verification.
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (_req, body, done) => done(null, body),
  );

  fastify.post(
    '/',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const signature = request.headers['x-razorpay-signature'] as string | undefined;
      const rawBody = request.body as Buffer;

      if (!signature) {
        request.log.warn('razorpay_webhook_missing_signature_header');
        return reply.status(401).send({ error: 'invalid_signature' });
      }

      if (!verifyRazorpaySignature(rawBody, signature)) {
        request.log.warn('razorpay_webhook_signature_invalid');
        return reply.status(401).send({ error: 'invalid_signature' });
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawBody.toString()) as Record<string, unknown>;
      } catch {
        return reply.status(400).send({ error: 'invalid_json' });
      }

      const eventType = (parsed['event'] as string) ?? 'UNKNOWN';
      const idempotencyKey = buildIdempotencyKey(eventType, parsed, rawBody);

      try {
        await billingSvc.processBillingEvent({
          provider: 'razorpay' as PaymentGateway,
          providerEventId: idempotencyKey,
          eventType,
          payload: (parsed['payload'] as Record<string, unknown> | undefined) ?? parsed,
        });
      } catch (err) {
        request.log.error({ err, idempotency_key: idempotencyKey }, 'razorpay_webhook_processing_failed');
        return reply.status(500).send({ error: 'processing failed' });
      }

      return reply.status(200).send({ received: true });
    },
  );
}