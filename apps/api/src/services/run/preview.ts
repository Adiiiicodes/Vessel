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
import { CONTAINER_PREVIEW_PORT } from '../sandbox/container-launcher.js';
import { fetchPreviewPage, probeWebReady, type PreviewFetch, type PreviewProbe } from '../sandbox/preview-ready.js';
import { FOREIGN_LISTENER_MARK, SUPERVISED_RESTART_MARK, buildSupervisedRestartScript } from '../sandbox/dev-server-restart.js';
import { servedHtmlFingerprint, waitForServedRevision } from '../sandbox/preview-settle.js';
import {
  DEFAULT_PREVIEW_ENSURE_BUDGET_MS,
  ensurePreviewReady,
  type EnsureRung,
  type LaneVerdict,
} from '../sandbox/preview-ensure.js';
import { WorkspaceNotBootableError, isWorkspaceNotBootableError } from '../sandbox/workspace-bootable.js';
import type { ContainerService } from '../sandbox/container.service.js';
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
          // DEFECT: publish the readiness payload the 503 body reads. Before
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

// ── After a thread turn: is the preview still working? ──────────────────────

/**
 * How long a dev server that is ALIVE may take to answer its first page.
 * `next dev` compiles a route on its first request; an earlier version measured 17-90 s for
 * a cold home page on a loaded host, longer than one probe's 15 s.
 */
const COLD_COMPILE_BUDGET_MS = 90_000;
const COMPILE_POLL_MS = 2_000;
/**
 * `[n]ext` so the grep never matches its own command line. The supervisor
 * counts as alive: after a narrow restart it is the only process left for the
 * second or two before it relaunches the server.
 */
const DEV_SERVER_PS =
  "ps -eo args 2>/dev/null | grep -E '[d]ev-server\\.sh |[n]ext-server|[n]ext dev|[e]xpo start|[m]etro|[v]ite|[n]pm run dev|[n]pm start|[h]ttp.server' | head -1";

/**
 * Does the PLATFORM run a web dev server in this workspace? `.dev-server.cmd`
 * is what the supervised launch writes next to the app it boots (workDir, or a
 * subfolder such as `frontend/`), so its presence means boot found a strategy
 * here before. The registered state cannot answer this: a dev workspace gets a
 * `port` registered before anything is known to listen on it.
 */
const platformPreviewProbe = (workDir: string): string =>
  `ls ${workDir}/.dev-server.cmd ${workDir}/*/.dev-server.cmd 2>/dev/null | head -1`;

/** Publish mode's address (config.docker.publishHostPorts): the API host's own loopback, never the sandbox's. */
const isLoopback = (host: string): boolean => /^(127\.|localhost$|::1$|\[::1\]$)/.test(host);

