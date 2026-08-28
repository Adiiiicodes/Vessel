// PHASE 4 — GATES: the repair loop, and the one verdict the run acts on.
//
// `enforceCleanBuild` is the phase's core and it is a LOOP, not a check: run the
// project's own typecheck / build / route probe, and when they fail, hand the
// findings back to the model in the same session and measure again. It always
// ENDS on a measurement, so a `failed` verdict has genuinely been re-checked
// after the final repair — a loop that ends on a repair is a loop that reports
// a fix it never verified.
//
// WHY THIS LOOP IS NOT `runGate` FROM `gates/`. T101 introduced a gate interface
// with a runner, and this loop deliberately still exists beside it: it owns
// session reuse across attempts, the spend cap and its wind-down, the bounded
// dev-server revivals and the container-liveness check, none of which a gate has
// any business knowing about. `runGate`'s repair callback has exactly this
// loop's shape so the two cannot drift.
//
// The verdict rules are the scar tissue of generation 70db5940, which reported
// `clean: true, findings: []` after every stage's `docker exec` had thrown: a
// gate that did not RUN has no claim to make about the code, and "passed" is the
// one answer that is actively false. `containerLost` therefore dominates, a
// skipped stage says which stage and why, and a route that did not answer is
// distinguished from a route that answered badly.

import type { AstraPlatform } from '../controller/index.js';
import {
  renderRepairPrompt,
  renderUnresolvedSummary,
  renderUnreachableRouteWarning,
  runCleanBuildGate,
  type CleanBuildFinding,
  type CleanBuildResult,
  type RepairPromptContext,
} from '../sandbox/clean-build-gate.js';
import type { Lane, SandboxPipelineService } from '../sandbox/pipeline.service.js';
import { sameInvocationResumeSessionId } from '../sandbox/session-reuse.js';
import { describeRecipe } from '../sandbox/stack-detector.js';
import { buildVerifyDistCleanupCommand } from '../sandbox/verify-build.js';
import type { MotionLevel } from './policy.js';

/**
 * What these checks reach for on the pipeline, and nothing else.
 */
export type GatesDeps = Pick<
  SandboxPipelineService,
  | 'config'
  | 'container'
  | 'detectWorkspaceStack'
  | 'detectWorkspaceUser'
  | 'log'
  | 'makeExec'
  | 'reachableHost'
  | 'restorePreviewAfterModelBuild'
  | 'runOneEngineAstra'
>;

/**
 * Which paths the route gate should request.
 *
 * The home page alone misses the common case where a sub-page throws, so we
 * read the App Router's own page files. Bounded by the gate itself; a failure
 * degrades to probing `/`, which is what a single-route check would have done.
 */
export async function discoverProbeRoutes(
  exec: (cmd: string) => Promise<string>,
  workDir: string,
): Promise<string[]> {
  try {
    const out = await exec(
      `cd ${JSON.stringify(workDir)} 2>/dev/null && ` +
        `find app src/app -type f \\( -name 'page.tsx' -o -name 'page.jsx' \\) 2>/dev/null | head -20 || true`,
    );
    const routes = out
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .map((file) => {
        const m = /^(?:src\/)?app\/(.*)\/?page\.[jt]sx$/.exec(file);
        if (!m) return null;
        const segs = (m[1] ?? '')
          .split('/')
          .filter((s) => s.length > 0 && !(s.startsWith('(') && s.endsWith(')')));
        // A dynamic segment has no concrete value to request.
        if (segs.some((s) => s.startsWith('['))) return null;
        return `/${segs.join('/')}`;
      })
      .filter((r): r is string => r !== null);
    const unique = Array.from(new Set(['/', ...routes]));
    return unique;
  } catch {
    return ['/'];
  }
}

/**
 * Prove the app compiles and serves, and repair it if it does not.
 *
 * Runs AFTER the model's turn and BEFORE the user is told the preview is
 * ready. Until this existed, verification was on the honour system: the
 * prompt asked the model to run `build:verify`, and a turn that skipped it —
 * or ran it, saw errors and stopped — finished indistinguishably from a clean
 * one. This is the host-side check that closes that.
 *
 * Bounded on purpose. Each repair is a real model turn, so the loop stops at
 * `cleanBuildMaxRepairs` and reports honestly rather than grinding: a defect
 * that survives two focused attempts is one the model cannot fix, and further
 * attempts mostly rewrite working code. Repair turns CONTINUE the session that
 * wrote the code, so the model is fixing something it remembers instead of
 * rediscovering the file first.
 *
 * Never throws. A gate that cannot run reports `skipped` and the caller ships
 * exactly as it did before — refusing to release a working app because a
 * `docker exec` failed would be a worse bug than the one this prevents.
 */
