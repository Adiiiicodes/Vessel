// MaintenanceService — PM6: $10/app/month maintenance, required on every
// plan (including Free) to keep an app live. See
// DODO_PAYMENTS_INTEGRATION_PLAN.md §6.1/§13.1 and microdolphin-pricing.md
// "Maintenance Plan".
//
// DESIGN (locked): ONE Dodo subscription per customer with `quantity` =
// number of maintained apps, not one subscription per app — same revenue, a
// fraction of the webhook/reconciliation surface. `maintenance.repository.ts`
// owns the two tables (`maintenance_subscriptions` parent,
// `app_maintenance_subscriptions` child) that implement that split.
//
// This file reuses two already-implemented, read/write-safe public methods
// from `services/billing/billing.repository.ts` (`findDodoProduct`,
// `findPaymentPreferencesByUserId`, `setDodoCustomerId`, `findUserEmailById`)
// rather than duplicating the Dodo-product-catalog and customer-resolution
// logic — the exact same composition `gateway.service.ts` already does. This
// is a read-only dependency: nothing here edits billing.repository.ts.

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '@vessel/shared';
import { BillingRepository } from '../billing/billing.repository.js';
import { dodoGateway, resolveDodoEnvironment } from '../billing/gateway/dodo.client.js';
import { MaintenanceRepository } from './maintenance.repository.js';
import {
  MAINTENANCE_ERROR_CODES,
  MAINTENANCE_GRACE_DAYS_FREE,
  MAINTENANCE_GRACE_DAYS_PAID,
  MAINTENANCE_MONTHLY_PRICE_CENTS,
  type MaintenanceAppStatus,
  type MaintenanceParentStatus,
} from './types/maintenance.types.js';
import type {
  EnableMaintenanceResponse,
  DisableMaintenanceResponse,
  MaintenanceListResponse,
} from './types/maintenance.dto.js';

// `resolveDodoEnvironment` is imported from gateway/dodo.client.js (the same
// resolver that picks the API host) rather than re-declared here. The local
// copy this replaced defaulted to 'live' while the client defaulted to test,
// so an unset DODO_ENVIRONMENT mismatched the catalogue against the host.

export class MaintenanceService {
  private readonly repo: MaintenanceRepository;
  private readonly billingRepo: BillingRepository;

  constructor(
    private readonly db: Pool,
    private readonly log: FastifyBaseLogger,
  ) {
    this.repo = new MaintenanceRepository(db);
    this.billingRepo = new BillingRepository(db);
  }

  // ─── Gateway / customer resolution ─────────────────────────────────────────

  /**
   * India/Razorpay users are routed to Razorpay for every other billing flow
   * (gateway.service.ts `pickGateway`), but maintenance has no Razorpay
   * implementation — there is no Razorpay equivalent of "one subscription,
   * quantity = app count" built. Fail loudly with a named, dedicated error
   * rather than silently leaving the app unmaintained. KNOWN GAP — see the
   * task report; India users cannot enable maintenance until this ships.
   */
  private async assertDodoGateway(userId: string): Promise<void> {
    const prefs = await this.billingRepo.findPaymentPreferencesByUserId(userId);
    const gateway = prefs?.payment_gateway ?? 'dodo';
    if (gateway === 'razorpay') {
      throw new AppError(
        'App maintenance billing is not available for Razorpay (India) accounts yet — Dodo only.',
        { code: MAINTENANCE_ERROR_CODES.RAZORPAY_NOT_SUPPORTED, statusCode: 501 },
      );
    }
  }

  /** Mirrors billing.service.ts's private `ensureDodoCustomerId` — same lookup-or-create-then-persist shape. */
  private async ensureDodoCustomerId(userId: string): Promise<string | undefined> {
    const prefs = await this.billingRepo.findPaymentPreferencesByUserId(userId);
    if (prefs?.dodo_customer_id) return prefs.dodo_customer_id;

    const email = await this.billingRepo.findUserEmailById(userId);
    if (!email) return undefined;

    const customer = await dodoGateway.createCustomer({ email });
    await this.billingRepo.setDodoCustomerId(userId, customer.customer_id);
    return customer.customer_id;
  }

