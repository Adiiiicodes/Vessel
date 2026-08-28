// A REFINEMENT — the second and every later turn on a project that already
// exists.
//
// It is not a small generation. It is a different problem, and the difference is
// what the model has to REDISCOVER before it can edit anything. On a fresh build
// the workspace is ours and the model wrote it; on a refinement the workspace is
// whatever the last turn left, and the expensive half of the request is working
// out what it is looking at. That is why the session decision (in `turn.ts`) is
// the biggest cost lever on this path, and why a cold refine gets the workspace
// INDEX injected immediately under the edit request rather than at the bottom of
// the prompt: parked below the generic build directives, "you already know this
// project, do not go exploring" is out-shouted and the model surveys the whole
// tree before touching a file.
//
// Everything else here is about not breaking a running app to change it: the
// preview is re-probed after a turn that may have built, the schema is re-applied
// only if it actually changed, and the dev server is restarted only when the
// changed paths say it must be.


import { ChangedFileTracker, requiresDevServerRestart } from '../sandbox/dev-server-restart.js';
import { buildProjectContextPrimer } from '../sandbox/project-context.js';
import { effectiveMotionLevel } from '../sandbox/three-d-intent.js';
import type { AstraOutcome, AstraPlatform } from '../controller/index.js';
import {
  resolveImageAssets,
  renderImageAssetsPrompt,
  type ImageAsset,
} from '../images/index.js';
import type { RecordedUsage } from '../generation/openrouter.client.js';
import { matchScene, renderSceneMatchPrompt } from '../sandbox/scene-catalog.js';
import { sameInvocationResumeSessionId } from '../sandbox/session-reuse.js';
import {
  truncatedTurnFinding,
  type CleanBuildFinding,
} from '../sandbox/clean-build-gate.js';
import {
  COST_UPDATE_EVENT,
  renderCostUpdate,
  type RunTokenTotals,
} from '../sandbox/run-cost.js';
import { sceneBlockEligible, sceneMatchIsFallback } from './media-policy.js';
import type { AttachmentRecord } from '../generation/attachment.repository.js';
import type { AstraEngineRun, SandboxPipelineService } from '../sandbox/pipeline.service.js';
import { buildAstraPrompt, type MotionLevel } from './policy.js';

/**
 * Parse the `.vessel-motion` marker stageStarterTemplate writes beside a staged
 * workspace. This is the ONLY reliable source of a built app's motion level:
 * 'animated' and '3d' stage the SAME template, so package.json cannot tell them
 * apart, and a cloned user repo can declare gsap/framer-motion while having none
 * of our components. Anything unrecognized ⇒ 'standard' (⇒ unchanged prompt).
 * Exported for unit testing.
 */
export function parseMotionMarker(raw: string): MotionLevel {
  const found = /(standard|animated|3d)/.exec(raw.trim())?.[1];
  return (found as MotionLevel | undefined) ?? 'standard';
}

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type RefineDeps = Pick<
  SandboxPipelineService,
  | 'attachmentService'
  | 'bootMobileBackendBestEffort'
  | 'bootPreviewBestEffort'
  | 'config'
  | 'container'
  | 'decideRefineSessionReuse'
  | 'detectResumeLayout'
  | 'enforceCleanBuild'
  | 'flushPipelineSideCalls'
  | 'llmUsage'
  | 'log'
  | 'logGenerationTerminal'
  | 'makeExec'
  | 'probeBackendHealthy'
  | 'probePreviewPortHealthy'
  | 'reachableHost'
  | 'reapplySchemaAfterModelEdit'
  | 'restorePreviewAfterModelBuild'
  | 'runOneEngineAstra'
  | 'sideCallSink'
>;

