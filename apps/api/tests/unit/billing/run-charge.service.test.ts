// RunChargeService — billing a finished run from what it actually cost (T110).
//
// The three things this file exists to hold still:
//   1. the price comes from `llm_call_events`, NEVER from `runs.cost_usd`,
//   2. a FAILED or CANCELLED run is not charged, and its provider cost is still
//      reported,
//   3. the charge is keyed by run id, so a retry cannot debit twice.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

import { RunChargeService } from '../../../src/services/billing/run-charge.service.js';

const fakeLogger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(),
} as unknown as FastifyBaseLogger;

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
const OWNER_ID = '33333333-3333-4333-8333-333333333333';
const ACTOR_ID = '44444444-4444-4444-8444-444444444444';

interface DbCall {
  sql: string;
  params: unknown[];
}

function makeDb(opts: {
  run?: Record<string, unknown> | null;
  costUsd?: string;
  calls?: string;
}): { db: Pool; queries: DbCall[] } {
  const queries: DbCall[] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('FROM runs r')) {
      const run = opts.run === undefined ? DEFAULT_RUN : opts.run;
      return { rows: run ? [run] : [], rowCount: run ? 1 : 0 };
    }
    if (sql.includes('FROM llm_call_events')) {
      return {
        rows: [{ cost_usd: opts.costUsd ?? '0.000000', calls: opts.calls ?? '0' }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 1 };
  });
  return { db: { query } as unknown as Pool, queries };
}

const DEFAULT_RUN = {
  id: RUN_ID,
  workspace_id: WORKSPACE_ID,
  status: 'succeeded',
  termination_reason: 'completed',
  cost_usd: '0.066405',
  owner_user_id: OWNER_ID,
};

const OK_DEDUCTION = {
  success: true,
  credits_deducted: 3,
  billed_via: 'monthly',
  monthly_used: 3,
  topup_used: 0,
  payg_used: 0,
  payg_multiplier: 1,
};

function makeBilling(result: unknown = OK_DEDUCTION) {
  return { deductCreditsForAction: vi.fn().mockResolvedValue(result) };
}

const savedEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.BILLING_COST_CENTS_PER_CREDIT = '4';
  process.env.BILLING_MARGIN_BPS = '3000';
  process.env.BILLING_ANTON_FALLBACK_COST_CENTS = '5';
  delete process.env.BILLING_PRICE_BASIS;
  delete process.env.CREDITS_METERED;
});
afterEach(() => {
  process.env = { ...savedEnv };
});

describe('RunChargeService — the measured basis', () => {
  it('prices the run from the CALL LEDGER, not from runs.cost_usd', async () => {
    // The run row says 0.000000 — which is what the legacy `/generate/*` and
    // refine paths write, because `updateOnTermination` has no cost argument
    // (T097's addendum). The call ledger says $0.031557. A biller that trusted
    // the row would charge this user the minimum for a real turn.
    const { db } = makeDb({
      run: { ...DEFAULT_RUN, cost_usd: '0.000000' },
      costUsd: '0.031557',
      calls: '5',
    });
    const billing = makeBilling();
    const svc = new RunChargeService({ db, log: fakeLogger, billing: billing as never });

    await svc.chargeRun({ runId: RUN_ID });

    const [, body, internal] = billing.deductCreditsForAction.mock.calls[0]!;
    // A finished run takes what the wallet has rather than nothing.
    expect(internal).toEqual({ allowPartial: true });
    // usdToCents(0.031557) = 3.
    expect(body.cost_inputs.main_gen_cost_cents).toBe(3);
  });

  it('backfills the run row from the same sum, and only when it is zero', async () => {
    const { db, queries } = makeDb({
      run: { ...DEFAULT_RUN, cost_usd: '0.000000' },
      costUsd: '0.031557',
      calls: '5',
    });
    const svc = new RunChargeService({ db, log: fakeLogger, billing: makeBilling() as never });

    await svc.chargeRun({ runId: RUN_ID });

    const backfill = queries.find((q) => q.sql.includes('UPDATE runs SET cost_usd'));
    expect(backfill).toBeDefined();
    expect(backfill!.params).toEqual([RUN_ID, '0.031557']);
    // Guarded in SQL as well as in the branch, so two workers cannot both win.
    expect(backfill!.sql).toContain('AND cost_usd = 0');
  });

  it('does not touch a run row that already carries its own cost', async () => {
    const { db, queries } = makeDb({ costUsd: '0.066405', calls: '9' });
    const svc = new RunChargeService({ db, log: fakeLogger, billing: makeBilling() as never });

    await svc.chargeRun({ runId: RUN_ID });

    expect(queries.some((q) => q.sql.includes('UPDATE runs SET cost_usd'))).toBe(false);
  });

  it('charges the ACTOR when one is given, and the workspace owner otherwise', async () => {
    const withActor = makeDb({ costUsd: '0.01', calls: '1' });
    const b1 = makeBilling();
    await new RunChargeService({ db: withActor.db, log: fakeLogger, billing: b1 as never })
      .chargeRun({ runId: RUN_ID, actorUserId: ACTOR_ID });
    expect(b1.deductCreditsForAction.mock.calls[0]![0]).toBe(ACTOR_ID);

    const noActor = makeDb({ costUsd: '0.01', calls: '1' });
    const b2 = makeBilling();
    await new RunChargeService({ db: noActor.db, log: fakeLogger, billing: b2 as never })
      .chargeRun({ runId: RUN_ID });
    expect(b2.deductCreditsForAction.mock.calls[0]![0]).toBe(OWNER_ID);
  });

  it('keys the charge on the run id, which is what makes a retry idempotent', async () => {
    const { db } = makeDb({ costUsd: '0.066405', calls: '9' });
    const billing = makeBilling();
    const svc = new RunChargeService({ db, log: fakeLogger, billing: billing as never });

    await svc.chargeRun({ runId: RUN_ID });

    const [, body] = billing.deductCreditsForAction.mock.calls[0]!;
    // `generation_id` is the DTO's name for `usage_events.run_id` (0007).
    expect(body.generation_id).toBe(RUN_ID);
    expect(body.action_type).toBe('thread_turn');
    expect(body.project_id).toBe(WORKSPACE_ID);
  });

  it('reports a replayed charge as charged, without debiting again', async () => {
    const { db } = makeDb({ costUsd: '0.066405', calls: '9' });
    const billing = makeBilling({ ...OK_DEDUCTION, already_deducted: true, monthly_used: 0 });
    const svc = new RunChargeService({ db, log: fakeLogger, billing: billing as never });

    const result = await svc.chargeRun({ runId: RUN_ID });

    expect(result).toMatchObject({ charged: true, alreadyCharged: true, credits: 3 });
  });

  it('writes the credits back onto the run row', async () => {
    const { db, queries } = makeDb({ costUsd: '0.066405', calls: '9' });
    const svc = new RunChargeService({ db, log: fakeLogger, billing: makeBilling() as never });

    await svc.chargeRun({ runId: RUN_ID });

    const writeback = queries.find((q) => q.sql.includes('UPDATE runs SET credits_charged'));
    expect(writeback!.params).toEqual([RUN_ID, 3]);
  });
});

