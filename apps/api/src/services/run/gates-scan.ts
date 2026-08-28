// PHASE 4 — GATES, part two: the checks that read the WORKSPACE rather than run it.
//
// Split from `gates.ts` for size, and the line falls somewhere real: everything
// here answers a question that `npm run typecheck` cannot be asked. A page that
// compiles perfectly can still be the starter demo the model never edited, can
// still import an image it never uses, can still mount a canvas that renders a
// flat void, and can still be a hand-authored 3D scene in a library the prompt
// froze. Every one of those passes typecheck, `next build` and a route probe.
//
// THE RENDER PROBE is the expensive one and it is now unconditional on a `3d`
// build, because that tier's whole value is a canvas that renders and a canvas
// that renders NOTHING passes every other gate. It costs minutes on this
// hardware — a single `Page.captureScreenshot` of a live WebGL canvas under
// SwiftShader runs 100-140 s — and no flag makes it cheap. A probe that does not
// finish reports nothing, so the budgets are sized to let it finish.
//
// THE SCENE BASELINE is REPORTED, not repaired. Undoing a hand-written scene is
// a design decision about the user's page, and a model told to "undo your scene"
// is as likely to write a second one.

import type { AstraPlatform } from '../controller/index.js';
import { describeImages, type RecordedUsage } from '../generation/openrouter.client.js';
import type { CleanBuildFinding } from '../sandbox/clean-build-gate.js';
import { checkCinematicQuality, formatCinematicFindings } from '../sandbox/cinematic-gate.js';
import {
  checkComposeEnforcement,
  checkOfflineAssets,
  formatGateFindings,
  type MotionGateSourceFile,
} from '../sandbox/motion-gates.js';
import type { ImageAsset } from '../images/index.js';
import {
  buildImageUsageProbe,
  imageUsageFinding,
  parseImageUsageProbe,
} from '../sandbox/image-usage-gate.js';
import {
  TEMPLATES_ROOT,
  buildPageWiringProbe,
  pageWiringFinding,
  parsePageWiringProbe,
} from '../sandbox/page-wiring-gate.js';
import type { Lane, SandboxPipelineService } from '../sandbox/pipeline.service.js';
import {
  buildSceneBaselineCommand,
  evaluateSceneBaseline,
  parseSceneBaselineOutput,
  renderSceneBaselineSummary,
} from '../sandbox/scene-baseline.js';
import { sameInvocationResumeSessionId } from '../sandbox/session-reuse.js';
import {
  buildProbeCommand,
  evaluateVisualVerify,
  parseProbeReport,
  parseVisionVerdict,
  renderVisionPrompt,
  renderVisualRepairPrompt,
  visualVerifyRequired,
  type VisionVerdict,
} from '../sandbox/visual-verify.js';
import { WORKSPACE_USER } from '../sandbox/workspace-user.js';
import type { MotionLevel } from './policy.js';

/** How many of the probe's screenshots the vision critique looks at. */
const VISION_MAX_SCREENSHOTS = 2;

/** Refuse a screenshot larger than this rather than pull it into memory. */
const VISION_MAX_SCREENSHOT_BYTES = 3_000_000;

/**
 * What these checks reach for on the pipeline, and nothing else.
 */
export type GateScanDeps = Pick<
  SandboxPipelineService,
  | 'config'
  | 'detectWorkspaceUser'
  | 'log'
  | 'makeExec'
  | 'restorePreviewAfterModelBuild'
  | 'runOneEngineAstra'
>;

/**
 * Ask a vision model whether the rendered page looks deliberately designed.
 *
 * The deterministic probe answers "is anything BROKEN" — a blank canvas, an
 * uncaught error, a request that 404d. It cannot answer "does this look like
 * a machine made it", which is the actual complaint about generated 3D and
 * generated layout, and the reason a page can pass every check and still be
 * unshippable.
 *
 * Screenshots are read out of the container as base64. Bounded hard: a couple
 * of images at a sane size, because this is a per-attempt cost on every web
 * build and an unbounded read of an arbitrarily large PNG through a docker
 * exec is a memory problem, not just a slow one.
 *
 * Never throws, and a failure is NOT a verdict: an unreadable screenshot or an
 * unparseable reply returns null, and the caller treats null as "no opinion"
 * rather than as approval. Same rule as `verified` — a check that did not run
 * must never read as a check that passed.
 */
