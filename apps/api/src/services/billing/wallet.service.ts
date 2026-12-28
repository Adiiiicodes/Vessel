// Wallet service — credit deduction with DB-level row locking
// Implements direct deduction: monthly → rollover → topup → PAYG overflow (plan §14.5)

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { DeductionResult, ActionType, BilledVia, CreditSource, TransactionType } from './types/billing.types.js';
import { BillingRepository, InsufficientCreditsError } from './billing.repository.js';
import { Plan } from './models/plan.model.js';
import { Wallet } from './models/wallet.model.js';
import { Subscription } from './models/subscription.model.js';
import { applyPaygMultiplier } from './utils/payg.util.js';
import { getBaseCreditCost, getTransactionType } from './utils/credit-calculator.util.js';
import { starterGrantCredits } from '../../config/env/billing.js';

/** Postgres `unique_violation`. */
const UNIQUE_VIOLATION = '23505';

/**
 * Credit rollover (plan §14.5): `DeductionResult` (billing.types.ts) has no
 * `rollover_used` field — that file is out of scope for this change beyond
 * its one sanctioned `TransactionType` addition (see `monthly_credit_rollover`
 * there). Extending locally is the same pattern `WalletRecordWithRollover`
 * uses in billing.repository.ts. Assignable to `DeductionResult` wherever a
 * caller (e.g. billing.service.ts) still expects the base shape.
 */
export interface DeductionResultWithRollover extends DeductionResult {
  /** Credits drawn from the rollover bucket (plan §14.5), 0 when none used. */
  rollover_used: number;
}

