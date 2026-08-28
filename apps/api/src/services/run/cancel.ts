// STOP — every way a user can press it, and the escalation behind it.
//
// Cancelling reaches this service from three directions that know different
// things: a generation id, a project id, and a request that landed on a
// different PM2 worker from the one running the turn. That is why the abort
// controllers live in a Redis-backed registry on the SERVICE rather than in a
// route closure — a route closure is reachable from exactly one of the three.
//
// Asking politely is the first move and not the last. The in-container agent
// polls `engine:cancel:<projectId>`, the opencode sessions are aborted upstream
// so the provider stops billing for tokens nobody will read, and an escalation
// is scheduled in case the turn is wedged somewhere that does not check either.

import type { SandboxPipelineService } from '../sandbox/pipeline.service.js';
import { GENERATION_PROJECT_BINDING_TTL_SECONDS } from './prepare.js';

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type CancelDeps = Pick<
  SandboxPipelineService,
  | 'cancelMobileLaneWatcher'
  | 'cancelRegistry'
  | 'config'
  | 'container'
  | 'log'
  | 'projectsRepo'
  | 'redis'
>;

/**
 * Tear down a project's container on cancel — stops + removes it regardless of
 * status (a mid-clone/mid-build container is recorded as 'provisioning', which
 * the inactivity reaper ignores, so it must be removed explicitly or it leaks).
 * Idempotent: a no-op when there is no project_containers row.
 */
export async function releaseProjectContainer(deps: CancelDeps, projectId: string): Promise<void> {
  // Belt-and-suspenders: the watcher's own staleness check would notice this
  // within one poll interval anyway (getState no longer matches once the row
  // is destroyed), but cancel it immediately here rather than leaving it to
  // poll a container we already know is gone.
  deps.cancelMobileLaneWatcher(projectId);
  await deps.container.deleteProjectContainer(projectId);
}

/**
 * Resolve the project's currently-active generationId (the inverse of
 * getProjectIdForGeneration). Written at prepare time and cleared on a
 * terminal cancel; the binding's TTL bounds staleness. Returns null when no
 * generation is in flight for the project.
 */
export async function getActiveGenerationForProject(deps: CancelDeps, projectId: string): Promise<string | null> {
  return deps.redis.get(`project:${projectId}:active_gen`);
}

/** Resolve projectId for a given generationId (stored during provisioning). */
export async function getProjectIdForGeneration(deps: CancelDeps, generationId: string): Promise<string | null> {
  return deps.redis.get(`gen:${generationId}:project`);
}

/**
 * Ask the in-container agent to abort its live session(s).
 *
 * Cancelling used to be purely local: flip the container state and drop the
 * SSE stream. Dropping an SSE stream does NOT abort an opencode session — the
 * agent keeps driving the model, and keeps spending, long after the user
 * clicked Stop. `POST /session/:id/abort` is the only thing that actually
 * stops the work.
 *
 * A project can hold more than one session (the per-platform `astra_sessions`
 * map for a dual web+mobile run), so every id is aborted, not just the scalar
 * pointer. Best-effort and non-throwing throughout: the container-state flip
 * is authoritative, this is what makes the cancel real.
 *
 * Returns the number of sessions successfully aborted (for logging/tests).
 */
