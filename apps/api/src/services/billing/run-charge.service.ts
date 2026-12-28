// run-charge.service.ts — bill one finished run from what it actually cost.
//
// T097 gave the platform runs and a per-call ledger. Nothing charged for them:
// `grep -rn deduct services/run services/thread*` found one comment and no call,
// so every thread turn since that task has been free. This is the seam that
// closes it, and it holds three decisions.
//
// 1. THE PRICE COMES FROM `llm_call_events`, NEVER FROM `runs.cost_usd`.
//    `runs.cost_usd` is written by `RunsRepository.finish`, which only the
//    thread path calls. The legacy `/generate/*` and `POST /workspaces/:id/prompt`
//    routes close their run through `ProjectsRepository.updateOnTermination`,
//    which has no cost argument — T097's addendum records a real refine run
//    that cost $0.031351 sitting in `runs` with `cost_usd = 0.000000` while the
//    call ledger held the full figure. A biller that trusted the run row would
//    charge that user nothing and never know. `SUM(llm_call_events.cost_usd)`
//    is right on every path, so it is the only source read here.
//
//    Having read it, this ALSO repairs the row: a run whose `cost_usd` is still
//    zero while its calls sum to more is updated to the sum. That is the
//    minimal fix the addendum asked for — it does not touch
//    `updateOnTermination`'s signature (5 production call sites, 87 test
//    occurrences), and it only ever fills a zero, so a thread turn's own
//    correct figure is never overwritten.
//
// 2. A FAILED OR CANCELLED RUN IS NOT CHARGED, and its provider cost still
//    exists. Those two facts sit together on purpose. The `llm_call_events`
//    rows for a cancelled turn are real money we paid a provider; deleting them
//    or refusing to write them would corrupt the only honest record of what the
//    platform spends. What does not happen is a CREDIT charge: the user asked
//    for work, stopped it, and got nothing finished. The gap between the two
//    numbers is the platform's loss on a cancel, and the usage summary shows it
//    as exactly that — provider cost with no credits beside it — rather than
//    hiding it in either direction.
//
// 3. THE CHARGE IS KEYED BY RUN ID. `deductCreditsForAction` probes for a
//    settled `usage_events` row on (user, run, action) under the wallet lock,
//    so a retry — a redelivered finish, a second worker, an operator re-running
//    this by hand — replays the original answer instead of debiting twice.

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

import type { BillingService } from './billing.service.js';
import { usdToCents } from './utils/cost-pricing.util.js';
import { currentPriceBasis, type PriceBasis } from '../../config/env/billing.js';

/**
 * The two run statuses that bill.
 *
 * `succeeded_with_warnings` bills: the work was done and delivered, the
 * warnings are about its quality. `failed` and `cancelled` do not, and
 * `queued`/`running` cannot — a run still open has no final cost.
 */
const BILLABLE_STATUSES = new Set(['succeeded', 'succeeded_with_warnings']);

export type RunChargeSkipReason =
  | 'run_not_found'
  | 'not_billable_status'
  | 'no_owner'
  | 'charge_refused';

export type RunChargeResult =
  | {
      charged: true;
      runId: string;
      credits: number;
      /** True when the probe replayed an earlier charge instead of debiting. */
      alreadyCharged: boolean;
      costUsd: string;
      basis: PriceBasis;
    }
  | {
      charged: false;
      runId: string;
      reason: RunChargeSkipReason;
      /** The status that refused the charge, when that is what refused it. */
      status?: string;
      /** The wallet's error code, when the wallet refused. */
      errorCode?: string | undefined;
      costUsd?: string;
    };

interface RunChargeRow {
  id: string;
  workspace_id: string;
  status: string;
  termination_reason: string | null;
  /** numeric(14,6) — pg hands it back as a decimal STRING. */
  cost_usd: string;
  owner_user_id: string;
}

export interface RunChargeDeps {
  db: Pool;
  log: FastifyBaseLogger;
  billing: Pick<BillingService, 'deductCreditsForAction'>;
}

export class RunChargeService {
  constructor(private readonly deps: RunChargeDeps) {}

