// IS IT ACTUALLY SERVING? — every question this platform asks a dev server, and
// the reason each one is not enough on its own.
//
// "The port answers" is the weakest of them and the one that used to be trusted.
// A `next dev` whose `.next` has been clobbered by a stray production build
// answers `GET /` with 200 for the rest of its life while every `/_next/static`
// chunk 404s, which is why `restorePreviewAfterModelBuild` checks the DIST
// DIRECTORY before it checks HTTP — a health probe cannot see this failure, and
// running it first makes the repair unreachable.
//
// The readiness wait is budgeted per LANE, because Metro and Next are genuinely
// different distributions: run 2d464e3b was 37.3% bundled at the 180-second mark
// and answered 200 seconds later, so the budget was wrong rather than the app.
// A deadline that expires while the process is ALIVE and its log is still MOVING
// buys another grace window instead of declaring death, bounded so a
// wedged-but-chatty process still goes terminal.

import { publishPreviewReadiness } from '../sandbox/preview-readiness.js';
import {
  VERIFY_DIST_DIR,
  buildLiveDistResetCommand,
  buildProdChunksProbeCommand,
  buildVerifyDistCleanupCommand,
  sawProdChunksInLiveDist,
} from '../sandbox/verify-build.js';
import { buildPreviewUrl } from '../../utils/preview-url.util.js';
import { WORKSPACE_USER } from '../sandbox/workspace-user.js';
import type { SandboxPipelineService } from '../sandbox/pipeline.service.js';

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type PreviewDeps = Pick<
  SandboxPipelineService,
  | 'bootPreviewBestEffort'
  | 'config'
  | 'previewBudgets'
  | 'container'
  | 'extractMissingModules'
  | 'log'
  | 'makeExec'
  | 'probePreviewPortHealthy'
  | 'reachableHost'
  | 'readDevLogTail'
  | 'redis'
>;

export async function probeHealthPath(host: string, port: number, healthPath: string): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${port}${healthPath}`, {
      signal: AbortSignal.timeout(8_000),
    });
    return res.status < 500;
  } catch {
    return false;
  }
}

/**
 * One-shot liveness probe of the host-published preview port. Mirrors the
 * primary gate of waitForDevServerReady: GET / must answer <500 and, when a
 * framework health path is supplied, that path too (so a still-compiling shell
 * doesn't read as "ready"). Any connection error / timeout / 5xx → false;
 * never throws. Shared by the P1 parallel early-registration probe and the P2
 * finalize double-start guard so their "is the preview already serving?" test
 * can't drift.
 */
export async function probePreviewPortHealthy(
  deps: PreviewDeps,
  host: string,
  port: number,
  healthPath?: string | null,
): Promise<boolean> {
  let rootOk = false;
  try {
    const res = await fetch(`http://${host}:${port}/`, { signal: AbortSignal.timeout(8_000) });
    rootOk = res.status < 500;
  } catch {
    return false;
  }
  if (!rootOk) return false;
  if (!healthPath) return true;
  return probeHealthPath(host, port, healthPath);
}

/**
 * One-shot liveness probe of the companion backend's host-published port.
 *
 * `< 500` rather than `=== 200` on purpose: a REST API that serves nothing at
 * `/` answers 404, and a 404 from the app's own router is positive proof the
 * process is up and routing. Only a 5xx or a refused connection means it is
 * not. Never throws.
 */
