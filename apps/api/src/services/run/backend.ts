// THE COMPANION BACKEND, checked the way a gate checks: by asking it.
//
// A generated full-stack app has a second process, and every signal short of an
// answered request is a guess. The port being bound is not it (a `tsx` process
// that crashed on its first Drizzle connection holds the port for a moment); the
// supervisor reporting "started" is not it either. So this waits for a health
// response, and when it does not come it reads the backend's OWN log tail,
// classifies the failure, and sends a repair turn that names it.
//
// The budget is deliberately generous. A cold `tsx` start plus a Drizzle
// connection over TLS to a Neon branch is genuinely slow inside gVisor, and
// calling a healthy-but-slow backend dead sends a repair turn after a server
// that was about to come up.

import {
  backendPresenceScript,
  parseBackendPresence,
  backendLogTailScript,
  classifyBackendFailure,
  renderBackendRepairPrompt,
  renderBackendDownWarning,
  backendPortInUse,
  lastLaunchSlice,
} from '../sandbox/backend-health.js';
import { sameInvocationResumeSessionId } from '../sandbox/session-reuse.js';
import type { AstraPlatform } from '../controller/index.js';
import type { Lane, SandboxPipelineService } from '../sandbox/pipeline.service.js';
import type { MotionLevel } from './policy.js';

/**
 * How long the companion backend gets to answer before we treat it as failed.
 *
 * Generous: a cold `tsx` start plus a Drizzle connection over TLS to a Neon
 * branch is genuinely slow inside gVisor, and calling a healthy-but-slow backend
 * dead would send a repair turn after a server that was about to come up.
 */
const BACKEND_READY_TIMEOUT_MS = 90_000;

/** How often to re-probe while waiting. Cheap — it is a loopback fetch. */
const BACKEND_POLL_INTERVAL_MS = 1_500;

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type BackendDeps = Pick<
  SandboxPipelineService,
  | 'bootMobileBackendBestEffort'
  | 'config'
  | 'container'
  | 'detectWorkspaceUser'
  | 'log'
  | 'makeExec'
  | 'probeBackendHealthy'
  | 'reachableHost'
  | 'runOneEngineAstra'
  | 'waitForDevServer'
>;

export async function waitForBackendHealthy(
  deps: BackendDeps,
  host: string,
  backendPort: number,
  timeoutMs: number,
  abortSignal?: AbortSignal | undefined,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (abortSignal?.aborted) return false;
    if (await deps.probeBackendHealthy(host, backendPort)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, BACKEND_POLL_INTERVAL_MS));
  }
}

/**
 * Poll the companion backend's host-published port until it answers, or the
 * budget runs out. Never throws; returns whether it came up.
 */
/**
 * Is the companion backend up, AND is the thing answering OURS?
 *
 * `probeBackendHealthy` asks only for `GET / < 500`, which ANY listener on the
 * port satisfies. That is not a bug in the probe — a REST API with no `/` route
 * answers 404, and demanding more would fail healthy backends — but it means
 * the probe alone cannot tell our supervised, credential-carrying server from
 * a process the model started during a repair turn. Generation 9dd12d42 is
 * exactly that: the model's env-less `tsx src/index.ts` bound :5000, our
 * supervised launch EADDRINUSE-looped 106 times, the probe got its 200, and the
 * run logged `backend_ready_after_repair` and shipped an API that answered
 * `500 DATABASE_URL is not set` on every data route.
 *
 * The discriminator is the supervisor's own log: if OUR launch could not bind,
 * whatever is answering is not it. `lastLaunchSlice` scopes that question to
 * the current attempt so a stale EADDRINUSE from ten minutes ago cannot veto a
 * healthy server.
 *
 * On detection this RECLAIMS the port (free it, relaunch, re-probe) rather than
 * reporting failure or spending a model repair turn — there is nothing in the
 * source for the model to fix, the same reasoning as the build gate's
 * `routeUnreachable` revivals. Exactly one reclaim per call, so a port we can
 * never win terminates instead of looping.
 */
