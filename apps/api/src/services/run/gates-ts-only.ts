// PHASE 4 — GATES, part three: server code we write is TypeScript, whatever the
// subject repository is written in.
//
// This is a gate about a DECISION rather than a defect. An extend run clones a
// user's JavaScript repository, and "follow the conventions this repo uses" is
// the right instruction for the code it already has and the wrong one for the
// `server/` we are about to add — a JavaScript backend in a project whose whole
// toolchain assumes TypeScript is not a style choice, it is a build that stops
// working the first time someone adds a type.
//
// The prompt states it (`TS_ONLY_SERVER_RULE`, placed immediately under the
// companion-backend block and above the existing-code context, because that is
// the text carrying `Stack: languages=javascript`). This is the check that the
// instruction landed, and the repair that follows when it did not.
//
// WHICH DIRECTORIES it inspects is the part that has been wrong before: import
// run-2 logged `ts_only_check {workDir:"/app/website"}` while the module it had
// just generated sat at `/app/mobile-app`. A gate that inspects the wrong
// workspace reports a pass over code it never looked at, so the workspaces come
// from `tsOnlyGateWorkspaces` and not from a branch at the call site.

import { sameInvocationResumeSessionId } from '../sandbox/session-reuse.js';
import {
  buildTsOnlyProbe,
  parseTsOnlyProbe,
  renderTsOnlyRepairPrompt,
  serverJsOffenders,
  shouldCheckTsOnly,
  tsOnlyFinding,
  tsOnlyGateWorkspaces,
} from '../sandbox/ts-only-gate.js';

import type { AstraPlatform } from '../controller/index.js';
import type { CleanBuildFinding } from '../sandbox/clean-build-gate.js';
import type { AstraEngineRun, Lane, SandboxPipelineService } from '../sandbox/pipeline.service.js';
import type { MotionLevel } from './policy.js';

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type TsOnlyDeps = Pick<
  SandboxPipelineService,
  | 'config'
  | 'detectWorkspaceUser'
  | 'log'
  | 'makeExec'
  | 'runOneEngineAstra'
>;

/**
 * Did this generation write server-side code in JavaScript? ONE workspace —
 * `enforceTsOnlyEverywhereWeWrote` above decides which, and calls this per
 * directory with that directory's own engine and session.
 *
 * Everything this platform emits on the server is TypeScript, including into a
 * JavaScript repository — see `ts-only-gate.ts` for the import run that
 * shipped a JavaScript backend and for the rule that now travels in the
 * prompt. The prompt rule is necessary and not sufficient, so this is the
 * deterministic net behind it.
 *
 * Its OWN small repair loop rather than a `CleanBuildFinding` handed to
 * `enforceCleanBuild`, for one reason: the clean-build gate is web-only (a
 * mobile app has no dev server to request pages from) and the reported defect
 * was on a mobile-only run. The finding SHAPE is still the gate's, so it
 * renders through `renderRepairPrompt` unchanged if it is ever routed there.
 *
 * Bounded exactly like `enforceBackendReady`: capped attempts, the same engine
 * session carried across them, stop on cancel, stop on the spend cap. Failing
 * SILENT is deliberate — a probe that cannot run must never manufacture a
 * repair turn against code that is fine.
 */
