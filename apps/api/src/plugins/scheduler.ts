// Scheduler plugin — registers periodic billing, janitor and retention jobs.
//
// EVERY TICK BELOW RUNS ON EXACTLY ONE INSTANCE (T114). This plugin is loaded by
// every API process, so until T114 each job ran once per process per tick — five
// times over, in the PM2 cluster the source shipped, and once per container
// here. `withLeaderLock` (utils/leader-lock.ts) is now wrapped around every tick
// body: a Postgres session advisory lock for mutual exclusion, plus a claim on
// `scheduler_jobs` so two instances with staggered timers cannot each take their
// own tick of the same interval. A tick that loses either logs at debug and does
// nothing. The jobs keep their own idempotency — see LEADER_DUE_FRACTION below
// and the note on the compute meter.
//
// 1. Monthly PAYG cron (BILLING_FIXES.md B2) — runs `runMonthlyPaygBilling`
//    once per hour. The job itself is gated on `current_period_end <= now`, so
//    running it more frequently is safe (idempotent thanks to the unique
//    index on (subscription_id, billing_period_end)). A coarser hourly tick
//    avoids "missed cron firing" issues during deploys/restarts that strict
//    midnight-of-the-1st scheduling would suffer from.
//
// 2. Retry poller (BILLING_FIXES.md B7) — runs every 10 seconds claiming
//    rows from `billing_event_retries` whose `not_before` has elapsed.
//
// 3. Projects janitor (spec 12.4) — runs every 5 minutes, flipping any
//    `projects` row stuck at `status='generating'` for > 60 minutes (the
//    real STUCK_THRESHOLD_MS default in janitor.job.ts — overridable via
//    PROJECTS_JANITOR_STUCK_MIN; this comment previously said 30, stale) to
//    `failed` / `failed_pipeline`. Catches crashes / kills that bypass
//    onStreamEnd. Container-state-aware: a row backed by a still-running
//    generation or a live serving container is skipped/reconciled instead of
//    force-failed — see janitor.job.ts.
//
// 4. Compute meter (T110) — charges every RUNNING workspace container's owner
//    COMPUTE_CREDITS_PER_INTERVAL once per COMPUTE_METER_INTERVAL_MINUTES. It
//    lives here for the same reason the container reaper does: this plugin is
//    always loaded, and a meter that only runs in some deployments bills some
//    users. The tick fires TWICE per interval on purpose — the charge is keyed
//    `compute:{workspaceId}:{intervalStart}` and the second tick replays rather
//    than debiting, so an extra tick costs a query and buys immunity to drift,
//    where a missed one costs the interval.
//
//    THAT DOUBLE TICK IS ALSO WHAT MAKES THE LEADER LOCK SAFE HERE. Electing a
//    leader means a dead leader loses ticks, and losing the only tick of an
//    interval would silently stop billing for it. Because the meter ticks at
//    half the billing interval, a takeover costs at most one tick and the
//    surviving instance still charges inside the same interval — under the same
//    idempotency key, so a leader that comes back does not double-charge.
//
// 5. Retention sweep (T114) — hourly. Prunes `generation_events` past the replay
//    horizon, expired `sessions`, stale `workspace_sessions` and long-expired
//    `file_locks`. It does NOT touch `usage_events` or `ledger_transactions`;
//    services/ops/retention.job.ts carries that decision and its reasoning.

import fp from 'fastify-plugin';
import type { FastifyInstance } from 'fastify';
import { runMonthlyPaygBilling } from '../services/billing/jobs/monthly-payg-billing.job.js';
import { runSubscriptionExpiry } from '../services/billing/jobs/subscription-expiry.job.js';
import { runAbandonedCheckoutSweep } from '../services/billing/jobs/abandoned-checkout.job.js';
import { ProjectsJanitor } from '../services/project/jobs/janitor.job.js';
import { ProjectsRepository } from '../services/project/project.repository.js';
import { AttachmentJanitor } from '../services/generation/jobs/attachment-janitor.job.js';
import { ATTACHMENT_ORPHAN_TTL_MS } from '../services/generation/attachment.service.js';
import { runComputeMeter } from '../services/billing/jobs/compute-meter.job.js';
import { loadComputeMeterConfigFromEnv } from '../config/env/billing.js';
import { runRetention } from '../services/ops/retention.job.js';
import { loadRetentionConfigFromEnv } from '../config/env/retention.js';
import { withLeaderLock, SCHEDULER_INSTANCE_ID } from '../utils/leader-lock.js';

