// Abandoned-checkout sweep — unwedge users whose hosted checkout never settled.
//
// Two ways a `pending` subscription row goes stale:
//   1. The customer opened the gateway's hosted page and walked away.
//   2. They paid, but the confirming webhook never arrived (wrong endpoint,
//      wrong signing key, gateway retries exhausted).
//
// Both look identical from our side, and both are worse than they sound: the
// partial unique index `idx_subscriptions_user_id_active_unique` permits one
// non-terminal subscription per user, so a stuck `pending` row makes every
// later checkout fail with SUBSCRIPTION_EXISTS. The user cannot buy anything
// again until a human clears the row. There is one such row on production,
// pending since 2026-08-06.
//
// Order matters here: RECONCILE FIRST, revert second. Reverting a row whose
// payment actually succeeded would take a paying customer's plan away, so this
// job never cancels anything it has not first asked the gateway about.

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { BillingService } from '../billing.service.js';
import { BillingRepository } from '../billing.repository.js';

export interface AbandonedCheckoutReport {
  /** Stale `pending` rows examined this pass. */
  examined: number;
  /** Rows that turned out to be PAID and were activated from the gateway's record. */
  reconciled: number;
  /** Rows confirmed unpaid and put back on the free plan. */
  reverted: number;
  errors: string[];
}

function fallbackPeriod(now: Date): { start: Date; end: Date } {
  const end = new Date(now);
  end.setMonth(end.getMonth() + 1);
  return { start: now, end };
}

/**
 * `staleAfterMs` defaults to 30 minutes: comfortably longer than any hosted
 * checkout takes (including 3-D Secure and bank redirects), short enough that a
 * user who abandons and comes back a while later finds a working billing page
 * rather than an error.
 */
export async function runAbandonedCheckoutSweep(
  db: Pool,
  log: FastifyBaseLogger,
  staleAfterMs: number = 30 * 60 * 1000,
  now: Date = new Date(),
): Promise<AbandonedCheckoutReport> {
  const report: AbandonedCheckoutReport = {
    examined: 0,
    reconciled: 0,
    reverted: 0,
    errors: [],
  };

  const repo = new BillingRepository(db);
  const billingSvc = new BillingService(db, log);

  const cutoff = new Date(now.getTime() - staleAfterMs);
  const stale = await repo.findStalePendingSubscriptions(cutoff);
  report.examined = stale.length;
  if (stale.length === 0) return report;

  const freePlan = await repo.findPlanByCode('free');
  if (!freePlan) {
    // Without the free plan there is nowhere safe to put an abandoned row, and
    // guessing is worse than leaving it — reconciliation still runs below.
    log.error('abandoned_checkout_sweep: free plan missing, revert step disabled');
  }

  for (const sub of stale) {
    try {
      // 1. Ask the gateway whether this actually got paid. A `true` here means
      //    the row is now active and must not be touched further.
      const result = await billingSvc.reconcilePendingSubscription(sub.user_id);
      if (result.reconciled) {
        report.reconciled += 1;
        log.info(
          { sub_id: sub.id, user_id: sub.user_id },
          'abandoned_checkout_reconciled_as_paid',
        );
        continue;
      }

      // 2. Genuinely unpaid. `payment_status` is null for a checkout that was
      //    never completed; anything else means the gateway has an opinion we
      //    do not fully understand yet, so leave the row alone and let a human
      //    look. Being conservative costs one wedged user; being wrong here
      //    costs a paying customer their plan.
      if (result.payment_status !== null) {
        log.warn(
          { sub_id: sub.id, payment_status: result.payment_status },
          'abandoned_checkout_unclear_payment_status_skipping',
        );
        continue;
      }

      if (!freePlan) continue;

      const { start, end } = fallbackPeriod(now);
      await repo.revertSubscriptionToFreePlan(sub.id, freePlan.id, start, end);
      report.reverted += 1;
      log.info(
        { sub_id: sub.id, user_id: sub.user_id, age_minutes: Math.round((now.getTime() - new Date(sub.created_at).getTime()) / 60000) },
        'abandoned_checkout_reverted_to_free',
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      report.errors.push(`${sub.id}: ${message}`);
      log.error({ err, sub_id: sub.id }, 'abandoned_checkout_sweep_row_failed');
    }
  }

  return report;
}
