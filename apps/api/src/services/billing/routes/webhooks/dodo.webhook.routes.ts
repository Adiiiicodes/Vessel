// Dodo Payments webhook handler — Standard Webhooks signature verification,
// processes the event directly. Mirrors razorpay.webhook.routes.ts in shape
// (DODO_PAYMENTS_INTEGRATION_PLAN.md §7.3) — the Stripe analogue this also
// used to mirror is deleted (D1, no live customers).
// POST /webhooks/dodo

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { BillingService } from '../../billing.service.js';
import { verifyDodoSignature, type DodoWebhookHeaders } from './dodo-signature.util.js';
import type { PaymentGateway } from '../../types/billing.types.js';

interface DodoWebhookEnvelope {
  type?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export async function dodoWebhookRoutes(fastify: FastifyInstance): Promise<void> {
  const billingSvc = new BillingService(fastify.db, fastify.log);

  // Dodo (Standard Webhooks) requires the raw, unparsed body — the HMAC is
  // computed over the exact bytes on the wire, not a re-serialized object.
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (_req, body, done) => done(null, body),
  );

  fastify.post(
    '/',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const webhookId = firstHeaderValue(request.headers['webhook-id']);
      const webhookSignature = firstHeaderValue(request.headers['webhook-signature']);
      const webhookTimestamp = firstHeaderValue(request.headers['webhook-timestamp']);
      const rawBody = request.body as Buffer;

      if (!webhookId || !webhookSignature || !webhookTimestamp) {
        request.log.warn('dodo_webhook_missing_headers');
        return reply.status(400).send({ error: 'missing webhook headers' });
      }

      const headers: DodoWebhookHeaders = {
        'webhook-id': webhookId,
        'webhook-signature': webhookSignature,
        'webhook-timestamp': webhookTimestamp,
      };

      // Distinct log key from every other warning/error in this route — this
      // is the failure mode that matters most here: a wrong signature format
      // rejects 100% of webhooks, Dodo retries on its ~28h/8-attempt ladder
      // and then gives up SILENTLY, and nothing else looks like an error.
      // This key is what an alert can be wired to.
      if (!verifyDodoSignature(rawBody, headers)) {
        request.log.warn({ webhook_id: webhookId }, 'dodo_webhook_signature_invalid');
        return reply.status(401).send({ error: 'invalid_signature' });
      }

      let event: DodoWebhookEnvelope;
      try {
        event = JSON.parse(rawBody.toString()) as DodoWebhookEnvelope;
      } catch {
        request.log.warn('dodo_webhook_invalid_json');
        return reply.status(400).send({ error: 'invalid_json' });
      }

      try {
        await billingSvc.processBillingEvent({
          provider: 'dodo' as PaymentGateway,
          // The `webhook-id` header is the natural idempotency key —
          // `payment_webhook_events` already has UNIQUE(provider, provider_event_id).
          providerEventId: webhookId,
          eventType: event.type ?? 'unknown',
          payload: event.data ?? {},
        });
      } catch (err) {
        request.log.error({ err, webhook_id: webhookId }, 'dodo_webhook_processing_failed');
        return reply.status(500).send({ error: 'processing failed' });
      }

      return reply.status(200).send({ received: true });
    },
  );
}