  // ─── Public API ─────────────────────────────────────────────────────────────

  /**
   * Enable maintenance for a project. First app for a user creates the
   * shared Dodo subscription at quantity 1; every subsequent app increments
   * quantity on that same subscription via `PATCH /subscriptions/{id}`.
   * Idempotent: re-enabling an already-active app is a no-op that returns
   * the current state rather than double-charging.
   */
  async enableForApp(userId: string, projectId: string): Promise<EnableMaintenanceResponse> {
    const ownerId = await this.repo.findProjectOwnerId(projectId);
    if (!ownerId || ownerId !== userId) {
      throw new AppError('Project not found', {
        code: MAINTENANCE_ERROR_CODES.PROJECT_NOT_FOUND,
        statusCode: 404,
      });
    }

    const existingActive = await this.repo.findActiveByProjectId(projectId);
    if (existingActive) {
      const parent = existingActive.maintenance_subscription_id
        ? await this.repo.findParentById(existingActive.maintenance_subscription_id)
        : null;
      return {
        project_id: projectId,
        status: 'active',
        monthly_price_cents: existingActive.monthly_price_cents,
        quantity: parent?.quantity ?? 1,
      };
    }

    await this.assertDodoGateway(userId);

    // §6.2 discipline: a missing catalog row must fail loudly, never
    // silently continue and leave the frontend with a row that can't ever
    // activate (the exact failure mode DODO_PRODUCT_NOT_CONFIGURED exists
    // to prevent — see billing.repository.ts's findDodoProduct).
    const product = await this.billingRepo.findDodoProduct({
      environment: resolveDodoEnvironment(),
      kind: 'maintenance',
    });

    let parent = await this.repo.findLiveParentByUserId(userId);
    if (!parent) parent = await this.repo.createParent(userId);

    const dodoConfigured = dodoGateway.isConfigured();
    let paymentLink: string | undefined;
    let childStatus: MaintenanceAppStatus = 'pending';
    let quantity = parent.quantity;

    if (!dodoConfigured) {
      this.log.warn(
        { user_id: userId, project_id: projectId },
        'maintenance_dodo_not_configured — row left pending',
      );
    } else if (!parent.dodo_subscription_id) {
      // First app for this user: create the shared subscription at quantity 1.
      const dodoCustomerId = await this.ensureDodoCustomerId(userId);
      if (!dodoCustomerId) {
        throw new AppError('Cannot enable maintenance without a billing email on file', {
          code: MAINTENANCE_ERROR_CODES.CUSTOMER_EMAIL_MISSING,
          statusCode: 400,
        });
      }

      const prefs = await this.billingRepo.findPaymentPreferencesByUserId(userId);
      const countryCode = prefs?.country_code ?? 'US';

      const sub = await dodoGateway.createDirectSubscription({
        userId,
        productId: product.dodo_product_id,
        quantity: 1,
        customerId: dodoCustomerId,
        countryCode,
        kind: 'maintenance',
      });

      paymentLink = sub.payment_link;
      const newParentStatus: MaintenanceParentStatus = paymentLink ? 'pending' : 'active';
      parent = await this.repo.attachDodoSubscription(parent.id, {
        dodoSubscriptionId: sub.subscription_id,
        status: newParentStatus,
        quantity: 1,
      });
      quantity = 1;
      childStatus = paymentLink ? 'pending' : 'active';
    } else {
      // Nth app: increment quantity on the existing subscription.
      quantity = (await this.repo.countActiveByParentId(parent.id)) + 1;
      await dodoGateway.updateSubscriptionQuantity({
        subscriptionId: parent.dodo_subscription_id,
        productId: product.dodo_product_id,
        quantity,
      });
      await this.repo.updateParentQuantity(parent.id, quantity);
      childStatus = 'active';
    }

    const child = await this.repo.insertChild({
      projectId,
      userId,
      maintenanceSubscriptionId: parent.id,
      status: childStatus,
    });

    this.log.info(
      { user_id: userId, project_id: projectId, quantity, status: child.status },
      'maintenance_enabled',
    );

    return {
      project_id: projectId,
      status: child.status,
      monthly_price_cents: child.monthly_price_cents,
      quantity,
      ...(paymentLink ? { payment_link: paymentLink } : {}),
    };
  }