export async function abortAgentSessions(
  deps: CancelDeps,
  projectId: string,
  generationId: string,
  containerId: string,
): Promise<number> {
  const endpoints = await deps.container.getContainerEndpoints(containerId).catch((err: unknown) => {
    deps.log.warn({ err, projectId, generationId, containerId }, 'cancel_agent_endpoint_failed');
    return null;
  });
  if (!endpoints) {
    deps.log.warn({ projectId, generationId, containerId }, 'cancel_agent_endpoint_unresolved');
    return 0;
  }

  const record = deps.projectsRepo
    ? await deps.projectsRepo.getAstraSession(projectId).catch((err: unknown) => {
        deps.log.warn({ err, projectId, generationId }, 'cancel_agent_session_lookup_failed');
        return null;
      })
    : null;

  const sessionIds = new Set<string>();
  if (record?.astraSessionId) sessionIds.add(record.astraSessionId);
  for (const id of Object.values(record?.sessions ?? {})) {
    if (id) sessionIds.add(id);
  }
  if (sessionIds.size === 0) {
    // Nothing to abort: a run cancelled before the agent opened a session.
    deps.log.info({ projectId, generationId, containerId }, 'cancel_agent_no_session');
    return 0;
  }

  let aborted = 0;
  for (const sessionId of sessionIds) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(
        `http://${endpoints.host}:${endpoints.ports.agent}/session/${encodeURIComponent(sessionId)}/abort`,
        { method: 'POST', signal: ctrl.signal },
      );
      if (res.ok) {
        aborted += 1;
        deps.log.info({ projectId, generationId, sessionId }, 'cancel_agent_session_aborted');
      } else {
        deps.log.warn({ projectId, generationId, sessionId, status: res.status }, 'cancel_agent_session_abort_rejected');
      }
    } catch (err) {
      deps.log.warn({ err, projectId, generationId, sessionId }, 'cancel_agent_session_abort_failed');
    } finally {
      clearTimeout(timer);
    }
  }
  return aborted;
}

/**
 * Grace-then-escalate backstop for cancelEnginePipeline, for a task wedged
 * in an uncancellable native call so even the container's direct
 * `task.cancel()` (CancelledError injection) doesn't land. Waits out a short
 * grace window, then escalates.
 *
 * If the task is STILL live after the grace window, re-issue the agent abort.
 *
 * It used to dehydrate FIRST, so the partial /app reached the project volume
 * before the kill and a stopped run's files stayed inspectable. Since ADR-0002
 * that copy buys nothing — /app IS the volume, so the partial work is already
 * durable — and it does harm: it is a self-copy whose staging swap transiently
 * removes every top-level entry of the volume, `.next` included, from under a
 * dev server that is very likely still serving the last good preview (T106b).
 * Removed, exactly as the `cancelled` branch in runGenerationInWarmContainer
 * was. Best-effort and fully non-throwing throughout.
 */
export async function escalateCancelIfStillRunning(
  deps: CancelDeps,
  containerId: string,
  projectId: string,
  generationId: string,
): Promise<void> {
  // Grace window before escalating — the cancel above is normally enough, and
  // hard-killing a workspace that is still mid-write is worse than waiting.
  await new Promise((resolve) => setTimeout(resolve, 15_000));

  deps.log.warn({ projectId, generationId, containerId }, 'cancel_escalation_grace_expired');
  // NO DEHYDRATE (ADR-0002 / T106b) — see the doc comment above. The partial
  // /app is the volume, so it is already inspectable after the kill.
  deps.log.info({ projectId, generationId, containerId }, 'cancel_escalation_work_already_on_volume');
  // Second abort attempt. `POST /session/:id/abort` is idempotent, and the
  // first one can legitimately miss: the agent may not have registered the
  // session yet when Stop was clicked. Until T009 this branch called
  // reapStrayEngineProcesses — which that task deleted, leaving a bare
  // `pkill_done` log that killed nothing while reporting success.
  const aborted = await abortAgentSessions(deps, projectId, generationId, containerId).catch(
    (err: unknown) => {
      deps.log.warn({ err, projectId, generationId, containerId }, 'cancel_escalation_abort_failed');
      return 0;
    },
  );
  deps.log.warn({ projectId, generationId, containerId, aborted }, 'cancel_escalation_complete');
}

/**
 * Fire-and-forget the grace-then-escalate backstop.
 *
 * Extracted because it used to be reachable ONLY after a successful POST to
 * the retired engine service — which always failed, so the whole backstop had
 * quietly become dead code. That is what let a stopped run keep spending: the
 * cancel route returned early and nothing ever killed the run.
 *
 * The thing worth escalating to is the kill, which needs a containerId and
 * nothing else.
 */
export function scheduleCancelEscalation(
  deps: CancelDeps,
  containerId: string | null,
  projectId: string,
  generationId: string,
): void {
  if (!containerId) return;
  void escalateCancelIfStillRunning(deps, containerId, projectId, generationId).catch((err: unknown) => {
    deps.log.warn({ err, projectId, generationId, containerId }, 'cancel_escalation_unexpected_failure');
  });
}

