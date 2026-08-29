// usage-summary.service.ts — what we PAID and what we CHARGED, side by side.
//
// TWO NUMBERS THAT MUST NEVER BE ONE. Provider cost is what the platform paid
// OpenRouter and fal.ai: `SUM(llm_call_events.cost_usd)`, in dollars, a decimal
// string because a numeric(14,6) turned into a float loses its last digits.
// Credits charged is what the USER was billed: the sum of debit rows in
// `ledger_transactions`, in credits, an integer. They are different units,
// different tables and different questions, and every row this module returns
// carries both in separate fields for exactly that reason. A single "cost"
// column would be a lie in whichever unit it picked.
//
// THE GAPS ARE THE POINT. A run can have provider cost and no credits — a
// cancelled turn is the ordinary case, and the difference is the platform's
// loss on it. A charge can have no provider cost — a compute-minutes charge is
// rent, and there is no LLM call anywhere near it. Both show up here as a row
// with a zero on one side, never as a row that is missing.
//
// SCOPING. Everything is filtered to the calling user. Provider cost comes from
// `llm_call_events.user_id`, so a call the pipeline never attributed to a user
// is not in this summary at all — that is a real hole and it is named in
// `.agent/logs.md`; `cost-reconciliation.ts` is the report that sees those.
//
// CREDITS MEANS CHARGES, NOT EVERY DEBIT. `ledger_transactions` also carries
// debits that move credits without charging for anything: a monthly reset
// discarding an unspent balance, and the debit half of a rollover carry. Both
// are bookkeeping, and summing them into "what you were charged" would report a
// user's unused allowance as spend. Only the charge types below count.

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

/**
 * The debit transaction types that are CHARGES for work or compute.
 *
 * Deliberately a list rather than "every debit": see the module header.
 * `compute_charge` is T110's, and it is the reason this list is worth having in
 * one place — rent and generations are both charges, and neither is the other.
 */
const CHARGE_TRANSACTION_TYPES = [
  'generation_charge',
  'revision_charge',
  'bugfix_charge',
  'mobile_generation_charge',
  'app_store_submission_charge',
  'play_store_submission_charge',
  'payg_overflow_charge',
  'compute_charge',
] as const;

/** Rows whose charge could not be attributed to a run or a workspace. */
const UNATTRIBUTED = '(unattributed)';

export type UsagePeriod = 'day' | 'week' | 'month' | 'quarter' | 'all';

const PERIOD_DAYS: Record<Exclude<UsagePeriod, 'all'>, number> = {
  day: 1,
  week: 7,
  month: 30,
  quarter: 90,
};

/**
 * Parse `?period=`. Unknown values resolve to `month` rather than erroring: a
 * dashboard querystring is not an API contract, and a 400 for a typo in a URL
 * a human typed is worse than a default the response states back.
 */
export function parseUsagePeriod(raw: string | undefined): UsagePeriod {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'day':
    case '24h':
      return 'day';
    case 'week':
    case '7d':
      return 'week';
    case 'quarter':
    case '90d':
      return 'quarter';
    case 'all':
      return 'all';
    default:
      return 'month';
  }
}

/** One line of the summary — a run, a workspace, or a day. */
export interface UsageSummaryRow {
  /** Run id, workspace id, or `YYYY-MM-DD`. */
  key: string;
  /** The workspace a run belongs to, when the grouping is by run. */
  workspaceId: string | null;
  /** What we PAID providers, USD, decimal string. Never conflated with credits. */
  providerCostUsd: string;
  /** How many metered LLM calls made that cost. */
  llmCalls: number;
  /** What the USER was charged, in credits. */
  creditsCharged: number;
  /** How many charge rows make up `creditsCharged`. */
  chargeEvents: number;
}

export interface UsageSummary {
  period: UsagePeriod;
  /** ISO instant the window opens at, or null for `all`. */
  since: string | null;
  until: string;
  totals: {
    providerCostUsd: string;
    llmCalls: number;
    creditsCharged: number;
    chargeEvents: number;
  };
  byRun: UsageSummaryRow[];
  byWorkspace: UsageSummaryRow[];
  byDay: UsageSummaryRow[];
}

interface CostGroupRow {
  key: string | null;
  workspace_id: string | null;
  provider_cost_usd: string;
  llm_calls: number;
}