  /**
   * Charge one finished run, if it is one that bills.
   *
   * Never throws: this is called from a fire-and-forget seam behind a route
   * that has already answered 202, so a thrown error here becomes an unhandled
   * rejection and nothing else. Every refusal is a returned value with a named
   * reason and a log line.
   *
   * `actorUserId` is who pressed the button; it is preferred over the
   * workspace's owner because that is who every other charge on the platform
   * bills, and a teammate's turn is a teammate's spend. The owner is the
   * fallback for a run reached without a request (a sweeper, an operator).
   */
  async chargeRun(args: { runId: string; actorUserId?: string }): Promise<RunChargeResult> {
    const { runId } = args;
    const log = this.deps.log;

    const { rows } = await this.deps.db.query<RunChargeRow>(
      `SELECT r.id, r.workspace_id, r.status, r.termination_reason, r.cost_usd,
              w.user_id AS owner_user_id
         FROM runs r
         JOIN workspaces w ON w.id = r.workspace_id
        WHERE r.id = $1`,
      [runId],
    );
    const run = rows[0];
    if (!run) {
      log.warn({ run_id: runId }, 'run_charge_skipped_no_run');
      return { charged: false, runId, reason: 'run_not_found' };
    }

    // The measured cost, from the ledger — see decision 1 in the header.
    const { rows: costRows } = await this.deps.db.query<{ cost_usd: string; calls: string }>(
      `SELECT COALESCE(SUM(cost_usd), 0)::text AS cost_usd, COUNT(*)::text AS calls
         FROM llm_call_events
        WHERE run_id = $1`,
      [runId],
    );
    const measuredUsd = costRows[0]?.cost_usd ?? '0';
    const numCalls = parseInt(costRows[0]?.calls ?? '0', 10);

    // Repair the run row when it is the legacy path's zero. Guarded on
    // `cost_usd = 0` so a thread turn's own correct figure is never rewritten,
    // and on a positive sum so a genuinely free run stays zero rather than
    // being "repaired" to the same zero on every call.
    if (Number(run.cost_usd) === 0 && Number(measuredUsd) > 0) {
      const { rowCount } = await this.deps.db.query(
        `UPDATE runs SET cost_usd = $2::numeric WHERE id = $1 AND cost_usd = 0`,
        [runId, measuredUsd],
      );
      if ((rowCount ?? 0) > 0) {
        log.info(
          { run_id: runId, cost_usd: measuredUsd, calls: numCalls },
          'run_cost_backfilled_from_call_ledger',
        );
      }
    }

    if (!BILLABLE_STATUSES.has(run.status)) {
      // Loud on purpose, and it carries the provider cost. A cancelled turn
      // that burned $0.05 is a real loss and the only place it is visible is
      // this line and the usage summary's uncharged column.
      log.info(
        {
          run_id: runId,
          workspace_id: run.workspace_id,
          status: run.status,
          termination_reason: run.termination_reason,
          provider_cost_usd: measuredUsd,
          calls: numCalls,
        },
        'run_not_charged_not_billable',
      );
      return { charged: false, runId, reason: 'not_billable_status', status: run.status, costUsd: measuredUsd };
    }

    const userId = args.actorUserId ?? run.owner_user_id;
    if (!userId) {
      log.warn({ run_id: runId }, 'run_charge_skipped_no_owner');
      return { charged: false, runId, reason: 'no_owner', costUsd: measuredUsd };
    }

    // measured → the run's own cost; flat → null, which is how
    // `computeCreditsFromCost` is told to use BILLING_ANTON_FALLBACK_COST_CENTS.
    // Null is also what an honest `usage_events` row records when the price was
    // synthesised: the measurement is not claimed when it was not used.
    const basis = currentPriceBasis();
    const mainGenCostCents = basis === 'measured' ? usdToCents(Number(measuredUsd)) : null;

    const result = await this.deps.billing.deductCreditsForAction(userId, {
      action_type: 'thread_turn',
      // `generation_id` is the DTO's name for what migration 0007 renamed to
      // `usage_events.run_id`. Passing it is what makes this idempotent.
      generation_id: runId,
      project_id: run.workspace_id,
      cost_inputs: {
        main_gen_cost_cents: mainGenCostCents,
        summary_cost_cents: null,
        classifier_cost_cents: null,
      },
    }, { allowPartial: true });

    if (!result.success) {
      log.warn(
        {
          run_id: runId,
          user_id: userId,
          workspace_id: run.workspace_id,
          provider_cost_usd: measuredUsd,
          error_code: result.error_code,
        },
        'run_charge_refused',
      );
      return {
        charged: false,
        runId,
        reason: 'charge_refused',
        errorCode: result.error_code,
        costUsd: measuredUsd,
      };
    }

    // The run row records what it was billed, so `GET /runs/:id` can answer
    // "what did this cost me" without a join. Best-effort: the money has moved
    // and the ledger is authoritative, so a failure here must not undo it.
    try {
      await this.deps.db.query(`UPDATE runs SET credits_charged = $2 WHERE id = $1`, [
        runId,
        result.credits_deducted,
      ] as unknown[]);
    } catch (err: unknown) {
      log.warn({ err, run_id: runId }, 'run_credits_charged_writeback_failed');
    }

    log.info(
      {
        run_id: runId,
        user_id: userId,
        workspace_id: run.workspace_id,
        provider_cost_usd: measuredUsd,
        calls: numCalls,
        basis,
        main_gen_cost_cents: mainGenCostCents,
        credits: result.credits_deducted,
        billed_via: result.billed_via,
        replayed: result.already_deducted === true,
      },
      'run_charged',
    );

    return {
      charged: true,
      runId,
      credits: result.credits_deducted,
      alreadyCharged: result.already_deducted === true,
      costUsd: measuredUsd,
      basis,
    };
  }
}