export async function runVisionCritique(
  deps: GateScanDeps,
  exec: (cmd: string) => Promise<string>,
  projectId: string,
  screenshots: readonly { path: string | null }[],
  onUsage?: ((u: RecordedUsage) => void) | undefined,
): Promise<VisionVerdict | null> {
  const apiKey = deps.config.openrouter.apiKey;
  if (!apiKey) return null;
  // A screenshot the probe could not write carries a null path; there is
  // nothing to read and asking a vision model about it is meaningless.
  const picked = screenshots
    .filter((sc): sc is { path: string } => typeof sc.path === 'string' && sc.path.length > 0)
    .slice(0, VISION_MAX_SCREENSHOTS);
  if (picked.length === 0) return null;

  const images: Array<{ base64: string; contentType: string }> = [];
  for (const shot of picked) {
    const b64 = await exec(
      // Size-gated in the shell rather than after the read: refusing a huge
      // PNG only once it is already a string in this process defeats the cap.
      `f=${JSON.stringify(shot.path)}; ` +
        `[ -f "$f" ] && [ "$(wc -c < "$f")" -le ${VISION_MAX_SCREENSHOT_BYTES} ] && ` +
        `base64 -w0 "$f" 2>/dev/null || true`,
    ).catch(() => '');
    const clean = b64.trim();
    if (clean.length > 0) images.push({ base64: clean, contentType: 'image/png' });
  }
  if (images.length === 0) return null;

  try {
    const res = await describeImages({
      images,
      instruction: renderVisionPrompt({
        url: 'the generated page',
        screenshotCount: images.length,
      }),
      apiKey,
      model: deps.config.openrouter.visionModel,
      timeoutMs: deps.config.openrouter.visionTimeoutMs,
      appUrl: deps.config.github.frontendUrl,
      log: deps.log,
      ...(onUsage ? { onUsage } : {}),
    });
    const parsed = parseVisionVerdict(res.text);
    if (!parsed.ok) {
      deps.log.warn({ projectId, reason: parsed.reason }, 'visual_verify_vision_unparseable');
      return null;
    }
    return parsed.verdict;
  } catch (err) {
    deps.log.warn({ err, projectId }, 'visual_verify_vision_failed');
    return null;
  }
}

/**
 * Is the FROZEN 3D scene library still the one the image shipped?
 *
 * One exec, no model call, no repair turn. `THREE_D_RULE`, the scene-match
 * block and §3 of the `react-three-fiber` skill all now say the same thing —
 * the 28-scene catalogue is frozen, pick the closest and brand it through
 * `params` — but all three of those are PROMPT, and the one time it was
 * measured the model wrote its own scene anyway and edited two frozen registry
 * files to mount it. Nothing noticed, because the result typechecked, built and
 * served a 200.
 *
 * This is what notices: `components/three/` in the workspace, hashed, against
 * the identical directory baked into the image the workspace was staged from.
 * See scene-baseline.ts for why the comparison is in-container (the API image
 * carries no copy of the templates) and why "the check could not run" can never
 * compute as a pass.
 *
 * REPORTED, NOT REPAIRED. There is no repair machinery to feed this to that
 * would not make things worse: the only mechanical fix is deleting the model's
 * scene and swapping the page to a catalogue one, which is a design decision
 * about the user's page, and a repair turn told to "undo your scene" is as
 * likely to hand-write a second one. So the finding goes to the user, on the
 * stream, with the file names — the same posture the visual gate takes when it
 * runs out of repair attempts, and the same one `collectPageWiringFinding`
 * takes. It is a `scene_baseline` event so a caller can branch on it, and the
 * log line is the machine-readable copy.
 *
 * WEB + 3D/animated ONLY. `standard` never stages `web-experience`, so there is
 * no frozen library in the workspace to compare and the check would report its
 * own absence on every plain build.
 */
