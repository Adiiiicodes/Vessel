// RESUME — bringing a workspace that already exists back to life, and admitting
// when it cannot be.
//
// A resume is a boot with a history: the volume is hydrated back into `/app`,
// node_modules is a symlink into a read-only template that has to be
// reconciled, and the layout has to be re-DETECTED rather than assumed, because
// a project can have become dual since the last time anyone looked.
//
// THE PART THAT MATTERS IS THE ADMISSION. `chooseDevServer` never throws — with
// no strategy it returns an inert `{ command: '', label: 'none' }` — and this
// path used to turn that into a bare `null`. The caller could not tell it from
// "the preview is merely slow", so it logged a warning and reported SUCCESS: the
// container recorded as running, no project row ever reaching a terminal state,
// and the client sitting on "Starting your preview…" forever. That is the
// infinite-boot loop on partial and import runs, and `WorkspaceNotBootableError`
// plus `failUnbootableWorkspace` are the answer to it.
//
// The two watchers are bounded and SEPARATE registries on purpose: a dual
// project can have a mobile-lane watcher and a late primary-preview watcher at
// once, and arming one must never cancel the other.

import {
  renderTimeline,
  summarizeTimeline,
} from '../sandbox/resume-timeline.js';
import { buildMobilePreviewUrl, buildPreviewUrl } from '../../utils/preview-url.util.js';
import { isWorkspaceNotBootableError } from '../sandbox/workspace-bootable.js';
import type { SandboxPipelineService } from '../sandbox/pipeline.service.js';

/**
 * FIX-1a — bounds on the late-registration mobile-lane watcher. 10 minutes is
 * generous relative to the observed 42-161s PER ATTEMPT cold Metro re-bundle
 * (several attempts, plus the heal loop's own restarts, can plausibly exceed
 * the primary 180s readiness budget without indicating a truly dead lane);
 * bounded so a genuinely broken lane still goes terminal instead of polling
 * forever. 12s between polls is cheap (one `GET /` on the host) and frequent
 * enough that the user doesn't wait much past the moment Metro actually binds.
 */
const MOBILE_LANE_WATCHER_MAX_MS = 10 * 60_000;
const MOBILE_LANE_WATCHER_POLL_MS = 12_000;

/**
 * FIX-A4 — sentinel-prefixed dev-server process probe.
 *
 * The "is this lane still alive?" question is asked from paths whose `exec` is
 * frequently a stub, so the answer must not be inferable from arbitrary output:
 * every matched `ps` line is prefixed with this token and ONLY prefixed lines
 * count. An exec that returns something else (or nothing) reads as "not alive",
 * which is the conservative direction — it latches the failure exactly as before.
 */
const DEV_PROC_SENTINEL = 'MD_DEVPROC ';

/** `ps` for a live dev server/bundler, prefixing each hit with DEV_PROC_SENTINEL. */
function buildDevServerAliveProbe(): string {
  return (
    "ps aux | grep -E '[e]xpo start|[m]etro|[n]ext dev|[n]ext-server|[n]pm run dev|[v]ite|[p]ython3 -m http.server' " +
    `| head -5 | sed 's|^|${DEV_PROC_SENTINEL}|' || true`
  );
}

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type ResumeBootDeps = Pick<
  SandboxPipelineService,
  | 'armMobileLaneWatcher'
  | 'bootPreviewBestEffort'
  | 'config'
  | 'container'
  | 'latePreviewWatchers'
  | 'log'
  | 'makeExec'
  | 'mobileLaneWatchers'
  | 'probePreviewPortHealthy'
  | 'projectsRepo'
  | 'reachableHost'
  | 'resumeTimelines'
  | 'timedStep'
  | 'volumes'
>;

/**
 * Which layout a RESUMED workspace actually has, decided AFTER hydrate.
 *
 * A DUAL (web+mobile) project lays its two apps out as `/app/website` +
 * `/app/mobile-app`, so a resume that boots from `/app` finds no package.json
 * there — `chooseDevServer` returns the 'none' strategy and the resume yields
 * no preview at all. The `projects.engine` row is the DECLARED source of truth
 * ('both'), but it can be null or stale for a project whose engine was never
 * written back, so the hydrated filesystem gets the final say: the app dirs
 * that are actually on disk are the ones we can boot.
 *
 * Degraded-safe — any probe failure reports the single `/app` layout, which is
 * exactly the pre-existing behaviour.
 */
