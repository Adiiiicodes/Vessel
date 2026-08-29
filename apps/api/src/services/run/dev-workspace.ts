// The DEV seam: a workspace with no generation behind it.
//
// `provisionDevWorkspace` claims a container, stages a template and boots a
// preview without an agent turn — it is what the dev routes drive, and it exists
// so a workspace can be examined without spending a dollar to get one.
// `introspectClonedRuntime` and `waitForEngineServices` are the two questions
// asked of a container someone else's code is running in.

import { randomUUID } from 'node:crypto';

import { buildCleanEnvDetachedCommand } from '../sandbox/install-runner.js';
import {
  analyseImportedRepository,
  type WorkspaceImportAnalysis,
} from '../ingestion/import-analysis.js';
import type { ContainerExec } from '../ingestion/repo-clone.util.js';
import { WORKSPACE_USER } from '../sandbox/workspace-user.js';
import { stageImportedRepository, type ImportSource } from './stage.js';
import { detectClonedRepoRunner } from '../sandbox/dev-server.strategy.js';
import type { AnalysisResult } from '../ingestion/types.js';
import { introspectRuntime, type IntrospectPhase, type RuntimeInfo } from '../sandbox/runtime-introspector.js';
import type { Lane, SandboxPipelineService } from '../sandbox/pipeline.service.js';

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type DevWorkspaceDeps = Pick<
  SandboxPipelineService,
  | 'bootPreviewBestEffort'
  | 'config'
  | 'container'
  | 'log'
  | 'makeExec'
  | 'probeAstraHealth'
  | 'reachableHost'
  | 'stageStarterTemplate'
  | 'warmPool'
>;

/**
 * B-M2-05 — runtime-augment a cloned repo's static analysis by RUNNING it in
 * the still-warm analyze container. Detects the runner over /app, installs +
 * boots it under the M2 security/detection primitives, probes health + the
 * statically-found routes, and returns a populated RuntimeInfo. Best-effort and
 * non-throwing: on any failure the caller keeps the static-only runtime. The
 * `analysis` is mutated in place to adopt a runtime-discovered db_schema when
 * static analysis found none. `onPhase` streams installing → booting → probing.
 */
export async function introspectClonedRuntime(
  deps: DevWorkspaceDeps,
  containerId: string,
  analysis: AnalysisResult,
  opts: { onPhase?: (phase: IntrospectPhase) => void } = {},
): Promise<RuntimeInfo> {
  try {
    const exec = (cmd: string): Promise<{ stdout: string; stderr: string; exitCode: number }> =>
      deps.container.execCapture(containerId, cmd);

    const filesOut = await exec(
      "find /app -maxdepth 3 -type f -not -path '*/node_modules/*' -not -path '*/.git/*' -printf '%P\\n' 2>/dev/null | head -800",
    );
    const files = new Set(filesOut.stdout.split('\n').map((s) => s.trim()).filter(Boolean));

    const pkgRaw = (await exec('cat /app/package.json 2>/dev/null || true')).stdout;
    let packageJson: Parameters<typeof detectClonedRepoRunner>[0]['packageJson'] = null;
    if (pkgRaw.trim()) {
      try {
        packageJson = JSON.parse(pkgRaw) as NonNullable<typeof packageJson>;
      } catch {
        packageJson = null;
      }
    }
    const reqTxt = (await exec('cat /app/requirements.txt 2>/dev/null || true')).stdout || null;
    const pyproject = (await exec('cat /app/pyproject.toml 2>/dev/null || true')).stdout || null;

    const runner = detectClonedRepoRunner({
      files,
      packageJson,
      manifests: { requirementsTxt: reqTxt, pyprojectToml: pyproject, goMod: null },
    });

    const result = await introspectRuntime(
      {
        exec,
        // SECURITY: the boot runs the cloned repo's OWN start script — just as
        // untrusted as the install — so scrub the container's platform secrets
        // (env -i + allowlist) before launching it, exactly like the install.
        startDevServer: (cmd: string): Promise<void> =>
          deps.container.execDetached(containerId, buildCleanEnvDetachedCommand(cmd, { cwd: '/app' })),
        ...(opts.onPhase ? { onPhase: opts.onPhase } : {}),
      },
      {
        runner,
        files,
        candidateRoutes: analysis.present.routes.map((r) => ({ method: r.method, path: r.path })),
        bootTimeoutSeconds: 45,
        logPath: '/app/.dev.log',
      },
    );

    // Adopt a runtime-discovered schema only when static analysis found none.
    if (analysis.present.db_schema.length === 0 && result.db_schema.length > 0) {
      analysis.present.db_schema = result.db_schema;
    }

    deps.log.info(
      {
        containerId,
        runtime_ran: result.runtime.ran,
        reason: result.runtime.reason,
        services: result.runtime.services_started,
        live_routes: result.live_routes.length,
        reachable: result.live_routes.filter((r) => r.reachable).length,
        detected_runtime: runner.runtime,
      },
      'partial_gen_runtime_introspect',
    );
    return result.runtime;
  } catch (err) {
    deps.log.warn({ err, containerId }, 'partial_gen_runtime_introspect_failed');
    return { ran: false, reason: 'runtime introspection unavailable', services_started: [], health: [] };
  }
}

