// The webhook relay: delivery half.
//
// Drains the durable queue and posts each event to wherever the project's app is
// currently reachable. Durable rather than best-effort on purpose: a preview
// container that is asleep or rebuilding must not lose a payment event, and the
// queue drains when it comes back.
//
// Deliveries are re-signed with the PROJECT's relay secret, never forwarded with
// the provider's signature. The provider's webhook secret stays in core-services,
// and the generated app verifies one scheme regardless of which provider the
// payment came from.

import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../../config/index.js';
import type { PaymentsService } from '../payments.service.js';
import type { PaymentsRepository } from '../payments.repository.js';
import type { DestinationResolver } from './relay.service.js';
import { signPayload } from '../crypto.util.js';
import type { RelayDeliveryRow } from '../types/payments.types.js';

const CLAIM_BATCH = 25;
const DELIVERY_TIMEOUT_MS = 10_000;

/** Cap the ladder so a long-dead project does not schedule a retry a month out. */
const MAX_BACKOFF_MS = 30 * 60 * 1000;

export interface DeliveryOutcome {
  claimed: number;
  delivered: number;
  retried: number;
  dead: number;
}

export class RelayDeliveryWorker {
  private readonly repo: PaymentsRepository;
  private running = false;

  constructor(
    private readonly payments: PaymentsService,
    private readonly resolver: DestinationResolver,
    private readonly config: AppConfig,
    private readonly log: FastifyBaseLogger,
    private readonly fetchFn: typeof fetch = globalThis.fetch,
  ) {
    this.repo = payments.repository;
  }

  /**
   * One drain pass.
   *
   * Re-entrancy guarded: the scheduler fires on an interval and a slow pass must
   * not overlap itself, or the same rows get claimed twice within one process.
   * Across PM2 workers the claim query's FOR UPDATE SKIP LOCKED handles it.
   */
  async runOnce(): Promise<DeliveryOutcome> {
    if (this.running) return { claimed: 0, delivered: 0, retried: 0, dead: 0 };
    this.running = true;
    const outcome: DeliveryOutcome = { claimed: 0, delivered: 0, retried: 0, dead: 0 };

    try {
      const due = await this.repo.claimDueDeliveries(CLAIM_BATCH);
      outcome.claimed = due.length;

      for (const delivery of due) {
        const result = await this.deliverOne(delivery);
        if (result === 'delivered') outcome.delivered += 1;
        else if (result === 'dead') outcome.dead += 1;
        else outcome.retried += 1;
      }
    } catch (err) {
      // A failing drain pass must never take the scheduler down; the next tick
      // retries and the rows are still queued.
      this.log.error({ err }, 'app_payments_relay_drain_failed');
    } finally {
      this.running = false;
    }

    return outcome;
  }

  private async deliverOne(delivery: RelayDeliveryRow): Promise<'delivered' | 'retry' | 'dead'> {
    const event = await this.repo.findEventById(delivery.event_id);
    if (event === null) {
      await this.repo.markDead(delivery.id, 'event_missing');
      return 'dead';
    }

    // A parked delivery has no destination yet — the container was not running
    // when the event arrived. Re-resolve on every attempt so it lands as soon as
    // the preview is back.
    let destination = delivery.destination;
    if (destination === '') {
      const resolved = await this.resolver.resolve(delivery.project_id);
      if (resolved === null) {
        return this.retryOrDie(delivery, null, 'no_destination_available');
      }
      destination = resolved.url;
    }

    const relaySecret = await this.payments.getRelaySecret(delivery.project_id, event.mode);
    if (relaySecret === null) {
      // No token for this mode: payments was disabled or rotated away. Nothing
      // to deliver to, and retrying will not fix it.
      await this.repo.markDead(delivery.id, 'no_relay_secret');
      await this.repo.recordDeadLetter({
        eventId: event.id,
        projectId: delivery.project_id,
        reason: 'no_relay_secret',
        attempts: delivery.attempt,
      });
      return 'dead';
    }

    const body = JSON.stringify({
      id: event.id,
      providerEventId: event.provider_event_id,
      provider: event.provider,
      type: event.event_type,
      nativeType: event.native_type,
      providerRef: event.provider_ref,
      mode: event.mode,
      occurredAt: event.occurred_at.toISOString(),
      data: event.payload,
    });

    const url = `${destination.replace(/\/$/, '')}/api/payments/webhook`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);

    try {
      const response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-MD-Signature': signPayload(body, relaySecret),
          'X-MD-Event-Id': event.id,
          'X-MD-Mode': event.mode,
        },
        body,
        signal: controller.signal,
      });

      if (response.ok) {
        await this.repo.markDelivered(delivery.id, response.status);
        await this.repo.setEventStatus(event.id, 'delivered');
        return 'delivered';
      }

      // 4xx from the app is still retried: the most common cause is the dev
      // server having just restarted and not yet mounted its routes, which is
      // transient. Only the attempt ceiling ends it.
      return this.retryOrDie(delivery, response.status, `http_${response.status}`);
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      return this.retryOrDie(delivery, null, aborted ? 'timeout' : 'network_error');
    } finally {
      clearTimeout(timer);
    }
  }

  private async retryOrDie(
    delivery: RelayDeliveryRow,
    responseCode: number | null,
    error: string,
  ): Promise<'retry' | 'dead'> {
    if (delivery.attempt >= this.config.payments.relay.maxAttempts) {
      await this.repo.markDead(delivery.id, error);
      await this.repo.recordDeadLetter({
        eventId: delivery.event_id,
        projectId: delivery.project_id,
        reason: error,
        attempts: delivery.attempt,
      });
      await this.repo.setEventStatus(delivery.event_id, 'failed');
      this.log.error(
        { projectId: delivery.project_id, eventId: delivery.event_id, error },
        'app_payments_relay_dead_lettered',
      );
      return 'dead';
    }

    await this.repo.scheduleRetry(delivery.id, {
      nextAttemptAt: new Date(Date.now() + this.backoffMs(delivery.attempt)),
      responseCode,
      error,
    });
    return 'retry';
  }

  /** Exponential with full jitter, so a burst of parked events does not stampede a recovering container. */
  private backoffMs(attempt: number): number {
    const base = this.config.payments.relay.baseDelayMs;
    const ceiling = Math.min(base * 2 ** Math.max(0, attempt - 1), MAX_BACKOFF_MS);
    return Math.floor(ceiling / 2 + Math.random() * (ceiling / 2));
  }
}
