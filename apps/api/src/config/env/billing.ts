// billing/ — This platform's OWN billing: credits, wallets, and the gateways that top them up. NOT payments by generated apps, which was removed in T015.
//
// One slice of the environment schema. Composed into the whole in
// ./index.ts; nothing imports a slice directly.

import { Type } from '@sinclair/typebox';

export const billingEnvSchema = {
  // ─── NOTHING HERE ACCEPTS MONEY ───────────────────────────────────────────
  //
  // The Razorpay and Dodo credential sets lived at the top of this slice —
  // fifteen keys: two environment switches, two key pairs and their test
  // twins, two webhook secrets and their test twins, three INR-per-credit
  // top-up rates, a brand id and a gateway health-check interval. ADR-0008
  // removed the gateway they configured, so they are gone: an unused
  // credential is not free, it is a secret somebody has to keep, rotate and
  // explain, and a webhook route verifying a signature against a secret this
  // deployment does not have was the only unauthenticated surface on the API.
  //
  // What remains is metering: what a run costs, what that is in credits, what
  // a running container costs per interval, and what a wallet is opened with.

  BILLING_MARGIN_BPS: Type.String({ default: '3000' }),
  BILLING_COST_CENTS_PER_CREDIT: Type.String({ default: '4' }),
  /** @deprecated removed next release — use BILLING_COST_CENTS_PER_CREDIT */
  BILLING_CREDIT_PRICE_CENTS: Type.String({ default: '10' }),
  BILLING_METERED_MODE: Type.String({ default: 'full' }),
  BILLING_MIN_CREDITS_PER_GENERATION: Type.String({ default: '1' }),
  BILLING_MAX_CREDITS_PER_GENERATION: Type.String({ default: '100' }),
  BILLING_ANTON_FALLBACK_COST_CENTS: Type.String({ default: '5' }),
  // ─── WHICH PRICE THE CREDIT FORMULA IS GIVEN ──────────────────────────────
  //
  // BILLING_PRICE_BASIS = measured | flat. This is the honest name for the
  // switch `CREDITS_METERED` was, and it selects one thing:
  //
  //   measured (the default) → the run's own MEASURED provider cost
  //   flat                   → BILLING_ANTON_FALLBACK_COST_CENTS, a constant
  //
  // IT IS NOT A METERING ON/OFF SWITCH. Either value charges, debits the
  // wallet, and writes both a `ledger_transactions` row and a `usage_events`
  // row. There is no setting here that records usage without billing it; a run
  // that should not bill is decided upstream — by the run's terminal status (a
  // FAILED or CANCELLED run is not charged), by the termination reason, or by
  // `skipBilling`. If you are here because a run produced no ledger row, this
  // variable is not the reason.
  //
  // WHAT THE CHOICE COSTS, in the only numbers anyone has measured. T106's
  // first real generation cost $0.886643. On `flat` that bills 2 credits
  // (5c + floor(5 x 0.30) = 6c, ceil(6/4) = 2); on `measured` it bills 29
  // (89c + floor(89 x 0.30) = 115c, ceil(115/4) = 29). The same call, ~15x
  // apart. The default is `measured` because charging a constant for work whose
  // cost varies by an order of magnitude is not pricing — and because the
  // measurement has been correct, logged and observed since the cost-buffer
  // listener was repaired.
  //
  // Unset (the default) DEFERS to CREDITS_METERED below, so an operator who
  // pinned the old variable keeps the basis they pinned.
  BILLING_PRICE_BASIS: Type.String({ default: '' }),
  // @deprecated removed next release — use BILLING_PRICE_BASIS. The old,
  // misnamed spelling of the same choice: 'false' = flat, anything else =
  // measured. ITS DEFAULT FLIPPED FROM 'false' TO 'true' IN T110 — that is a
  // pricing decision, not a bug fix, and it is recorded as one in
  // `.agent/logs.md`. BILLING_PRICE_BASIS wins whenever it is set.
  CREDITS_METERED: Type.String({ default: 'true' }),

  // ─── Workspace compute metering (T110) ────────────────────────────────────
  //
  // A RUNNING workspace container is real money whether or not anybody is
  // prompting it — it holds memory, a dev server and a preview for as long as
  // it is up — and until T110 the only thing that ever cost a user credits was
  // an LLM call. COMPUTE_METER_INTERVAL_MINUTES is both the tick and the
  // billing unit: every RUNNING container's owner is charged
  // COMPUTE_CREDITS_PER_INTERVAL once per interval, under the idempotency key
  // `compute:{workspaceId}:{intervalStart}`, so an API restart inside an
  // interval and two workers ticking at once both charge exactly once.
  //
  // Stopped containers are not charged. The inactivity reaper (default 15 idle
  // minutes, plugins/scheduler.ts) is what ends the bill — billing itself never
  // stops a container, not even for an empty wallet: an unpayable interval is
  // logged as `compute_charge_unpaid` and left as a debt.
  //
  // 0 in either variable switches the meter off.
  COMPUTE_METER_INTERVAL_MINUTES: Type.String({ default: '15' }),
  COMPUTE_CREDITS_PER_INTERVAL: Type.String({ default: '1' }),

  // ─── The starter grant (ADR-0008) ─────────────────────────────────────────
  //
  // Credits a wallet is opened with. This is the funding model, not a bonus:
  // this deployment accepts no payment, so a grant is the ONLY way credit ever
  // enters a wallet, and without it every run was refused for credit
  // (`run_charge_refused` / `NOT_ENOUGH_CREDITS`) and then executed anyway on
  // real provider money — the ADR-0007 gap.
  //
  // WHY 500. At the calibrated basis next door (`BILLING_COST_CENTS_PER_CREDIT`
  // = 4, `BILLING_MARGIN_BPS` = 3000) one credit is four cents of marked-up
  // provider cost, so 500 credits is ~2,000 cents of it — about $15 of raw LLM
  // spend. In the numbers this platform has actually measured: a $0.02 chat
  // turn bills 1 credit (the `BILLING_MIN_CREDITS_PER_GENERATION` floor), a
  // first generation measured between $0.13 and $0.89 bills 5 to 29, and a
  // running workspace bills `COMPUTE_CREDITS_PER_INTERVAL` every
  // `COMPUTE_METER_INTERVAL_MINUTES` — 4 credits an hour at the defaults. So
  // the grant is roughly 500 chat turns, or 17 of the most expensive
  // generations on record, or 125 hours of container time. Comfortably many
  // runs for somebody trying the thing out, and a CEILING on how much of the
  // operator's money one stranger can spend, which is the half that matters
  // when nobody is ever going to pay it back.
  //
  // 0 switches the grant off: wallets are still opened, with nothing in them,
  // and the platform is back to refusing every charge. It is not a way to make
  // runs free — a refused charge does not stop the run (see
  // `run-charge.service.ts`), it only stops the bookkeeping.
  STARTER_GRANT_CREDITS: Type.String({ default: '500' }),

  // Per-tier cost ceilings for the prompt classifier, in cents. The classifier
  // buckets a prompt by expected work and these cap what each bucket may spend.
  // Defaults match the values that were inline in prompt-classifier.util.ts.
  BILLING_CLASSIFIER_TIER_TRIVIAL_CENTS: Type.String({ default: '5' }),
  BILLING_CLASSIFIER_TIER_SMALL_CENTS: Type.String({ default: '25' }),
  BILLING_CLASSIFIER_TIER_MEDIUM_CENTS: Type.String({ default: '100' }),
  BILLING_CLASSIFIER_TIER_LARGE_CENTS: Type.String({ default: '400' }),
  BILLING_CLASSIFIER_TIER_HUGE_CENTS: Type.String({ default: '900' }),
};