/**
 * Readiness guard for the warm container's in-container Astra (opencode)
 * service. After a claim, before driving a generation, block until
 * `GET /config` answers on the bridge IP. Warm containers boot opencode via
 * entrypoint.sh, so in practice it's already up; this is a guard with
 * a sane timeout and a clear error.
 *
 * Polls every `intervalMs` until the service is up or the deadline fires
 * (then throws naming the timeout).
 */
export async function waitForEngineServices(
  deps: DevWorkspaceDeps,
  host: string,
  ports: { agent: number },
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const intervalMs = opts.intervalMs ?? 500;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await deps.probeAstraHealth(host, ports.agent)) break;
    if (Date.now() >= deadline) {
      throw new Error(`astra (opencode) not ready within ${timeoutMs}ms on ${host}:${ports.agent}`);
    }
    await new Promise((res) => setTimeout(res, intervalMs));
  }
  deps.log.info({ host, port: ports.agent }, 'engine_services_ready');
}

/**
 * Probe the framework health path (e.g. /_next/static). Returns true when it
 * answers <500 (the compiler is up). Any error / 5xx → false (keep waiting).
 */
/**
 * The address THIS PROCESS reaches a container on.
 *
 * Its bridge IP on the sandbox network normally; `127.0.0.1` under the Docker
 * Desktop escape hatch, where loopback genuinely is the reachable address.
 * `getContainerEndpoints` already encodes that branch, so this is the one
 * place the distinction has to be understood.
 *
 * Falls back to loopback when the container cannot be inspected — the probe
 * then fails honestly rather than throwing inside a boot path.
 */
/**
 * DEVELOPMENT ONLY — the shortest honest path from "nothing" to "a preview
 * answering", used by `POST /dev/workspaces` (T045).
 *
 * It exists to prove the substrate end to end without a generation: no model,
 * no prompt, no tokens. Every step below is the REAL one the generation path
 * takes — the same warm-pool claim (which binds the workspace volume, ADR-0002),
 * the same template staging, the same dev-server boot. Nothing here is a
 * shortcut or a stub, because a shortcut would prove nothing.
 *
 * The one thing it does that generation does not: write `containerIp` into
 * ContainerState itself. The proxy synthesizes a preview target from that
 * field when no target is registered, and only the resume path writes it today.
 */