/**
 * Refinement over Astra — the follow-up-prompt equivalent of the hot generation
 * path (POST /projects/:id/prompt). The container is ALREADY resumed by the
 * caller, so this drives ONE turn against the in-container opencode.
 *
 * That turn CONTINUES the build's opencode session when the session is still
 * live in the running engine and has context headroom (probed, not assumed —
 * see sandbox/session-reuse.ts), so the model does not re-discover a codebase
 * it wrote itself. When it cannot, the turn opens a fresh session primed with a
 * deterministic workspace index (sandbox/project-context.ts) instead. Either
 * way the per-call token/cost ledger is persisted to llm_call_events.
 *
 * Afterwards it restores the preview (restarting the dev server when the change
 * touched something Next only reads at startup) and runs the clean-build gate,
 * so a refinement cannot quietly turn a working app into a broken one.
 *
 * Then, on a CLEAN completion, it dehydrates /app back to the project volume so
 * the refined code survives the next stop/resume. Without that dehydrate a later
 * resume would hydrate the pre-refine snapshot, silently discarding the change.
 * A failed/cancelled refine can leave /app half-edited, so it is NOT persisted —
 * the prior good volume is kept (mirrors finalizeGeneration's dehydrate gate).
 *
 * Never throws on an engine-reported failure (mirrors runOneEngineAstra): a
 * failure comes back as `outcome: 'failed'` for the route's SSE terminal.
 */