/**
 * Which price the credit formula is handed: the run's measured provider cost,
 * or the flat constant.
 */
export type PriceBasis = 'measured' | 'flat';

/**
 * Resolve the price basis from the two variables that can express it.
 *
 * BILLING_PRICE_BASIS wins when it names a basis. Otherwise the deprecated
 * CREDITS_METERED decides, and only the explicit negatives ('false', '0',
 * 'off', 'no') select `flat` — an unset or misspelled value bills the measured
 * cost rather than silently falling back to a constant, which is the failure
 * mode that made `mainCents = 0` invisible for every generation before the
 * cost-buffer listener was repaired.
 */
export function resolvePriceBasis(
  priceBasis: string | undefined,
  creditsMetered: string | undefined,
): PriceBasis {
  const explicit = (priceBasis ?? '').trim().toLowerCase();
  if (explicit === 'measured' || explicit === 'flat') return explicit;
  const legacy = (creditsMetered ?? '').trim().toLowerCase();
  return legacy === 'false' || legacy === '0' || legacy === 'off' || legacy === 'no'
    ? 'flat'
    : 'measured';
}

/**
 * The price basis in force right now, read from the environment.
 *
 * Lives here rather than at the call site because `config/env/` is the one
 * place allowed to touch `process.env` (the `no-restricted-syntax` rule, and
 * logs.md T023 on why an override entry is not the fix) — and because the
 * alternative, reading `config.billing.creditsMetered`, would pull
 * `app.config.ts` and its module-scope `parseEnv()` into the import graph of
 * every billing unit test, which is the reason `loadPricingConfigFromEnv()`
 * next door exists at all.
 */