const MONTHLY_PAYG_INTERVAL_MS = 60 * 60 * 1000;
// Subscription expiry + credit-rollover sweep. Hourly, same reasoning as the
// PAYG tick: the job is gated on `current_period_end <= now` and is idempotent,
// so a coarse tick is safe and avoids missed-firing around deploys.
//
// NOTE: this job existed but had NO CALLER ANYWHERE — it had never run. That
// meant expired subscriptions were never flipped out of 'active', and (once
// PM5 landed) carried rollover credits would never expire either. Registering
// it here is a bug fix, not just new wiring.
const SUBSCRIPTION_EXPIRY_INTERVAL_MS = 60 * 60 * 1000;
// Abandoned-checkout sweep. Much finer than the hourly billing jobs on purpose:
// this one is what stops a user being LOCKED OUT of buying anything (a stuck
// `pending` row trips the one-non-terminal-subscription-per-user index), so the
// window between "checkout went wrong" and "billing page works again" should be
// minutes, not an hour. The work is idempotent and reads the gateway only for
// rows already past ABANDONED_CHECKOUT_STALE_MS, so a 5-minute tick is cheap.
const ABANDONED_CHECKOUT_INTERVAL_MS = 5 * 60 * 1000;
const ABANDONED_CHECKOUT_STALE_MS = 30 * 60 * 1000;
const PROJECTS_JANITOR_INTERVAL_MS = 5 * 60 * 1000;
// Generation-attachment orphan GC (BACKEND.md entry 8) — the TTL is ~24h, so a
// half-hour tick is plenty; no reason to poll as aggressively as the projects
// janitor above, which reaps stuck-mid-run rows.
const ATTACHMENT_JANITOR_INTERVAL_MS = 30 * 60 * 1000;
// Container inactivity reaper: reconcile state, then stop+remove any project
// container idle past CONTAINER_INACTIVITY_STOP_MINUTES (default 15). Lives here
// (always-loaded scheduler) rather than only in the kafka plugin, which is not
// loaded in Kafka-less deployments — so without this the reaper never runs and
// generation containers leak forever holding a preview. Idempotent.
const CONTAINER_REAPER_INTERVAL_MS = 2 * 60 * 1000;
// Compute meter tick. HALF the billing interval, floored at 30s: the charge is
// idempotent per interval, so an early tick replays and a late one loses the
// interval entirely. Ticking twice is the cheap side of that asymmetry.
function computeMeterTickMs(intervalMinutes: number): number {
  return Math.max(30_000, Math.floor((intervalMinutes * 60_000) / 2));
}

/**
 * How much of a job's interval must elapse before the fleet may take the next
 * tick, as a fraction of that interval.
 *
 * NOT 1.0, and this is the number the whole election turns on. `setInterval`
 * fires at the interval plus event-loop drift, while `scheduler_jobs` measures
 * from the moment the previous run STARTED — so a gate of exactly one interval
 * is a gate the leader itself fails, on every other tick, for ever. 0.9 leaves a
 * 10% margin for drift.
 *
 * The cost of the margin is the case it also permits: two instances whose timers
 * are 90-100% of an interval apart could both take a tick inside one interval.
 * Every job here is idempotent per item, which is what makes that an acceptable
 * upper bound rather than a bug — and the observed behaviour, with two instances
 * booted a minute apart, is one run per interval.
 */
const LEADER_DUE_FRACTION = 0.9;

