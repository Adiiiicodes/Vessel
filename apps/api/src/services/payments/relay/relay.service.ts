// The webhook relay: ingest half.
//
// A provider posts once to a single MicroDolphin endpoint. We verify the
// signature against the raw bytes, deduplicate, work out which project the event
// belongs to, and enqueue a delivery. The delivery worker does the rest.
//
// WHY A RELAY AT ALL. A generated app's preview lives behind a token-gated
// wildcard subdomain, so an external POST from Stripe gets a 401 -- competitors
// with browser-hosted sandboxes cannot receive webhooks in preview at all. Since
// our sandboxes are server-hosted we can do better, but only by delivering
// INTERNALLY to the container's published port rather than opening a public
// unauthenticated lane for every generated web app.
//
// The relay verifies the provider's signature once and then RE-SIGNS its
// delivery with the project's own relay secret. The provider's webhook secret
// never leaves core-services, and the generated app gets one verification code
// path that is identical for every provider.

import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../../config/index.js';
import type { PaymentsService } from '../payments.service.js';
import type { PaymentsRepository } from '../payments.repository.js';
import type { PaymentEvent, PaymentMode, ProviderId } from '../provider/types.js';
import type { DestinationKind, ProjectPaymentConfigRow } from '../types/payments.types.js';

/**
 * Where a project's app is reachable right now.
 *
 * Implemented against container state and deployment records in the routes
 * barrel. Kept as an interface so the relay is testable without Docker, and so
 * this domain does not import the sandbox domain directly.
 */
export interface DestinationResolver {
  resolve(projectId: string): Promise<{ kind: DestinationKind; url: string } | null>;
}

export interface IngestResult {
  status: 'accepted' | 'duplicate' | 'unroutable' | 'ignored';
  eventId?: string;
  projectId?: string;
}

export class RelayService {
  private readonly repo: PaymentsRepository;

  constructor(
    private readonly payments: PaymentsService,
    private readonly resolver: DestinationResolver,
    private readonly config: AppConfig,
    private readonly log: FastifyBaseLogger,
  ) {
    this.repo = payments.repository;
  }

  /**
   * Verify, store and enqueue one inbound provider webhook.
   *
   * Returns a status rather than throwing for the ordinary outcomes: a webhook
   * endpoint that throws turns a provider's retry ladder into a day-long storm,
   * and a duplicate or unroutable event is not an error worth retrying.
   */
  async ingest(params: {
    provider: ProviderId;
    rawBody: Buffer;
    headers: Record<string, string>;
  }): Promise<IngestResult> {
    const adapter = this.payments.providers.get(params.provider);
    const secret =
      params.provider === 'stripe'
        ? this.config.payments.stripe.webhookSecret
        : this.config.payments.razorpay.webhookSecret;

    if (!adapter.verifyWebhookSignature(params.rawBody, params.headers, secret)) {
      // Deliberately not stored. An unverified body is attacker-controlled and
      // persisting it would let anyone fill our tables.
      this.log.warn({ provider: params.provider }, 'app_payments_webhook_signature_invalid');
      throw new WebhookSignatureError(params.provider);
    }

    const event = adapter.parseWebhookEvent(params.rawBody, params.headers);

    // Resolve the merchant, then the project. An event we cannot route is still
    // stored: it is evidence of a misconfiguration and can be replayed once the
    // account is linked.
    const account =
      event.connectedAccountRef === undefined
        ? null
        : await this.repo.findAccountByProviderRef(params.provider, event.connectedAccountRef);

    const config = await this.routeToProject(event, account?.id ?? null);

    const stored = await this.repo.insertEvent({
      provider: params.provider,
      providerEventId: event.providerEventId,
      connectedAccountRef: event.connectedAccountRef ?? null,
      projectId: config?.project_id ?? null,
      mode: account?.mode ?? 'test',
      eventType: event.type,
      nativeType: event.nativeType ?? null,
      providerRef: event.providerRef ?? null,
      payload: event.raw,
      occurredAt: event.occurredAt,
      status: config === null ? 'unroutable' : 'routed',
    });

    if (stored.duplicate) {
      // The unique constraint did its job. A provider retry is normal, not a
      // problem, and stopping here is what makes redelivery safe.
      this.log.info(
        { provider: params.provider, providerEventId: event.providerEventId },
        'app_payments_webhook_duplicate',
      );
      return { status: 'duplicate' };
    }

    const row = stored.event;
    if (row === null) return { status: 'duplicate' };

    if (config === null) {
      this.log.warn(
        {
          provider: params.provider,
          connectedAccountRef: event.connectedAccountRef,
          eventId: row.id,
        },
        'app_payments_webhook_unroutable',
      );
      return { status: 'unroutable', eventId: row.id };
    }

    // An account.updated event is ours to act on, not the app's: it changes
    // whether the merchant can charge at all.
    if (event.type === 'account.updated') {
      await this.syncAccountFromEvent(account, event);
      await this.repo.setEventStatus(row.id, 'delivered');
      return { status: 'ignored', eventId: row.id, projectId: config.project_id };
    }

    // Everything else is forwarded, INCLUDING provider.unmapped. The app stores
    // it and takes no action; dropping it here would lose the audit trail.
    const destination = await this.resolver.resolve(config.project_id);
    if (destination === null) {
      // Nowhere to send it yet. Park it: a dead container must not lose events,
      // and the queue drains when the preview comes back.
      await this.repo.enqueueDelivery({
        eventId: row.id,
        projectId: config.project_id,
        destinationKind: 'preview',
        destination: '',
      });
      this.log.info(
        { projectId: config.project_id, eventId: row.id },
        'app_payments_webhook_parked_no_destination',
      );
      return { status: 'accepted', eventId: row.id, projectId: config.project_id };
    }

    await this.repo.enqueueDelivery({
      eventId: row.id,
      projectId: config.project_id,
      destinationKind: destination.kind,
      destination: destination.url,
    });

    return { status: 'accepted', eventId: row.id, projectId: config.project_id };
  }