export async function detectResumeLayout(
  deps: ResumeBootDeps,
  containerId: string,
  projectId: string,
): Promise<{
  isDual: boolean;
  webDir: string;
  mobileDir: string | null;
  /**
   * The cloned repo's OWN backend workspace, hoisted to a sibling by the
   * restructure. Reported (and persisted by the dehydrate, which now enumerates
   * `backend` as an app root) but NOT booted: the platform boots the companion
   * `<appDir>/server` it generated itself, and starting a user's arbitrary
   * backend is a separate concern from getting the layout right.
   */
  backendDir: string | null;
}> {
  let hasWebsiteDir = false;
  let hasMobileDir = false;
  let hasBackendDir = false;
  try {
    const out = await deps.makeExec(containerId)(
      'if [ -f /app/website/package.json ]; then echo HAS_WEBSITE; fi; ' +
        'if [ -f /app/mobile-app/package.json ]; then echo HAS_MOBILE_APP; fi; ' +
        'if [ -d /app/backend ]; then echo HAS_BACKEND; fi; ' +
        'echo LAYOUT_PROBE_DONE',
    );
    hasWebsiteDir = out.includes('HAS_WEBSITE');
    hasMobileDir = out.includes('HAS_MOBILE_APP');
    hasBackendDir = out.includes('HAS_BACKEND');
  } catch (err) {
    deps.log.warn({ err, projectId, containerId }, 'resume_layout_probe_failed');
  }
  let declaredDual = false;
  if (deps.projectsRepo) {
    const engine = await deps.projectsRepo.getEngine(projectId).catch((err: unknown) => {
      deps.log.warn({ err, projectId }, 'resume_get_engine_failed');
      return null;
    });
    declaredDual = engine === 'both';
  }
  // Both dirs present IS the dual layout. The declared engine can't override
  // the probe in either direction: claiming 'both' for a volume that restored
  // only one app dir would point the boot at a directory that isn't there, and
  // a stale non-'both' row must not cost a real dual project its previews.
  const isDual = hasWebsiteDir && hasMobileDir;
  if (declaredDual !== isDual) {
    deps.log.warn(
      { projectId, containerId, declaredDual, hasWebsiteDir, hasMobileDir, hasBackendDir },
      'resume_layout_disagrees_with_project_engine',
    );
  }
  return {
    isDual,
    // Independent of `isDual` on purpose: a project whose website restored but
    // whose mobile half did not still boots its web preview from /app/website.
    webDir: hasWebsiteDir ? '/app/website' : '/app',
    mobileDir: hasMobileDir ? '/app/mobile-app' : null,
    backendDir: hasBackendDir ? '/app/backend' : null,
  };
}

/** Idempotent — a no-op when no watcher is running for this project. */
export function cancelMobileLaneWatcher(deps: ResumeBootDeps, projectId: string): void {
  const ac = deps.mobileLaneWatchers.get(projectId);
  if (ac) {
    ac.abort();
    deps.mobileLaneWatchers.delete(projectId);
  }
}

/**
 * Mark a project FAILED because its workspace produced no preview on ANY lane —
 * either nothing was bootable (`WorkspaceNotBootableError`) or the dev server
 * never became ready inside its readiness budget.
 *
 * Called from BOTH terminal checks: the resume path's (after hydrate) and the
 * GENERATION path's in finalizeGeneration. Both need the same outcome — with
 * nothing serving there is nothing for the client to poll into, so the row must
 * be terminal or the UI spins on "Starting your preview…" forever.
 *
 * Best-effort exactly like the cancel path's terminal write: `projectsRepo` is
 * optional on this service, and a repository failure must never turn a
 * degraded-but-live run into a thrown one. The log line is the backstop when
 * the write itself is what failed.
 */
export async function failUnbootableWorkspace(
  deps: ResumeBootDeps,
  projectId: string,
  containerId: string,
  webDir: string,
  cause: unknown,
): Promise<void> {
  deps.log.error(
    { err: cause, projectId, containerId, webDir },
    'workspace_not_bootable_failing_project',
  );
  if (!deps.projectsRepo) return;
  await deps.projectsRepo
    .updateOnTermination(projectId, {
      status: 'failed',
      termination_reason: 'workspace_not_bootable_generation_failed',
    })
    .catch((err: unknown) => {
      deps.log.warn({ err, projectId, containerId }, 'unbootable_status_update_failed');
    });
}

/**
 * FIX-A4 — is a dev server / bundler still RUNNING inside this container?
 *
 * Only lines carrying DEV_PROC_SENTINEL count, so an `exec` that returns
 * something unrelated can never be mistaken for a live process. "No" is the
 * conservative answer and preserves the pre-fix behaviour (latch immediately),
 * so every failure mode here degrades toward the old semantics rather than
 * toward a project that never reaches a terminal state.
 */
