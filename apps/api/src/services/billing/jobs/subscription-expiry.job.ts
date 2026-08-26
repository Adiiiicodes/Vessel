import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

export interface ExpiryJobReport {
  expiredCount: number;
  /** Credit rollover (plan §14.5) — wallets whose one-month carry window elapsed and were zeroed. */
  rolloverExpiredCount: number;
  errors: string[];
}

export async function runSubscriptionExpiry(
  db: Pool,
  log: FastifyBaseLogger,
  now: Date = new Date(),
): Promise<ExpiryJobReport> {
  const report: ExpiryJobReport = { expiredCount: 0, rolloverExpiredCount: 0, errors: [] };

  const client = await db.connect();
  try {
    await client.query('BEGIN');

    // Single atomic CTE: expire subscriptions AND zero wallets in one query.
    // Avoids per-row try/catch inside a transaction (PG aborts on any query error).
    const result = await client.query<{ expired_count: string }>(
      `WITH expired AS (
         UPDATE subscriptions
         SET    status = 'expired', updated_at = NOW()
         WHERE  status IN ('active', 'past_due')
           AND  current_period_end + INTERVAL '7 days' < $1
         RETURNING id, user_id
       ),
       zeroed_wallets AS (
         UPDATE wallets
         SET    monthly_credits_remaining = 0, updated_at = NOW()
         WHERE  user_id IN (SELECT user_id FROM expired)
       )
       SELECT COUNT(*)::text AS expired_count FROM expired`,
      [now],
    );

    report.expiredCount = parseInt(result.rows[0]?.expired_count ?? '0', 10);

    // Credit rollover (plan §14.5): sweep any rollover_credits_remaining whose
    // one-month carry window (rollover_expires_at, migration 045) has elapsed
    // — independent of subscription status, so this also catches a Business
    // wallet whose subscription is still active. Same transaction as the
    // subscription sweep above: if this fails, everything rolls back together
    // rather than leaving the subscription expiry committed against a wallet
    // mutation that never landed.
    //
    // `to_expire` snapshots the pre-update balance (a plain UPDATE...RETURNING
    // would only return the POST-update value, i.e. 0) so the ledger entry
    // records the actual amount that expired, keeping
    // SUM(direction-signed amount_credits) reconciled with the wallet balance
    // (the same I5 invariant `WalletService.resetMonthlyCredits` documents).
    const rolloverResult = await client.query<{ expired_rollover_count: string }>(
      `WITH to_expire AS (
         SELECT id, user_id, rollover_credits_remaining AS expired_amount
         FROM wallets
         WHERE rollover_expires_at IS NOT NULL
           AND rollover_expires_at <= $1
           AND rollover_credits_remaining > 0
         FOR UPDATE
       ),
       zeroed_rollover AS (
         UPDATE wallets w
         SET    rollover_credits_remaining = 0,
                rollover_expires_at        = NULL,
                updated_at                 = NOW()
         FROM   to_expire t
         WHERE  w.id = t.id
       ),
       ledger_inserts AS (
         INSERT INTO ledger_transactions (
           user_id, wallet_id, subscription_id,
           amount_credits, direction, transaction_type, credit_source,
           payg_multiplier_applied
         )
         SELECT t.user_id, t.id, NULL,
                t.expired_amount, 'debit', 'monthly_expiry_reset', 'monthly',
                1.0
         FROM   to_expire t
         RETURNING id
       )
       SELECT COUNT(*)::text AS expired_rollover_count FROM to_expire`,
      [now],
    );

    report.rolloverExpiredCount = parseInt(rolloverResult.rows[0]?.expired_rollover_count ?? '0', 10);

    await client.query('COMMIT');

    if (report.expiredCount > 0) {
      log.info({ expiredCount: report.expiredCount }, 'Subscriptions auto-expired after grace period');
    }
    if (report.rolloverExpiredCount > 0) {
      log.info(
        { rolloverExpiredCount: report.rolloverExpiredCount },
        'Rollover credits expired after one-month carry window',
      );
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    const msg = err instanceof Error ? err.message : String(err);
    report.errors.push(msg);
    log.error({ err }, 'Subscription expiry cron failed');
  } finally {
    client.release();
  }

  return report;
}