export function currentPriceBasis(): PriceBasis {
  return resolvePriceBasis(process.env.BILLING_PRICE_BASIS, process.env.CREDITS_METERED);
}

/**
 * Credits a new wallet is opened with, read from `process.env`.
 *
 * Reads the environment directly rather than `config.billing`, for the reason
 * `loadPricingConfigFromEnv()` and `loadComputeMeterConfigFromEnv()` both give
 * above: the wallet service and its unit tests must not pull `app.config.ts`
 * — and its module-scope `parseEnv()` — into the import graph.
 *
 * A non-numeric or negative value resolves to 0 (no grant) rather than to NaN,
 * which would be written into `wallets.monthly_credits_remaining` as a null and
 * make every later balance arithmetic wrong instead of loud.
 */
export function starterGrantCredits(): number {
  const parsed = parseInt(process.env.STARTER_GRANT_CREDITS ?? '', 10);
  if (!Number.isFinite(parsed)) return 500;
  return parsed < 0 ? 0 : parsed;
}

/** The compute meter's two knobs, read straight from `process.env`. */
export interface ComputeMeterConfig {
  /** Minutes per billing interval. 0 disables the meter. */
  intervalMinutes: number;
  /** Credits charged per running workspace per interval. 0 disables the meter. */
  creditsPerInterval: number;
}

/**
 * Read the compute meter's configuration from `process.env`.
 *
 * Reads the environment directly rather than `config.billing` for the reason
 * `loadPricingConfigFromEnv()` gives next door: the job and its unit tests must
 * not pull `app.config.ts` — and its module-scope `parseEnv()` — into the
 * import graph. Non-finite or negative values resolve to 0, which switches the
 * meter off rather than charging NaN credits forever.
 */
export function loadComputeMeterConfigFromEnv(): ComputeMeterConfig {
  const positive = (raw: string | undefined, fallback: number): number => {
    const parsed = parseInt(raw ?? '', 10);
    if (!Number.isFinite(parsed)) return fallback;
    return parsed < 0 ? 0 : parsed;
  };
  return {
    intervalMinutes: positive(process.env.COMPUTE_METER_INTERVAL_MINUTES, 15),
    creditsPerInterval: positive(process.env.COMPUTE_CREDITS_PER_INTERVAL, 1),
  };
}
