// turn-budget.ts — a turn may not spend more than its caller can pay for.
//
// THE GAP THIS CLOSES. The turn route refuses an EMPTY wallet and then hands
// every turn the same configured cap (`VESSEL_AGENT_MAX_SPEND_USD`, $2.50). A
// wallet holding one credit — about three cents of provider spend — could
// therefore run a $2.50 turn; the charge lands afterwards with `allowPartial`
// and takes the one credit. The rest is the platform's. An earlier
// version bounded its turns with `decideTurnBudget` / `walletCeilingUsd`; this
// is the part of that a single thread turn needs (no phases, no finishing reserve).

/**
 * Share of the balance a turn may spend.
 *
 * Not all of a run's cost is under the driver's spend cap: the image pre-pass
 * is metered against the same run and is spent before the driver starts.
 * Spending the balance to the last cent would leave that part uncovered.
 */
export const WALLET_CEILING_HEADROOM = 0.95;

/**
 * The smallest cap a turn is ever given: one cent, the unit billing counts in
 * (`usdToCents`). Never 0 — the spend watchdog compares `spent >= cap`, so a
 * zero cap kills a turn on its first tick, before it has cost anything.
 */
export const MIN_TURN_SPEND_USD = 0.01;

/**
 * A credit balance as PROVIDER dollars — the inverse of `computeCreditsFromCost`
 * (`billing/utils/cost-pricing.util.ts`), which charges
 * `ceil((cost + margin) / costCentsPerCredit)` credits for `cost` cents:
 *
 *     cents = credits x costCentsPerCredit / (1 + marginBps / 10000)
 *
 * Under-states rather than over-states (the forward direction ceils), which is
 * the right way round for a ceiling. 0 for an empty or unreadable balance.
 */
export function walletCeilingUsd(
  credits: number,
  pricing: { marginBps: number; costCentsPerCredit: number },
): number {
  if (!Number.isFinite(credits) || credits <= 0) return 0;
  const cents = (credits * pricing.costCentsPerCredit) / (1 + pricing.marginBps / 10000);
  return (cents * WALLET_CEILING_HEADROOM) / 100;
}

/**
 * The spend cap to hand the driver: the lower of the configured cap and the
 * wallet's ceiling.
 *
 * `walletCeiling` null/undefined means NO wallet ceiling — the balance is not
 * known, or is not what limits this caller (pay-as-you-go, flat pricing) — and
 * the configured cap stands. `walletBound` says which limit won, so a turn that
 * trips the cap can be told "top up" rather than "ask for less".
 */
export function boundTurnSpend(
  configuredUsd: number,
  walletCeiling: number | null | undefined,
): { maxSpendUsd: number; walletBound: boolean } {
  if (walletCeiling === null || walletCeiling === undefined || !Number.isFinite(walletCeiling)) {
    return { maxSpendUsd: configuredUsd, walletBound: false };
  }
  const ceiling = Math.max(MIN_TURN_SPEND_USD, walletCeiling);
  // A configured cap of 0 or less is not a cap to take the minimum with.
  return configuredUsd > 0 && configuredUsd <= ceiling
    ? { maxSpendUsd: configuredUsd, walletBound: false }
    : { maxSpendUsd: ceiling, walletBound: true };
}