interface CreditGroupRow {
  key: string | null;
  credits_charged: number;
  charge_events: number;
}

/** Sum decimal strings without going through a float. Cents-safe to 6dp. */
function addUsd(a: string, b: string): string {
  const micro = (s: string): bigint => {
    const [whole = '0', frac = ''] = s.replace('-', '').split('.');
    const padded = (frac + '000000').slice(0, 6);
    const sign = s.trim().startsWith('-') ? -1n : 1n;
    return sign * (BigInt(whole) * 1_000_000n + BigInt(padded));
  };
  const total = micro(a) + micro(b);
  const neg = total < 0n;
  const abs = neg ? -total : total;
  return `${neg ? '-' : ''}${abs / 1_000_000n}.${(abs % 1_000_000n).toString().padStart(6, '0')}`;
}

/**
 * Merge the cost side and the credit side of one grouping into one row list.
 *
 * A FULL OUTER JOIN in TypeScript, and it has to be: a key present on only one
 * side is the interesting case, not an error. Ordered by provider cost
 * descending, then credits, so the expensive things are at the top of whichever
 * column the reader cares about.
 */
function merge(costs: CostGroupRow[], credits: CreditGroupRow[]): UsageSummaryRow[] {
  const byKey = new Map<string, UsageSummaryRow>();
  const take = (key: string): UsageSummaryRow => {
    let row = byKey.get(key);
    if (!row) {
      row = {
        key,
        workspaceId: null,
        providerCostUsd: '0.000000',
        llmCalls: 0,
        creditsCharged: 0,
        chargeEvents: 0,
      };
      byKey.set(key, row);
    }
    return row;
  };

  for (const c of costs) {
    const row = take(c.key ?? UNATTRIBUTED);
    row.providerCostUsd = addUsd(row.providerCostUsd, c.provider_cost_usd);
    row.llmCalls += Number(c.llm_calls);
    if (c.workspace_id) row.workspaceId = c.workspace_id;
  }
  for (const c of credits) {
    const row = take(c.key ?? UNATTRIBUTED);
    row.creditsCharged += Number(c.credits_charged);
    row.chargeEvents += Number(c.charge_events);
  }

  return [...byKey.values()].sort(
    (a, b) =>
      Number(b.providerCostUsd) - Number(a.providerCostUsd) ||
      b.creditsCharged - a.creditsCharged ||
      a.key.localeCompare(b.key),
  );
}

export class UsageSummaryService {
  constructor(
    private readonly db: Pool,
    private readonly log: FastifyBaseLogger,
  ) {}