export async function probeBackendHealthy(host: string, backendPort: number): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${backendPort}/`, {
      signal: AbortSignal.timeout(8_000),
    });
    return res.status < 500;
  } catch {
    return false;
  }
}

export async function reachableHost(deps: PreviewDeps, containerId: string): Promise<string> {
  // try/catch around the CALL, not just the promise: a narrow test double
  // may not implement getContainerEndpoints at all, and a missing method
  // throws a TypeError synchronously — before any .catch() could see it.
  try {
    const ep = await deps.container.getContainerEndpoints(containerId);
    return ep?.host ?? '127.0.0.1';
  } catch {
    return '127.0.0.1';
  }
}

export async function waitForDevServer(
  deps: PreviewDeps,
  host: string,
  port: number,
  options: { maxWaitMs?: number; checkProcess?: () => Promise<string> } = {},
): Promise<void> {
  const maxWaitMs = options.maxWaitMs ?? 120_000;
  const deadline = Date.now() + maxWaitMs;
  let attempts = 0;
  let lastProcessSnapshot = '';
  let sawLikelyDevProcess = false;

  while (Date.now() < deadline) {
    attempts += 1;
    try {
      const res = await fetch(`http://${host}:${port}/`);
      if (res.status < 500) return;
    } catch { /* not ready */ }

    if (options.checkProcess && (attempts === 1 || attempts % 5 === 0)) {
      try {
        const processSnapshot = (await options.checkProcess()).trim();
        if (processSnapshot) {
          sawLikelyDevProcess = true;
          lastProcessSnapshot = processSnapshot.slice(0, 400);
        }
        deps.log.debug(
          {
            previewPort: port,
            attempts,
            processSnapshot: processSnapshot.slice(0, 400),
          },
          'dev_server_readiness_probe',
        );
      } catch {
        // Process probing is best-effort only.
      }
    }

    if (attempts >= 20 && !sawLikelyDevProcess) {
      throw new Error(
        `Dev server process not detected for port ${port}; likely crashed before binding. ` +
          `Last process probe: ${lastProcessSnapshot || 'empty'}`,
      );
    }

    await new Promise((res) => setTimeout(res, 1000));
  }

  throw new Error(
    `Dev server did not start on port ${port} within ${maxWaitMs}ms. ` +
      `Last process probe: ${lastProcessSnapshot || 'empty'}`,
  );
}

/**
 * Poll a freshly-started dev server until it serves a non-5xx response,
 * self-healing undeclared npm dependencies along the way. On a 5xx whose body
 * names unresolved bare imports (e.g. "Can't resolve 'zustand'"), it calls
 * `healMissing` with the sanitised, not-yet-tried package names (which installs
 * them and restarts the dev server) and keeps polling. Returns when the server
 * responds <500. Throws on timeout, or if no dev-server process is ever
 * observed (crashed before binding).
 */