export async function provisionDevWorkspace(
  deps: DevWorkspaceDeps,
  projectId: string,
  userId: string,
  /**
   * WHICH template, and which lane it belongs to. (T105.)
   *
   * Both default to what this function did before it took them — `web-blank`
   * via the stage phase's own derivation, on the `web` lane — so every caller
   * written before T105 is unchanged. `POST /workspaces` supplies them because
   * a person chose the template off a card; see
   * services/workspace/template-catalog.ts.
   *
   * `engine` is the STAGING lane, not the preview lane. A mobile-only workspace
   * still boots on the web lane's container :3000 — `bootPreviewBestEffort`
   * runs `expo start --web --port 3000` for it, exactly as `finalizeGeneration`
   * does for a mobile-only generation. Container :3001 belongs to the mobile
   * half of a DUAL project and nothing here stages one.
   */
  opts: {
    template?: string;
    engine?: Lane;
    /**
     * STAGE BY CLONE INSTEAD (T108). When present the template is not copied at
     * all: `/app` is emptied, the repository is cloned into it as the workspace
     * user, and the tree is read once and analysed before the boot.
     *
     * The rest of this function is UNCHANGED by it, and that is the argument for
     * putting it here rather than in a second provisioner. The warm-pool claim,
     * the `project_containers` row, the Redis ContainerState, the dev-server
     * boot and the status transition are the same steps in the same order for a
     * template workspace and an imported one — only the contents of `/app`
     * differ, and the boot path has known how to start somebody else's Vite or
     * CRA app since T12-B. A fork of this function would have been a second
     * place for the stop/resume/delete bookkeeping to drift.
     */
    importSource?: ImportSource;
  } = {},
): Promise<{
  containerId: string;
  containerIp: string;
  previewPort: number;
  claimMs: number;
  stageMs: number;
  bootMs: number;
  /** Present only for an import: what one read of the cloned tree found. */
  importAnalysis?: WorkspaceImportAnalysis | null;
  /** How long the analysis took, separately from the clone. */
  analysisMs?: number;
  /**
   * What `provisionAppDatabase` decided during the boot: `true` for a verified
   * Neon branch whose DSN reached the app, `false` for a template with no
   * schema OR one that could not be provisioned, `null` when another worker
   * held the lock. The caller pairs it with the template to tell "did not want
   * a database" apart from "wanted one and did not get one" — which is the
   * whole difference between a `web-blank` workspace and a `web-crud-db` one on
   * a host with no NEON_API_KEY.
   */
  dbProvisioned: boolean | null;
}> {
  if (!deps.warmPool) {
    throw new Error('provisionDevWorkspace: warm pool not configured');
  }
  const runId = randomUUID();

  const t0 = Date.now();
  const entry = await deps.warmPool.claimContainer(projectId);
  const { containerId, previewPort } = entry;
  const claimMs = Date.now() - t0;

  // WRITE THE project_containers ROW, via the same call the resume path uses.
  //
  // Skipping this is survivable for a preview — the proxy falls back to the
  // Redis ContainerState — and invisible until something asks the DATABASE
  // about this workspace. Then everything does: stop, resume, delete and both
  // reapers all start from `SELECT * FROM project_containers`, and a workspace
  // with no row is one they cannot see. It read as "stop is a no-op" (T046).
  await deps.container.provisionContainer({
    projectId,
    userId,
    generationId: runId,
    entry,
    bridgeIp: entry.host,
  });

  await deps.container.setState(projectId, {
    projectId,
    generationId: runId,
    userId,
    status: 'running',
    containerId,
  });

  const t1 = Date.now();
  let importAnalysis: WorkspaceImportAnalysis | null = null;
  let analysisMs = 0;
  if (opts.importSource) {
    const cloned = await stageImportedRepository(deps, {
      containerId,
      userId,
      outputDir: '/app',
      source: opts.importSource,
      run: { projectId, runId },
    });
    // The analysis reads the tree the clone just wrote, in ONE container
    // execution — see ingestion/import-analysis.ts for what that replaces. It
    // happens HERE, before the boot, for two reasons: the boot may take minutes
    // and installs a node_modules that would then have to be excluded from the
    // walk, and the dev-server strategy it produces is a check on the one the
    // boot path derives independently.
    const exec: ContainerExec = (cid, cmd) =>
      deps.container.execCaptureAsUser(cid, WORKSPACE_USER, cmd);
    const a0 = Date.now();
    importAnalysis = await analyseImportedRepository({
      containerId,
      exec,
      repo: {
        url: opts.importSource.url,
        fullName: opts.importSource.repoFullName,
        branch: cloned.branch,
        commit: cloned.commit,
      },
    });
    analysisMs = Date.now() - a0;
    deps.log.info(
      {
        projectId,
        containerId,
        repo: importAnalysis.repo.fullName,
        branch: importAnalysis.repo.branch,
        files: importAnalysis.fileCount,
        execCount: importAnalysis.execCount,
        stack: importAnalysis.stack.id,
        devServer: importAnalysis.devServer.label,
        gaps: importAnalysis.gaps.map((g) => g.code),
        readMs: importAnalysis.readMs,
        analysisMs,
      },
      'workspace_import_analysed',
    );
  } else {
    const staged = await deps.stageStarterTemplate(
      containerId,
      opts.engine ?? 'web',
      '/app',
      { projectId, runId },
      false,
      'standard',
      false,
      opts.template,
    );
    deps.log.info({ projectId, containerId, ...staged }, 'dev_workspace_staged');
  }
  const stageMs = Date.now() - t1;

  const t2 = Date.now();
  // Held on an object rather than in a `let`: the callback fires inside the
  // boot, and TypeScript does not widen a `let` that is only ever assigned from
  // a closure, so the value would read back as its initial `null` type.
  const dbOutcome: { value: boolean | null } = { value: null };
  await deps.bootPreviewBestEffort(
    containerId,
    previewPort,
    projectId,
    '/app',
    // resume, backendPort, liveBackendTier, lane, forceRestart — all the
    // defaults this call already had. Named explicitly only because the
    // database callback sits behind them.
    false,
    undefined,
    false,
    undefined,
    undefined,
    (outcome) => {
      dbOutcome.value = outcome.dbProvisioned;
    },
  );
  const bootMs = Date.now() - t2;

  const containerIp = await deps.reachableHost(containerId);
  // 'provisioning' → 'running' through the status funnel, which writes the
  // typed columns and rolls the Redis cache forward together. Without it the
  // row stays 'provisioning', where the inactivity reaper (running-only) never
  // looks and the stale-provisioning reaper eventually collects it.
  await deps.container.transitionStatus({ projectId }, 'running', {
    touchLastActiveAt: true,
    containerId,
    previewPort,
    startedAt: Date.now(),
  });
  await deps.container.setState(projectId, { containerIp, port: previewPort, status: 'running' });

  deps.log.info(
    { projectId, containerId, containerIp, previewPort, claimMs, stageMs, bootMs },
    'dev_workspace_ready',
  );
  return {
    containerId,
    containerIp,
    previewPort,
    claimMs,
    stageMs,
    bootMs,
    importAnalysis,
    analysisMs,
    dbProvisioned: dbOutcome.value,
  };
}
