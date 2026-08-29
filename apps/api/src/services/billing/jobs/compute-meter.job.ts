// compute-meter.job.ts — a running workspace costs money; charge for it.
//
// Until T110 the only thing on this platform that ever cost a user credits was
// an LLM call. A workspace container is the other half of the bill: it holds
// memory, a node_modules tree, a dev server and a preview for as long as it is
// up, whether or not anybody is prompting it. The inactivity reaper stops one
// after 15 idle minutes (T046/T073a), which bounds the leak — it does not bill
// for the time before it.
//
// THE UNIT IS THE INTERVAL, NOT THE MINUTE. Every
// COMPUTE_METER_INTERVAL_MINUTES, each container in `status = 'running'` costs
// its owner COMPUTE_CREDITS_PER_INTERVAL. Wall-clock minutes would need a
// last-billed-at cursor per container and a decision about what happens to the
// partial interval a restart interrupts; a fixed grid needs neither, because
// the interval a charge belongs to is a function of the clock alone.
//
// IDEMPOTENCE IS THE WHOLE DESIGN. The key is
// `compute:{workspaceId}:{intervalStart}` where `intervalStart` is the UTC
// epoch floored to the interval — the same string on every worker, every tick
// and every restart inside that interval. `WalletService.deductCredits` probes
// for a settled `usage_events` row on that key inside the transaction, after
// the wallet row is locked FOR UPDATE, and migration 0009 puts a UNIQUE index
// under it. So:
//   • the API restarting three times in one interval charges once,
//   • two workers ticking in the same second charge once,
//   • a tick that runs twice because the interval is shorter than the tick
//     drift charges once.
// None of that needs a lease, a lock table or a leader election.
//
// AN EMPTY WALLET DOES NOT STOP A CONTAINER. That was considered and rejected
// for this task: billing deciding to kill a workspace is a product decision
// with a user-visible failure mode (your preview dies mid-sentence), and it
// belongs with the reaper's policy, not in a credit deduction. An interval
// nobody can pay for is logged as `compute_charge_unpaid` and left as a debt —
// visible, unpaid, and recorded as a finding rather than silently forgiven.

import type { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

import { BillingService } from '../billing.service.js';
import { loadComputeMeterConfigFromEnv } from '../../../config/env/billing.js';

export interface ComputeMeterReport {
  /** ISO instant the billed interval starts at — the second half of every key. */
  intervalStart: string;
  intervalMinutes: number;
  creditsPerInterval: number;
  /** Running containers seen this tick. */
  candidates: number;
  /** Charges that moved credits. */
  charged: number;
  /** Charges the probe replayed — this interval was already paid for. */
  replayed: number;
  /** Intervals nobody could pay for. Debt, not forgiveness. */
  unpaid: number;
  /** Deductions that threw. */
  failed: number;
  /** Credits actually debited this tick. */
  creditsCharged: number;
}

interface RunningWorkspaceRow {
  workspace_id: string;
  user_id: string | null;
}

/**
 * The instant the interval containing `now` begins, as an ISO string.
 *
 * Floored against the UTC epoch rather than against process start, which is the
 * property the whole idempotency scheme rests on: two workers that booted
 * minutes apart must agree on the interval's name without talking to each
 * other. Exported because it is the thing worth testing directly.
 */
export function intervalStartFor(now: Date, intervalMinutes: number): string {
  const intervalMs = intervalMinutes * 60_000;
  return new Date(Math.floor(now.getTime() / intervalMs) * intervalMs).toISOString();
}

/** The key one workspace's one interval is unique on. */
export function computeIdempotencyKey(workspaceId: string, intervalStart: string): string {
  return `compute:${workspaceId}:${intervalStart}`;
}

/**
 * One tick of the compute meter.
 *
 * Returns a report rather than throwing, in the same shape the other scheduler
 * jobs use, so a caller that logs it gets the whole tick in one line.
 */
export async function runComputeMeter(
  db: Pool,
  log: FastifyBaseLogger,
  now: Date = new Date(),
): Promise<ComputeMeterReport> {
  const cfg = loadComputeMeterConfigFromEnv();
  const report: ComputeMeterReport = {
    intervalStart: '',
    intervalMinutes: cfg.intervalMinutes,
    creditsPerInterval: cfg.creditsPerInterval,
    candidates: 0,
    charged: 0,
    replayed: 0,
    unpaid: 0,
    failed: 0,
    creditsCharged: 0,
  };

  // Either knob at zero switches the meter off. Checked before the query so a
  // disabled meter costs one branch, not a table scan.
  if (cfg.intervalMinutes <= 0 || cfg.creditsPerInterval <= 0) return report;

  const intervalStart = intervalStartFor(now, cfg.intervalMinutes);
  report.intervalStart = intervalStart;

  // RUNNING, and only running. `provisioning` is a container being built —
  // billing it would charge for our own latency. `resuming` is one being
  // brought back and is charged from the interval it is up in. `stopped`,
  // `failed` and `destroyed` hold nothing.
  //
  // The owner is `project_containers.user_id` when it is set, and the
  // workspace's owner otherwise: the column is nullable on rows that predate
  // it, and the rent is owed by whoever owns the workspace either way.
  const { rows } = await db.query<RunningWorkspaceRow>(
    `SELECT pc.project_id AS workspace_id,
            COALESCE(pc.user_id, w.user_id) AS user_id
       FROM project_containers pc
       JOIN workspaces w ON w.id = pc.project_id
      WHERE pc.status = 'running'`,
  );
  report.candidates = rows.length;
  if (rows.length === 0) return report;

  const billingSvc = new BillingService(db, log);

  for (const row of rows) {
    if (!row.user_id) {
      log.warn({ workspace_id: row.workspace_id }, 'compute_charge_skipped_no_owner');
      continue;
    }
    const idempotencyKey = computeIdempotencyKey(row.workspace_id, intervalStart);
    try {
      const result = await billingSvc.deductCreditsForAction(
        row.user_id,
        {
          action_type: 'compute_minutes',
          // `usage_events.workspace_id`. There is no run and no generation —
          // this charge is the workspace's, and `run_id` stays NULL so nothing
          // downstream can mistake rent for work a run did.
          project_id: row.workspace_id,
        },
        {
          idempotencyKey,
          reference: { type: 'workspace', id: row.workspace_id },
          metadata: {
            interval_start: intervalStart,
            interval_minutes: cfg.intervalMinutes,
          },
        },
      );

      if (!result.success) {
        report.unpaid++;
        // The debt, named. Nothing is stopped and nothing is forgiven — see the
        // header. `credits_owed` is what this interval would have cost.
        log.warn(
          {
            workspace_id: row.workspace_id,
            user_id: row.user_id,
            interval_start: intervalStart,
            credits_owed: cfg.creditsPerInterval,
            error_code: result.error_code,
          },
          'compute_charge_unpaid',
        );
        continue;
      }

      if (result.already_deducted === true) {
        report.replayed++;
        continue;
      }

      report.charged++;
      report.creditsCharged += result.credits_deducted;
      log.info(
        {
          workspace_id: row.workspace_id,
          user_id: row.user_id,
          interval_start: intervalStart,
          credits: result.credits_deducted,
          billed_via: result.billed_via,
        },
        'compute_charged',
      );
    } catch (err: unknown) {
      report.failed++;
      log.error(
        { err, workspace_id: row.workspace_id, interval_start: intervalStart },
        'compute_charge_failed',
      );
    }
  }

  log.info({ ...report }, 'compute_meter_tick');
  return report;
}