export async function waitForSupervisedBackendHealthy(
  deps: BackendDeps,
  spec: {
    exec: (cmd: string) => Promise<string>;
    containerId: string;
    projectId: string;
    generationId: string;
    workDir: string;
    backendPort: number;
    abortSignal?: AbortSignal | undefined;
  },
): Promise<boolean> {
  const readTail = async (): Promise<string> =>
    spec.exec(backendLogTailScript(spec.workDir)).catch(() => '');

  const healthy = await waitForBackendHealthy(
    deps,
    await deps.reachableHost(spec.containerId),
    spec.backendPort,
    BACKEND_READY_TIMEOUT_MS,
    spec.abortSignal,
  );
  if (!backendPortInUse(await readTail())) return healthy;
  if (spec.abortSignal?.aborted) return false;

  deps.log.warn(
    {
      projectId: spec.projectId,
      generationId: spec.generationId,
      backendPort: spec.backendPort,
      healthy,
    },
    'backend_port_squatted_reclaiming',
  );
  await deps.bootMobileBackendBestEffort(
    spec.exec,
    spec.containerId,
    spec.projectId,
    spec.workDir,
    spec.backendPort,
    true,
  ).catch((err: unknown) =>
    deps.log.warn({ err, projectId: spec.projectId }, 'backend_port_reclaim_relaunch_failed'),
  );

  const reHealthy = await waitForBackendHealthy(
    deps,
    await deps.reachableHost(spec.containerId),
    spec.backendPort,
    BACKEND_READY_TIMEOUT_MS,
    spec.abortSignal,
  );
  if (backendPortInUse(await readTail())) {
    // Still cannot bind. Report NOT ready — a `backend_ready` here would be the
    // precise lie this whole method exists to stop.
    deps.log.error(
      {
        projectId: spec.projectId,
        generationId: spec.generationId,
        backendPort: spec.backendPort,
      },
      'backend_port_reclaim_failed',
    );
    return false;
  }
  return reHealthy;
}

/**
 * The companion backend is UP before the run is called finished — or the user
 * is told, in words, that it is not.
 *
 * WHAT THIS REPLACES. `bootMobileBackendBestEffort` launched the server and
 * then did:
 *
 *     void this.waitForDevServer(backendPort, …)
 *       .then(()  => log.info('mobile_backend_ready'))
 *       .catch(() => log.warn('mobile_backend_not_ready_continuing'));
 *
 * Fire-and-forget, into a server log. A backend that failed to start was
 * indistinguishable — to the user, to the UI, and to the generation's own
 * success/failure verdict — from one that started perfectly. The user was
 * handed an app whose every data operation fails, told it was ready, and left
 * to work out why on their own. That is the defect this method exists to
 * close; the boot itself is unchanged.
 *
 * SCOPED TIGHTLY. Returns immediately when the project has no `server/`
 * workspace, which is most of them — a plain website must never see an API
 * message. The repair loop mirrors the clean-build gate's: capped, driven off
 * the REAL log rather than a guess, continuing the same engine session across
 * attempts so the second try remembers the first, and stopping the moment the
 * user cancels.
 */