export async function enforceTsOnlyServer(
  deps: TsOnlyDeps,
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
    /** This run cloned the user's own repo (import / extend / partial). */
    partial: boolean;
    /** A `server/` workspace was staged for this run. */
    companionBackend: boolean;
    /** The cloned repo's base commit — what "we created it" is measured against. */
    baseSha: string | null;
    motionLevel?: MotionLevel | undefined;
    resumeSessionId?: string | undefined;
    onChunk?: ((text: string) => void) | undefined;
    onEvent?: ((eventName: string, data: string) => void) | undefined;
    abortSignal?: AbortSignal | undefined;
  },
): Promise<void> {
  if (!shouldCheckTsOnly({ partial: spec.partial, companionBackend: spec.companionBackend })) {
    return;
  }
  const exec = deps.makeExec(spec.containerId, await deps.detectWorkspaceUser(spec.containerId));
  const probeOnce = async (): Promise<CleanBuildFinding | null> => {
    try {
      const out = await exec(buildTsOnlyProbe(spec.workDir, spec.baseSha));
      const probe = parseTsOnlyProbe(out);
      const finding = tsOnlyFinding(probe);
      deps.log.info(
        {
          projectId: spec.projectId,
          generationId: spec.generationId,
          workDir: spec.workDir,
          mode: probe.mode,
          inconclusive: probe.inconclusive,
          createdJs: probe.createdJs.length,
          offenders: serverJsOffenders(probe.createdJs).slice(0, 20),
          finding: Boolean(finding),
        },
        'ts_only_check',
      );
      return finding;
    } catch (err) {
      deps.log.warn(
        { err, projectId: spec.projectId, generationId: spec.generationId, workDir: spec.workDir },
        'ts_only_check_failed',
      );
      return null;
    }
  };

  let finding = await probeOnce();
  if (!finding) return;

  const maxRepairs = deps.config.agent.cleanBuildMaxRepairs;
  let resumeSessionId = spec.resumeSessionId;
  for (let attempt = 1; attempt <= maxRepairs; attempt++) {
    if (spec.abortSignal?.aborted) return;
    // Re-derive the paths from the probe rather than parsing them back out of
    // the message: the repair prompt names every offender, the finding's
    // message names the first few.
    const out = await exec(buildTsOnlyProbe(spec.workDir, spec.baseSha)).catch(() => '');
    const offenders = serverJsOffenders(parseTsOnlyProbe(out).createdJs);
    if (offenders.length === 0) break;

    spec.onChunk?.(
      `[verify] server code was written in JavaScript — rewriting it in TypeScript (${attempt}/${maxRepairs})\n`,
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
      prompt: renderTsOnlyRepairPrompt(offenders, attempt, maxRepairs),
      stage: 'astra_repair',
      outputDir: spec.workDir,
      ...(resumeSessionId ? { resumeSessionId } : {}),
      onChunk: spec.onChunk,
      onEvent: spec.onEvent,
      abortSignal: spec.abortSignal,
    });
    if (repair.killed) break;
    // Same budget rule as the other gates: another repair round is the most
    // expensive remaining option, and a cap breach mid-rewrite leaves the
    // workspace worse off than the JavaScript we were replacing.
    if (repair.spendCapped || repair.spendWinddown) {
      deps.log.warn(
        {
          projectId: spec.projectId,
          generationId: spec.generationId,
          attempt,
          spendCapped: repair.spendCapped,
        },
        'ts_only_repair_stopping_on_budget',
      );
      break;
    }
    finding = await probeOnce();
    if (!finding) {
      deps.log.info(
        { projectId: spec.projectId, generationId: spec.generationId, attempt },
        'ts_only_clean_after_repair',
      );
      return;
    }
    if (repair.sessionId && repair.contextTokens > 0) {
      resumeSessionId =
        sameInvocationResumeSessionId({
          sessionId: repair.sessionId,
          contextTokens: repair.contextTokens,
        }) ?? undefined;
    }
  }

  // UNRECOVERED. Logged, and said out loud once — the user is about to be
  // handed a change-set that does not meet the platform's own contract, and a
  // silent hand-off is how that gets mistaken for a finished build.
  if (spec.abortSignal?.aborted) return;
  deps.log.warn(
    {
      projectId: spec.projectId,
      generationId: spec.generationId,
      workDir: spec.workDir,
      message: finding?.message,
    },
    'ts_only_unrecovered',
  );
  spec.onChunk?.(
    '[verify] Some server-side files were left in JavaScript — the platform writes TypeScript, ' +
      'so tell me and I will convert them.\n',
  );
}