  async getSummary(userId: string, period: UsagePeriod, now: Date = new Date()): Promise<UsageSummary> {
    const since =
      period === 'all'
        ? null
        : new Date(now.getTime() - PERIOD_DAYS[period] * 24 * 60 * 60 * 1000);

    // One parameter list for all six queries. `$2` is nullable and every WHERE
    // spells the window as `($2::timestamptz IS NULL OR … >= $2)`, so `all`
    // needs no second copy of any statement.
    const args = [userId, since, CHARGE_TRANSACTION_TYPES as unknown as string[]];

    const [costByRun, creditsByRun, costByWorkspace, creditsByWorkspace, costByDay, creditsByDay] =
      await Promise.all([
        // PROVIDER COST BY RUN. `run_id` is TEXT and is not always a uuid — the
        // assistant surface writes `assist:<id>` — so nothing here casts it.
        this.db.query<CostGroupRow>(
          `SELECT e.run_id AS key,
                  MAX(e.workspace_id) AS workspace_id,
                  SUM(e.cost_usd)::text AS provider_cost_usd,
                  COUNT(*)::int AS llm_calls
             FROM llm_call_events e
            WHERE e.user_id = $1
              AND ($2::timestamptz IS NULL OR e.created_at >= $2)
            GROUP BY e.run_id`,
          args.slice(0, 2),
        ),
        // CREDITS BY RUN — from the LEDGER, which is where the money actually
        // moved, not from `usage_events` (its twin, written in the same
        // transaction, but not the record of the debit).
        this.db.query<CreditGroupRow>(
          `SELECT lt.reference_id::text AS key,
                  SUM(lt.amount_credits)::int AS credits_charged,
                  COUNT(*)::int AS charge_events
             FROM ledger_transactions lt
            WHERE lt.user_id = $1
              AND lt.direction = 'debit'
              AND lt.transaction_type = ANY($3::text[])
              AND lt.reference_type = 'run'
              AND ($2::timestamptz IS NULL OR lt.created_at >= $2)
            GROUP BY lt.reference_id`,
          args,
        ),
        this.db.query<CostGroupRow>(
          `SELECT e.workspace_id AS key,
                  e.workspace_id AS workspace_id,
                  SUM(e.cost_usd)::text AS provider_cost_usd,
                  COUNT(*)::int AS llm_calls
             FROM llm_call_events e
            WHERE e.user_id = $1
              AND ($2::timestamptz IS NULL OR e.created_at >= $2)
            GROUP BY e.workspace_id`,
          args.slice(0, 2),
        ),
        // CREDITS BY WORKSPACE. A run charge resolves its workspace through
        // `runs`; a compute charge already names one. The join is on
        // `reference_type = 'run'` so a workspace-referencing row cannot match
        // a run by accident.
        this.db.query<CreditGroupRow>(
          `SELECT COALESCE(
                    r.workspace_id::text,
                    CASE WHEN lt.reference_type = 'workspace' THEN lt.reference_id::text END
                  ) AS key,
                  SUM(lt.amount_credits)::int AS credits_charged,
                  COUNT(*)::int AS charge_events
             FROM ledger_transactions lt
             LEFT JOIN runs r
                    ON lt.reference_type = 'run' AND r.id = lt.reference_id
            WHERE lt.user_id = $1
              AND lt.direction = 'debit'
              AND lt.transaction_type = ANY($3::text[])
              AND ($2::timestamptz IS NULL OR lt.created_at >= $2)
            GROUP BY 1`,
          args,
        ),
        this.db.query<CostGroupRow>(
          `SELECT to_char(date_trunc('day', COALESCE(e.call_ts, e.created_at)), 'YYYY-MM-DD') AS key,
                  NULL::text AS workspace_id,
                  SUM(e.cost_usd)::text AS provider_cost_usd,
                  COUNT(*)::int AS llm_calls
             FROM llm_call_events e
            WHERE e.user_id = $1
              AND ($2::timestamptz IS NULL OR e.created_at >= $2)
            GROUP BY 1`,
          args.slice(0, 2),
        ),
        this.db.query<CreditGroupRow>(
          `SELECT to_char(date_trunc('day', lt.created_at), 'YYYY-MM-DD') AS key,
                  SUM(lt.amount_credits)::int AS credits_charged,
                  COUNT(*)::int AS charge_events
             FROM ledger_transactions lt
            WHERE lt.user_id = $1
              AND lt.direction = 'debit'
              AND lt.transaction_type = ANY($3::text[])
              AND ($2::timestamptz IS NULL OR lt.created_at >= $2)
            GROUP BY 1`,
          args,
        ),
      ]);

    const byRun = merge(costByRun.rows, creditsByRun.rows);
    const byWorkspace = merge(costByWorkspace.rows, creditsByWorkspace.rows);
    // Days read newest-first; the other two stay sorted by size.
    const byDay = merge(costByDay.rows, creditsByDay.rows).sort((a, b) =>
      b.key.localeCompare(a.key),
    );

    // Totals come off the DAY grouping rather than the run grouping, because
    // every charge has a day and not every charge has a run.
    const totals = byDay.reduce(
      (acc, row) => ({
        providerCostUsd: addUsd(acc.providerCostUsd, row.providerCostUsd),
        llmCalls: acc.llmCalls + row.llmCalls,
        creditsCharged: acc.creditsCharged + row.creditsCharged,
        chargeEvents: acc.chargeEvents + row.chargeEvents,
      }),
      { providerCostUsd: '0.000000', llmCalls: 0, creditsCharged: 0, chargeEvents: 0 },
    );

    this.log.debug(
      { user_id: userId, period, runs: byRun.length, workspaces: byWorkspace.length },
      'usage_summary_built',
    );

    return {
      period,
      since: since ? since.toISOString() : null,
      until: now.toISOString(),
      totals,
      byRun,
      byWorkspace,
      byDay,
    };
  }
}