describe('RunChargeService — the flat basis', () => {
  it('withholds the measurement so the formula reaches for the constant', async () => {
    process.env.BILLING_PRICE_BASIS = 'flat';
    const { db } = makeDb({ costUsd: '0.886643', calls: '29' });
    const billing = makeBilling();
    const svc = new RunChargeService({ db, log: fakeLogger, billing: billing as never });

    await svc.chargeRun({ runId: RUN_ID });

    const [, body] = billing.deductCreditsForAction.mock.calls[0]!;
    // Null, not 89. The price was synthesised, and the usage event must not
    // claim a measurement it did not use.
    expect(body.cost_inputs.main_gen_cost_cents).toBeNull();
  });

  it('still bills the measured cost when the deprecated flag says so', async () => {
    process.env.CREDITS_METERED = 'true';
    const { db } = makeDb({ costUsd: '0.886643', calls: '29' });
    const billing = makeBilling();
    await new RunChargeService({ db, log: fakeLogger, billing: billing as never })
      .chargeRun({ runId: RUN_ID });
    const [, body] = billing.deductCreditsForAction.mock.calls[0]!;
    expect(body.cost_inputs.main_gen_cost_cents).toBe(89);
  });
});

describe('RunChargeService — the runs that do not bill', () => {
  for (const status of ['failed', 'cancelled', 'queued', 'running']) {
    it(`does not charge a ${status} run`, async () => {
      const { db } = makeDb({
        run: { ...DEFAULT_RUN, status, termination_reason: 'aborted_by_user' },
        costUsd: '0.049000',
        calls: '4',
      });
      const billing = makeBilling();
      const svc = new RunChargeService({ db, log: fakeLogger, billing: billing as never });

      const result = await svc.chargeRun({ runId: RUN_ID });

      expect(billing.deductCreditsForAction).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        charged: false,
        reason: 'not_billable_status',
        status,
        // THE PROVIDER COST STILL EXISTS. A cancelled turn's `llm_call_events`
        // rows are money we paid; not charging for them is the platform's loss,
        // and it is reported rather than hidden.
        costUsd: '0.049000',
      });
    });
  }

  it('charges a run that succeeded with warnings — the work was delivered', async () => {
    const { db } = makeDb({
      run: { ...DEFAULT_RUN, status: 'succeeded_with_warnings' },
      costUsd: '0.066405',
      calls: '9',
    });
    const billing = makeBilling();
    await new RunChargeService({ db, log: fakeLogger, billing: billing as never })
      .chargeRun({ runId: RUN_ID });
    expect(billing.deductCreditsForAction).toHaveBeenCalledTimes(1);
  });

  it('refuses quietly when the run does not exist', async () => {
    const { db } = makeDb({ run: null });
    const billing = makeBilling();
    const result = await new RunChargeService({ db, log: fakeLogger, billing: billing as never })
      .chargeRun({ runId: RUN_ID });
    expect(result).toMatchObject({ charged: false, reason: 'run_not_found' });
    expect(billing.deductCreditsForAction).not.toHaveBeenCalled();
  });

  it('surfaces an empty wallet as a refusal, not as a charge', async () => {
    const { db } = makeDb({ costUsd: '0.066405', calls: '9' });
    const billing = makeBilling({
      success: false,
      credits_deducted: 0,
      billed_via: 'monthly',
      error_code: 'NOT_ENOUGH_CREDITS',
    });
    const result = await new RunChargeService({ db, log: fakeLogger, billing: billing as never })
      .chargeRun({ runId: RUN_ID });
    expect(result).toMatchObject({
      charged: false,
      reason: 'charge_refused',
      errorCode: 'NOT_ENOUGH_CREDITS',
    });
  });
});