async function schedulerPlugin(fastify: FastifyInstance): Promise<void> {
  const workerId = `core-${SCHEDULER_INSTANCE_ID}`;

  /**
   * Wrap a tick body in the leader lock and hand back the `setInterval`
   * callback.
   *
   * The body keeps its own `.catch` — the per-job error keys below are what the
   * logs have always said — so a failing job still releases the lock and still
   * stamps `last_finished_at`. The `.catch` out here is for the lock itself:
   * a database that cannot answer `pg_try_advisory_lock` must not turn into an
   * unhandled rejection on a timer.
   */
  const leaderTick = (
    job: string,
    intervalMs: number,
    body: () => Promise<unknown>,
  ): (() => void) => {
    const minIntervalMs = Math.floor(intervalMs * LEADER_DUE_FRACTION);
    return (): void => {
      void withLeaderLock(fastify.db, job, body, {
        minIntervalMs,
        log: fastify.log,
      }).catch((err: unknown) => {
        fastify.log.error({ err, job }, 'scheduler_leader_lock_error');
      });
    };
  };

  // ── B2: monthly PAYG cron (hourly tick, work is idempotent) ────────────────
  const monthlyTick = leaderTick('monthly_payg_billing', MONTHLY_PAYG_INTERVAL_MS, () =>
    runMonthlyPaygBilling(fastify.db, fastify.log).catch((err: unknown) => {
      fastify.log.error({ err }, 'monthly_payg_job_unhandled_error');
    }),
  );
  const monthlyInterval = setInterval(monthlyTick, MONTHLY_PAYG_INTERVAL_MS);

  // ── Subscription expiry + rollover-credit sweep (hourly tick) ──────────────
  const subscriptionExpiryTick = leaderTick(
    'subscription_expiry',
    SUBSCRIPTION_EXPIRY_INTERVAL_MS,
    () =>
      runSubscriptionExpiry(fastify.db, fastify.log).catch((err: unknown) => {
        fastify.log.error({ err }, 'subscription_expiry_job_unhandled_error');
      }),
  );
  const subscriptionExpiryInterval = setInterval(
    subscriptionExpiryTick,
    SUBSCRIPTION_EXPIRY_INTERVAL_MS,
  );


  // ── Abandoned-checkout sweep (5-minute tick) ──────────────────────────────
  const abandonedCheckoutTick = leaderTick(
    'abandoned_checkout',
    ABANDONED_CHECKOUT_INTERVAL_MS,
    () =>
      runAbandonedCheckoutSweep(
        fastify.db,
        fastify.log,
        ABANDONED_CHECKOUT_STALE_MS,
      ).catch((err: unknown) => {
        fastify.log.error({ err }, 'abandoned_checkout_job_unhandled_error');
      }),
  );
  const abandonedCheckoutInterval = setInterval(
    abandonedCheckoutTick,
    ABANDONED_CHECKOUT_INTERVAL_MS,
  );


  // (B7 retry-poller removed in demolition — Kafka surface; Wave-2 will rebuild
  //  durable billing event processing.)

  // ── 12.4: projects janitor (5-minute tick) ─────────────────────────────────
  const janitorRepo = new ProjectsRepository(fastify.db);
  // Container-state-aware deps (both optional — see janitor.job.ts): the
  // active-gen binding lives on the same redis this plugin already depends on
  // (dependencies: ['database', 'redis'] below); the container-state lookup
  // reuses the sandbox container service's Redis-cache getState, same as
  // OnStreamEnd's getContainerState wiring in generation.routes.ts /
  // project.routes.ts.
  const janitor = new ProjectsJanitor(
    janitorRepo,
    fastify.log,
    fastify.redis,
    fastify.containerService
      ? (projectId: string) => fastify.containerService.getState(projectId)
      : undefined,
  );
  const janitorTick = leaderTick('projects_janitor', PROJECTS_JANITOR_INTERVAL_MS, () =>
    janitor.runOnce().catch((err: unknown) => {
      fastify.log.error({ err }, 'projects_janitor_unhandled_error');
    }),
  );
  const janitorInterval = setInterval(janitorTick, PROJECTS_JANITOR_INTERVAL_MS);

  // ── Generation-attachment orphan GC (30-minute tick) ───────────────────────
  const attachmentJanitor = new AttachmentJanitor(
    fastify.attachmentService.getRepository(),
    fastify.storageService,
    fastify.log,
    ATTACHMENT_ORPHAN_TTL_MS,
  );
  const attachmentJanitorTick = leaderTick(
    'attachment_janitor',
    ATTACHMENT_JANITOR_INTERVAL_MS,
    () =>
      attachmentJanitor.runOnce().catch((err: unknown) => {
        fastify.log.error({ err }, 'attachment_janitor_unhandled_error');
      }),
  );
  const attachmentJanitorInterval = setInterval(attachmentJanitorTick, ATTACHMENT_JANITOR_INTERVAL_MS);

  // ── Container inactivity reaper (2-minute tick) ────────────────────────────
  //
  // Its per-project `pg_try_advisory_xact_lock` (container.service.ts
  // `withProjectLock`) STAYS under the leader lock. It guards a different thing:
  // the leader lock stops a second INSTANCE starting the sweep, and the project
  // lock stops two concurrent dehydrations of one shared volume — which a
  // manually-triggered stop, or a single instance with the leader lock disabled,
  // can still produce.
  const containerReaperTick = leaderTick('container_reaper', CONTAINER_REAPER_INTERVAL_MS, () => {
    const containerSvc = fastify.containerService;
    if (!containerSvc) return Promise.resolve();
    // Reconcile first so the inactivity check sees accurate Docker state, then
    // STOP (not remove — T046) anything idle past the threshold, then sweep any
    // container stranded 'provisioning' by a gen that threw/cancelled/timed-out
    // before finalize (the running-only reapers above cannot see those, and they
    // leak a whole container).
    //
    // What decides "idle" is `last_active_at`, and since T047 that clock has two
    // sources: preview traffic through the proxy, and the workspace heartbeat a
    // client sends whether or not a preview is open.
    return containerSvc
      .reconcileContainerStates()
      .catch((err: unknown) => fastify.log.warn({ err }, 'sandbox_reconcile_error'))
      .then(() => containerSvc.stopInactiveContainers())
      .catch((err: unknown) => fastify.log.warn({ err }, 'sandbox_inactivity_stop_error'))
      .then(() => containerSvc.reapStaleProvisioningContainers())
      .catch((err: unknown) => fastify.log.warn({ err }, 'sandbox_stale_provisioning_reap_error'));
  });
  const containerReaperInterval = setInterval(containerReaperTick, CONTAINER_REAPER_INTERVAL_MS);

  // ── Workspace compute meter (T110) ────────────────────────────────────────
  const computeMeterCfg = loadComputeMeterConfigFromEnv();
  const computeMeterEnabled =
    computeMeterCfg.intervalMinutes > 0 && computeMeterCfg.creditsPerInterval > 0;
  const computeMeterTickMsValue = computeMeterTickMs(computeMeterCfg.intervalMinutes);
  const computeMeterTick = leaderTick('compute_meter', computeMeterTickMsValue, () =>
    runComputeMeter(fastify.db, fastify.log).catch((err: unknown) => {
      fastify.log.error({ err }, 'compute_meter_unhandled_error');
    }),
  );
  const computeMeterInterval = computeMeterEnabled
    ? setInterval(computeMeterTick, computeMeterTickMsValue)
    : null;

  // ── Retention sweep (T114) ────────────────────────────────────────────────
  const retentionCfg = loadRetentionConfigFromEnv();
  const retentionIntervalMs = retentionCfg.intervalMinutes * 60_000;
  const retentionTick = leaderTick('retention', retentionIntervalMs, () =>
    runRetention(fastify.db, fastify.log, retentionCfg).catch((err: unknown) => {
      fastify.log.error({ err }, 'retention_job_unhandled_error');
    }),
  );
  const retentionInterval =
    retentionIntervalMs > 0 ? setInterval(retentionTick, retentionIntervalMs) : null;

  fastify.log.info(
    {
      workerId,
      instanceId: SCHEDULER_INSTANCE_ID,
      leaderElected: true,
      monthlyIntervalMs: MONTHLY_PAYG_INTERVAL_MS,
      projectsJanitorIntervalMs: PROJECTS_JANITOR_INTERVAL_MS,
      containerReaperIntervalMs: CONTAINER_REAPER_INTERVAL_MS,
      computeMeterEnabled,
      computeMeterIntervalMinutes: computeMeterCfg.intervalMinutes,
      computeCreditsPerInterval: computeMeterCfg.creditsPerInterval,
      retentionIntervalMs,
      eventsRetentionDays: retentionCfg.eventsRetentionDays,
    },
    'scheduler_plugin_initialized',
  );

  fastify.addHook('onClose', async () => {
    clearInterval(monthlyInterval);
    clearInterval(subscriptionExpiryInterval);
    clearInterval(abandonedCheckoutInterval);
    clearInterval(janitorInterval);
    clearInterval(attachmentJanitorInterval);
    clearInterval(containerReaperInterval);
    if (computeMeterInterval) clearInterval(computeMeterInterval);
    if (retentionInterval) clearInterval(retentionInterval);
  });
}

export default fp(schedulerPlugin, {
  name: 'scheduler-plugin',
  dependencies: ['database', 'redis'],
});