export async function enforceBackendReady(
  deps: BackendDeps,
  spec: {
    containerId: string;
    bridgeIp: string | null;
    port: number;
    projectId: string;
    generationId: string;
    userId: string;
    platform: AstraPlatform;
    engine: Lane;
    workDir: string;
    /** Host-published port for container :5000. Null ⇒ this project has no backend lane. */
    backendPort: number | null;
    motionLevel?: MotionLevel | undefined;
    resumeSessionId?: string | undefined;
    onChunk?: ((text: string) => void) | undefined;
    onEvent?: ((eventName: string, data: string) => void) | undefined;
    abortSignal?: AbortSignal | undefined;
  },
): Promise<void> {
  const backendPort = spec.backendPort;
  if (backendPort == null) return;

  // As the workspace owner, never root. This exec is handed to
  // `bootMobileBackendBestEffort`, whose first act is to KILL whatever holds
  // :5000 — and the sandbox drops CAP_KILL (CapDrop: ALL), so a root exec
  // cannot signal an astra-owned process and cannot even read its
  // `/proc/<pid>/fd` to find it. The relaunch would have been a silent no-op.
  // Same rule as `bootPreviewBestEffort` and the clean-build gate.
  const exec = deps.makeExec(spec.containerId, await deps.detectWorkspaceUser(spec.containerId));
  const present = parseBackendPresence(
    await exec(backendPresenceScript(spec.workDir)).catch(() => ''),
  );
  // No `server/` workspace ⇒ nothing to enforce. Silence is correct here.
  if (!present) return;

  const markReady = async (): Promise<void> => {
    await deps.container
      .setState(spec.projectId, { backendLane: 'ready', backendPort })
      .catch((err: unknown) =>
        deps.log.warn({ err, projectId: spec.projectId }, 'backend_lane_state_write_failed'),
      );
    spec.onEvent?.(
      'backend_ready',
      JSON.stringify({ engine: spec.engine, data: { backendPort } }),
    );
  };

  const readyCheck = {
    exec,
    containerId: spec.containerId,
    projectId: spec.projectId,
    generationId: spec.generationId,
    workDir: spec.workDir,
    backendPort,
    ...(spec.abortSignal ? { abortSignal: spec.abortSignal } : {}),
  };

  if (await waitForSupervisedBackendHealthy(deps, readyCheck)) {
    deps.log.info(
      { projectId: spec.projectId, generationId: spec.generationId, backendPort },
      'backend_ready',
    );
    await markReady();
    return;
  }
  if (spec.abortSignal?.aborted) return;

  const maxRepairs = deps.config.agent.cleanBuildMaxRepairs;
  let resumeSessionId = spec.resumeSessionId;

  for (let attempt = 1; attempt <= maxRepairs; attempt++) {
    if (spec.abortSignal?.aborted) return;
    const tail = await exec(backendLogTailScript(spec.workDir)).catch(() => '');
    // Classify (and quote to the model) only the CURRENT launch attempt. The
    // supervisor appends across restarts, so a 40-line tail routinely carries
    // two or three attempts and the model was being shown an error it had
    // already fixed.
    const attemptLog = lastLaunchSlice(tail);
    const failure = classifyBackendFailure(attemptLog);
    deps.log.warn(
      {
        projectId: spec.projectId,
        generationId: spec.generationId,
        backendPort,
        attempt,
        kind: failure?.kind ?? 'unclassified',
        backendLog: attemptLog.slice(-1500),
      },
      'backend_not_ready_repairing',
    );
    spec.onChunk?.(
      `[api] the API server did not start — fixing (${attempt}/${maxRepairs})\n`,
    );

    const repair = await deps.runOneEngineAstra({
      bridgeIp: spec.bridgeIp,
      port: spec.port,
      containerId: spec.containerId,
      engine: spec.engine,
      platform: spec.platform,
      motionLevel: spec.motionLevel,
      projectId: spec.projectId,
      generationId: spec.generationId,
      userId: spec.userId,
      prompt: renderBackendRepairPrompt(attemptLog, attempt, maxRepairs),
      stage: 'astra_repair',
      outputDir: spec.workDir,
      ...(resumeSessionId ? { resumeSessionId } : {}),
      onChunk: spec.onChunk,
      onEvent: spec.onEvent,
      abortSignal: spec.abortSignal,
    });
    // A cancelled repair means the user pressed stop — do not keep spending.
    if (repair.killed) break;
    // Same budget rule as the build gate: one more repair round is the most
    // expensive remaining option, and a cap breach mid-edit leaves the server
    // worse off than the failure we are chasing. Fall through to the honest
    // "your API is down, here is why" message instead.
    if (repair.spendCapped || repair.spendWinddown) {
      deps.log.warn(
        {
          projectId: spec.projectId,
          generationId: spec.generationId,
          attempt,
          spendCapped: repair.spendCapped,
        },
        'backend_repair_stopping_on_budget',
      );
      break;
    }

    // ALWAYS relaunch after a repair turn — this used to be skipped when the
    // port already answered, on the reasoning that "the repair turn may have
    // started the server itself (it is told to)". It no longer is told to (see
    // renderBackendRepairPrompt), and that skip was the step that shipped
    // 9dd12d42: the model's env-less server answered the probe, so the platform
    // never launched its own, and the app got an API with no DATABASE_URL. A
    // server the platform did not start cannot have the credentials, so a
    // healthy port is not a reason to skip — it is a reason to look at who owns
    // it, which `bootMobileBackendBestEffort` now does before it launches.
    await deps.bootMobileBackendBestEffort(
      exec,
      spec.containerId,
      spec.projectId,
      spec.workDir,
      backendPort,
      true,
    ).catch((err: unknown) =>
      deps.log.warn({ err, projectId: spec.projectId }, 'backend_relaunch_after_repair_failed'),
    );

    if (await waitForSupervisedBackendHealthy(deps, readyCheck)) {
      deps.log.info(
        { projectId: spec.projectId, generationId: spec.generationId, backendPort, attempt },
        'backend_ready_after_repair',
      );
      spec.onChunk?.('[api] the API server is up\n');
      await markReady();
      return;
    }

    // Continue the SAME session across attempts when we can, so attempt 2
    // remembers what attempt 1 already tried.
    if (repair.sessionId && repair.contextTokens > 0) {
      resumeSessionId =
        sameInvocationResumeSessionId({
          sessionId: repair.sessionId,
          contextTokens: repair.contextTokens,
        }) ?? undefined;
    }
  }

  // UNRECOVERED. Everything above was best-effort; this is the final word, and
  // it must not be silent. The user is about to be handed an app that cannot
  // read or write anything, and a silent hand-off is exactly how that gets
  // mistaken for a finished build.
  if (spec.abortSignal?.aborted) return;
  const tail = await exec(backendLogTailScript(spec.workDir)).catch(() => '');
  const failure = classifyBackendFailure(tail);
  deps.log.warn(
    {
      projectId: spec.projectId,
      generationId: spec.generationId,
      backendPort,
      kind: failure?.kind ?? 'unclassified',
      backendLog: tail.slice(-2000),
    },
    'backend_unrecovered',
  );
  spec.onChunk?.(renderBackendDownWarning(tail));
  spec.onEvent?.(
    'backend_unhealthy',
    JSON.stringify({
      engine: spec.engine,
      data: { backendPort, kind: failure?.kind ?? 'unclassified' },
    }),
  );
  await deps.container
    .setState(spec.projectId, { backendLane: 'failed' })
    .catch((err: unknown) =>
      deps.log.warn({ err, projectId: spec.projectId }, 'backend_lane_state_write_failed'),
    );
}