export async function enforceSceneBaseline(
  deps: GateScanDeps,
  spec: {
    containerId: string;
    projectId: string;
    generationId: string;
    workDir: string;
    motionLevel?: MotionLevel | undefined;
    onChunk?: ((text: string) => void) | undefined;
    onEvent?: ((eventName: string, data: string) => void) | undefined;
  },
): Promise<void> {
  if (spec.motionLevel !== '3d' && spec.motionLevel !== 'animated') return;

  // WORKSPACE_USER, like every other gate exec: /app is mode 1777 and the
  // exec-identity invariant lives in one place rather than one per caller.
  const exec = deps.makeExec(spec.containerId, WORKSPACE_USER);
  const raw = await exec(buildSceneBaselineCommand({ workDir: spec.workDir })).catch(
    (err: unknown) => {
      deps.log.warn({ err, projectId: spec.projectId }, 'scene_baseline_exec_failed');
      return '';
    },
  );
  const result = evaluateSceneBaseline(parseSceneBaselineOutput(raw));

  deps.log.info(
    {
      projectId: spec.projectId,
      generationId: spec.generationId,
      checked: result.checked,
      clean: result.clean,
      findings: result.totalFindings,
      sceneFindings: result.sceneFindings,
      uncheckedReason: result.uncheckedReason,
      paths: result.findings.map((f) => `${f.kind}:${f.path}`),
    },
    'scene_baseline',
  );

  if (result.checked && result.clean) return;

  for (const line of renderSceneBaselineSummary(result)) spec.onChunk?.(line);
  spec.onEvent?.(
    'scene_baseline',
    JSON.stringify({
      engine: 'web',
      data: {
        checked: result.checked,
        reason: result.uncheckedReason,
        findings: result.findings.map((f) => ({ kind: f.kind, path: f.path, isScene: f.isScene })),
        total: result.totalFindings,
        scenes: result.sceneFindings,
      },
    }),
  );
}

/**
 * Load the finished page in a real browser and repair what is actually broken.
 *
 * WHAT THIS ADDS. Every other gate reads SOURCE: the motion and cinematic gates
 * are regex/AST passes, the clean-build gate typechecks, builds and reads HTTP
 * status codes. None of them has ever looked at a rendered pixel. So a 3D scene
 * that draws a black void, a hero whose text is invisible against its own
 * background, and a fetch to an API route that 404s all pass cleanly and ship.
 *
 * The probe runs inside the container (Chromium over CDP) and reports console
 * errors, per-request results split by origin, WebGL context creation and loss,
 * per-canvas luminance variance, layout sanity and screenshots.
 *
 * TWO OUTCOMES THAT MUST NOT BE CONFUSED, and are not: `verified` false means
 * the probe itself never produced signal (Chromium did not start, CDP did not
 * connect, output unparseable). That is infrastructure, not a code defect —
 * there is nothing in the generated source to point a repair turn at — so it is
 * reported to the user and never sent to the model. `clean` is derived FROM
 * `verified` inside visual-verify.ts, so an unrunnable probe is structurally
 * incapable of reading as a pass. That is the same failure the clean-build
 * gate's `routeUnreachable` had to be retrofitted for.
 *
 * WHEN IT RUNS. Unconditionally on a `3d` build, and behind
 * VESSEL_AGENT_VISUAL_VERIFY_ENABLED on every other tier. The flag existed
 * because the probe was unproven — "until the Chromium image has been built and
 * smoke-tested on a worker" — and it stayed false for so long that the probe,
 * the Chromium in the image and this whole method had never executed once
 * against a real page. T106 ran it, against a real generated 3D page and then
 * against the same page with its scene deliberately broken, and it reported
 * both correctly (see .agent/logs.md).
 *
 * 3D is where it is not optional. That tier's entire value is a canvas that
 * renders, and a canvas that renders NOTHING is the one defect no other gate
 * can see: the page typechecks, `next build` succeeds, the route answers 200,
 * every source-reading gate passes, and the visitor gets a black rectangle.
 * Leaving the only check that can catch it behind a flag that defaults to false
 * is the same as not having it. Cheaper tiers keep the flag because a headless
 * Chromium run is real time and real memory to spend on a page with no canvas
 * to look at.
 */