  /** Replay a stored event, for the operator control in the Payments tab. */
  async replay(params: {
    eventId: string;
    projectId: string;
    userId: string;
    ip: string | null;
  }): Promise<void> {
    const event = await this.repo.findEventById(params.eventId);
    if (event === null || event.project_id !== params.projectId) return;

    const destination = await this.resolver.resolve(params.projectId);
    await this.repo.enqueueDelivery({
      eventId: event.id,
      projectId: params.projectId,
      destinationKind: destination?.kind ?? 'preview',
      destination: destination?.url ?? '',
    });
    await this.repo.recordAudit({
      actorUserId: params.userId,
      projectId: params.projectId,
      action: 'event_replayed',
      before: null,
      after: { eventId: event.id, eventType: event.event_type },
      ip: params.ip,
    });
  }

  /**
   * Decide which project an event belongs to.
   *
   * The project id the broker stamped in metadata wins, because it is exact.
   * The account is only a fallback, and only when it backs exactly one project —
   * with several, an event carrying no project id is genuinely ambiguous and
   * guessing would deliver one merchant's payment into another project's
   * database. Unroutable is the safe answer, and it is replayable once fixed.
   */
  private async routeToProject(
    event: PaymentEvent,
    accountId: string | null,
  ): Promise<ProjectPaymentConfigRow | null> {
    if (event.projectRef !== undefined) {
      const byMetadata = await this.repo.findConfigByProject(event.projectRef);
      if (byMetadata !== null) {
        // Guard against a forged or stale metadata value pointing at someone
        // else's project: it must still charge through the account the event
        // actually came from.
        if (accountId === null || byMetadata.connect_account_id === accountId) return byMetadata;
        this.log.warn(
          { projectId: event.projectRef, accountId },
          'app_payments_webhook_project_account_mismatch',
        );
        return null;
      }
    }

    if (accountId === null) return null;
    const configs = await this.repo.findConfigsByAccountId(accountId);
    if (configs.length === 1) return configs[0] ?? null;
    if (configs.length > 1) {
      this.log.warn(
        { accountId, projectCount: configs.length, eventType: event.type },
        'app_payments_webhook_ambiguous_account',
      );
    }
    return null;
  }

  private async syncAccountFromEvent(
    account: { id: string; user_id: string } | null,
    event: PaymentEvent,
  ): Promise<void> {
    if (account === null) return;
    try {
      await this.payments.syncAccount(account.user_id, account.id);
    } catch (err) {
      // Never let a status refresh fail the webhook. The provider would retry a
      // 500 for a day over something a scheduled sync will fix anyway.
      this.log.error(
        { err, accountId: account.id, eventType: event.type },
        'app_payments_account_sync_failed',
      );
    }
  }
}

export class WebhookSignatureError extends Error {
  readonly provider: ProviderId;
  constructor(provider: ProviderId) {
    super(`Invalid ${provider} webhook signature`);
    this.name = 'WebhookSignatureError';
    this.provider = provider;
  }
}

/** Mode a delivery should be labelled with, for logs and the UI. */
export function modeLabel(mode: PaymentMode): string {
  return mode === 'live' ? 'LIVE' : 'TEST';
}