/**
 * Marks a generation as cancelled so that:
 * 1. finalizeAfterGeneration skips the npm install / dev-server startup if the
 *    a late completion callback arrives after the user cancelled (checks
 *    EITHER the container-status cache OR the gen:<id>:cancelled marker below
 *    — see item 2).
 * 2. Any status endpoint reflects the cancellation immediately (unless
 *    preserved — see opts.preservePreview).
 *
 * A `gen:<generationId>:cancelled` marker is ALWAYS written first,
 * independent of what happens to the container-status cache. This is the
 * durable, generation-scoped record of "this generation was cancelled" —
 * it used to live ONLY in the container-status cache (setState({status:
 * 'cancelled'})), which conflated a generation-lifecycle fact with a
 * container-lifecycle fact: the preview proxy serves only when the cache
 * says status==='running' && port (preview-proxy.server.ts:137-150), so
 * that single write 503'd a container that was still up and fine.
 *
 * `opts.preservePreview` (set by the two client-close handlers in
 * generation.routes.ts — a close is NOT necessarily a real disconnect; see
 * their comments) skips the cache downgrade when the container is provably
 * wired and serving (cached status 'running' + a truthy port): the marker
 * above already carries the cancellation, so finalizeAfterGeneration still
 * skips correctly, and the healthy preview is left alone. Every OTHER
 * caller (explicit cancel routes, cancelEnginePipeline, early-cancel-during-
 * provisioning) omits opts and keeps the original unconditional downgrade —
 * those really do mean "kill it".
 *
 * This is intentionally non-throwing — cancellation is best-effort.
 */
export async function cancelGeneration(
  deps: CancelDeps,
  projectId: string,
  generationId: string,
  opts?: { preservePreview?: boolean },
): Promise<void> {
  // TTL mirrors the gen:<id>:project binding (GENERATION_PROJECT_BINDING_TTL_SECONDS,
  // defined above) — both keys are bound to the same generationId's lifecycle.
  // Fall back to the container TTL config in the (currently hypothetical)
  // case that constant goes away.
  const cancelMarkerTtlSeconds =
    GENERATION_PROJECT_BINDING_TTL_SECONDS || deps.config.docker.containerTtlMinutes * 60;

  // STOP THE ENGINE FIRST, before any await that can fail.
  //
  // This is the step web run-4 never got: the project-keyed cancel route
  // lives in a different file from the generation route's AbortController
  // map, so it wrote the markers below and nothing else — opencode ran on for
  // 14 more minutes and $0.50. Aborting the registered controller is what
  // reaches `runAstraOverHttp`, which turns it into `client.abort(sessionId)`
  // (the opencode session-abort endpoint) plus an abort of the blocking
  // prompt POST, and is what every gate/repair loop's `abortSignal?.aborted`
  // check reads between iterations.
  //
  // Returns false when this process does not own the run (PM2 cluster: the
  // cancel landed on another worker). The `gen:<id>:cancelled` marker written
  // below is the cross-process path — the owning worker's registry poll picks
  // it up within one poll period.
  const signalled = deps.cancelRegistry.abortLocal(generationId);
  deps.log.info({ projectId, generationId, signalled }, 'cancel_engine_abort_signalled');

  try {
    await deps.redis.setex(`gen:${generationId}:cancelled`, cancelMarkerTtlSeconds, '1');
    // ENGINE-READABLE cooperative-cancel flag. The in-container react_agent
    // polls `engine:cancel:{projectId}` each loop iteration (same Redis — the
    // container's REDIS_URL is injected by core-services) and stops before the
    // next LLM call. Project-keyed because the engine agent has project_id, not
    // generationId. It's cleared at generation start (runGenerationInWarmContainer)
    // so a stale flag can't cancel a fresh run; the TTL is a backstop.
    await deps.redis.setex(`engine:cancel:${projectId}`, cancelMarkerTtlSeconds, '1');
  } catch (err) {
    // Non-fatal — the container-status cache write below (or its
    // preservePreview skip) is the primary signal; this marker is a backstop
    // for finalizeAfterGeneration when preview was preserved.
    deps.log.warn({ err, projectId, generationId }, 'cancel_marker_write_failed');
  }

  try {
    let previewPreserved = false;
    if (opts?.preservePreview) {
      const current = await deps.container.getState(projectId);
      if (current?.status === 'running' && current.port) {
        previewPreserved = true;
      }
    }
    if (previewPreserved) {
      // The container is genuinely up and serving — do NOT downgrade the
      // status cache (that's what 503s a healthy preview). The marker
      // above already recorded the cancellation for finalizeAfterGeneration.
      deps.log.info({ projectId, generationId }, 'generation_cancelled_preview_preserved');
    } else {
      await deps.container.setState(projectId, {
        status: 'cancelled',
        stoppedAt: Date.now(),
      });
      deps.log.info({ projectId, generationId }, 'generation_cancelled');
    }
  } catch (err) {
    // Non-fatal — TTL-based expiry will clean up state eventually
    deps.log.warn({ err, projectId, generationId }, 'cancel_state_update_failed');
  }
  // Clear the project→active-generation binding so a subsequent project-keyed
  // cancel reports no_active_generation instead of re-resolving this dead
  // generationId. Only clear when it still points at THIS generation — a newer
  // generation may already have overwritten it. Best-effort.
  try {
    const active = await deps.redis.get(`project:${projectId}:active_gen`);
    if (active === generationId) {
      await deps.redis.del(`project:${projectId}:active_gen`);
    }
  } catch (err) {
    deps.log.warn({ err, projectId, generationId }, 'project_active_gen_clear_failed');
  }
}

