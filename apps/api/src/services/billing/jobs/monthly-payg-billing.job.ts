// B2: month-end PAYG billing job.
//
// For every postpaid subscription whose `current_period_end` has elapsed,
// snapshot the period's PAYG usage into a `monthly_overflow_charges` row and
// kick off a charge against the saved payment method or mandate. Without
// this job, postpaid customers receive compute for free indefinitely —
// `monthly_overflow_charges` rows otherwise only get inserted when something
// explicitly calls `BillingService.createMonthEndOverflowCharge`, which
// nothing did.
//
// DODO_PAYMENTS_INTEGRATION_PLAN.md D1 (2026-07-27): Stripe is removed
// (no live customers). Dodo's month-end PAYG charge (against
// `dodo_payg_subscription_id`, §7.9) is not wired into this job yet — see
// `BillingService.enablePaygMandate`'s doc comment — so a Dodo postpaid
// subscription currently falls into the `unknown_provider_skipping` branch
// below, same as before Dodo existed. That gap is pre-existing and tracked
// separately; this change only removes the dead Stripe branch.

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { BillingService } from '../billing.service.js';
import { BillingRepository } from '../billing.repository.js';

export interface MonthlyPaygJobReport {
  candidates: number;
  charged: number;
  skipped: number;
  failed: number;
}

export async function runMonthlyPaygBilling(
  db: Pool,
  log: FastifyBaseLogger,
  now: Date = new Date(),
): Promise<MonthlyPaygJobReport> {
  const billingSvc = new BillingService(db, log);
  const repo = new BillingRepository(db);

  const subs = await repo.findActivePostpaidSubscriptionsDuePeriodEnd(now);
  log.info({ candidates: subs.length, now: now.toISOString() }, 'monthly_payg_job_starting');

  // Stripe is removed (D1) and Dodo's month-end PAYG charge isn't wired into
  // this job yet (see the header comment above), so nothing currently
  // increments `charged` — kept as a field on the report shape rather than
  // removed, since a future Dodo-charging pass will need it back.
  const charged = 0;
  let skipped = 0;
  let failed = 0;

  for (const sub of subs) {
    try {
      const charge = await billingSvc.createMonthEndOverflowCharge(sub.user_id);
      if (!charge) {
        // No PAYG usage in the closed period — nothing to charge.
        skipped++;
        continue;
      }

      if (sub.provider === 'razorpay') {
        // PAYG not supported for Razorpay/India users yet — skip
        log.warn({ subscriptionId: sub.id }, 'Skipping PAYG billing for Razorpay subscription (not yet supported)');
        continue;
      } else {
        log.warn({ sub_id: sub.id, provider: sub.provider }, 'unknown_provider_skipping');
        skipped++;
      }
    } catch (err) {
      log.error({ err, sub_id: sub.id }, 'monthly_payg_charge_failed');
      failed++;
    }
  }

  log.info({ candidates: subs.length, charged, skipped, failed }, 'monthly_payg_job_complete');
  return { candidates: subs.length, charged, skipped, failed };
}