export async function enforceVisualVerify(
  deps: GateScanDeps,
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
    /** Host-published preview port; absent ⇒ nothing to load. */
    previewPort?: number | undefined;
    motionLevel?: MotionLevel | undefined;
    resumeSessionId?: string | undefined;
    /** Report the vision critique's spend to the ledger. See SideCallRecorder. */
    onUsage?: ((usage: RecordedUsage) => void) | undefined;
    onChunk?: ((text: string) => void) | undefined;
    onEvent?: ((eventName: string, data: string) => void) | undefined;
    abortSignal?: AbortSignal | undefined;
  },
): Promise<void> {
  // See `visualVerifyRequired` for why `3d` is not subject to the flag.
  if (
    !visualVerifyRequired({
      motionLevel: spec.motionLevel,
      flagEnabled: deps.config.agent.visualVerifyEnabled,
    })
  ) {
    return;
  }
  if (!spec.previewPort) return;

  const exec = deps.makeExec(spec.containerId);
  const maxRepairs = deps.config.agent.visualVerifyMaxRepairs;
  let resumeSessionId = spec.resumeSessionId;

  for (let attempt = 0; attempt <= maxRepairs; attempt++) {
    if (spec.abortSignal?.aborted) return;

    // The probe loads the page from INSIDE the container, so it targets the
    // dev server's own port, not the host-published one. Make sure something
    // is serving there first — the same reason the build gate boots it.
    await deps.restorePreviewAfterModelBuild({
      containerId: spec.containerId,
      projectId: spec.projectId,
      previewPort: spec.previewPort,
      workDir: spec.workDir,
    }).catch(() => undefined);

    const raw = await exec(
      // In-container URL: the probe runs beside the dev server, which binds
      // :3000 for the web lane (see bootPreviewBestEffort's `internalPort`).
      // The host-published port is not reachable from inside the sandbox.
      buildProbeCommand({ url: 'http://127.0.0.1:3000/' }),
    ).catch((err: unknown) => {
      deps.log.warn({ err, projectId: spec.projectId }, 'visual_verify_exec_failed');
      return '';
    });
    const result = evaluateVisualVerify(parseProbeReport(raw));

    deps.log.info(
      {
        projectId: spec.projectId,
        generationId: spec.generationId,
        attempt,
        verified: result.verified,
        clean: result.clean,
        findings: result.findings.length,
        thirdParty: result.thirdPartyNetworkIssues,
        unverifiedReason: result.unverifiedReason,
      },
      'visual_verify',
    );

    // The probe could not run. Say so and stop — there is nothing here a model
    // could fix, and spending a repair turn on it would be spending it on the
    // wrong thing entirely.
    if (!result.verified) {
      spec.onChunk?.(
        `[verify] could not render the page to check it (${result.unverifiedReason ?? 'unknown'}) — ` +
          'the build passed its other checks but nothing looked at it\n',
      );
      spec.onEvent?.(
        'preview_unverified',
        JSON.stringify({
          engine: spec.engine,
          data: { reason: result.unverifiedReason ?? 'probe did not run' },
        }),
      );
      return;
    }

    // A SECOND OPINION THE PROBE CANNOT GIVE.
    //
    // The probe answers "is anything BROKEN" — a blank canvas, an uncaught
    // error, a request that 404d. It cannot answer "does this look like a
    // machine made it", which is the actual complaint about generated 3D and
    // generated layout, and the reason a page can pass every mechanical check
    // and still be unshippable.
    //
    // A null verdict is NO OPINION, never approval: an unreadable screenshot
    // or an unparseable reply must not be able to turn a bad page into a
    // passing one — the same rule `verified` enforces for the probe itself.
    const verdict = await runVisionCritique(
      deps,
      exec,
      spec.projectId,
      result.screenshots,
      spec.onUsage,
    );
    if (verdict) {
      deps.log.info(
        {
          projectId: spec.projectId,
          generationId: spec.generationId,
          attempt,
          looksDesigned: verdict.looksDesigned,
          confidence: verdict.confidence,
          issues: verdict.issues,
        },
        'visual_verify_vision',
      );
    }
    // Only a CONFIDENT negative overrides an otherwise-clean probe. A
    // low-confidence "looks generic" is not worth a paid repair turn, and
    // acting on it would let the gate flip on its own noise between runs.
    const visionRejects =
      verdict !== null && !verdict.looksDesigned && verdict.confidence !== 'low';

    if (result.clean && !visionRejects) {
      if (attempt > 0) spec.onChunk?.('[verify] the page renders correctly\n');
      return;
    }

    if (attempt >= maxRepairs) {
      deps.log.warn(
        {
          projectId: spec.projectId,
          generationId: spec.generationId,
          findings: result.findings,
        },
        'visual_verify_unresolved',
      );
      // A run can reach here with zero mechanical findings and a confident
      // "this looks generic" — so report the vision issues too, or the user is
      // told N issues remain and then shown nothing when N is 0.
      const visionLines =
        verdict && !verdict.looksDesigned
          ? verdict.issues.map((i) => `[verify]   look: ${i}\n`).join('')
          : '';
      spec.onChunk?.(
        `[verify] ${result.findings.length} rendering issue(s) remain after ${maxRepairs} attempt(s):\n` +
          result.findings.map((f) => `[verify]   ${f.stage}: ${f.message}\n`).join('') +
          visionLines +
          '[verify] The app is still here and still editable — tell me what to fix.\n',
      );
      return;
    }

    spec.onChunk?.(
      `[verify] the page does not render correctly — fixing (${attempt + 1}/${maxRepairs})\n`,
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
      prompt: renderVisualRepairPrompt(result, attempt + 1, maxRepairs, verdict),
      stage: 'astra_repair',
      outputDir: spec.workDir,
      ...(resumeSessionId ? { resumeSessionId } : {}),
      onChunk: spec.onChunk,
      onEvent: spec.onEvent,
      abortSignal: spec.abortSignal,
    });
    if (repair.killed) return;
    // Same budget rule as the other repair loops: a cap breach mid-edit leaves
    // the workspace worse than the rendering fault being chased.
    if (repair.spendCapped || repair.spendWinddown) {
      deps.log.warn(
        { projectId: spec.projectId, generationId: spec.generationId, attempt },
        'visual_verify_stopping_on_budget',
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
}

/**
 * Greenfield scaffold: stage the starter template for `engine` into `outputDir`
 * so the model customizes a REAL, buildable project (Next.js App Router for web,
 * Expo for mobile) instead of improvising a bare static file — which produced no
 * package.json, so dehydrate aborted ("missing sentinel") and no preview booted.
 *
 * Runs AS agent: the hardened container's root holds no CAP_CHOWN, so files must
 * be created already-owned by the engine user; a `cp` by astra does that, and
 * /app is mode 1777 so astra can write it. The 478 MB frozen node_modules is
 * SYMLINKED (not copied) to the shared read-only template — validated that
 * `next build` runs fine against it, and it keeps staging near-instant. The
 * template ships its own AGENTS.md which opencode auto-reads to steer the build.
 *
 * No-op when outputDir already has a package.json (resume / iterative /
 * partial-clone runs keep their existing code) or the template is missing.
 * Non-fatal on error: the engine can still scaffold from scratch (lower quality).
 *
 * `motionLevel` is the composer's standard/animated/3D selector (web-only —
 * the caller forces 'standard' for a mobile engine). 'animated'/'3d' stage the
 * `web-experience` template (pre-built motion + 3D component library) and take
 * precedence over the plain DB template — UNLESS `adminPanel` is set. A hosted
 * admin panel edits real rows through `lib/db/schema.ts`, which only
 * `web-crud-db` ships (`web-experience` has none), so for an admin-panel build
 * the DB template wins over motion — mirroring `webScaffoldFor`, which already
 * gives `adminPanel` this same precedence for the PROMPT's scaffold text. Before
 * this fix the two disagreed (prompt said DB scaffold via webScaffoldFor's
 * adminPanel check, disk got web-experience via this function's motion-first
 * check), which is why an admin-panel build with motion on shipped no DB
 * scaffold and `provisioned:false`.
 *
 * `web-crud-db` ships gsap (the 'animated' tier's library) but NOT three.js —
 * so an admin-panel build downgrades a requested '3d' to 'animated' rather than
 * silently ordering react-three-fiber code into a workspace that never
 * installed it (an offline sandbox, so the import would fail the build).
 * 'animated' itself is NOT downgraded — the DB scaffold's preamble already
 * documents `components/motion/*`. See `motionDowngradedForDatabase` below.
 */
/**
 * Run the motion/3D static gates over the app's OWN source and return an
 * LLM-actionable repair block (empty string = clean).
 *
 * These catch what `tsc`/`npm run build` structurally cannot: hand-rolled
 * WebGL/animation instead of composition (fragile + reintroduces the
 * reduced-motion/SSR bugs the curated components already solve), and any
 * remote asset URL — fatal offline, where it hangs `<Suspense>` forever with
 * NO error, so the build stays green and the page renders blank.
 *
 * Cheap by construction: one `find`+`cat` exec, then pure in-process regex.
 * Reads only the app's own `.ts/.tsx` (node_modules/.next excluded) and skips
 * the curated library itself, which is legitimately allowed to touch three/gsap.
 * BEST-EFFORT: any failure returns '' so a gate problem can never fail a
 * generation that already built successfully.
 */
export async function collectMotionGateFindings(
  deps: GateScanDeps,
  containerId: string,
  outputDir: string,
  ctx: { projectId: string; generationId: string; engine: Lane },
): Promise<string> {
  // Sentinels let one cheap exec carry many files back; \x01 cannot appear in source.
  const FILE_SEP = '\x01FILE\x01';
  // Scan the same extensions checkOfflineAssets understands — a remote @import
  // or font URL in globals.css hangs the page exactly like one in a .tsx, and
  // config files are where a CDN image host gets allow-listed. Restricting the
  // collector to ts/tsx would starve the rule of its most likely hits.
  const cmd =
    `cd ${outputDir} 2>/dev/null || exit 0; ` +
    `find . app components lib -maxdepth 4 -type f ` +
    `\\( -name '*.ts' -o -name '*.tsx' -o -name '*.css' -o -name '*.json' -o -name '*.mjs' \\) ` +
    `-not -path '*/node_modules/*' -not -path '*/.next/*' -not -name 'package-lock.json' ` +
    `2>/dev/null | sort -u | head -400 | ` +
    `while IFS= read -r f; do printf '${FILE_SEP}%s\\n' "$f"; cat "$f"; done`;
  try {
    const raw = await deps.makeExec(containerId)(cmd);
    const files: MotionGateSourceFile[] = [];
    for (const chunk of raw.split(FILE_SEP)) {
      if (!chunk.trim()) continue;
      const nl = chunk.indexOf('\n');
      if (nl < 0) continue;
      const path = chunk.slice(0, nl).trim().replace(/^\.\//, '');
      if (!path) continue;
      files.push({ path, content: chunk.slice(nl + 1) });
    }
    if (files.length === 0) return '';
    const blocks = [checkComposeEnforcement(files), checkOfflineAssets(files)]
      .filter((r) => !r.ok)
      .map((r) => formatGateFindings(r))
      .filter(Boolean);
    // Cinematic quality rides the SAME audit turn as the correctness gates —
    // no extra Astra turn, no extra build, no extra spend — which is what
    // makes it affordable to police craft and not just correctness.
    const cinematic = checkCinematicQuality(files);
    const cinematicBlock = formatCinematicFindings(cinematic);
    if (cinematicBlock) blocks.push(cinematicBlock);
    // Logged UNCONDITIONALLY: a clean page's score is the number the E2E
    // scoring loop reads, so it must exist even when nothing is wrong.
    deps.log.info(
      {
        ...ctx,
        scanned: files.length,
        gates: blocks.length,
        cinematicScore: cinematic.score,
        cinematicBreakdown: cinematic.scoreBreakdown,
      },
      blocks.length > 0 ? 'motion_gates_violations_found' : 'motion_gates_clean',
    );
    return blocks.join('\n\n');
  } catch (err) {
    deps.log.warn({ err, ...ctx }, 'motion_gates_scan_failed_continuing');
    return '';
  }
}

/**
 * Did the model write the feature and leave the template's demo page in front
 * of it?
 *
 * One exec, no model call. See `page-wiring-gate.ts` for why this combination
 * — page byte-identical to its template AND new source under lib/components —
 * is the signal, and why nothing the clean-build gate runs can see it.
 *
 * Runs as the WORKSPACE OWNER for the same reason every other gate exec does:
 * `/app` is mode 1777 and `fs.protected_symlinks` refuses root the node_modules
 * symlink. Nothing here follows that link, but sharing the rule keeps the
 * exec-identity invariant in one place rather than one-per-caller.
 */
export async function collectPageWiringFinding(
  deps: GateScanDeps,
  containerId: string,
  workDir: string,
  template: string,
  ctx: { projectId: string; generationId: string },
): Promise<CleanBuildFinding | null> {
  try {
    const exec = deps.makeExec(containerId, await deps.detectWorkspaceUser(containerId));
    const out = await exec(buildPageWiringProbe(workDir, `${TEMPLATES_ROOT}/${template}`));
    const probe = parsePageWiringProbe(out);
    const finding = pageWiringFinding(probe);
    deps.log.info(
      {
        ...ctx,
        workDir,
        template,
        inconclusive: probe.inconclusive,
        pageUnchanged: probe.pageUnchanged,
        newFeatureFiles: probe.newFeatureFiles,
        subRoutes: probe.subRoutes,
        finding: Boolean(finding),
      },
      'page_wiring_check',
    );
    return finding;
  } catch (err) {
    // Fail SILENT, never loud: a probe that cannot run must not manufacture a
    // repair turn against a page that may be perfectly correct.
    deps.log.warn({ ...ctx, err, workDir, template }, 'page_wiring_check_failed');
    return null;
  }
}

/**
 * Did the photos this run sourced actually reach the page?
 *
 * Runs as the WORKSPACE OWNER, for the same reason every other gate exec does
 * (see collectPageWiringFinding): `/app` is mode 1777 and
 * `fs.protected_symlinks` refuses root the node_modules symlink. Sharing the
 * rule keeps the exec-identity invariant in one place.
 *
 * The host is derived from the assets themselves rather than hard-coded, so
 * the check keeps matching if the image source is ever swapped. A malformed
 * URL degrades to "no host to look for" and the probe simply reports zero
 * remote references, which the finding's other two conjuncts still guard.
 */
export async function collectImageUsageFinding(
  deps: GateScanDeps,
  containerId: string,
  workDir: string,
  template: string,
  assets: ImageAsset[],
  ctx: { projectId: string; generationId: string },
): Promise<CleanBuildFinding | null> {
  try {
    const first = assets[0];
    if (!first) return null;
    let host: string;
    try {
      host = new URL(first.url).host;
    } catch {
      return null;
    }
    if (host.length === 0) return null;
    const exec = deps.makeExec(containerId, await deps.detectWorkspaceUser(containerId));
    const out = await exec(
      buildImageUsageProbe(workDir, `${TEMPLATES_ROOT}/${template}`, host),
    );
    const probe = parseImageUsageProbe(out);
    const finding = imageUsageFinding(probe, assets.length);
    deps.log.info(
      {
        ...ctx,
        workDir,
        template,
        host,
        assetCount: assets.length,
        inconclusive: probe.inconclusive,
        authoredImageFiles: probe.authoredImageFiles,
        remoteRefFiles: probe.remoteRefFiles,
        finding: Boolean(finding),
      },
      'image_usage_check',
    );
    return finding;
  } catch (err) {
    // Fail SILENT for the same reason as page wiring: a probe that cannot run
    // must not manufacture a repair turn against a page that may be fine.
    deps.log.warn({ ...ctx, err, workDir, template }, 'image_usage_check_failed');
    return null;
  }
}