/**
 * Shared cancel mechanism used by both cancel routes (the generationId-keyed
 * POST /generate/plan/:generationId/cancel and the projectId-keyed
 * POST /projects/:id/cancel). Flips the container state to 'cancelled' (so a
 * late finalize is skipped) and tells the host-side Anton to kill the detached
 * pipeline task (LLM calls + SSH sessions). Best-effort and non-throwing: the
 * container-state flip is the authoritative stop signal, and the
 * grace-then-escalate backstop is the insurance behind it.
 */
export async function cancelEnginePipeline(deps: CancelDeps, projectId: string, generationId: string): Promise<void> {
  await cancelGeneration(deps, projectId, generationId);

  // Persist the terminal project status as a user-abort. The live streaming
  // handler also writes this when its abort fires (warm path), but a
  // project-keyed cancel can't reach that handler's in-process AbortController,
  // so the engine run may end as a premature stream-close (→ failed_pipeline)
  // instead. Setting it here makes the cancel authoritative regardless of how
  // the stream observes the kill. Best-effort; projectsRepo is optional.
  if (deps.projectsRepo) {
    await deps.projectsRepo
      .updateOnTermination(projectId, { status: 'ready', termination_reason: 'aborted_by_user' })
      .catch((err: unknown) => {
        deps.log.warn({ err, projectId, generationId }, 'cancel_project_status_update_failed');
      });
  }

  // There used to be a POST to a separate engine HTTP service here. That
  // service no longer exists — its image was deleted in P4 and its client in
  // T009 — so the call could only ever fail, and the `engine_unreachable`
  // note it produced made a SUCCESSFUL cancel look like a failed one to the
  // caller. What actually stops a run is the container-state flip above plus
  // the escalation backstop below, which needs a containerId and nothing else.
  const containerState = await deps.container.getState(projectId).catch((err: unknown) => {
    deps.log.warn({ err, projectId, generationId }, 'cancel_container_state_lookup_failed');
    return null;
  });
  const containerId = containerState?.containerId ?? null;

  // Tell the agent to stop. Everything above is bookkeeping on OUR side — it
  // makes the run look cancelled without the model ever hearing about it.
  if (containerId) await abortAgentSessions(deps, projectId, generationId, containerId);

  scheduleCancelEscalation(deps, containerId, projectId, generationId);
}