/**
 * Run the TS-only gate over EVERY directory this generation authored into.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * Import run-2 (generation 0ed4ed6f) logged
 * `ts_only_check {workDir:"/app/website"}` while the module it had generated sat
 * at `/app/mobile-app`. Both call sites derived the directory from the block
 * they were in — `webDirForGate` in the `finalEngine !== 'mobile'` branch,
 * `outputDirFor('mobile')` in the `=== 'mobile'` one — and a `mobile_app` import over
 * a WEB repo makes `finalEngine` 'both', so it took the web branch and checked
 * the user's restructured web side. The gate passed without looking at a single
 * file we wrote.
 *
 * The layout already knows the answer: `engines × outputDirFor` is the same
 * pairing `output_layout_decided` records, so that is what the gate iterates.
 * Each workspace is repaired by ITS OWN engine and session — a repair turn
 * against `/app/mobile-app` has to run as dax with the dax session, or it
 * rewrites files in a workspace the resumed session has never seen.
 *
 * Failure is per-workspace and never fatal, exactly as before: verification
 * must not be the reason a finished generation fails.
 */
export async function enforceTsOnlyEverywhereWeWrote(
  deps: TsOnlyDeps,
  spec: {
    containerId: string;
    bridgeIp: string | null;
    port: number;
    projectId: string;
    generationId: string;
    userId: string;
    /** The engines that RAN — not the project's final engine. */
    engines: readonly Lane[];
    outputDirFor: (engine: Lane) => string;
    perEngine: readonly AstraEngineRun[];
    motionLevelFor: (engine: Lane) => MotionLevel;
    partial: boolean;
    companionBackend: boolean;
    baseSha: string | null;
    onChunk?: ((engine: Lane, text: string) => void) | undefined;
    onEvent?: ((engine: Lane, eventName: string, data: string) => void) | undefined;
    abortSignal?: AbortSignal | undefined;
  },
): Promise<void> {
  if (!shouldCheckTsOnly({ partial: spec.partial, companionBackend: spec.companionBackend })) {
    return;
  }
  const workspaces = tsOnlyGateWorkspaces({
    engines: spec.engines,
    outputDirFor: spec.outputDirFor,
  });
  // Logged BEFORE the probes: the defect this replaces was invisible precisely
  // because the only evidence of which workspace ran was buried in one
  // `ts_only_check` line per call.
  deps.log.info(
    {
      projectId: spec.projectId,
      generationId: spec.generationId,
      workspaces: workspaces.map((w) => `${w.engine}:${w.workDir}`),
    },
    'ts_only_gate_targets',
  );
  for (const ws of workspaces) {
    if (spec.abortSignal?.aborted) return;
    const run = spec.perEngine.find((e) => e.engine === ws.engine);
    const session = sameInvocationResumeSessionId(run);
    await enforceTsOnlyServer(deps, {
      containerId: spec.containerId,
      bridgeIp: spec.bridgeIp,
      port: spec.port,
      projectId: spec.projectId,
      generationId: spec.generationId,
      userId: spec.userId,
      platform: ws.engine === 'mobile' ? 'mobile' : 'web',
      engine: ws.engine,
      workDir: ws.workDir,
      partial: spec.partial,
      companionBackend: spec.companionBackend,
      baseSha: spec.baseSha,
      motionLevel: spec.motionLevelFor(ws.engine),
      ...(session ? { resumeSessionId: session } : {}),
      onChunk: (t) => spec.onChunk?.(ws.engine, t),
      onEvent: (name, data) => spec.onEvent?.(ws.engine, name, data),
      abortSignal: spec.abortSignal,
    }).catch((err: unknown) => {
      deps.log.warn(
        { err, projectId: spec.projectId, generationId: spec.generationId, workDir: ws.workDir },
        'ts_only_gate_failed_continuing',
      );
      return undefined;
    });
  }
}