export interface PreviewAfterTurnDeps {
  /** `fastify.containerService`. */
  container: Pick<ContainerService, 'getContainerEndpoints' | 'getState' | 'setState'>;
  /** `fastify.sandboxPipeline`. */
  pipeline: Pick<SandboxPipelineService, 'bootPreviewBestEffort' | 'makeExec'>;
  log: Pick<PreviewDeps['log'], 'info' | 'warn'>;
  /** Seams for the tests; production leaves all three unset. */
  fetchImpl?: PreviewFetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface PreviewAfterTurnSpec {
  workspaceId: string;
  containerId: string;
  /** Default `/app`. */
  workDir?: string;
  /** The in-container port the web dev server binds. Default 3000. */
  previewPort?: number;
  /** The page to judge. Default `/`. */
  route?: string;
  /** Ceiling for the whole ladder, checked between rungs. */
  budgetMs?: number;
  /** The turn's own abort signal: a cancelled run stops climbing at the next rung. */
  signal?: AbortSignal;
}

export interface PreviewAfterTurnResult {
  ok: boolean;
  lane: 'web';
  /** 0 verified as-is, 1 re-registered, 2 restarted, 3 rebuilt clean — or the last rung tried when `ok` is false. */
  rungReached: EnsureRung;
  /** Null when `ok`; otherwise the concrete finding, fit to hand a model. */
  reason: string | null;
  /** The workspace has no dev server to boot: not a failure of the turn, and nothing a repair turn should be spent on. */
  notBootable: boolean;
}

/**
 * After a thread turn finishes: make sure the web preview the user is looking at
 * still works, and bring it back if the turn broke it.
 *
 * A turn can leave the preview dead in ways no port probe sees — a `next build`
 * that clobbered `.next`, a config edit the running server never re-reads. This
 * judges the page the way a browser would (preview-ready.ts), waits out the
 * recompile first (preview-settle.ts), and climbs the bounded ladder
 * (preview-ensure.ts): re-register, restart, clean rebuild. It STOPS there —
 * `ok: false` hands the caller a `reason`, and whether that is worth a model
 * turn is the caller's decision.
 *
 * WHAT IT WILL NOT RESTART. An earlier version ran this after a generation whose dev
 * server the platform had booted. Here it runs after every turn in an arbitrary
 * repo, so a restart has to be earned twice over:
 *  - the page must be one a restart can fix. A document that ANSWERS broken
 *    (a 5xx, a compile-error overlay — the normal state mid-task) is a `defect`:
 *    reported at rung 0, because restarting and then rebuilding the server the
 *    user is watching ends at the same error ninety seconds later.
 *  - the platform must run a dev server here (`platformPreviewProbe`). In a
 *    Python or CLI repo, or over the user's own server, there is nothing of
 *    ours to bounce; nothing answering there is `notBootable`, found without
 *    running boot's chown / install / kill to learn it.
 *
 * Never throws. Dials the container's bridge IP on its in-container port, never
 * a host port (ADR-0001).
 */
export async function ensurePreviewAfterTurn(
  deps: PreviewAfterTurnDeps,
  spec: PreviewAfterTurnSpec,
): Promise<PreviewAfterTurnResult> {
  const { workspaceId, containerId } = spec;
  const workDir = spec.workDir ?? '/app';
  /** Where the dev server binds INSIDE the sandbox: what the restart script looks for. */
  const internalPort = spec.previewPort ?? CONTAINER_PREVIEW_PORT;
  const route = spec.route ?? '/';
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const aborted = (): boolean => spec.signal?.aborted === true;
  const fail = (reason: string, notBootable = false): PreviewAfterTurnResult => ({
    ok: false,
    lane: 'web',
    rungReached: 0,
    reason,
    notBootable,
  });

  try {
    // No address means no container to recover: restarting a dev server inside
    // something that is stopped or gone would only burn the budget.
    const endpoints = await deps.container.getContainerEndpoints(containerId).catch(() => null);
    if (!endpoints) return fail('the workspace container is not reachable');
    let host = endpoints.host;
    /** The port THIS PROCESS dials, and the one the proxy registration holds. */
    let port = internalPort;
    if (isLoopback(host)) {
      // Publish mode (local Docker Desktop). `127.0.0.1:<in-container port>` is
      // the API host's own loopback: whatever else listens on :3000 there (the
      // web app, in development) would pass the probe and then be REGISTERED as
      // this tenant's preview upstream. The only honest address is the published
      // one boot registered; with none, nothing is probed and nothing is written.
      const state = await deps.container.getState(workspaceId).catch(() => null);
      if (state?.containerId !== containerId || !state.containerIp || !state.port) {
        return fail('no preview is registered for this workspace (published-port mode)', true);
      }
      host = state.containerIp;
      port = state.port;
    }
    // As the workspace owner: root cannot signal or unlink the dev server's
    // files under CapDrop:ALL (see restorePreviewAfterModelBuild).
    const exec = deps.pipeline.makeExec(containerId, WORKSPACE_USER);
    const get = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    const probe = (): Promise<PreviewProbe> => probeWebReady(host, port, { route, fetchImpl: get });

    // Let the watcher-triggered recompile finish before judging: a page caught
    // mid-compile reads as broken and would send a healthy server up the ladder.
    // Skipped when nothing answers — a dead server has no revision to wait for.
    // The same bounded, redirect-refusing read as the probe: this runs every
    // 500 ms against tenant code.
    const fingerprint = async (): Promise<string | null> => {
      const page = await fetchPreviewPage(get, `http://${host}:${port}${route}`, 8_000);
      return page.html === null ? null : servedHtmlFingerprint(page.html);
    };
    if ((await fingerprint().catch(() => null)) !== null) {
      await waitForServedRevision({ fingerprint, sleep, now, aborted });
    }

    let platformRuns: boolean | undefined;
    const platformRunsPreview = async (): Promise<boolean> =>
      (platformRuns ??= (await exec(platformPreviewProbe(workDir)).catch(() => '')).trim() !== '');

    let notBootable = false;
    /** The restart found the port held by a server no supervisor owns. */
    let foreignListener = false;
    const verify = async (): Promise<LaneVerdict> => {
      let result = await probe();
      if (!result.ok && result.kind === 'down' && !(await platformRunsPreview())) {
        // Before any waiting: `vitest --watch` or the user's own `npm start`
        // would otherwise hold the cold-compile budget below for a port nothing
        // of ours will ever bind.
        notBootable = true;
        return {
          status: 'failed',
          kind: 'defect',
          reason: `nothing answers on port ${internalPort} and the platform runs no web preview in this workspace`,
        };
      }
      // No answer from a LIVE process is "still compiling", not "down": an earlier
      // version paid two needless restarts and 200 s for reading it the other way. The
      // same holds for an ASSET that did not answer while the document did — the
      // first request for an Expo bundle compiles the whole bundle (an earlier
      // version allowed it 120 s), and restarting Metro only makes it cold again. A dead
      // process or an asset that answered 404 escalates at once.
      const deadline = now() + COLD_COMPILE_BUDGET_MS;
      while (!result.ok && (result.kind === 'down' || result.unanswered) && now() < deadline && !aborted()) {
        if ((await exec(DEV_SERVER_PS).catch(() => '')).trim() === '') break;
        await sleep(COMPILE_POLL_MS);
        result = await probe();
      }
      if (!result.ok) {
        // `bad_page`: the server answered and its own document is broken. And a
        // server the platform does not run is reported, never bounced.
        const restartable = result.kind !== 'bad_page' && !foreignListener && (await platformRunsPreview());
        return { status: 'failed', reason: result.reason, kind: restartable ? 'serving' : 'defect' };
      }
      // What the proxy reads. `containerIp` is checked too: absent or stale, the
      // proxy dials the wrong address over a dev server that is healthy.
      const state = await deps.container.getState(workspaceId).catch(() => null);
      const registered =
        state?.containerId === containerId &&
        state.status === 'running' &&
        state.port === port &&
        state.containerIp === host;
      return registered
        ? { status: 'ok' }
        : {
            status: 'failed',
            reason: `the preview serves but the proxy registration is missing (status ${state?.status ?? 'none'})`,
            kind: 'state',
          };
    };

    /**
     * Rungs 2 and 3. The narrow restart first (dev-server-restart.ts): it kills
     * the supervised server and nothing else, and the supervisor relaunches it —
     * `verify` then waits out the recompile, since the supervisor is alive.
     *
     * A port held by a server NO supervisor owns (the user's own, or one the
     * agent started) is left alone and reported: it is not ours to kill.
     *
     * The platform boot is the fallback only when NOTHING is bound: it is the
     * one thing that can launch a server. Forced, because `GET / < 500`, the
     * double-start guard's test, is what a stale server passes. Its web-lane
     * kill spares the agent harness (WEB_LANE_KILL_CMD) but still sweeps every other node process, so this branch
     * is kept to the case where the preview is wholly dead. ponytail: the supervised rung 3 drops the dist but skips the
     * dependency reconcile a full boot does; a dep-broken server answers with
     * its error and is a `defect` for the caller anyway.
     */
    const boot = async (clean: boolean): Promise<void> => {
      if (clean) await exec(buildLiveDistResetCommand(workDir)).catch(() => undefined);
      const restarted = await exec(buildSupervisedRestartScript(internalPort)).catch(() => '');
      if (restarted.includes(SUPERVISED_RESTART_MARK)) return;
      if (restarted.includes(FOREIGN_LISTENER_MARK)) {
        foreignListener = true;
        return;
      }
      // `resume = !clean`: the clean boot reconciles dependencies and runs every boot heal.
      const url = await deps.pipeline.bootPreviewBestEffort(
        containerId, port, workspaceId, workDir, !clean, undefined, false, 'web', true,
      );
      if (url === null) throw new WorkspaceNotBootableError(workspaceId, workDir);
    };

    const result = await ensurePreviewReady({
      lanes: ['web'],
      budgetMs: spec.budgetMs ?? DEFAULT_PREVIEW_ENSURE_BUDGET_MS,
      deps: {
        verify,
        // Only ever reached on a `state` verdict, i.e. after the probe passed, so it cannot register a dead port.
        register: () =>
          deps.container.setState(workspaceId, { status: 'running', containerId, containerIp: host, port }),
        restart: () => boot(false),
        rebuild: () => boot(true),
        isNotBootable: (err) => {
          const unbootable = isWorkspaceNotBootableError(err);
          if (unbootable) notBootable = true;
          return unbootable;
        },
        onRung: (event) =>
          deps.log[event.ok ? 'info' : 'warn']({ workspaceId, containerId, ...event }, 'preview_ensure_rung'),
        aborted,
        now,
      },
    });
    const lane = result.lanes[0];
    if (!lane) return fail('the ladder returned no lane');
    return { ok: lane.ok, lane: 'web', rungReached: lane.rung, reason: lane.reason, notBootable };
  } catch (err) {
    deps.log.warn({ err, workspaceId, containerId }, 'preview_ensure_after_turn_failed');
    return fail(err instanceof Error ? err.message : String(err));
  }
}