/** Adds `months` calendar months to `date` — used for `rollover_expires_at` (plan §14.5). */
function addMonths(date: Date, months: number): Date {
  const d = new Date(date.getTime());
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

export class WalletService {
  private readonly repo: BillingRepository;

  constructor(
    db: Pool,
    private readonly log: FastifyBaseLogger,
  ) {
    this.repo = new BillingRepository(db);
  }

  /**
   * Make sure this user has a wallet, opening it with the starter grant if not.
   *
   * WHY LAZILY, AND HERE. Users are created by the Go auth service; wallets are
   * a table in this API's schema. Teaching authd about wallets would put a
   * second service inside this one's billing invariants for the sake of one
   * INSERT, so the wallet is instead opened by whoever first needs it — the
   * first charge, or the first read of the balance. That also retro-fixes every
   * user who registered before this existed, with no backfill to run and
   * nothing to remember: the three wallet-less accounts on this deployment get
   * their wallet on their next request that touches one.
   *
   * IDEMPOTENT AND RACE-SAFE, in three layers, because two concurrent first
   * charges are the normal case and not the exotic one (a run finishing while
   * the dashboard polls the balance):
   *
   *   1. `wallets_user_id_key` (0001 baseline) + `ON CONFLICT DO NOTHING`. The
   *      insert is the gate: exactly one caller gets a row back, and only that
   *      caller writes the grant. A loser writes nothing at all.
   *   2. The wallet row and its ledger entry are ONE transaction. There is no
   *      moment where a funded wallet has no ledger row explaining where the
   *      credits came from — which is the property that keeps
   *      `SUM(direction-signed amount_credits)` reconcilable with the balance.
   *   3. `ledger_starter_grant_once` (migration 0013), a partial unique index on
   *      `(user_id) WHERE transaction_type = 'starter_grant'`. Layers 1 and 2
   *      already make a double grant impossible through this method; this one
   *      makes it impossible through ANY of them, including a future caller
   *      that inserts the ledger row itself. A unique violation here is caught
   *      and treated as "somebody else granted it", not as an error.
   *
   * Never throws for a wallet that already exists, and never funds one twice.
   */
  async ensureWallet(userId: string): Promise<void> {
    const existing = await this.repo.findWalletByUserId(userId);
    if (existing) return;

    const grant = starterGrantCredits();
    const client = await this.repo.beginTransaction();
    try {
      const created = await this.repo.createWalletIfAbsent(userId, grant, client);
      if (!created) {
        // Lost the race. The winner's transaction owns the grant; there is
        // nothing here to write and nothing to report.
        await this.repo.rollbackTransaction(client);
        return;
      }
      if (grant > 0) {
        await this.repo.insertLedgerTransaction({
          userId,
          walletId: created.id,
          subscriptionId: null,
          amountCredits: grant,
          direction: 'credit',
          transactionType: 'starter_grant',
          // The grant lands in the monthly bucket, so the ledger says monthly.
          // It is not plan-included credit and there is no plan — but the four
          // `credit_source` values name BUCKETS, and this is the bucket.
          creditSource: 'monthly',
          paygMultiplier: 1.0,
          metadata: { reason: 'starter_grant', credits: grant },
          client,
        });
      }
      await this.repo.commitTransaction(client);
      this.log.info(
        { user_id: userId, wallet_id: created.id, credits: grant },
        'wallet_opened_with_starter_grant',
      );
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      if ((err as { code?: string })?.code === UNIQUE_VIOLATION) {
        // Layer 3 fired: a grant for this user already exists. Not an error.
        this.log.info({ user_id: userId }, 'wallet_starter_grant_already_issued');
        return;
      }
      throw err;
    }
  }

  /**
   * Deduct credits for a completed action.
   * Executes inside a single DB transaction with FOR UPDATE row lock.
   *
   * Priority order (plan §14.5 — soonest-to-expire first):
   *  1. monthly_credits_remaining  (normal rate, resets every period)
   *  2. rollover_credits_remaining (normal rate, expires ~1 month after being carried — Business only)
   *  3. topup_credits_remaining    (normal rate, never expires)
   *  4. PAYG overflow              (premium multiplied rate, postpaid only)
   *  5. Reject                     (insufficient credits or cap exceeded)
   *
   * Draining the buckets that can expire before the one that can't is what
   * customers expect and avoids "my credits vanished" support tickets. If
   * monthly + rollover + topup combined can't cover the cost, none of them
   * are partially drawn — the whole charge goes to PAYG (or is rejected) at
   * the PAYG rate instead, same all-or-nothing fallback the pre-rollover
   * two-bucket cascade used.
   *
   * I6: when `isRevision` is true, this method takes a pg advisory lock on
   * `app_id` *inside* the transaction, then reads the revision count and
   * computes the cost. Without this, two concurrent revision requests on the
   * same app would both read N, both write rev=N+1, and both pay the same cost.
   *
   * I3: if the wallet is frozen (dispute open) we reject immediately with a
   * dedicated error code so the API can surface it to the user.
   *
   * A user with NO subscription is debited from the buckets they have. The
   * subscription refills a wallet, it does not authorise spending one; all it
   * withholds when absent is the PAYG overflow at step 4, which is a postpaid
   * arrangement and needs a plan and a cap. See the branches below.
   *
   * The charge is idempotent per (`generationId`, `actionType`), or per
   * `idempotencyKey` when one is given: a retry finds the settled
   * `usage_events` row under the same wallet lock and replays its answer rather
   * than debiting twice. The key is the stronger of the two — it has a UNIQUE
   * index behind it (migration 0009), so it refuses a duplicate even where the
   * lock would not — and it wins when both are present.
   */
  async deductCredits(params: {
    userId: string;
    /**
     * The user's active subscription, or NULL when they have none.
     *
     * A wallet is the balance; a subscription is only what REFILLS it. A user
     * who holds credits without a subscription — seeded, granted by support,
     * topup-only, or simply between subscriptions — still owns those credits,
     * and null here means "no plan-included refill and no PAYG overflow", not
     * "no allowance". See the missing-subscription branches below.
     */
    subscription: Subscription | null;
    /** The subscription's plan. Null exactly when `subscription` is null. */
    plan: Plan | null;
    actionType: ActionType;
    baseCreditCost: number;
    appId?: string;
    projectId?: string;
    /**
     * The generation this charge pays for. Written to the ledger's reference
     * columns and to `usage_events.generation_id` — see `DeductCreditsBody`.
     */
    generationId?: string;
    revisionNumber?: number;
    /** I6: if set, take an advisory lock on appId and recompute baseCreditCost
     *  from the locked revision count. Caller passes baseCreditCost: 0. */
    isRevision?: boolean;
    /** Real LLM cost of the main generation, in cents. Stored on usage_events. */
    llmMainCostCents?: number | null;
    /** Real LLM cost of the post-generation summary, in cents. */
    llmSummaryCostCents?: number | null;
    /** Real LLM cost of the pre-generation classifier, in cents. */
    llmClassifierCostCents?: number | null;
    tokensIn?: number | null;
    tokensOut?: number | null;
    /** Pre-gen estimate (cents) the caller computed, for retro-comparison. */
    estimateCents?: number | null;
    /** Source of the estimate: 'classifier' | 'historical' | 'blended' | 'fallback'. */
    estimateSource?: string | null;
    /**
     * What this charge is unique on when there is no run to key it to (T110).
     *
     * Supplied only by internal meters — the compute meter's
     * `compute:{workspaceId}:{intervalStart}` is the whole reason it exists —
     * and NEVER forwarded from an HTTP body. A client that could choose the key
     * could choose one already settled and have its own charge replayed for
     * free, which is why `BillingService.deductCreditsForAction` takes it as a
     * separate internal argument rather than a field of `DeductCreditsBody`.
     *
     * When present it REPLACES the run-id probe: it is the stronger key, being
     * the one with a UNIQUE index behind it.
     */
    idempotencyKey?: string;
    /**
     * What the ledger row points at, when it is not a run or an app.
     *
     * `reference_id` is a uuid column, so `type` is free text and `id` must be
     * one. The compute meter writes `{ type: 'workspace', id: workspaceId }` —
     * a container's rent is owed by a workspace, and there is no run to blame
     * it on. Wins over `generationId`/`appId` when given.
     */
    reference?: { type: string; id: string };
    /**
     * Extra context for the ledger row's `metadata`. Merged UNDER the fields
     * this method owns, so a caller can add but never rewrite.
     */
    metadata?: Record<string, unknown>;
    /** Drain a wallet that cannot cover the charge instead of refusing it. */
    allowPartial?: boolean;
  }): Promise<DeductionResultWithRollover> {
    // Every charge is also the moment a user without a wallet gets one. Users
    // are created by the GO auth service, which knows nothing about wallets and
    // deliberately still does not — so the seam is here, on the read that
    // needed the wallet, rather than in a signup hook across a service boundary.
    // Best-effort: a grant that fails must not take the charge down with it, and
    // the locked read below refuses the charge on its own if there is still no
    // wallet.
    try {
      await this.ensureWallet(params.userId);
    } catch (err) {
      this.log.warn({ err, user_id: params.userId }, 'wallet_ensure_failed');
    }

    const client = await this.repo.beginTransaction();

    try {
      // I6: advisory lock per-app, scoped to the wallet transaction. Only taken
      // for revision actions because non-revision costs aren't dependent on
      // any cross-row state.
      if (params.isRevision && params.appId) {
        await this.repo.acquireRevisionAdvisoryLock(params.appId, client);
      }

      // Lock wallet row to prevent concurrent deductions. `ensureWallet` above
      // has already opened one if this user had none, so an empty read here is
      // now genuinely exceptional — a wallet deleted between the two, or a
      // grant that failed — and still refuses the charge rather than assuming.
      const walletRecord = await this.repo.findWalletByUserIdForUpdate(params.userId, client);
      if (!walletRecord) {
        await this.repo.rollbackTransaction(client);
        return zeroResult('NOT_ENOUGH_CREDITS');
      }

      // I3: dispute freeze
      if (walletRecord.frozen) {
        await this.repo.rollbackTransaction(client);
        return zeroResult('WALLET_FROZEN');
      }

      // Idempotency, per generation and action type. The wallet row above is
      // locked FOR UPDATE, so every deduction for this user is serialised and
      // this read-then-insert cannot race itself. A retried finalize — the
      // route's Redis reservation expired, unset, or skipped because Redis was
      // down, or a caller reaching this service directly — replays the original
      // answer instead of charging the user a second time for one generation.
      const settled = params.idempotencyKey
        ? await this.repo.findUsageEventByIdempotencyKeyLocked(params.idempotencyKey, client)
        : params.generationId
          ? await this.repo.findUsageEventForGenerationLocked(
              params.userId,
              params.generationId,
              params.actionType,
              client,
            )
          : null;
      if (settled) {
        await this.repo.rollbackTransaction(client);
        this.log.info(
          {
            user_id: params.userId,
            generation_id: params.generationId ?? null,
            idempotency_key: params.idempotencyKey ?? null,
            action: params.actionType,
            charged: settled.credits_charged,
          },
          'credits_deduction_replayed',
        );
        return {
          success: true,
          already_deducted: true,
          credits_deducted: settled.credits_charged,
          billed_via: settled.billed_via,
          // Zero, and deliberately so: THIS call drew nothing from any
          // bucket. The original charge's split is on the row we just read.
          monthly_used: 0,
          rollover_used: 0,
          topup_used: 0,
          payg_used: 0,
          payg_multiplier: Number(settled.payg_multiplier_applied),
        };
      }

      // I4: re-read the subscription with FOR UPDATE so the PAYG cap check sees
      // a stable view of payg_monthly_cap_cents and the period boundaries even
      // if a parallel request mutates them.
      const subForUpdate = await this.repo.findActiveSubscriptionByUserIdForUpdate(
        params.userId,
        client,
      );

      // Audit-2026-05-06 MEDIUM: a past_due subscription must NOT permit
      // further deductions. Otherwise a user whose card failed on renewal
      // can keep consuming monthly + topup + PAYG credits indefinitely until
      // ops manually flips the row to expired or a successor webhook arrives.
      // Checked on the row we just locked, so it also catches a subscription
      // that fell past_due between the caller's read and this transaction.
      if (subForUpdate && subForUpdate.status === 'past_due') {
        await this.repo.rollbackTransaction(client);
        return zeroResult('SUBSCRIPTION_PAST_DUE');
      }

      // NO SUBSCRIPTION IS NOT NO ALLOWANCE. This used to return
      // NOT_ENOUGH_CREDITS the moment the locked read came back empty, which is
      // how a wallet holding 100,000 credits failed its first real charge. What
      // a subscription actually buys the deduction is (a) a plan, and (b) a
      // postpaid period and cap to overflow into — i.e. PAYG, and nothing else.
      // Without one, the wallet's own buckets are spendable exactly as they are
      // and PAYG is simply off the table.
      //
      // `activeSubscription` is non-null only when BOTH reads agree there is
      // one: the caller's (which chose the plan) and the locked one (which
      // owns the FK the ledger row writes). If a subscription appeared or
      // vanished between them, this charge is settled wallet-only rather than
      // against a plan the transaction cannot see.
      const activeSubscription =
        subForUpdate !== null && params.subscription !== null ? params.subscription : null;
      const activePlan = activeSubscription !== null ? params.plan : null;

      const wallet = Wallet.fromRecord(walletRecord);

      // I6: with the lock held, recompute the real revision number + cost.
      let revisionNumber = params.revisionNumber;
      let base = params.baseCreditCost;
      if (params.isRevision && params.appId) {
        const count = await this.repo.countRevisionsForAppLocked(
          params.userId,
          params.appId,
          client,
        );
        revisionNumber = count + 1;
        base = getBaseCreditCost(params.actionType, revisionNumber);
      }

      let monthlyUsed = 0;
      let rolloverUsed = 0;
      let topupUsed = 0;
      let paygUsed = 0;
      let billedVia: BilledVia = 'monthly';
      let creditSource: CreditSource = 'monthly';
      let paygMultiplier = 1.0;

      // ── monthly → rollover → topup, filled in order, only when the three ──
      // combined cover the full cost. Otherwise the whole charge falls through
      // to PAYG below (see the docstring above for why this stays all-or-nothing
      // rather than partially draining the normal-rate buckets first).
      const normalRateAvailable =
        wallet.monthlyCreditsRemaining + wallet.rolloverCreditsRemaining + wallet.topupCreditsRemaining;

      // A post-paid charge on a wallet with no PAYG to overflow into takes what
      // is there. Without this, 4 credits against a 29-credit run debited
      // nothing and the 4 stayed spendable forever.
      const hasPayg = Boolean(subForUpdate && activeSubscription && activePlan);
      const partial =
        params.allowPartial === true && !hasPayg && normalRateAvailable > 0 && normalRateAvailable < base;
      if (partial) base = normalRateAvailable;

      if (normalRateAvailable >= base) {
        let need = base;
        monthlyUsed = Math.min(wallet.monthlyCreditsRemaining, need);
        need -= monthlyUsed;
        rolloverUsed = Math.min(wallet.rolloverCreditsRemaining, need);
        need -= rolloverUsed;
        topupUsed = Math.min(wallet.topupCreditsRemaining, need);
        need -= topupUsed;

        if (monthlyUsed > 0) await this.repo.deductMonthlyCredits(params.userId, monthlyUsed, client);
        if (rolloverUsed > 0) await this.repo.deductRolloverCredits(params.userId, rolloverUsed, client);
        if (topupUsed > 0) await this.repo.deductTopupCredits(params.userId, topupUsed, client);

        // CreditSource/BilledVia (billing.types.ts) have no 'rollover' literal
        // — out of scope beyond the TransactionType addition. Rollover is
        // reported as 'monthly' when it's the priciest bucket touched: it's
        // still plan-included credit, not overflow, unlike topup/PAYG. The
        // exact rollover amount is still fully recoverable from
        // `rollover_used` below and the ledger metadata.
        if (topupUsed > 0) {
          billedVia = 'topup';
          creditSource = 'topup';
        } else {
          billedVia = 'monthly';
          creditSource = 'monthly';
        }
      } else if (subForUpdate && activeSubscription && activePlan) {
        const deductResult = await this.handlePaygOrReject({
          params: {
            userId: params.userId,
            subscription: activeSubscription,
            plan: activePlan,
            actionType: params.actionType,
            baseCreditCost: params.baseCreditCost,
          },
          wallet, base, client, subscriptionRecord: subForUpdate,
        });
        if (!deductResult.success) {
          await this.repo.rollbackTransaction(client);
          return { ...deductResult, rollover_used: 0 };
        }
        monthlyUsed = deductResult.monthly_used;
        topupUsed = deductResult.topup_used;
        paygUsed = deductResult.payg_used;
        paygMultiplier = deductResult.payg_multiplier;
        billedVia = 'payg';
        creditSource = 'payg';
      } else {
        // Wallet-only user whose buckets don't cover the charge. There is no
        // postpaid arrangement to overflow into — no plan, no period, no cap —
        // so this is a plain empty wallet. Same rejection a prepaid plan
        // without PAYG gets, and the same one the pre-generation guard
        // (`estimateAndCheckWallet`) turns into a 402 before any model call.
        await this.repo.rollbackTransaction(client);
        return zeroResult('NOT_ENOUGH_CREDITS');
      }

      const totalCharged = monthlyUsed + rolloverUsed + topupUsed + paygUsed;
      const txType = getTransactionType(params.actionType) as TransactionType;

      // Record ledger entry
      await this.repo.insertLedgerTransaction({
        userId: params.userId,
        walletId: walletRecord.id,
        // Null for a wallet without a subscription. The column is nullable and
        // the FK would reject anything else; the charge is still fully
        // attributed by user_id, wallet_id and the reference columns below.
        subscriptionId: activeSubscription !== null ? activeSubscription.id : null,
        amountCredits: totalCharged,
        direction: 'debit',
        transactionType: txType,
        creditSource,
        paygMultiplier,
        // WHAT THIS CHARGE PAID FOR. The generation wins over the app when both
        // are known: it is the specific unit of work that was billed, and the
        // app is recoverable from it. Before either was passed down, generation
        // charges wrote NULL into both columns — the ledger recorded that money
        // moved and nothing about why.
        ...(params.reference !== undefined
          ? { referenceType: params.reference.type, referenceId: params.reference.id }
          : params.generationId !== undefined
            ? { referenceType: 'run' as const, referenceId: params.generationId }
            : params.appId !== undefined
              ? { referenceType: 'app' as const, referenceId: params.appId }
              : {}),
        metadata: {
          // Caller context FIRST, so it can add fields (T110: the compute
          // meter's workspace id and interval start) and never overwrite the
          // ones this method is authoritative for.
          ...(params.metadata ?? {}),
          action_type: params.actionType,
          revision_number: revisionNumber,
          // Kept in metadata as well as the reference columns so an app-scoped
          // charge that now references its generation does not LOSE its app.
          ...(params.appId !== undefined ? { app_id: params.appId } : {}),
          // Full per-source breakdown so the ledger stays auditable even
          // though credit_source/transaction_type only record the headline
          // bucket (see the BilledVia/CreditSource note above).
          ...(rolloverUsed > 0 ? { rollover_used: rolloverUsed } : {}),
        },
        client,
      });

      // Record usage event
      await this.repo.insertUsageEvent({
        userId: params.userId,
        appId: params.appId ?? null,
        projectId: params.projectId ?? null,
        generationId: params.generationId ?? null,
        actionType: params.actionType,
        revisionNumber: revisionNumber ?? null,
        baseCredits: base,
        paygMultiplier,
        creditsCharged: totalCharged,
        billedVia,
        // Cost-based pricing breadcrumbs — null when caller used action-type fallback.
        llmMainCostCents: params.llmMainCostCents ?? null,
        llmSummaryCostCents: params.llmSummaryCostCents ?? null,
        llmClassifierCostCents: params.llmClassifierCostCents ?? null,
        tokensIn: params.tokensIn ?? null,
        tokensOut: params.tokensOut ?? null,
        estimateCents: params.estimateCents ?? null,
        estimateSource: params.estimateSource ?? null,
        idempotencyKey: params.idempotencyKey ?? null,
        client,
      });

      await this.repo.commitTransaction(client);

      this.log.info(
        { user_id: params.userId, action: params.actionType, charged: totalCharged, via: billedVia },
        'credits_deducted',
      );

      return {
        success: true,
        credits_deducted: totalCharged,
        billed_via: billedVia,
        monthly_used: monthlyUsed,
        rollover_used: rolloverUsed,
        topup_used: topupUsed,
        payg_used: paygUsed,
        payg_multiplier: paygMultiplier,
      };
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      if (err instanceof InsufficientCreditsError) {
        return zeroResult('NOT_ENOUGH_CREDITS');
      }
      throw err;
    }
  }

  /**
   * Grant monthly credits at subscription renewal (credit reset).
   *
   * I5: any unused monthly credits from the previous period are recorded as a
   * `monthly_credit_reset_discard` debit ledger entry before the new monthly
   * grant is written. Without this entry, leftover credits vanish silently
   * and `SUM(direction-signed amount_credits)` no longer matches the wallet
   * balance — making the ledger unauditable.
   *
   * Credit rollover (plan §14.5): when the plan grants rollover
   * (`creditRolloverMonths` > 0 — migration 042's `plans.credit_rollover_months`,
   * 1 for Business today), the leftover is carried into the rollover bucket
   * instead of being discarded. This REPLACES the discard branch for that
   * renewal (never both) and stays auditable the same way: a debit taking the
   * leftover out of the monthly bucket's ledger total, then a credit moving it
   * into rollover — net ledger effect equals the discard's (the leftover
   * amount cancels out), so `SUM(direction-signed amount_credits)` still
   * tracks `monthly_credits_remaining + rollover_credits_remaining + topup_credits_remaining`
   * exactly. `creditRolloverMonths` omitted or 0 keeps the discard path
   * byte-for-byte unchanged from before this feature existed.
   */
  async resetMonthlyCredits(params: {
    userId: string;
    subscriptionId: string;
    credits: number;
    walletId: string;
    /** I5: previous monthly_credits_remaining; used to write the discard/carry entry. */
    previousMonthlyRemaining?: number;
    /** Plan's `credit_rollover_months` (migration 042). 0/omitted = discard (default); 1 = Business's one-month carry. */
    creditRolloverMonths?: number;
    client?: import('pg').PoolClient;
  }): Promise<void> {
    const leftover = params.previousMonthlyRemaining ?? 0;
    const rolloverMonths = params.creditRolloverMonths ?? 0;

    const writeEntries = async (client: import('pg').PoolClient): Promise<void> => {
      if (leftover > 0 && rolloverMonths > 0) {
        // Carry the leftover into rollover instead of discarding it.
        await this.repo.insertLedgerTransaction({
          userId: params.userId,
          walletId: params.walletId,
          subscriptionId: params.subscriptionId,
          amountCredits: leftover,
          direction: 'debit',
          transactionType: 'monthly_credit_rollover',
          creditSource: 'monthly',
          paygMultiplier: 1.0,
          client,
        });
        await this.repo.addRolloverCredits(
          params.userId,
          leftover,
          addMonths(new Date(), rolloverMonths),
          client,
        );
        await this.repo.insertLedgerTransaction({
          userId: params.userId,
          walletId: params.walletId,
          subscriptionId: params.subscriptionId,
          amountCredits: leftover,
          direction: 'credit',
          transactionType: 'monthly_credit_rollover',
          creditSource: 'monthly',
          paygMultiplier: 1.0,
          client,
        });
      } else if (leftover > 0) {
        // I5: record the discard for any leftover credits BEFORE the reset.
        await this.repo.insertLedgerTransaction({
          userId: params.userId,
          walletId: params.walletId,
          subscriptionId: params.subscriptionId,
          amountCredits: leftover,
          direction: 'debit',
          transactionType: 'monthly_credit_reset_discard',
          creditSource: 'monthly',
          paygMultiplier: 1.0,
          client,
        });
      }
      await this.repo.resetMonthlyCredits(params.userId, params.credits, client);
      await this.repo.insertLedgerTransaction({
        userId: params.userId,
        walletId: params.walletId,
        subscriptionId: params.subscriptionId,
        amountCredits: params.credits,
        direction: 'credit',
        transactionType: 'subscription_credit_reset',
        creditSource: 'monthly',
        paygMultiplier: 1.0,
        client,
      });
    };

    if (params.client) {
      await writeEntries(params.client);
      return;
    }
    const client = await this.repo.beginTransaction();
    try {
      await writeEntries(client);
      await this.repo.commitTransaction(client);
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Add top-up credits after successful topup payment.
   */
  /**
   * Audit-Pass2-2026-05-06 MEDIUM: `subscriptionId` is `string | null` because
   * a topup payment may land for a user whose subscription was just canceled
   * (e.g., between cancel and re-subscribe). Storing the topup's own UUID in
   * the ledger's `subscription_id` column would violate the FK to
   * `subscriptions.id`; passing null is the correct sentinel because the
   * column is nullable.
   */
  async addTopupCredits(params: {
    userId: string;
    walletId: string;
    subscriptionId: string | null;
    credits: number;
    client?: import('pg').PoolClient;
  }): Promise<void> {
    if (params.client) {
      await this.repo.addTopupCredits(params.userId, params.credits, params.client);
      await this.repo.insertLedgerTransaction({
        userId: params.userId,
        walletId: params.walletId,
        subscriptionId: params.subscriptionId,
        amountCredits: params.credits,
        direction: 'credit',
        transactionType: 'topup_purchase',
        creditSource: 'topup',
        paygMultiplier: 1.0,
        client: params.client,
      });
      return;
    }
    const client = await this.repo.beginTransaction();
    try {
      await this.repo.addTopupCredits(params.userId, params.credits, client);
      await this.repo.insertLedgerTransaction({
        userId: params.userId,
        walletId: params.walletId,
        subscriptionId: params.subscriptionId,
        amountCredits: params.credits,
        direction: 'credit',
        transactionType: 'topup_purchase',
        creditSource: 'topup',
        paygMultiplier: 1.0,
        client,
      });
      await this.repo.commitTransaction(client);
    } catch (err) {
      await this.repo.rollbackTransaction(client).catch(() => undefined);
      throw err;
    }
  }

  // ─── Private helpers ───────────────────────────────────────────────────────

  private async handlePaygOrReject(args: {
    params: {
      userId: string;
      subscription: Subscription;
      plan: Plan;
      actionType: ActionType;
      baseCreditCost: number;
    };
    wallet: Wallet;
    base: number;
    client: import('pg').PoolClient;
    /** I4: the subscription row, already locked FOR UPDATE in the same tx. */
    subscriptionRecord: import('./types/billing.types.js').SubscriptionRecord;
  }): Promise<DeductionResult> {
    const { params, subscriptionRecord } = args;

    if (!params.plan.supportsPayg || !params.subscription.paygEnabled) {
      return {
        success: false,
        credits_deducted: 0,
        billed_via: 'payg',
        monthly_used: 0,
        topup_used: 0,
        payg_used: 0,
        payg_multiplier: 1.0,
        error_code: params.plan.code === 'free' ? 'PAYG_NOT_AVAILABLE' : 'NOT_ENOUGH_CREDITS',
      };
    }

    const paygMultiplier = params.plan.paygMultiplier;
    const paygCredits = applyPaygMultiplier(args.base, paygMultiplier);

    // I4: cap check uses the locked subscription's period and cap so that even
    // a parallel updatePaygCap or plan-change can't slip in between this read
    // and the ledger insert. The wallet row is also locked, which serialises
    // concurrent deductions for the same user.
    const paygDollarCents = paygCredits * params.plan.paygDollarRateCents;
    const usedPaygThisPeriodCredits = await this.repo.sumPaygCreditsInPeriod(
      params.userId,
      subscriptionRecord.current_period_start,
      subscriptionRecord.current_period_end,
    );

    const usedPaygCents = usedPaygThisPeriodCredits * params.plan.paygDollarRateCents;

    // Audit-2026-05-06 HIGH: cap = 0 now means "PAYG disabled" (deny), not
    // "unlimited". A postpaid user who never configured a cap (the default
    // at creation time is 0) cannot rack up unbounded charges. Callers who
    // legitimately want unlimited PAYG must set a high cap explicitly.
    if (
      subscriptionRecord.payg_monthly_cap_cents <= 0 ||
      usedPaygCents + paygDollarCents > subscriptionRecord.payg_monthly_cap_cents
    ) {
      return {
        success: false,
        credits_deducted: 0,
        billed_via: 'payg',
        monthly_used: 0,
        topup_used: 0,
        payg_used: 0,
        payg_multiplier: paygMultiplier,
        error_code: 'PAYG_CAP_EXCEEDED',
      };
    }

    await this.repo.insertLedgerTransaction({
      userId: params.userId,
      walletId: null,
      subscriptionId: params.subscription.id,
      amountCredits: paygCredits,
      direction: 'debit',
      transactionType: 'payg_overflow_charge',
      creditSource: 'payg',
      paygMultiplier,
      metadata: { action_type: params.actionType },
      client: args.client,
    });

    return {
      success: true,
      credits_deducted: paygCredits,
      billed_via: 'payg',
      monthly_used: 0,
      topup_used: 0,
      payg_used: paygCredits,
      payg_multiplier: paygMultiplier,
    };
  }
}

function zeroResult(code: NonNullable<DeductionResult['error_code']>): DeductionResultWithRollover {
  return {
    success: false,
    credits_deducted: 0,
    billed_via: 'monthly',
    monthly_used: 0,
    rollover_used: 0,
    topup_used: 0,
    payg_used: 0,
    payg_multiplier: 1.0,
    error_code: code,
  };
}