export async function waitForDevServerReady(
  deps: PreviewDeps,
  host: string,
  port: number,
  options: {
    maxWaitMs?: number;
    checkProcess?: () => Promise<string>;
    healMissing?: (modules: string[]) => Promise<void>;
    /** Framework health path (e.g. /_next/static); when set, GET / <500 is
     *  not enough — this path must also return <500 before "ready". */
    healthPath?: string | null;
    /**
     * FIX-A2 — an opaque "is it still working?" snapshot, sampled periodically
     * and again at the deadline (in practice the tail of the bundler log). A
     * snapshot that CHANGED between those two samples, on a lane whose dev
     * process is still running, is positive evidence of forward progress and
     * buys a grace extension instead of a terminal verdict.
     */
    progressProbe?: () => Promise<string>;
  } = {},
): Promise<void> {
  const maxWaitMs = options.maxWaitMs ?? deps.previewBudgets.devServerReadyMs;
  let deadline = Date.now() + maxWaitMs;
  const healed = new Set<string>();
  const maxHeals = 4;
  let heals = 0;
  let attempts = 0;
  let sawLikelyDevProcess = false;
  let lastProcessSnapshot = '';
  let lastProgressSnapshot = '';
  let extensions = 0;

  const sampleProgress = async (): Promise<string> => {
    if (!options.progressProbe) return '';
    try {
      return (await options.progressProbe()).trim().slice(-600);
    } catch {
      return '';
    }
  };

  /**
   * True when the lane is BOTH alive and moving: a fresh process probe finds a
   * dev server AND the progress snapshot differs from the last periodic
   * sample. Both halves matter — a dead process with a frozen log and a live
   * process with a frozen log are equally finished, and only a moving log
   * distinguishes "slow" from "wedged".
   */
  const stillMakingProgress = async (): Promise<boolean> => {
    if (!options.progressProbe || !options.checkProcess) return false;
    let alive = false;
    try {
      alive = (await options.checkProcess()).trim() !== '';
    } catch {
      return false;
    }
    if (!alive) return false;
    const snap = await sampleProgress();
    const moved = snap !== '' && snap !== lastProgressSnapshot;
    lastProgressSnapshot = snap;
    return moved;
  };

  for (;;) {
    if (Date.now() >= deadline) {
      // FIX-A3 — one last probe before the verdict. The caller treats this
      // throw as terminal, and a cold Metro bundle routinely finishes in the
      // seconds right AFTER the budget expires (run 2d464e3b answered 200
      // immediately after this exact throw fired), so one more round-trip is
      // strictly cheaper than a wrongly-failed project.
      if (await deps.probePreviewPortHealthy(host, port, options.healthPath)) return;
      // FIX-A2 — never declare a lane dead while it is demonstrably working.
      if (extensions < deps.previewBudgets.progressMaxExtensions && (await stillMakingProgress())) {
        extensions += 1;
        deadline = Date.now() + deps.previewBudgets.progressGraceMs;
        deps.log.info(
          { port, extensions, graceMs: deps.previewBudgets.progressGraceMs },
          'devserver_ready_deadline_extended_still_bundling',
        );
        continue;
      }
      break;
    }
    attempts += 1;
    let status = 0;
    let body = '';
    try {
      const res = await fetch(`http://${host}:${port}/`, { signal: AbortSignal.timeout(20_000) });
      status = res.status;
      if (status < 500) {
        // GET / is up. If a framework health path is configured, require it
        // too (e.g. Next's /_next/static is only served once the compiler is
        // up) so we don't return on a still-compiling shell. A failed/!ready
        // health probe falls through to wait + retry.
        if (!options.healthPath || (await probeHealthPath(host, port, options.healthPath))) {
          return; // preview is genuinely serving
        }
      } else {
        body = await res.text();
      }
    } catch {
      /* not listening / still compiling — fall through to probe + wait */
    }

    if (status >= 500 && options.healMissing && heals < maxHeals) {
      const missing = deps.extractMissingModules(body).filter((m) => !healed.has(m));
      if (missing.length > 0) {
        missing.forEach((m) => healed.add(m));
        heals += 1;
        await options.healMissing(missing);
        await new Promise((r) => setTimeout(r, 3000)); // let the restarted server start compiling
        continue;
      }
    }

    if (options.checkProcess && (attempts === 1 || attempts % 5 === 0)) {
      try {
        const snap = (await options.checkProcess()).trim();
        if (snap) {
          sawLikelyDevProcess = true;
          lastProcessSnapshot = snap.slice(0, 400);
        }
      } catch {
        /* best-effort */
      }
    }
    // Keep a recent progress baseline so the deadline check compares "now"
    // against ~7.5s ago rather than against the start of the whole wait —
    // otherwise a log that stopped moving minutes back would still read as
    // progress and buy an undeserved extension.
    if (options.progressProbe && (attempts === 1 || attempts % 5 === 0)) {
      lastProgressSnapshot = await sampleProgress();
    }
    if (attempts >= 25 && !sawLikelyDevProcess) {
      throw new Error(
        `Dev server process not detected for port ${port}; likely crashed before binding. ` +
          `Last process probe: ${lastProcessSnapshot || 'empty'}`,
      );
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(
    `Dev server did not become ready on port ${port} within ${maxWaitMs}ms` +
      (extensions ? ` (+${extensions} progress extension(s))` : '') +
      (healed.size ? ` (healed deps: ${[...healed].join(', ')})` : '') +
      `. Last process probe: ${lastProcessSnapshot || 'empty'}`,
  );
}

/**
 * P1 — fire-and-forget: poll the host-published preview port until the dev
 * server (booted by the engine's own self-verify during Phase 2) answers, then
 * register it in the Redis ContainerState the preview proxy's WEB lane reads —
 * so the public subdomain goes live the INSTANT the app is up, WITHOUT waiting
 * for the whole Phase-2 engine run + Phase-3 verify/heal loop to finish.
 * Idempotent with the finalize/bootPreview registration (setState merges).
 * Bounded by a 5-min deadline AND `signal` (the caller aborts it the moment
 * Phase 2 returns, so finalizeGeneration is authoritative thereafter). Fully
 * best-effort: every error is swallowed — this must NEVER delay or fail
 * generation.
 */
export function earlyRegisterPreviewWhenHealthy(
  deps: PreviewDeps,
  spec: {
    containerId: string;
    projectId: string;
    previewPort: number;
    signal: AbortSignal;
    /** Dev-server strategy serving this preview, surfaced in the 503 body. */
    strategyLabel?: string;
    // Emits `preview_ready` into the SSE stream the moment the dev server
    // answers, so the browser can mount the iframe MID-run. The Postgres
    // container row stays 'provisioning' until finalize (the idle-reaper only
    // spares 'provisioning' rows, so we must NOT flip it to 'running' early) —
    // this event is the ONLY early signal the frontend can act on.
    onEvent?: (eventName: string, data: string) => void;
  },
): void {
  void (async (): Promise<void> => {
    const deadline = Date.now() + 300_000;
    try {
      while (Date.now() < deadline && !spec.signal.aborted) {
        if (
          await deps.probePreviewPortHealthy(
            await deps.reachableHost(spec.containerId),
            spec.previewPort,
          )
        ) {
          if (spec.signal.aborted) return;
          const previewUrl = buildPreviewUrl(spec.projectId, spec.previewPort, {
            hostSuffix: deps.config.preview.hostSuffix,
            publicScheme: deps.config.preview.publicScheme,
            previewBaseUrl: deps.config.docker.previewBaseUrl,
            previewHost: deps.config.docker.previewHost,
          });
          await deps.container.setState(spec.projectId, {
            status: 'running',
            containerId: spec.containerId,
            port: spec.previewPort,
            previewUrl,
          });
          // defect #3: publish the readiness payload the 503 body reads. Before
          // this, NOTHING wrote it for a web preview, so `buildNotReadyResponse`
          // reported state 'unknown' with a null reason for every project.
          await publishPreviewReadiness(deps.redis, spec.projectId, {
            state: 'ready',
            strategyLabel: spec.strategyLabel ?? 'dev-server',
            previewPort: spec.previewPort,
            previewUrl,
          });
          deps.log.info(
            { projectId: spec.projectId, previewPort: spec.previewPort, previewUrl },
            'preview_early_registered',
          );
          // Tell the browser the preview is live NOW (the detail-API/Postgres
          // path won't report 'running' until finalize). Emitted as
          // `sandbox_ready` with the `{data:{preview_url}}` envelope the
          // frontend's existing sandbox_ready handler already parses — the
          // frontend mounts the iframe off this URL, decoupled from the
          // reaper-gated container.status.
          spec.onEvent?.(
            'sandbox_ready',
            JSON.stringify({
              data: { preview_url: previewUrl, preview_port: spec.previewPort },
            }),
          );
          return;
        }
        await new Promise((r) => setTimeout(r, 3_000));
      }
      // Fell out of the loop without the dev server ever answering. This is
      // the case the user actually SEES — the 503 interstitial — so it is the
      // one worth explaining. An aborted probe is not a failure: Phase 2
      // returned and finalizeGeneration is authoritative from there.
      if (!spec.signal.aborted) {
        await publishPreviewReadiness(deps.redis, spec.projectId, {
          state: 'failed',
          reason: 'dev_server_never_answered',
          strategyLabel: spec.strategyLabel ?? 'dev-server',
          previewPort: spec.previewPort,
          devLogTail: await deps.readDevLogTail(spec.containerId),
        });
      }
    } catch (err) {
      deps.log.warn({ err, projectId: spec.projectId }, 'preview_early_register_probe_failed');
    }
  })();
}

/**
 * docker exec helper: run a shell command in the container, return combined
 * output. Optionally runs as a specific user.
 *
 * Preview boot MUST run as the engine's user (anton for web, dax for mobile),
 * NOT root: the workspace (/app) and the engine's dev-server processes are
 * owned by that user, and the sandbox container runs with CAP_KILL dropped —
 * so a root exec CANNOT signal the engine's processes ("kill: Operation not
 * permitted", cross-UID signal needs CAP_KILL) and `npm install` run as root
 * churns the engine-owned node_modules into root ownership. Both broke
 * preview boot: pkill never killed the engine's leftover dev server (it
 * squatted the port serving a stale 500) and the dep install silently
 * failed. Same-UID signalling + same-owner installs need the exec to BE that
 * user — see `detectWorkspaceUser`. Left unset (root) for callers that only
 * touch root-accessible paths.
 */
/**
 * P1 — restore the live preview after a turn that may have run a production build.
 *
 * `next build` writes into `.next`, the SAME directory the preview's `next dev`
 * serves from. When a refine turn ran a bare `npm run build` against a LIVE preview
 * the production chunk graph replaced the dev one underneath the running server:
 * every route answered 500 (`Cannot find module './379.js'`), stylesheets 404'd,
 * and it never self-healed (p5-admin-panel run-001).
 *
 * The templates now isolate verification builds into `.next-verify` via
 * `NEXT_DIST_DIR`, so this is the SECOND line of defence — it covers projects
 * generated before `build:verify` existed and any turn where the model ignored the
 * instruction. Drop the throwaway dist dir, probe the dev server, and restart it if
 * it is no longer serving. Best-effort throughout: nothing here fails the turn.
 *
 * FIX-4 (investigated: "preview goes black during/after refine on imported Vite
 * projects"). `spec.previewPort` is the HOST-published port
 * (project_containers.preview_port). This health check used to run
 * `buildProbeCommand`/`isProbeUp` via `makeExec` — an IN-CONTAINER `docker exec
 * curl 127.0.0.1:<hostPort>` — but nothing inside the container ever listens on
 * the HOST port; the dev server binds its CONTAINER-INTERNAL port (3000, forced
 * by pinDevServerToInternalPort), and the host port only exists as Docker's NAT
 * mapping, reachable from the HOST side, never from inside the container's own
 * network namespace. PREVIEW_PORT_MIN/MAX (8100-8200 by default) never coincides
 * with 3000, so that probe was connection-refused on EVERY refine turn — read as
 * "down" — which meant this unconditionally kill+relaunched the dev server (and
 * ran out the 180s readiness wait) after literally every refine, successful or
 * not. The platform's own Next templates hide this behind the template-backed
 * fast-resume path (symlinked node_modules, preserved `.next/cache`), so the
 * forced restart is a barely-noticeable flicker; an IMPORTED repo (Vite or
 * otherwise) gets none of that — a genuinely cold `npm install` + first compile —
 * so the SAME forced restart is slow and visibly "goes black", and can outright
 * miss the readiness budget. This is very likely the real mechanism behind the
 * reported symptom, not a Vite-specific build/dev-server collision: unlike
 * `next dev`/`next build` (which share `.next/`), Vite's dev server does not read
 * anything `vite build` writes (`dist/`), so no NEXT_DIST_DIR-style isolation
 * exists to port over — see the investigation notes in the runbook.
 *
 * Fixed by reusing `probePreviewPortHealthy` — the same HOST-SIDE `fetch
 * 127.0.0.1:<hostPort>` helper the P1/P2 boot checks and the mobile-lane watcher
 * already use for "is this preview actually serving?" — instead of the
 * in-container/wrong-port probe.
 */
export async function restorePreviewAfterModelBuild(
  deps: PreviewDeps,
  spec: {
    containerId: string;
    projectId: string;
    /** Undefined ⇒ no dev server to protect; the cleanup still runs. */
    previewPort?: number | undefined;
    workDir?: string | undefined;
    /** Every app dir to sweep — dual workspaces have two. */
    cleanupDirs?: string[] | undefined;
  },
): Promise<void> {
  const workDir = spec.workDir ?? '/app';
  // As the workspace owner, not root: `.next-verify` is written by that user
  // and lives under a 1777 /app, so a root `rm -rf` cannot unlink its contents
  // (CapDrop:ALL leaves root without CAP_DAC_OVERRIDE) and silently no-ops.
  // The constant rather than `detectWorkspaceUser` — this runs on every refine
  // turn and its only exec is one cheap `rm`, so an extra probe round-trip to
  // re-derive an answer that is always `astra` in the Astra image is not worth
  // paying for.
  const exec = deps.makeExec(spec.containerId, WORKSPACE_USER);
  await exec(buildVerifyDistCleanupCommand(spec.cleanupDirs ?? [workDir])).catch(
    () => undefined,
  );
  if (!spec.previewPort) return;

  // CLOBBERED-DIST CHECK, before the HTTP probe — because the HTTP probe
  // cannot see this failure.
  //
  // A model that ran a plain `next build` replaced the live `.next` with a
  // production chunk graph while `next dev` kept serving from it. The dev
  // server still answers `GET /` with 200 (it renders the document), so
  // `probePreviewPortHealthy` returns true and this method used to return
  // having done nothing — while every `/_next/static/chunks/*` the document
  // asks for 404s. Web run-4's preview was dead in the browser from that
  // moment on and no host-side signal ever said so.
  //
  // `.next/BUILD_ID` is the tell: `next build` writes it, `next dev` never
  // does. When it is there the directory is unrecoverable in place — Next
  // read the manifests once at startup — so delete it and force a relaunch.
  const prodChunks = await exec(buildProdChunksProbeCommand(workDir)).catch(() => '');
  if (sawProdChunksInLiveDist(prodChunks)) {
    deps.log.warn(
      { projectId: spec.projectId, previewPort: spec.previewPort, workDir },
      'preview_live_dist_clobbered_by_prod_build_resetting',
    );
    await exec(buildLiveDistResetCommand(workDir)).catch(() => undefined);
    // forceRestart: the double-start guard's test is `GET / < 500`, which a
    // clobbered-but-live server passes. Without it this relaunch is a no-op.
    await deps.bootPreviewBestEffort(
      spec.containerId,
      spec.previewPort,
      spec.projectId,
      workDir,
      true,
      undefined,
      false,
      'web',
      true,
    ).catch((err: unknown) =>
      deps.log.warn({ err, projectId: spec.projectId }, 'preview_live_dist_reset_restart_failed'),
    );
    return;
  }

  if (
    await deps.probePreviewPortHealthy(
      await deps.reachableHost(spec.containerId),
      spec.previewPort,
    )
  )
    return;
  deps.log.warn(
    { projectId: spec.projectId, previewPort: spec.previewPort, distDir: VERIFY_DIST_DIR },
    'preview_unhealthy_after_model_build_restarting',
  );
  await deps.bootPreviewBestEffort(
    spec.containerId,
    spec.previewPort,
    spec.projectId,
    workDir,
    true,
  ).catch((err: unknown) =>
    deps.log.warn({ err, projectId: spec.projectId }, 'preview_restart_after_build_failed'),
  );
}