  /**
   * Disable maintenance for a project. Decrements quantity on the shared
   * subscription; if it reaches 0, cancels the Dodo subscription at period
   * end. Period-end (not immediate) is the deliberate choice here — the user
   * has already paid for the current cycle, so their remaining apps stay
   * maintained until it runs out. `cancelSubscription` supports immediate
   * cancellation too, but that path forfeits the paid remainder.
   */
  async disableForApp(userId: string, projectId: string): Promise<DisableMaintenanceResponse> {
    const child = await this.repo.findActiveByProjectId(projectId);
    if (!child || child.user_id !== userId) {
      throw new AppError('This app does not have active maintenance', {
        code: MAINTENANCE_ERROR_CODES.NOT_MAINTAINED,
        statusCode: 404,
      });
    }

    const planCode = await this.repo.findActivePlanCode(userId);
    const graceDays = planCode === 'free' ? MAINTENANCE_GRACE_DAYS_FREE : MAINTENANCE_GRACE_DAYS_PAID;
    const expiresAt = new Date(Date.now() + graceDays * 24 * 60 * 60 * 1000);

    const cancelledChild = await this.repo.markChildCancelled(child.id, expiresAt);

    let quantity = 0;
    if (child.maintenance_subscription_id) {
      const parent = await this.repo.findParentById(child.maintenance_subscription_id);
      if (parent) {
        quantity = await this.repo.countActiveByParentId(parent.id);

        if (dodoGateway.isConfigured() && parent.dodo_subscription_id) {
          if (quantity > 0) {
            // Re-pricing a quantity change goes through change-plan, which
            // requires the product id (see dodo.client.ts
            // updateSubscriptionQuantity) — so the catalogue row is needed on
            // the disable path too, not just on enable.
            const product = await this.billingRepo.findDodoProduct({
              environment: resolveDodoEnvironment(),
              kind: 'maintenance',
            });
            await dodoGateway.updateSubscriptionQuantity({
              subscriptionId: parent.dodo_subscription_id,
              productId: product.dodo_product_id,
              quantity,
            });
            await this.repo.updateParentQuantity(parent.id, quantity);
          } else {
            await dodoGateway.cancelSubscription({
              subscriptionId: parent.dodo_subscription_id,
              atPeriodEnd: true,
            });
            await this.repo.updateParentStatus(parent.id, 'cancelled', { cancelAtPeriodEnd: true });
          }
        } else {
          // Gateway not configured (dev/test) — keep local bookkeeping in
          // sync even though no real Dodo call was made.
          if (quantity > 0) {
            await this.repo.updateParentQuantity(parent.id, quantity);
          } else {
            await this.repo.updateParentStatus(parent.id, 'cancelled', { cancelAtPeriodEnd: true });
          }
        }
      }
    }

    this.log.info(
      { user_id: userId, project_id: projectId, remaining_quantity: quantity },
      'maintenance_disabled',
    );

    return {
      project_id: projectId,
      status: 'cancelled',
      quantity,
      expires_at: cancelledChild.expires_at ? cancelledChild.expires_at.toISOString() : null,
    };
  }