export async function runRefinementAstra(
  deps: RefineDeps,
  spec: {
    /** Docker container id of the (already-resumed) project container. */
    containerId: string;
    /** Reachable container address for opencode; null ⇒ clean failure. */
    bridgeIp: string | null;
    /** opencode serve port (endpoints.ports.agent). */
    port: number;
    /**
     * The LIVE preview's dev-server port. A refine turn runs a verification build
     * against a running `next dev`, so we re-probe this after the turn and restart
     * the server if the build took it down. Undefined ⇒ probe skipped.
     */
    previewPort?: number | undefined;
    platform: AstraPlatform;
    projectId: string;
    generationId: string;
    userId: string;
    prompt: string;
    /**
     * Wave C — resolved reference-image attachments (optional; absent → zero
     * behavior change). Staged into the container + vision-transcribed + folded
     * into the engine prompt below, mirroring the main-gen image pipeline.
     */
    attachments?: AttachmentRecord[] | undefined;
    onChunk?: ((text: string) => void) | undefined;
    onEvent?: ((eventName: string, data: string) => void) | undefined;
    abortSignal?: AbortSignal | undefined;
  },
): Promise<{ outcome: AstraOutcome }> {
  /** Wall clock for the terminal event — see `logGenerationTerminal`. */
  const refineStartedAt = Date.now();
  // Wave C — image context for refine. Stage any attached reference image(s)
  // into the container, vision-transcribe them into a UI spec, and source real
  // Unsplash photos, then fold all three into the engine prompt via
  // buildAstraPrompt with NO scaffold (the workspace is an ALREADY-built app,
  // not a fresh template). Every step is BEST-EFFORT / degraded-safe: a
  // staging/transcribe/unsplash failure degrades to a warning and the refine
  // proceeds on the raw prompt (same pinned semantics as the main-gen path).
  let attachmentPaths: string[] = [];
  let imageSpec: string | null = null;
  if (deps.attachmentService && spec.attachments && spec.attachments.length > 0) {
    try {
      attachmentPaths = await deps.attachmentService.stageIntoContainer(
        spec.containerId,
        spec.projectId,
        spec.generationId,
        spec.attachments,
      );
    } catch (err) {
      deps.log.warn(
        { err, projectId: spec.projectId, generationId: spec.generationId },
        'refine_attachment_stage_failed_continuing',
      );
    }
    spec.onChunk?.('[attachments] analyzing reference image(s)…\n');
    try {
      imageSpec = await deps.attachmentService.describeForGeneration(spec.attachments, {
        apiKey: deps.config.openrouter.apiKey,
        model: deps.config.openrouter.visionModel,
        timeoutMs: deps.config.openrouter.visionTimeoutMs,
        appUrl: deps.config.github.frontendUrl,
      });
    } catch (err) {
      deps.log.warn(
        { err, projectId: spec.projectId, generationId: spec.generationId },
        'refine_attachment_describe_failed_continuing',
      );
    }
  }

  // Verbatim asset staging (Feature A) — same layout-aware ADDITIONAL
  // staging the main-gen path does, applied to the already-built workspace.
  // Layout-aware via detectResumeLayout's own filesystem probe (the refine
  // request carries only spec.platform, which cannot by itself say whether
  // the project is dual): a dual project gets BOTH the web and mobile
  // attachment dirs staged even though this turn drives only one engine, so
  // the file is available regardless of which half the user's next prompt
  // touches. Best-effort — mirrors the block above.
  let verbatimAssetPaths: string[] = [];
  if (deps.attachmentService && spec.attachments && spec.attachments.length > 0) {
    try {
      const layout = await deps.detectResumeLayout(spec.containerId, spec.projectId);
      const targetDirs = layout.isDual
        ? ['/app/website/public/attachments', '/app/mobile-app/assets/attachments']
        : [spec.platform === 'mobile' ? '/app/assets/attachments' : '/app/public/attachments'];
      verbatimAssetPaths = await deps.attachmentService.stageAttachmentsIntoAssets(
        spec.containerId,
        spec.attachments,
        targetDirs,
      );
    } catch (err) {
      deps.log.warn(
        { err, projectId: spec.projectId, generationId: spec.generationId },
        'refine_attachment_verbatim_stage_failed_continuing',
      );
    }
  }

  // Real-image sourcing (Unsplash) — same best-effort, key-gated path as main gen.
  let imageAssets: ImageAsset[] = [];
  if (deps.config.unsplash.enabled) {
    try {
      imageAssets = await resolveImageAssets(spec.prompt, {
        ...(((): { onUsage?: (u: RecordedUsage) => void } => {
          const sink = deps.sideCallSink(
            {
              generationId: spec.generationId,
              projectId: spec.projectId,
              userId: spec.userId,
              // This is the REFINE path, so its side calls belong to a
              // refinement. Omitting it defaulted them to false while the
              // engine turns of the same generation recorded true — the
              // generation then disagreed with itself in the ledger (seen on
              // 5dfc2d2f: image_plan false, all ten engine rows true).
              // sideCallSink caches one recorder per generation, so this is
              // the call that decides the tag for every side call here.
              isRefinement: true,
            },
            'image_plan',
          );
          return sink ? { onUsage: sink } : {};
        })()),
        enabled: deps.config.unsplash.enabled,
        accessKey: deps.config.unsplash.accessKey,
        timeoutMs: deps.config.unsplash.timeoutMs,
        maxImages: deps.config.unsplash.maxImages,
        openrouterApiKey: deps.config.openrouter.apiKey,
        classifierModel: deps.config.openrouter.classifierModel,
        llmTimeoutMs: deps.config.openrouter.timeoutMs,
        appUrl: deps.config.github.frontendUrl,
        log: deps.log,
      });
    } catch (err) {
      deps.log.warn(
        { err, projectId: spec.projectId, generationId: spec.generationId },
        'refine_image_assets_failed_continuing',
      );
    }
  }

  // Motion grounding on REFINE: there is no scaffold preamble here, so a
  // motion build would silently lose MOTION_RULE/THREE_D_RULE on every
  // follow-up turn and the model would start hand-rolling raw animation. The
  // composer's selector isn't persisted on the project row, so the LEAST
  // invasive correct signal is the workspace's OWN package.json — one cheap
  // exec read with the same helper the rest of this class uses. Web-only, and
  // best-effort: any failure ⇒ 'standard' ⇒ the prompt is unchanged.
  let motionLevel: MotionLevel = 'standard';
  if (spec.platform !== 'mobile') {
    try {
      // Read the marker stageStarterTemplate wrote, NOT the declared deps:
      //  • 'animated' and '3d' share one template, so package.json cannot tell
      //    them apart — a deps probe would call every animated app '3d' and
      //    order a 3D hero onto a 2D site.
      //  • A dual web+mobile project keeps the web app in /app/website, so /app
      //    has no package.json at all and the probe would silently read nothing.
      //  • A cloned/imported user repo may well declare gsap or framer-motion
      //    without having ANY of our components — pointing it at
      //    components/motion/* would send it importing modules that don't exist.
      // Only OUR staged workspaces carry .vessel-motion, so this is exact.
      const raw = await deps.makeExec(spec.containerId)(
        'cat /app/.vessel-motion 2>/dev/null || cat /app/website/.vessel-motion 2>/dev/null || echo standard',
      );
      motionLevel = parseMotionMarker(raw);
      // Same promotion as a fresh build: "add a rotating 3D model of the
      // product" is a 3D request whether it arrives in the first prompt or the
      // fifth. The workspace is already the web-experience template either
      // way, so this changes nothing on disk — only whether the model gets the
      // scene catalog and the 3D rules to do it properly.
      const promoted = effectiveMotionLevel(motionLevel, spec.prompt);
      if (promoted.promoted) {
        motionLevel = promoted.motionLevel;
        deps.log.info(
          { projectId: spec.projectId, generationId: spec.generationId, match: promoted.match },
          'refine_three_d_intent_promoted_from_prompt',
        );
      }
    } catch (err) {
      deps.log.warn(
        { err, projectId: spec.projectId, generationId: spec.generationId },
        'refine_motion_level_probe_failed_continuing',
      );
    }
  }

  // Deterministic 3D scene grounding on REFINE. Same conditions as the main
  // gen (web + '3d'; a refine is never partial and never the admin-panel
  // toggle) and free — matchScene is pure string work, no network, no clock.
  //
  // ONE extra guard the main gen does not need: a refine prompt is an
  // INSTRUCTION ("make the hero bolder"), not a brief, so it routinely matches
  // no scene at all. Injecting the fallback there would order the model to
  // re-skin a site that already made a deliberate scene choice, on every
  // follow-up turn. So the block is emitted only when the prompt actually names
  // a subject — see sceneMatchIsFallback.
  let sceneMatchBlock = '';
  if (
    sceneBlockEligible({
      platform: spec.platform,
      motionLevel,
      isPartial: false,
      adminPanel: false,
    })
  ) {
    const match = matchScene(spec.prompt);
    if (!sceneMatchIsFallback(match)) {
      sceneMatchBlock = renderSceneMatchPrompt(match);
      deps.log.info(
        { projectId: spec.projectId, generationId: spec.generationId, scene: match.scene },
        'refine_scene_match_injected',
      );
    }
  }

  // WARM-START DECISION. This is the difference between a refinement that
  // costs a few thousand tokens and one that re-reads the entire project
  // first. Continue the build's opencode session when it is provably still
  // live and has headroom; otherwise open a fresh one but hand it a
  // deterministic workspace index so it STILL does not have to explore.
  // WHERE THIS PROJECT'S WEB APP ACTUALLY LIVES.
  //
  // Everything downstream used to hardcode '/app', which is right for a
  // single-engine project and wrong for a dual one: a dual project's website
  // is at /app/website, so the restore swept the wrong directory and the
  // restart booted a dev server from a path with no package.json in it —
  // chooseDevServer matched nothing and the "restart" silently did nothing at
  // all. Probe the layout instead of assuming it, exactly as resume does.
  //
  // Computed HERE, before the session-reuse decision, because the workspace
  // primer below needs it too: indexing '/app' on a dual project describes
  // the wrapper directory rather than the app the turn is about to edit, so
  // the one turn that most needs an accurate index gets the least useful one.
  const refineLayout = await deps.detectResumeLayout(spec.containerId, spec.projectId).catch(
    (err: unknown) => {
      deps.log.warn(
        { err, projectId: spec.projectId, generationId: spec.generationId },
        'refine_layout_probe_failed_assuming_single',
      );
      return null;
    },
  );
  const refineWebDir = refineLayout?.webDir ?? '/app';

  const reuse = await deps.decideRefineSessionReuse({
    projectId: spec.projectId,
    platform: spec.platform,
    containerId: spec.containerId,
    bridgeIp: spec.bridgeIp,
    port: spec.port,
  });
  let projectContext = '';
  if (!reuse.resumeSessionId) {
    projectContext = await buildProjectContextPrimer({
      workDir: refineWebDir,
      exec: deps.makeExec(spec.containerId),
      log: deps.log,
    });
  }
  deps.log.info(
    {
      projectId: spec.projectId,
      generationId: spec.generationId,
      reason: reuse.reason,
      warmStart: !!reuse.resumeSessionId,
      primerChars: projectContext.length,
    },
    'refine_session_start',
  );

  // Records every path the turn writes, off the events we already forward, so
  // the restart decision below is made from what happened rather than guessed.
  const changed = new ChangedFileTracker();

  // NO scaffold — the refine target is an already-built app, not a template.
  const promptForEngine = buildAstraPrompt(spec.prompt, {
    imageSpec: imageSpec ?? undefined,
    attachmentPaths,
    verbatimAssetPaths,
    imageAssetsBlock: renderImageAssetsPrompt(imageAssets, spec.platform),
    motionLevel,
    ...(sceneMatchBlock ? { sceneMatchBlock } : {}),
    ...(projectContext ? { projectContext } : {}),
    // A continued session already holds the whole build conversation, so the
    // edit request is all it needs. Say so explicitly — otherwise the standing
    // build directives read as a fresh brief and invite a re-survey.
    ...(reuse.resumeSessionId ? { refineWarmStart: true } : {}),
  });

  const driveTurn = async (prompt: string, warm: boolean): Promise<AstraEngineRun> =>
    deps.runOneEngineAstra({
      ...(warm && reuse.resumeSessionId
        ? { resumeSessionId: reuse.resumeSessionId, requireResume: true }
        : {}),
      bridgeIp: spec.bridgeIp,
      port: spec.port,
      containerId: spec.containerId,
      engine: spec.platform === 'mobile' ? 'mobile' : 'web',
      platform: spec.platform,
      // Probed from the workspace marker above — a refine of a motion project
      // rebuilds the same heavy template, so it needs the raised budgets too.
      motionLevel,
      // This method IS the refinement path. Stated rather than inferred,
      // because a refine whose warm session vanished (the cold retry below)
      // has NO resumable session and the old heuristic would have called it a
      // fresh generation.
      isRefinement: true,
      // …and SAY SO IN THE LEDGER. Without this every refine engine row landed
      // under the default `astra_build`, indistinguishable from the original
      // build's turns in any per-stage breakdown. `is_refinement` alone is not
      // enough: the repair and audit turns of a refinement carry it too, so
      // "what did the user's edit request itself cost" had no answer.
      stage: 'astra_refine',
      projectId: spec.projectId,
      generationId: spec.generationId,
      userId: spec.userId,
      prompt,
      outputDir: '/app',
      onChunk: spec.onChunk,
      // Tee the structured events: the browser gets them unchanged, and we keep
      // the written paths so we can tell whether the dev server has to restart.
      onEvent: (name, data) => {
        changed.observe(name, data);
        spec.onEvent?.(name, data);
      },
      abortSignal: spec.abortSignal,
    });

  let res = await driveTurn(promptForEngine, true);

  // The session died between our probe and the engine's. Nothing ran, so this
  // costs one probe and no tokens — but the prompt we built told the model it
  // already knew this project and gave it no index, which in a blank session
  // is worse than never having claimed a warm start. Rebuild cold and retry.
  if (res.resumeUnavailable) {
    deps.log.warn(
      { projectId: spec.projectId, generationId: spec.generationId },
      'refine_warm_session_vanished_retrying_cold',
    );
    const coldContext = await buildProjectContextPrimer({
      workDir: refineWebDir,
      exec: deps.makeExec(spec.containerId),
      log: deps.log,
    });
    res = await driveTurn(
      buildAstraPrompt(spec.prompt, {
        imageSpec: imageSpec ?? undefined,
        attachmentPaths,
        verbatimAssetPaths,
        imageAssetsBlock: renderImageAssetsPrompt(imageAssets, spec.platform),
        motionLevel,
        ...(sceneMatchBlock ? { sceneMatchBlock } : {}),
        ...(coldContext ? { projectContext: coldContext } : {}),
      }),
      false,
    );
  }

  // P1 — the refine turn just ran a verification build against the LIVE preview.
  // Sweep .next-verify and, if the dev server stopped serving, restart it.
  await deps.restorePreviewAfterModelBuild({
    containerId: spec.containerId,
    projectId: spec.projectId,
    previewPort: spec.previewPort,
    workDir: refineWebDir,
  });

  // A LIVE-BUT-STALE process. The probe above only catches a server that fell
  // over; one that is serving happily from code or config it read at startup
  // answers it perfectly and gets left alone. Then the user reloads, sees the
  // old behaviour, and asks for the same change again — paying twice.
  //
  // Decided PER PROCESS. The frontend hot-reloads nearly everything so it is
  // bounced only for the files Next reads once; the companion backend runs
  // under `tsx` with no watcher, so any change to its source means the running
  // process is serving code that no longer exists on disk. Restarting them
  // together would make every backend tweak cost a blank preview and a full
  // recompile for no reason.
  if (!res.killed) {
    const decision = requiresDevServerRestart(changed.list());
    if (!decision.restart && changed.truncated) {
      // The path list hit its cap, so "no trigger found" is not authoritative
      // — a config file could have been evicted past it. Not restarting is
      // still the right default (a needless restart costs every ordinary
      // refinement), but the uncertainty belongs in the log rather than nowhere.
      deps.log.warn(
        { projectId: spec.projectId, generationId: spec.generationId },
        'refine_restart_decision_on_truncated_change_set',
      );
    }

    if (decision.restart) {
      deps.log.info(
        {
          projectId: spec.projectId,
          generationId: spec.generationId,
          reason: decision.reason,
          targets: decision.targets,
          workDir: refineWebDir,
        },
        'refine_dev_server_restart_required',
      );
    }

    // ── The companion Node backend ───────────────────────────────────────
    // Restarted FIRST: when a turn changed both halves, the frontend should
    // come back against an API that is already serving the new code, not race
    // it. bootMobileBackendBestEffort pkills the running `tsx` and relaunches
    // it under the supervisor, so it is already a restart; `resume: true`
    // stops it re-provisioning a database that has not changed.
    if (decision.targets.includes('backend')) {
      const row = await deps.container
        .getProjectContainerRow(spec.projectId)
        .catch(() => null);
      const backendPort = row?.backend_port ?? undefined;
      spec.onChunk?.(`[api] ${decision.reason} — restarting the backend\n`);
      await deps.bootMobileBackendBestEffort(
        deps.makeExec(spec.containerId),
        spec.containerId,
        spec.projectId,
        refineWebDir,
        backendPort,
        true,
      ).catch((err: unknown) =>
        deps.log.warn(
          { err, projectId: spec.projectId, generationId: spec.generationId },
          'refine_backend_restart_failed',
        ),
      );
      if (backendPort !== undefined) {
        const healthy = await deps.probeBackendHealthy(
          await deps.reachableHost(spec.containerId),
          backendPort,
        );
        if (healthy) {
          spec.onEvent?.(
            'backend_restarted',
            JSON.stringify({ engine: 'web', data: { reason: decision.reason } }),
          );
        } else {
          // Say it out loud. A backend that did not come back is the exact
          // failure that reads to the user as "the app is broken and nobody
          // told me" — the whole reason this path stopped being silent.
          const tail = await deps.makeExec(spec.containerId)(
            `tail -30 ${refineWebDir}/server/.backend.log 2>/dev/null || true`,
          ).catch(() => '');
          deps.log.warn(
            {
              projectId: spec.projectId,
              generationId: spec.generationId,
              backendPort,
              backendLog: tail.slice(-1500),
            },
            'refine_backend_restart_unhealthy',
          );
          spec.onChunk?.(
            '[api] the backend did not come back cleanly — see the Logs tab (BACKEND) for why\n',
          );
        }
      }
    }

    // ── The app's own dev server ─────────────────────────────────────────
    if (decision.targets.includes('frontend') && spec.previewPort) {
      spec.onChunk?.(`[preview] ${decision.reason} — restarting the dev server\n`);
      // `forceRestart` is not optional here. The double-start guard inside
      // bootPreviewBestEffort skips the relaunch whenever the port answers
      // <500 — and a stale server answers perfectly. Without it this call
      // returns having done nothing, which is precisely the bug.
      const restarted = await deps.bootPreviewBestEffort(
        spec.containerId,
        spec.previewPort,
        spec.projectId,
        refineWebDir,
        true,
        undefined,
        false,
        'web',
        true,
      ).catch((err: unknown) => {
        deps.log.warn({ err, projectId: spec.projectId }, 'refine_dev_server_restart_failed');
        return null;
      });
      // Only tell the browser to reload if the server actually came back.
      // Announcing a restart that threw sends the iframe at a dead port and
      // replaces a stale-but-working preview with a broken one.
      if (
        restarted &&
        (await deps.probePreviewPortHealthy(
          await deps.reachableHost(spec.containerId),
          spec.previewPort,
        ))
      ) {
        spec.onEvent?.(
          'preview_restarted',
          JSON.stringify({ engine: 'web', data: { reason: decision.reason } }),
        );
      } else {
        deps.log.warn(
          { projectId: spec.projectId, generationId: spec.generationId },
          'refine_dev_server_restart_unhealthy_no_reload',
        );
        spec.onChunk?.('[preview] the dev server did not come back cleanly — reload manually\n');
      }
    }
  }

  // Prove the refined app still compiles and serves before the user looks at
  // it. A refinement is where this matters most: the user is watching a live
  // preview of something that already worked, so a turn that breaks the build
  // turns a working app into a broken one in front of them.
  // WEB ONLY. A mobile template declares `typecheck` but no `build:verify`, so
  // an unguarded gate would run tsc over React Native code and spend paid
  // repair turns on it — using repair instructions written about `next build`.
  // Every other mobile-sensitive step in this function is guarded the same way.
  const repairSession = sameInvocationResumeSessionId({
    sessionId: res.sessionId,
    contextTokens: res.contextTokens,
  });
  // One-shot: asserted on the first gate attempt and then spent, so the loop
  // is not held open by a stale fact after the work has landed.
  let refineTruncationPending = res.truncated;
  if (refineTruncationPending) {
    deps.log.warn(
      { projectId: spec.projectId, generationId: spec.generationId },
      'astra_refine_turn_truncated_routing_to_repair',
    );
  }
  const refineTruncationFinding = async (): Promise<CleanBuildFinding[]> => {
    if (!refineTruncationPending) return [];
    refineTruncationPending = false;
    return [truncatedTurnFinding()];
  };
  if (!res.killed && res.exitCode === 0 && spec.platform !== 'mobile') {
    // Guarded exactly like the main-generation call site. Without this an
    // exception in verification propagates out of the whole method, so the
    // dehydrate below never runs: a refinement that actually SUCCEEDED gets
    // reported as failed AND its edit is not persisted to the project volume.
    await deps.enforceCleanBuild({
      containerId: spec.containerId,
      bridgeIp: spec.bridgeIp,
      port: spec.port,
      projectId: spec.projectId,
      generationId: spec.generationId,
      userId: spec.userId,
      platform: spec.platform,
      engine: 'web',
      workDir: '/app',
      previewPort: spec.previewPort,
      motionLevel,
      // Repairs continue the turn that made the mess, so the model is fixing
      // an edit it remembers rather than a file it has to read first.
      ...(repairSession ? { resumeSessionId: repairSession } : {}),
      // A refine turn can be cut off by the output cap exactly as a build turn
      // can, and it matters MORE here: the user is watching a live preview of
      // something that already worked, so a half-applied edit turns a working
      // app into a broken one in front of them. Reported once - session.ts
      // continues the repair turn's own truncations.
      //
      // The page-wiring check deliberately does NOT run on this path: a
      // refinement that adds a component without touching the home page is
      // doing exactly what was asked (see shouldCheckPageWiring).
      ...(res.truncated ? { extraFindings: refineTruncationFinding } : {}),
      onChunk: spec.onChunk,
      onEvent: spec.onEvent,
      abortSignal: spec.abortSignal,
    }).catch((err: unknown) => {
      deps.log.warn(
        { err, projectId: spec.projectId, generationId: spec.generationId },
        'clean_build_gate_failed_continuing',
      );
      return null;
    });
  }

  const outcome: AstraOutcome = res.killed
    ? 'cancelled'
    : res.exitCode === 0
      ? 'completed'
      : 'failed';

  // REFINE GAP (train #17) — re-check the schema NOW that the model's own turn
  // is done. The resume boot's provisionAppDatabase already verified-applied
  // whatever schema.ts held at hydrate time, before this turn ran; if the model
  // just edited it (adding a column, say), that edit is unwitnessed until this
  // runs. Content-hash-gated (see reapplySchemaAfterModelEdit) so the common case
  // — a refine that never touches the schema — costs nothing. Web only: a mobile
  // refine's companion backend, when it has one, is provisioned by a separate
  // path. Runs BEFORE dehydrate and before this returns, so the caller's
  // pipeline_complete/refine_completed can never race ahead of a shipped-but-
  // unapplied schema (the exact window Kilnhouse d866ed96 hit).
  if (outcome === 'completed' && spec.platform !== 'mobile') {
    const layout = await deps.detectResumeLayout(spec.containerId, spec.projectId);
    await deps.reapplySchemaAfterModelEdit(spec.containerId, spec.projectId, layout.webDir);
  }

  // NO DEHYDRATE (ADR-0002). The refined code and the opencode session DB are
  // already on the workspace volume and survive the next stop/resume by
  // construction. Copying /app to the volume when /app IS the volume is a
  // whole-workspace read-and-write-back on every completed turn, through a
  // staging swap, for no gain.
  // A refinement makes non-engine calls too — the vision pre-pass when the
  // turn carries an attached image. Without this flush those rows were built
  // into a recorder nobody drained: the spend was invisible AND the map leaked
  // one entry per refinement, so a long-lived process accumulated them for the
  // life of every project it touched.
  await deps.flushPipelineSideCalls(spec.generationId, spec.projectId);

  // THE AUTHORITATIVE COST FRAME — for a REFINEMENT.
  //
  // `runGenerationInWarmContainer` has emitted one of these since run-cost.ts
  // was written; this path never did. So a refinement's chat card was still
  // showing the LAST per-step `cost_update` — one opencode step out of dozens
  // — which is the exact bug that frame exists to fix, left live on half the
  // product. Measured on 2026-08-02: the card said "18k tokens · $0.008" for a
  // refinement the ledger records as 684,239 tokens · $0.094397. ~12x low, on
  // the first number the user sees.
  //
  // Read back from `llm_call_events` rather than re-summed from the turns
  // in scope here, because the ledger is what the usage panel reads. Summing
  // locally would mean two independent additions of the same money — the
  // arrangement that produced the discrepancy in the first place — and this
  // path spends across the main turn AND the clean-build repair rounds, which
  // return separately. Best-effort: a reporting frame never fails a refinement.
  let refineTotal: { llmUsd: number; tokens: RunTokenTotals } | undefined;
  if (deps.llmUsage) {
    try {
      const totals = await deps.llmUsage.getGenerationTotals(spec.generationId);
      if (totals.hasData) {
        const engine = spec.platform === 'mobile' ? 'mobile' : 'web';
        const tokens: RunTokenTotals = {
          input: totals.inputTokens,
          output: totals.completionTokens,
          // The ledger stores output+reasoning together in completion_tokens,
          // so reasoning is already counted above.
          reasoning: 0,
          cache: { read: totals.cachedInputTokens, write: totals.cacheCreationTokens },
          billable: totals.inputTokens + totals.completionTokens,
          total: totals.totalTokens,
        };
        const llmUsd = Number(totals.costUsd ?? 0);
        refineTotal = { llmUsd, tokens };
        spec.onEvent?.(
          COST_UPDATE_EVENT,
          renderCostUpdate(
            engine,
            {
              tokens,
              llmUsd,
              // fal spend already has its own rows in the same ledger, so it
              // is inside costUsd — counting it again here would double it.
              mediaUsd: 0,
              cost: llmUsd,
              calls: totals.numCalls,
            },
            // This method IS the refine path.
            true,
          ),
        );
      }
    } catch (err) {
      deps.log.warn(
        { err, projectId: spec.projectId, generationId: spec.generationId },
        'refine_cost_total_failed',
      );
    }
  }

  deps.logGenerationTerminal({
    projectId: spec.projectId,
    generationId: spec.generationId,
    userId: spec.userId,
    reason: outcome === 'completed' ? 'completed' : outcome === 'cancelled' ? 'cancelled' : 'failed',
    startedAt: refineStartedAt,
    perEngine: [res],
    ...(refineTotal ? { total: refineTotal } : {}),
  });

  return { outcome };
}
