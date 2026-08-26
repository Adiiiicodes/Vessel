// Project / sandbox domain Prometheus metrics.
//
// Declared at module scope so the same instances are shared across every
// call site (onStreamEnd, ContainerService.resumeContainer, etc). They
// auto-register with the shared metrics registry on import — the global
// metrics plugin emits them via GET /metrics.
//
// Spec section 12.4.

import {
    makeCounter,
    makeGauge,
    makeHistogram,
} from '../../plugins/metrics.registry.js';

/**
 * Total number of projects (excluding hard-deleted). Updated periodically by
 * the janitor; not incremented per-request to avoid double counting.
 *
 * TODO: gauges currently unused — no caller updates them yet. The janitor can
 * be extended to refresh them via a `countByStatus()` repo method in a later
 * pass. Kept declared so the exposition format already advertises them.
 */
export const projectsTotal = makeGauge(
    'projects_total',
    'Total number of projects (excluding hard-deleted)',
);

export const containersRunningTotal = makeGauge(
    'containers_running_total',
    'Number of project containers currently in status=running',
);

export const containersStoppedTotal = makeGauge(
    'containers_stopped_total',
    'Number of project containers currently in status=stopped',
);

/**
 * Generations terminated, grouped by termination reason. Incremented in
 * `OnStreamEnd.handle()` after the reason is known.
 */
export const generationsTerminatedTotal = makeCounter(
    'generations_terminated_total',
    'Generations grouped by termination reason',
    ['reason'],
);

/**
 * Workspace (/app → project volume) dehydration failures on stop/hibernate,
 * grouped by outcome: 'retry' (a failed attempt that will be retried) and
 * 'exhausted' (all attempts failed — the container is marked failed, not
 * cleanly stopped, so a resume never silently rehydrates a stale volume).
 */
export const dehydrationFailuresTotal = makeCounter(
    'sandbox_dehydration_failures_total',
    'Workspace dehydration failures on stop/hibernate, by outcome',
    ['outcome'],
);

/**
 * Container resume duration in seconds (docker start → healthy). Recorded
 * around `ContainerService.resumeContainer()`. Buckets cover the typical
 * 0.5s–30s range; longer resumes fall into the +Inf bucket.
 */
export const resumeDurationSeconds = makeHistogram(
    'resume_duration_seconds',
    'Container resume duration (docker start → healthy)',
    [],
    [0.5, 1, 2, 5, 10, 30],
);