export async function devServerProcessAlive(deps: ResumeBootDeps, containerId: string): Promise<boolean> {
  try {
    const out = await deps.makeExec(containerId)(buildDevServerAliveProbe());
    return out
      .split('\n')
      .some((line) => line.startsWith(DEV_PROC_SENTINEL) && line.length > DEV_PROC_SENTINEL.length);
  } catch {
    return false;
  }
}

/**
 * FIX-A4 — bounded late-registration watcher for the PRIMARY preview port,
 * the web/mobile-only counterpart to `armMobileLaneWatcher`'s dual-lane one.
 *
 * Registers the preview the instant the port answers (and reverses any
 * previously-written unbootable latch on the project row, so the failure is
 * not permanent), or writes the terminal failure itself when its own deadline
 * passes — the latch is DEFERRED, never dropped. Kept in its own registry so
 * arming it can never cancel a dual project's mobile-lane watcher, which polls
 * a different port for a different lane.
 *
 * Every tick re-reads the live ContainerState first and self-cancels when it
 * no longer owns the container (a stop/reap, or a fresh resume with a new
 * containerId), exactly as the mobile-lane watcher does.
 */
export function armLatePreviewWatcher(
  deps: ResumeBootDeps,
  projectId: string,
  containerId: string,
  previewPort: number,
  opts: { maxWaitMs?: number; pollIntervalMs?: number } = {},
): void {
  deps.latePreviewWatchers.get(projectId)?.abort();
  const ac = new AbortController();
  deps.latePreviewWatchers.set(projectId, ac);
  const maxWaitMs = opts.maxWaitMs ?? MOBILE_LANE_WATCHER_MAX_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? MOBILE_LANE_WATCHER_POLL_MS;
  const deadline = Date.now() + maxWaitMs;

  void (async (): Promise<void> => {
    try {
      while (Date.now() < deadline && !ac.signal.aborted) {
        const state = await deps.container.getState(projectId).catch(() => null);
        if (!state || state.containerId !== containerId) {
          deps.log.info({ projectId, containerId }, 'preview_late_watcher_stale_stop');
          return;
        }
        if (await deps.probePreviewPortHealthy(await deps.reachableHost(containerId), previewPort)) {
          if (ac.signal.aborted) return;
          const previewUrl = buildPreviewUrl(projectId, previewPort, {
            hostSuffix: deps.config.preview.hostSuffix,
            publicScheme: deps.config.preview.publicScheme,
            previewBaseUrl: deps.config.docker.previewBaseUrl,
            previewHost: deps.config.docker.previewHost,
          });
          await deps.container
            .setState(projectId, {
              status: 'running',
              containerId,
              port: previewPort,
              startedAt: Date.now(),
              previewUrl,
            })
            .catch((err: unknown) =>
              deps.log.warn({ err, projectId }, 'preview_late_watcher_state_write_failed'),
            );
          // Reversible latch: only a row still carrying the unbootable reason
          // is corrected, so a run that failed for any OTHER reason keeps its
          // own verdict.
          const corrected = deps.projectsRepo
            ? await deps.projectsRepo
                .clearUnbootableTermination(projectId)
                .catch((err: unknown) => {
                  deps.log.warn({ err, projectId }, 'preview_late_watcher_latch_clear_failed');
                  return false;
                })
            : false;
          deps.log.info(
            { projectId, containerId, previewPort, previewUrl, corrected },
            'preview_late_watcher_registered',
          );
          return;
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
      if (!ac.signal.aborted) {
        // Deadline passed with nothing serving — NOW the workspace really is
        // unbootable, so write the terminal state that was deferred earlier.
        deps.log.warn(
          { projectId, containerId, previewPort, maxWaitMs },
          'preview_late_watcher_deadline_exceeded',
        );
        await failUnbootableWorkspace(
          deps,
          projectId,
          containerId,
          '/app',
          new Error(`preview never answered on port ${previewPort} within ${maxWaitMs}ms`),
        );
      }
    } catch (err) {
      deps.log.warn({ err, projectId, containerId }, 'preview_late_watcher_probe_failed');
    } finally {
      if (deps.latePreviewWatchers.get(projectId) === ac) {
        deps.latePreviewWatchers.delete(projectId);
      }
    }
  })();
}

/**
 * FIX-A3/A4 — the gate in front of `failUnbootableWorkspace`.
 *
 * A readiness budget expiring is a statement about a DEADLINE, not about the
 * app. Production run 2d464e3b latched
 * `workspace_not_bootable_failing_project` on a mobile generation whose Expo
 * server answered 200 seconds later and is answering still — the readiness
 * wait had killed a Metro cold-bundle at 37.3%. Two cheap checks separate that
 * case from a genuinely dead workspace:
 *
 *   1. Probe the port once more. The app very often came up in the gap between
 *      the throw and this line.
 *   2. Ask whether a dev server is still RUNNING. If it is, the honest state is
 *      "preview pending", not "failed" — the supervised launch keeps bundling
 *      after the caller stops waiting on it — so hand the lane to a bounded
 *      background watcher (the same shape `armMobileLaneWatcher` already uses
 *      for the dual mobile lane on resume) that registers it the instant it
 *      answers and only latches if its own deadline passes.
 *
 * `WorkspaceNotBootableError` is exempt and latches immediately: no strategy
 * matched, so no amount of waiting invents one.
 *
 * @returns true when the caller must NOT fail the project row.
 */
export async function deferUnbootableLatch(
  deps: ResumeBootDeps,
  spec: {
    projectId: string;
    containerId: string;
    previewPort: number;
    cause: unknown;
  },
): Promise<boolean> {
  if (isWorkspaceNotBootableError(spec.cause)) return false;
  const healthyNow = await deps.probePreviewPortHealthy(
    await deps.reachableHost(spec.containerId),
    spec.previewPort,
  );
  const alive = healthyNow || (await devServerProcessAlive(deps, spec.containerId));
  if (!alive) return false;
  deps.log.warn(
    { projectId: spec.projectId, containerId: spec.containerId, previewPort: spec.previewPort, healthyNow },
    'preview_late_pending_not_latching_failure',
  );
  armLatePreviewWatcher(deps, spec.projectId, spec.containerId, spec.previewPort);
  return true;
}

/**
 * FIX-1a — bounded late-registration watcher for a dual project's mobile lane.
 *
 * `waitForDevServerReady`'s 180s budget is right for the common case, but a
 * cold Metro re-bundle on a fresh resume container has been observed taking
 * 42-161s PER ATTEMPT — comfortably able to blow the budget without the lane
 * being dead, because `bootPreviewBestEffort`'s launch is SUPERVISED
 * (launchSupervisedDevServer / dev-server.sh): the `expo start --web` process
 * keeps running (and restarting on crash) after the caller here gives up
 * waiting on it. Resume must not block on that — the web lane's UX is
 * unchanged — so instead of leaving `mobilePreviewUrl` null forever, keep
 * polling the host-published port in the background and register the lane
 * the INSTANT it answers. This mirrors the P1 web early-register pattern
 * (earlyRegisterPreviewWhenHealthy), just triggered from the LATE side of a
 * failed readiness wait instead of the early side of a fresh boot.
 *
 * At most one watcher runs per project (`mobileLaneWatchers`, keyed by
 * projectId): arming a new one cancels whatever was still running — see
 * cancelMobileLaneWatcher, called both here and up front in
 * hydrateAndBootPreview. There is no separate hook into the container
 * stop/reap paths (stopContainerForInactivity / stopProjectContainer /
 * deleteProjectContainer, all in container.service.ts, none of which this
 * service reaches into): every tick re-reads the live ContainerState FIRST
 * and self-cancels the moment it no longer matches the container this
 * watcher was armed for — a stop/reap (status flips off 'running') or a
 * fresh resume (a new containerId) both make that true within one poll
 * interval. That bounds the leak to MOBILE_LANE_WATCHER_POLL_MS, not to the
 * container's lifetime, and the outer MOBILE_LANE_WATCHER_MAX_MS deadline
 * bounds it further even if nothing ever stops the container at all.
 */
export function armMobileLaneWatcher(
  deps: ResumeBootDeps,
  projectId: string,
  containerId: string,
  mobilePort: number,
  opts: { maxWaitMs?: number; pollIntervalMs?: number } = {},
): void {
  cancelMobileLaneWatcher(deps, projectId);
  const ac = new AbortController();
  deps.mobileLaneWatchers.set(projectId, ac);
  const maxWaitMs = opts.maxWaitMs ?? MOBILE_LANE_WATCHER_MAX_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? MOBILE_LANE_WATCHER_POLL_MS;
  const deadline = Date.now() + maxWaitMs;
  const laneUrl = buildMobilePreviewUrl(projectId, mobilePort, {
    hostSuffix: deps.config.preview.hostSuffix,
    publicScheme: deps.config.preview.publicScheme,
    previewBaseUrl: deps.config.docker.previewBaseUrl,
    previewHost: deps.config.docker.previewHost,
  });

  deps.container
    .setState(projectId, { mobileLane: 'starting' })
    .catch((err: unknown) =>
      deps.log.warn({ err, projectId }, 'resume_dual_mobile_watcher_state_write_failed'),
    );

  void (async (): Promise<void> => {
    try {
      while (Date.now() < deadline && !ac.signal.aborted) {
        // Staleness guard FIRST, every tick: a new resume (fresh containerId)
        // or a stop/reap (status off 'running') supersedes this watcher — the
        // newer owner (a fresh watcher, or nothing at all) is authoritative
        // now, so stop quietly without writing 'failed' over its state.
        const state = await deps.container.getState(projectId).catch(() => null);
        if (!state || state.containerId !== containerId || state.status !== 'running') {
          deps.log.info({ projectId, containerId }, 'resume_dual_mobile_watcher_stale_stop');
          return;
        }
        if (await deps.probePreviewPortHealthy(await deps.reachableHost(containerId), mobilePort)) {
          if (ac.signal.aborted) return;
          await deps.container.setState(projectId, {
            mobilePort,
            mobilePreviewUrl: laneUrl,
            mobileLane: 'ready',
          });
          deps.log.info(
            { projectId, containerId, mobilePort, mobilePreviewUrl: laneUrl },
            'resume_dual_mobile_watcher_registered',
          );
          return;
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
      if (!ac.signal.aborted) {
        deps.log.warn(
          { projectId, containerId, mobilePort, maxWaitMs },
          'resume_dual_mobile_watcher_deadline_exceeded',
        );
        await deps.container
          .setState(projectId, { mobileLane: 'failed' })
          .catch((err: unknown) =>
            deps.log.warn({ err, projectId }, 'resume_dual_mobile_watcher_state_write_failed'),
          );
      }
    } catch (err) {
      deps.log.warn({ err, projectId, containerId }, 'resume_dual_mobile_watcher_probe_failed');
    } finally {
      // Only clear the registry entry if we're still the current owner —
      // cancelMobileLaneWatcher already deleted a superseded entry itself.
      if (deps.mobileLaneWatchers.get(projectId) === ac) {
        deps.mobileLaneWatchers.delete(projectId);
      }
    }
  })();
}

/** The real body of {@link hydrateAndBootPreview}; wrapped there for timing. */
export async function hydrateAndBootPreviewInner(
  deps: ResumeBootDeps,
  containerId: string,
  projectId: string,
  userId: string,
  previewPort: number,
  backendPort?: number,
): Promise<string | null> {
  // hydrateWorkspace THROWS on a real restore failure (helper crash, broken
  // pipe, missing helper image) — let it propagate so resume rolls back rather
  // than booting a preview over a garbage /app. An EMPTY restore (fileCount 0:
  // nothing was ever persisted to the volume) is equally unbootable here, so
  // we turn it into an explicit error too — a resume must never report success
  // with a blank preview.
  // NO RESTORE ON RESUME (ADR-0002) — ONLY THE CHECK THAT MADE IT SAFE.
  //
  // `/app` IS the workspace volume, bound at container creation, so the code
  // is already there the moment the container starts. Restoring it copied the
  // volume ON TOP OF ITSELF: tar it out through a helper, chown the copy to
  // 1100, stream it back into the directory it came from. **17.4 s** of a 30 s
  // wake budget, measured on the T046 resume, to arrive at the bytes that were
  // already in place.
  //
  // Its two side effects are also obsolete. The ownership remap existed
  // because the volume stored /app as root and the sandbox could not chown
  // (T042: one owner, and CAP_CHOWN is granted). The exec-bit restore existed
  // because tar dropped the modes on the way through — there is no tar now.
  //
  // The one thing worth keeping is the guard it carried: a volume with nothing
  // in it is unbootable, and a resume must never report success over a blank
  // preview. That was never the copy's doing — it was the entry count taken
  // afterwards, which is a single `ls -A | wc -l`.
  const fileCount = await deps.timedStep(projectId, 'verify_workspace', true, () =>
    deps.volumes.countAppEntries(containerId),
  );
  if (fileCount === 0) {
    throw new Error(
      `resume: project ${projectId} has an empty /app — ` +
        `no persisted code to preview (was anything ever successfully generated?)`,
    );
  }

  // REOPEN THE SESSION DB — the single biggest lever on refinement cost.
  //
  // The warm container booted `opencode serve` against an EMPTY /app, so it is
  // holding a fresh, empty session DB open. The hydrate above just dropped the
  // project's REAL /app/.opencode/opencode.db in underneath that running
  // process, which never re-reads it. So `GET /session/:id` 404s for every
  // session this project ever had, `decideRefineSessionReuse` correctly
  // fails cold, and EVERY refinement opens a fresh session that re-reads
  // AGENTS.md and re-walks the tree before it can do anything.
  //
  // Measured on the audit seam (see session-reuse.ts): a cold session runs
  // ~54% prompt-cache hit rate against ~89% warm, and ~3.8x the uncached input
  // tokens. Paying a few seconds here buys that back on every refine for the
  // life of the project.
  //
  // `restartOpencode` has existed and been correct for a while but was called
  // from nowhere — it was wired once, its health poll timed out under load, and
  // it was removed rather than given a longer fuse. It is safe to call now
  // because it is BEST-EFFORT here: entrypoint.sh supervises the server
  // and relaunches it unconditionally, so a poll that gives up early means "not
  // back YET", not "dead". A miss costs this project's next refine a cold
  // session, which is exactly today's behaviour — never a failed resume.
  //
  // Started here and NEVER awaited on the wake path — see the note where it
  // used to be collected. It is a container process restart worth ~50 s, and
  // the only thing that needs it is the next refine, which gates itself.
  // Called through a typeof guard, not a bare `.catch()`: a container service
  // without this method (older wiring, and every test double) would throw
  // SYNCHRONOUSLY on the call itself, before there is a promise to attach a
  // catch to — so the resume would die on a best-effort optimisation.
  const opencodeRestart: Promise<boolean> =
    typeof deps.container.restartOpencode === 'function'
      ? deps.container.restartOpencode(containerId).catch((err: unknown) => {
          deps.log.warn({ err, projectId, containerId }, 'resume_opencode_restart_threw');
          return false;
        })
      : Promise.resolve(false);
  // Boot the preview BEST-EFFORT *per lane*: one slow / unhealthy dev server must
  // not ROLL BACK the resume. bootPreviewBestEffort THROWS on the 180s readiness
  // timeout, and resume once let that propagate → rollback → 'failed', so a
  // project whose preview was slow could never be resumed even though its code
  // restored fine. So each lane's failure is caught and the resume continues.
  //
  // That is per-lane tolerance, NOT unconditional success. If EVERY lane ends up
  // with no preview the workspace is not runnable at all, and the terminal check
  // after the mobile lane fails the project row instead of recording the
  // container as running — see failUnbootableWorkspace.
  // LAYOUT-AWARE from here on (FIX-DR). This used to hardcode '/app', which is
  // right for a single-engine project and WRONG for a dual one: a dual project's
  // website lives at /app/website, so chooseDevServer found no package.json at
  // /app, returned the 'none' strategy, and the resume completed with no preview
  // at all. Probe the hydrated tree and boot each half from where it actually is.
  const layout = await detectResumeLayout(deps, containerId, projectId);
  deps.log.info(
    {
      projectId,
      containerId,
      isDual: layout.isDual,
      webDir: layout.webDir,
      mobileDir: layout.mobileDir,
      backendDir: layout.backendDir,
    },
    'resume_layout_detected',
  );
  // INVALIDATE the dual mobile lane before this container is marked running. A
  // resume lands in a BRAND NEW container and Docker assigns :3001 a fresh host
  // port on every create, so any `mobilePort` carried over in the Redis state now
  // points at a dead — or worse, recycled — port. 0 is falsy, so resolveTarget
  // 503s and the client simply shows no Mobile tab. A DUAL resume re-arms it
  // below with the new container's port; a single-engine resume never does, and
  // the lane correctly stays dark until the next generation registers it.
  await deps.container
    .setState(projectId, { mobilePort: 0, mobilePreviewUrl: '' })
    .catch((err: unknown) =>
      deps.log.warn({ err, projectId }, 'resume_mobile_lane_clear_failed'),
    );
  // FIX-1a — a NEW resume supersedes whatever mobile-lane watcher a PREVIOUS
  // resume of this same project may still have running (armed below on a
  // deadline miss). Cancel it up front rather than relying solely on the
  // watcher's own staleness check (which would notice the containerId
  // mismatch on its next poll anyway) — this closes the small window where a
  // stale watcher could still overwrite this resume's freshly-cleared state.
  cancelMobileLaneWatcher(deps, projectId);
  let previewUrl: string | null = null;
  // WHY the failure is remembered rather than just logged: the catch below is
  // deliberately non-fatal (a slow preview must not roll the resume back), but
  // "non-fatal" used to mean "invisible" — the container was recorded running
  // and no row ever became terminal, so a workspace that can never boot looked
  // exactly like one that is still warming up. Keep the cause so the terminal
  // decision at the end of this method can be made once, with the mobile lane's
  // outcome also in hand.
  let webBootError: unknown = null;
  try {
    previewUrl = await deps.timedStep(projectId, 'boot_preview', true, () =>
      deps.bootPreviewBestEffort(
        containerId,
        previewPort,
        projectId,
        layout.webDir,
        true,
        backendPort,
        false,
        'web',
        false,
        undefined,
        // A WAKE RETURNS ONCE THE DEV SERVER IS LAUNCHED, not once it serves.
        // ADR-0003: 94 s of a 96.7 s wake was this wait, against 931 ms for
        // everything else the platform does. The proxy covers the compile with
        // its self-refreshing interstitial.
        false,
      ),
    );
  } catch (err) {
    webBootError = err;
    deps.log.warn(
      { err, projectId, containerId, webDir: layout.webDir },
      'resume_preview_boot_failed_continuing',
    );
  }

  // DUAL resume — re-arm the `mobile-<projectId>` lane, mirroring finalizeGeneration.
  //
  // SERIALIZED ON PURPOSE, exactly as in the generation path: this runs strictly
  // AFTER the web boot above has resolved. Both boots do a deps reconcile and a
  // first bundle inside one DOCKER_MEMORY_LIMIT-capped sandbox, and running them
  // concurrently is the documented way to get the container OOM-killed and lose
  // BOTH previews. Do not "optimize" this into a Promise.all.
  //
  // The :3001 host port is Docker-assigned at container create, so inspect is the
  // only source of truth for it. Never fatal — the website preview is already
  // live and is what the default tab shows; a miss just costs the Mobile tab.
  let mobilePreviewUrl: string | null = null;
  if (layout.isDual && layout.mobileDir) {
    const mobilePort = await deps.container.inspectMobileHostPort(containerId).catch(() => null);
    if (!mobilePort) {
      deps.log.warn({ projectId, containerId }, 'resume_dual_mobile_no_published_port');
      // No :3001 published on THIS container — terminal until the next resume
      // (a fresh container may publish it). No watcher: there is no port to poll.
      await deps.container
        .setState(projectId, { mobileLane: 'failed' })
        .catch((err: unknown) =>
          deps.log.warn({ err, projectId }, 'resume_dual_mobile_lane_state_write_failed'),
        );
    } else {
      try {
        mobilePreviewUrl = await deps.timedStep(projectId, 'boot_mobile_preview', true, () =>
          deps.bootPreviewBestEffort(
            containerId,
            mobilePort,
            projectId,
            layout.mobileDir as string,
            true,
            // No companion backend on this lane — the container has one :5000 and
            // the web lane above already owns it. Same guard as the dual generation boot.
            undefined,
            false,
            'mobile',
          ),
        );
        deps.log.info(
          { projectId, containerId, mobilePort, mobilePreviewUrl },
          'resume_dual_mobile_preview_registered',
        );
      } catch (err) {
        const expoLog = await deps.makeExec(containerId)(
          `tail -30 ${layout.mobileDir}/.expo-web.log 2>/dev/null || true`,
        ).catch(() => '');
        deps.log.warn(
          { err, projectId, containerId, mobilePort, expoWebLog: expoLog.slice(-2000) },
          'resume_dual_mobile_preview_boot_failed',
        );
        // FIX-1a — a deadline miss here is NOT necessarily a dead lane. Metro's
        // cold re-bundle on a fresh resume container has been observed taking
        // 42-161s PER ATTEMPT (well past readyOpts' 180s budget once deps +
        // hydrate + a couple of heal cycles are accounted for), yet the
        // supervised `expo start --web` process is still very much alive and
        // bundling in the background after bootPreviewBestEffort's caller gives
        // up on it. Resume itself must not block on that (the web lane's UX is
        // unchanged), so hand the lane to a bounded background watcher instead
        // of abandoning it — see armMobileLaneWatcher.
        //
        // EXCEPT when there is provably no dev-server strategy at all
        // (WorkspaceNotBootableError — /app/mobile-app isn't an Expo app, or
        // has none): no amount of waiting produces a strategy that doesn't
        // exist, so that case is terminal immediately instead of burning a
        // 10-minute watcher on it.
        if (isWorkspaceNotBootableError(err)) {
          await deps.container
            .setState(projectId, { mobileLane: 'failed' })
            .catch((e: unknown) =>
              deps.log.warn({ err: e, projectId }, 'resume_dual_mobile_lane_state_write_failed'),
            );
        } else {
          deps.armMobileLaneWatcher(projectId, containerId, mobilePort);
        }
      }
    }
  }

  // The session-DB reopen is NOT collected here — it is left to finish on its
  // own.
  //
  // It was awaited at this point on the reasoning above: "it is a container
  // process restart and they are npm/next work, so overlapping them costs
  // nothing". That was true while the preview boot took ~95 s and this hid
  // entirely inside it — the step measured 0 ms. Once the wake stopped waiting
  // for the dev server, the overlap vanished and this became **50.3 s of a
  // 53.4 s wake**: the single thing standing between the user and their
  // workspace, and it has nothing to do with either.
  //
  // What it buys is a WARM session for the next refine (~54% prompt-cache hit
  // cold vs ~89% warm, ~3.8x the uncached input tokens — see the note at the
  // reopen itself), and that consumer already has its own gate:
  // `project.routes.ts` awaits `waitForEngineServices` before driving a refine.
  // So nothing reads this any sooner for having been waited on here.
  void opencodeRestart
    .then((reopened) =>
      deps.log.info(
        { projectId, containerId, reopened },
        reopened
          ? 'resume_opencode_session_db_reopened'
          : 'resume_opencode_session_db_reopen_missed_next_refine_runs_cold',
      ),
    )
    .catch((err: unknown) =>
      deps.log.warn({ err, projectId, containerId }, 'resume_opencode_session_db_reopen_failed'),
    );

  // TERMINAL CHECK — the resume produced NO preview on ANY lane.
  //
  // Everything above is best-effort by design, and that is right for a preview
  // that is merely slow or for one half of a dual project. It is WRONG as the
  // final word: with no preview at all there is nothing for the client to poll
  // into, so recording the container as "running" and returning success left the
  // project row permanently non-terminal and the UI looping on "Starting your
  // preview… / Your sandbox is booting" (project ee4c2a0a — an import run killed
  // mid-generation whose /app/website is a monorepo root with no dev/start
  // script, so chooseDevServer matched nothing). Fail the row instead, so the
  // client has a terminal state to render.
  //
  // Scoped tightly on purpose: a web preview that booted, or a dual project whose
  // mobile lane came up, still takes the unchanged success path below.
  //
  // FIX-A3/A4 — same deferral as the generation path: a readiness budget that
  // expired while the dev server is alive and bundling is "preview pending",
  // not a dead workspace. When the latch is deferred the container is still
  // recorded running below (the watcher needs it live to poll, and the Code
  // panel needs it resolvable) — only the terminal project write waits.
  if (previewUrl === null && mobilePreviewUrl === null) {
    const deferred = await deferUnbootableLatch(deps, {
      projectId,
      containerId,
      previewPort,
      cause: webBootError,
    });
    if (!deferred) {
      await failUnbootableWorkspace(deps, projectId, containerId, layout.webDir, webBootError);
      return null;
    }
  }

  await deps.container.recordRunningProjectContainer({
    projectId,
    containerId,
    userId,
    previewPort,
  });
  return previewUrl;
}

export async function hydrateAndBootPreview(
  deps: ResumeBootDeps,
  containerId: string,
  projectId: string,
  userId: string,
  previewPort: number,
  /** Host-published backend port (container :5000) — re-boots a mobile app's companion backend on resume. */
  backendPort?: number,
): Promise<string | null> {
  // Open the step collector for this resume. Everything `timedStep` records
  // between here and the summary at the end lands in it — see the `finally`
  // that closes it, which must run on every exit path including the throws
  // below, or the Map would leak an entry per failed resume.
  const timelineStartedAt = Date.now();
  deps.resumeTimelines.set(projectId, []);
  try {
    return await hydrateAndBootPreviewInner(
      deps,
      containerId,
      projectId,
      userId,
      previewPort,
      backendPort,
    );
  } finally {
    const entries = deps.resumeTimelines.get(projectId) ?? [];
    deps.resumeTimelines.delete(projectId);
    const summary = summarizeTimeline(entries, Date.now() - timelineStartedAt);
    deps.log.info(
      {
        op: 'resume.timeline',
        projectId,
        containerId,
        totalMs: summary.totalMs,
        measuredMs: summary.measuredMs,
        unaccountedMs: summary.unaccountedMs,
        slowest: summary.slowest?.step ?? null,
        slowestMs: summary.slowest?.ms ?? 0,
        steps: summary.slices,
      },
      renderTimeline(summary),
    );
  }
}