export async function enforceCleanBuild(
  deps: GatesDeps,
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
    /** Live dev-server port. Absent ⇒ the route gate is skipped. */
    previewPort?: number | undefined;
    motionLevel?: MotionLevel | undefined;
    /** Session to continue for repairs. Absent ⇒ repairs open a fresh session. */
    resumeSessionId?: string | undefined;
    /**
     * Findings this module cannot derive, re-evaluated BEFORE EVERY ATTEMPT.
     *
     * The gate's three stages answer "is it broken?". Some defects are invisible
     * to all three because the app compiles perfectly and simply is not the app
     * that was asked for — a homepage still showing the starter demo, a turn that
     * was cut off before it wrote the page. Those are supplied here.
     *
     * A CALLBACK, not a list, so the repair loop can watch them clear: the wiring
     * check re-runs against the workspace each attempt, so once the model rewrites
     * the page the finding disappears and the loop exits like any other.
     */
    extraFindings?: (() => Promise<CleanBuildFinding[]>) | undefined;
    /**
     * Bounded build facts re-embedded into every repair prompt this gate issues —
     * see `RepairPromptContext`'s doc comment for the incident (generation
     * cb64cbe5) this fixes: a repair turn resuming a session with 270k+
     * accumulated tokens could no longer reliably retrieve the build brief or
     * image URL list, so it burned entire attempts searching instead of fixing.
     * Absent ⇒ `renderRepairPrompt` falls back to its pre-existing
     * pointer-only wording — this is additive, not required.
     */
    repairContext?: RepairPromptContext | undefined;
    onChunk?: ((text: string) => void) | undefined;
    onEvent?: ((eventName: string, data: string) => void) | undefined;
    abortSignal?: AbortSignal | undefined;
    // Returns the gate's verdict PLUS `containerLost`. That flag is deliberately
    // not part of `CleanBuildResult` — that type is the pure verdict of the three
    // stages and is unit-tested as such, while this is a fact about the
    // infrastructure that the caller, not the gate, has to act on.
  },
): Promise<(CleanBuildResult & { containerLost: boolean }) | null> {
  if (!deps.config.agent.cleanBuildGate) return null;

  // EVERY gate exec runs AS THE WORKSPACE OWNER (astra), never as root.
  //
  // This is not a hardening preference — a root exec cannot run these checks at
  // all. `/app` is mode 1777, sticky + world-writable (sandbox-base/Dockerfile),
  // and `stageStarterTemplate` creates `/app/node_modules` as a symlink owned by
  // astra. Linux `fs.protected_symlinks=1` refuses to FOLLOW a symlink inside a
  // sticky world-writable directory unless the follower owns the link or owns
  // the directory — root owns neither — so `stat('/app/node_modules')` returns
  // EACCES for root. `npm run typecheck` then dies inside Node's own module
  // loader while resolving `node_modules/.bin/tsc`, before tsc ever starts:
  //
  //   Error: EACCES: permission denied, stat '/app/node_modules'
  //       at Object.realpathSync (node:fs:2765:17)
  //       at resolveMainPath (node:internal/modules/run_main:34:23)
  //
  // The gate filed that crash as a typecheck FINDING, so generation d2c13c7d
  // spent all three repair turns and 52 minutes asking the model to fix a
  // tsconfig that was never read, then shipped the untouched starter template
  // while reporting success. Every web generation hit it; the preview looked
  // fine only because `bootPreviewBestEffort` already execs as this same user.
  //
  // Root cannot brute-force past it either: the sandbox runs CapDrop:ALL, so
  // it holds no CAP_DAC_OVERRIDE — and for the same reason a root exec cannot
  // even `rm -rf` the astra-owned `.next-verify` this gate leaves behind.
  const exec = deps.makeExec(spec.containerId, await deps.detectWorkspaceUser(spec.containerId));

  // WHAT IS THIS PROJECT, AND HOW DOES IT CHECK ITSELF? (T101)
  //
  // Detected ONCE per gate run rather than once per attempt: a repair turn
  // edits the code, not the identity of the project, and re-reading the whole
  // tree between attempts would cost a `find` and a `cat` for an answer that
  // cannot have changed. (The one thing that CAN change — the model deleting
  // its own typecheck script — is caught anyway, because the in-container
  // NO_SCRIPT probe runs on every attempt and overrides the recipe.)
  //
  // `unknown` is passed as NO RECIPE, deliberately. It means the snapshot told
  // us nothing — an exec that returned junk, an unreadable /app — and a recipe
  // built from nothing would convert "we could not look" into "this project
  // declares no typecheck script", which is a confident false statement. With
  // no recipe the gate uses LEGACY_RECIPE and behaves exactly as it did
  // before this task.
  const detection = await deps.detectWorkspaceStack(exec, spec.workDir);
  const recipe = detection && detection.stack !== 'unknown' ? detection.verification : null;
  deps.log.info(
    {
      projectId: spec.projectId,
      generationId: spec.generationId,
      workDir: spec.workDir,
      stack: detection?.stack ?? 'undetected',
      why: detection?.reason ?? 'the workspace snapshot could not be read',
      recipe: recipe ? describeRecipe(recipe) : 'legacy (typecheck + build:verify)',
    },
    'clean_build_gate_recipe',
  );

  const probe = spec.previewPort
    ? async (path: string): Promise<{ status: number; body: string }> => {
        const res = await fetch(`http://${await deps.reachableHost(spec.containerId)}:${spec.previewPort}${path}`, {
          signal: AbortSignal.timeout(15_000),
        });
        // Bounded read: an error page is small, and a huge HTML page has
        // nothing useful past the first chunk for our purposes.
        const body = (await res.text()).slice(0, 20_000);
        return { status: res.status, body };
      }
    : undefined;

  const maxRepairs = deps.config.agent.cleanBuildMaxRepairs;
  let result: CleanBuildResult | null = null;

  // THE PLATFORM OWNS THE DEV SERVER, not the model.
  //
  // The route stage is the only gate that observes what the app actually
  // SERVES rather than what it compiles to, and it can only do that against a
  // live dev server. This used to rely on the model's own self-verify happening
  // to leave one running — and when it hadn't, every probe failed to connect,
  // `findings` stayed empty, and `clean` was therefore computed as `true`. A
  // build with a dead dev server reported itself as a clean build. Boot it
  // ourselves first so the strongest check in the gate runs deterministically
  // instead of by luck.
  if (probe) {
    await deps.restorePreviewAfterModelBuild({
      containerId: spec.containerId,
      projectId: spec.projectId,
      previewPort: spec.previewPort,
      workDir: spec.workDir,
    }).catch((err: unknown) =>
      deps.log.warn(
        { err, projectId: spec.projectId, workDir: spec.workDir },
        'clean_build_gate_preview_boot_failed',
      ),
    );
  }

  /**
   * Bounded revivals of an unreachable dev server, shared across the whole
   * gate rather than per attempt.
   *
   * A revival is deliberately NOT a repair attempt — there is nothing in the
   * source for the model to fix, so spending one of its capped turns on a
   * liveness problem wastes the budget that exists for real defects. Because
   * it doesn't consume that budget it needs a cap of its own, or a workspace
   * that can never boot would restart forever.
   */
  const maxRevivals = 2;
  let revivals = 0;
  /**
   * The container this gate was verifying no longer exists.
   *
   * A DIFFERENT thing from `routeUnreachable`, and the distinction is the
   * whole point: an unreachable route on a live container is a preview-liveness
   * problem the revival loop fixes, while an unreachable route on a container
   * Docker has never heard of means nothing about this generation was ever
   * verified and nothing about it can be. Generation 70db5940 was the second
   * case reported as the first — `clean: true` (findings empty because every
   * stage's `docker exec` threw), `generation_terminal reason: completed`,
   * `warm_generation_complete ok: true`, no preview, $0.65 spent.
   */
  let containerLost = false;

  /**
   * Run the gate, restarting the dev server and re-gating when the route stage
   * could not reach the app at all. Returns a result whose route verdict is
   * either trustworthy or explicitly flagged `routeUnreachable`.
   */
  const gateAgainstLiveServer = async (): Promise<CleanBuildResult> => {
    let r = await runCleanBuildGate({
      workDir: spec.workDir,
      exec,
      ...(probe ? { probe } : {}),
      routes: await discoverProbeRoutes(exec, spec.workDir),
      ...(recipe ? { recipe } : {}),
      ...(spec.abortSignal ? { abortSignal: spec.abortSignal } : {}),
    });
    while (r.routeUnreachable && revivals < maxRevivals && !spec.abortSignal?.aborted) {
      // ASK DOCKER BEFORE RESTARTING SOMETHING THAT ISN'T THERE.
      //
      // Checked here rather than after the loop so a dead container costs one
      // inspect instead of two pointless dev-server restarts, and only on the
      // path where the gate has already failed to reach anything — the happy
      // path pays nothing. Only a DEFINITIVE `gone` counts: an unreachable
      // daemon must leave today's behaviour alone, because this flag decides
      // whether the user's generation is declared a failure.
      if ((await deps.container.containerLiveness(spec.containerId)) === 'gone') {
        containerLost = true;
        deps.log.error(
          {
            projectId: spec.projectId,
            generationId: spec.generationId,
            containerId: spec.containerId,
            revivals,
          },
          'clean_build_gate_container_lost',
        );
        break;
      }
      revivals++;
      deps.log.warn(
        { projectId: spec.projectId, generationId: spec.generationId, revivals },
        'clean_build_gate_route_unreachable_reviving',
      );
      spec.onChunk?.('[verify] the dev server was not answering — restarting it and re-checking\n');
      await deps.restorePreviewAfterModelBuild({
        containerId: spec.containerId,
        projectId: spec.projectId,
        previewPort: spec.previewPort,
        workDir: spec.workDir,
      }).catch((err: unknown) =>
        deps.log.warn({ err, projectId: spec.projectId }, 'clean_build_gate_revive_failed'),
      );
      r = await runCleanBuildGate({
        workDir: spec.workDir,
        exec,
        ...(probe ? { probe } : {}),
        routes: await discoverProbeRoutes(exec, spec.workDir),
        ...(recipe ? { recipe } : {}),
        ...(spec.abortSignal ? { abortSignal: spec.abortSignal } : {}),
      });
    }

    // Revivals exhausted and the route is STILL unreachable — the other way
    // into the same question. The loop above catches a container that was
    // already gone; this catches one that died during the restarts. Skipped
    // entirely when the route came back, so a healthy build never pays for it.
    if (r.routeUnreachable && !containerLost && !spec.abortSignal?.aborted) {
      if ((await deps.container.containerLiveness(spec.containerId)) === 'gone') {
        containerLost = true;
        deps.log.error(
          {
            projectId: spec.projectId,
            generationId: spec.generationId,
            containerId: spec.containerId,
            revivals,
          },
          'clean_build_gate_container_lost',
        );
      }
    }

    // Completeness findings are merged AFTER the revivals settle, and they
    // force `clean` false on their own. A compiling app that is not the app
    // the user asked for is not a clean build, however green the three stages
    // are — that verdict is exactly what shipped feb1c2c2.
    //
    // Never allowed to break the gate: a check that throws must leave the
    // compile verdict standing, not fail a working generation.
    const extra = spec.extraFindings
      ? await spec.extraFindings().catch((err: unknown) => {
          deps.log.warn(
            { err, projectId: spec.projectId, generationId: spec.generationId },
            'clean_build_extra_findings_failed',
          );
          return [] as CleanBuildFinding[];
        })
      : [];
    if (extra.length > 0) {
      // Completeness first — it is the finding the user actually feels, and
      // renderRepairPrompt reads the order back out.
      r = { ...r, findings: [...extra, ...r.findings], clean: false };
    }
    return r;
  };

  for (let attempt = 0; attempt <= maxRepairs; attempt++) {
    result = await gateAgainstLiveServer();
    // Stop means stop. Without this the loop would keep spending repair turns
    // after the user has already walked away.
    if (spec.abortSignal?.aborted) break;
    deps.log.info(
      {
        projectId: spec.projectId,
        generationId: spec.generationId,
        attempt,
        clean: result.clean,
        skipped: result.skipped,
        stages: result.stagesRun,
        findings: result.findings.length,
        routeUnreachable: result.routeUnreachable,
        containerLost,
      },
      'clean_build_gate',
    );
    // Nothing left to gate or repair: a repair turn drives the engine over
    // HTTP inside a container that no longer exists, so every attempt would
    // burn the loop's budget failing to connect. Leave immediately and let the
    // caller fail the run.
    if (containerLost) break;
    if (result.clean) {
      // `clean` after a harness failure means "found nothing", NOT "verified":
      // the checker never ran, so no repair turn is spent (correct) but no
      // compilation was observed either. Logged at error level because this is
      // a platform fault we must see immediately — the previous behaviour filed
      // it as a code finding and it cost a 52-minute generation to notice.
      if (result.harnessFailure) {
        deps.log.error(
          {
            projectId: spec.projectId,
            generationId: spec.generationId,
            workDir: spec.workDir,
            harnessFailure: result.harnessFailure,
          },
          'clean_build_gate_harness_failed',
        );
      }
      // A "clean" verdict we were never able to VERIFY is not a pass, and must
      // not be reported as one — that is the exact confusion this whole change
      // exists to remove. Compilation succeeded; rendering is unknown.
      if (result.routeUnreachable) {
        deps.log.warn(
          { projectId: spec.projectId, generationId: spec.generationId, revivals },
          'clean_build_gate_routes_unverified',
        );
        spec.onChunk?.(renderUnreachableRouteWarning());
        spec.onEvent?.(
          'preview_unverified',
          JSON.stringify({
            engine: spec.engine,
            data: { reason: 'dev server did not answer — pages were never checked' },
          }),
        );
      } else if (attempt > 0) {
        spec.onChunk?.('[verify] build is clean\n');
      }
      break;
    }
    if (attempt >= maxRepairs) {
      // Out of attempts. Say so plainly, WITH the findings, rather than
      // letting the run read as a success — the user is about to be handed
      // whatever is left, and a silent hand-off is how a broken build gets
      // mistaken for a finished one.
      deps.log.warn(
        {
          projectId: spec.projectId,
          generationId: spec.generationId,
          findings: result.findings,
        },
        'clean_build_gate_unresolved',
      );
      spec.onChunk?.(renderUnresolvedSummary(result));
      break;
    }
    spec.onChunk?.(
      `[verify] found ${result.findings.length} build issue(s) — fixing (${attempt + 1}/${maxRepairs})\n`,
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
      prompt: renderRepairPrompt(result, attempt + 1, maxRepairs, spec.repairContext),
      stage: 'astra_repair',
      outputDir: spec.workDir,
      ...(spec.resumeSessionId ? { resumeSessionId: spec.resumeSessionId } : {}),
      onChunk: spec.onChunk,
      onEvent: spec.onEvent,
      abortSignal: spec.abortSignal,
    });
    // A repair turn runs `build:verify`, which can take the live dev server
    // down. Restore it before the next attempt probes routes against it.
    await deps.restorePreviewAfterModelBuild({
      containerId: spec.containerId,
      projectId: spec.projectId,
      previewPort: spec.previewPort,
      workDir: spec.workDir,
    });
    // A cancelled repair means the user pressed stop — do not keep spending.
    if (repair.killed) break;
    // OUT OF MONEY, or nearly. Another repair round is the most expensive
    // thing left on the table and the least likely to land: a turn that gets
    // killed by the cap half-way through an edit leaves the workspace in a
    // state worse than the one we were trying to fix. Stop here and let the
    // unresolved-summary path tell the user the truth instead.
    if (repair.spendCapped || repair.spendWinddown) {
      deps.log.warn(
        {
          projectId: spec.projectId,
          generationId: spec.generationId,
          attempt,
          spendCapped: repair.spendCapped,
        },
        'clean_build_gate_stopping_on_budget',
      );
      spec.onChunk?.(renderUnresolvedSummary(result));
      break;
    }
    // Continue the SAME session across attempts when we can, so attempt 2
    // remembers what attempt 1 already tried.
    if (repair.sessionId && repair.contextTokens > 0) {
      spec.resumeSessionId =
        sameInvocationResumeSessionId({
          sessionId: repair.sessionId,
          contextTokens: repair.contextTokens,
        }) ?? undefined;
    }
  }
  // The gate ran `build:verify` itself, so it owns the throwaway dist dir it
  // created. The repair loop sweeps between attempts; a gate that passed on
  // the first try never entered that loop and would otherwise leave the
  // directory behind for the finalize/dehydrate path to reason about.
  // Reuses the workspace-owner `exec`: `.next-verify` is written by that user,
  // and a root `rm -rf` cannot unlink inside an astra-owned 0755 tree without
  // CAP_DAC_OVERRIDE, which this container drops.
  await exec(buildVerifyDistCleanupCommand([spec.workDir])).catch(() => undefined);
  // `result` is null only when the loop never ran a gate (maxRepairs < 0, i.e.
  // misconfiguration). Returning null there is the pre-existing contract; the
  // container-loss flag has no verdict to attach to and no run to fail.
  return result ? { ...result, containerLost } : null;
}