  /** Every project the user has ever put on maintenance, current status first, plus the running total. */
  async listForUser(userId: string): Promise<MaintenanceListResponse> {
    const rows = await this.repo.listByUserId(userId);
    const activeCount = rows.filter((r) => r.status === 'active').length;

    return {
      apps: rows.map((r) => ({
        project_id: r.project_id,
        project_title: r.project_title,
        status: r.status,
        monthly_price_cents: r.monthly_price_cents,
        activated_at: r.activated_at.toISOString(),
        cancelled_at: r.cancelled_at ? r.cancelled_at.toISOString() : null,
        expires_at: r.expires_at ? r.expires_at.toISOString() : null,
      })),
      active_count: activeCount,
      total_monthly_cents: activeCount * MAINTENANCE_MONTHLY_PRICE_CENTS,
    };
  }

  /** The guard other services call before serving/keeping a project live. */
  async isAppMaintained(projectId: string): Promise<boolean> {
    const row = await this.repo.findActiveByProjectId(projectId);
    return row !== null;
  }

  // ─── Webhook sync ───────────────────────────────────────────────────────────
  // Reached via the shared `/webhooks/dodo` endpoint: `dodo.adapter.ts` routes
  // `metadata.kind === 'maintenance'` to the maintenance_* action strings, and
  // `BillingService.dispatchBillingEvent` calls this. Sharing that dispatcher
  // is deliberate — it reuses the `payment_webhook_events` dedup so a Dodo
  // redelivery can't double-apply maintenance state either.
  //
  // `action` is the ALREADY-NORMALIZED internal action string this method
  // expects `normalizeEventType` to produce once maintenance branches are
  // added there: 'maintenance_subscription_activated',
  // 'maintenance_subscription_renewed', 'maintenance_subscription_cancelled',
  // 'maintenance_payment_failed', 'maintenance_subscription_updated'.
  async syncFromDodoWebhook(action: string, payload: Record<string, unknown>): Promise<void> {
    const dodoSubscriptionId =
      typeof payload.subscription_id === 'string' ? payload.subscription_id : null;
    if (!dodoSubscriptionId) {
      this.log.warn({ action }, 'maintenance_webhook_missing_subscription_id');
      return;
    }

    const parent = await this.repo.findParentByDodoSubscriptionId(dodoSubscriptionId);
    if (!parent) {
      this.log.warn(
        { action, dodo_subscription_id: dodoSubscriptionId },
        'maintenance_webhook_unknown_subscription',
      );
      return;
    }

    switch (action) {
      case 'maintenance_subscription_activated': {
        await this.repo.updateParentStatus(parent.id, 'active');
        await this.repo.activatePendingChildrenOfParent(parent.id);
        break;
      }
      case 'maintenance_subscription_renewed': {
        const start =
          typeof payload.previous_billing_date === 'string' ? new Date(payload.previous_billing_date) : null;
        const end =
          typeof payload.next_billing_date === 'string' ? new Date(payload.next_billing_date) : null;
        if (start && end && !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
          await this.repo.updateParentPeriod(parent.id, start, end);
        }
        break;
      }
      case 'maintenance_subscription_cancelled': {
        const planCode = await this.repo.findActivePlanCode(parent.user_id);
        const graceDays = planCode === 'free' ? MAINTENANCE_GRACE_DAYS_FREE : MAINTENANCE_GRACE_DAYS_PAID;
        await this.repo.cancelAllActiveChildrenOfParent(parent.id, graceDays);
        await this.repo.updateParentStatus(parent.id, 'cancelled');
        break;
      }
      case 'maintenance_payment_failed': {
        await this.repo.updateParentStatus(parent.id, 'past_due');
        break;
      }
      case 'maintenance_subscription_updated': {
        // Diagnostic only (plan T39: "Dodo quantity = 2 ... rows agree") —
        // Dodo's reported quantity should already match
        // COUNT(active children); nothing to reconcile from our side.
        break;
      }
      default:
        this.log.warn({ action }, 'maintenance_webhook_unhandled_action');
    }
  }
}
