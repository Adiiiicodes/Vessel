// Scheduler plugin — registers periodic billing jobs.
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

import fp from 'fastify-plugin';
import { hostname } from 'node:os';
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

async function schedulerPlugin(fastify: FastifyInstance): Promise<void> {
  const workerId = `core-${hostname()}-${process.pid}`;

  // ── B2: monthly PAYG cron (hourly tick, work is idempotent) ────────────────
  const monthlyTick = (): void => {
    void runMonthlyPaygBilling(fastify.db, fastify.log).catch((err: unknown) => {
      fastify.log.error({ err }, 'monthly_payg_job_unhandled_error');
    });
  };
  const monthlyInterval = setInterval(monthlyTick, MONTHLY_PAYG_INTERVAL_MS);

  // ── Subscription expiry + rollover-credit sweep (hourly tick) ──────────────
  const subscriptionExpiryTick = (): void => {
    void runSubscriptionExpiry(fastify.db, fastify.log).catch((err: unknown) => {
      fastify.log.error({ err }, 'subscription_expiry_job_unhandled_error');
    });
  };
  const subscriptionExpiryInterval = setInterval(
    subscriptionExpiryTick,
    SUBSCRIPTION_EXPIRY_INTERVAL_MS,
  );


  // ── Abandoned-checkout sweep (5-minute tick) ──────────────────────────────
  const abandonedCheckoutTick = (): void => {
    void runAbandonedCheckoutSweep(
      fastify.db,
      fastify.log,
      ABANDONED_CHECKOUT_STALE_MS,
    ).catch((err: unknown) => {
      fastify.log.error({ err }, 'abandoned_checkout_job_unhandled_error');
    });
  };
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
  const janitorTick = (): void => {
    void janitor.runOnce().catch((err: unknown) => {
      fastify.log.error({ err }, 'projects_janitor_unhandled_error');
    });
  };
  const janitorInterval = setInterval(janitorTick, PROJECTS_JANITOR_INTERVAL_MS);

  // ── Generation-attachment orphan GC (30-minute tick) ───────────────────────
  const attachmentJanitor = new AttachmentJanitor(
    fastify.attachmentService.getRepository(),
    fastify.storageService,
    fastify.log,
    ATTACHMENT_ORPHAN_TTL_MS,
  );
  const attachmentJanitorTick = (): void => {
    void attachmentJanitor.runOnce().catch((err: unknown) => {
      fastify.log.error({ err }, 'attachment_janitor_unhandled_error');
    });
  };
  const attachmentJanitorInterval = setInterval(attachmentJanitorTick, ATTACHMENT_JANITOR_INTERVAL_MS);

  // ── Container inactivity reaper (2-minute tick) ────────────────────────────
  const containerReaperTick = (): void => {
    const containerSvc = fastify.containerService;
    if (!containerSvc) return;
    // Reconcile first so the inactivity check sees accurate Docker state, then
    // STOP (not remove — T046) anything idle past the threshold, then sweep any
    // container stranded 'provisioning' by a gen that threw/cancelled/timed-out
    // before finalize (the running-only reapers above cannot see those, and they
    // leak a whole container).
    //
    // What decides "idle" is `last_active_at`, and since T047 that clock has two
    // sources: preview traffic through the proxy, and the workspace heartbeat a
    // client sends whether or not a preview is open.
    void containerSvc
      .reconcileContainerStates()
      .catch((err: unknown) => fastify.log.warn({ err }, 'sandbox_reconcile_error'))
      .then(() => containerSvc.stopInactiveContainers())
      .catch((err: unknown) => fastify.log.warn({ err }, 'sandbox_inactivity_stop_error'))
      .then(() => containerSvc.reapStaleProvisioningContainers())
      .catch((err: unknown) => fastify.log.warn({ err }, 'sandbox_stale_provisioning_reap_error'));
  };
  const containerReaperInterval = setInterval(containerReaperTick, CONTAINER_REAPER_INTERVAL_MS);

  // ── Workspace compute meter (T110) ────────────────────────────────────────
  const computeMeterCfg = loadComputeMeterConfigFromEnv();
  const computeMeterEnabled =
    computeMeterCfg.intervalMinutes > 0 && computeMeterCfg.creditsPerInterval > 0;
  const computeMeterTick = (): void => {
    void runComputeMeter(fastify.db, fastify.log).catch((err: unknown) => {
      fastify.log.error({ err }, 'compute_meter_unhandled_error');
    });
  };
  const computeMeterInterval = computeMeterEnabled
    ? setInterval(computeMeterTick, computeMeterTickMs(computeMeterCfg.intervalMinutes))
    : null;

  fastify.log.info(
    {
      workerId,
      monthlyIntervalMs: MONTHLY_PAYG_INTERVAL_MS,
      projectsJanitorIntervalMs: PROJECTS_JANITOR_INTERVAL_MS,
      containerReaperIntervalMs: CONTAINER_REAPER_INTERVAL_MS,
      computeMeterEnabled,
      computeMeterIntervalMinutes: computeMeterCfg.intervalMinutes,
      computeCreditsPerInterval: computeMeterCfg.creditsPerInterval,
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
  });
}

export default fp(schedulerPlugin, {
  name: 'scheduler-plugin',
  dependencies: ['database', 'redis'],
});
