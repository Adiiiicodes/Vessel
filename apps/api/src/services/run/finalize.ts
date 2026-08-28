// PHASE 6 — FINALIZE: the status funnel, the artifact, and the promise that a
// run always REPORTS.
//
// Two things happen here and they are ordered on purpose. First the work that
// still has to succeed for the user to get anything — boot the preview, upload
// the zip, register the lanes. Then the terminal event, which must happen
// whatever the first half did.
//
// THE TERMINAL GUARANTEE is the load-bearing part. `generation_terminal` is the
// one greppable line that says what a run cost and how it ended, the ledger is
// drained on the same path, and both used to be reachable only from four
// straight-line returns that all sit AFTER the engine promises settle. Web run-4
// (eee44259) threw inside a gate, unwound past every one of them, and ended with
// no terminal line of any class and 42% of its spend still in an undrained
// recorder. `ensureGenerationTerminal` is the safety net: idempotent through the
// `terminalEmitted` latch, it flushes the ledger FIRST and then emits with the
// real totals — read after the engine stopped rather than when the status
// flipped, so the numbers on the line are the ones the run actually spent.
//
// `warmRunOutcome` decides `ok` and `reason` from the same call, deliberately.
// They were derived independently from overlapping inputs and generation
// 70db5940 satisfied both while being a non-event: `reason: completed`,
// `ok: true`, no preview, $0.65 spent, and a clean-build gate that had verified
// literally nothing.

import { SOURCE_DATA_STAGE_DIR } from '../conversion/prompt-builder.js';
import type { RecordedUsage } from '../generation/openrouter.client.js';
import type { SandboxPipelineService } from '../sandbox/pipeline.service.js';
import { sumTokens, type RunTokenTotals } from '../sandbox/run-cost.js';
import { WORKSPACE_USER } from '../sandbox/workspace-user.js';
import { reconcileProviderCostsInBackground } from '../usage/cost-reconciliation.js';
import { SideCallRecorder, type SpendStage } from '../usage/side-call-recorder.js';

/**
 * How many generationIds the `generation_terminal` once-only latch remembers.
 *
 * The latch only has to outlive one run (the pipeline emits, the route's
 * `finally` re-checks seconds later), so this is a bound against unbounded
 * growth in a long-lived process, not a real capacity target.
 */
export const TERMINAL_LATCH_MAX = 512;

/**
 * What the finalize phase reaches for on the pipeline, and nothing else.
 *
 * Long, and honestly so: this phase is where the workspace stops being
 * files and starts being a running program, and every one of these is a
 * step that has to happen in the container.
 */
export type FinalizeDeps = Pick<
  SandboxPipelineService,
  | 'bootPreviewBestEffort'
  | 'config'
  | 'container'
  | 'deferUnbootableLatch'
  | 'failUnbootableWorkspace'
  | 'figma'
  | 'generationRefinementTag'
  | 'llmUsage'
  | 'log'
  | 'makeExec'
  | 'pipelineSideCalls'
  | 'storage'
  | 'terminalEmitted'
>;

/**
 * A usage sink for a non-engine model call made inside the pipeline (the
 * image-to-app vision pre-pass, the scroll-video media planner).
 *
 * Returns undefined when there is no ledger wired, which makes every call site
 * a plain optional-spread and keeps this from being a reason a generation
 * fails. Rows are flushed once, by `flushPipelineSideCalls`.
 */
export function sideCallSink(
  deps: FinalizeDeps,
  ctx: { generationId: string; projectId: string; userId: string; isRefinement?: boolean },
  stage: SpendStage,
): ((u: RecordedUsage) => void) | undefined {
  if (!deps.llmUsage) return undefined;
  let rec = deps.pipelineSideCalls.get(ctx.generationId);
  if (!rec) {
    rec = new SideCallRecorder({
      generationId: ctx.generationId,
      projectId: ctx.projectId,
      userId: ctx.userId,
      isRefinement: ctx.isRefinement === true,
    });
    deps.pipelineSideCalls.set(ctx.generationId, rec);
  }
  const target = rec;
  return (u: RecordedUsage) => target.record(stage, u);
}

/**
 * Write this generation's pipeline-side calls to the ledger and drop the
 * recorder. Best-effort and idempotent — a second call finds nothing to do.
 */
export async function flushPipelineSideCalls(deps: FinalizeDeps, generationId: string, projectId: string): Promise<void> {
  // Dropped here rather than in a `finally` somewhere: this method already
  // runs on every exit path (success, cancelled, timed out), which is exactly
  // the lifetime the latch needs.
  deps.generationRefinementTag.delete(generationId);
  const rec = deps.pipelineSideCalls.get(generationId);
  if (!rec) return;
  deps.pipelineSideCalls.delete(generationId);
  const rows = rec.drain();
  if (rows.length === 0 || !deps.llmUsage) return;
  await deps.llmUsage
    .insertCallEvents(rows)
    .catch((err: unknown) =>
      deps.log.warn({ err, projectId, generationId }, 'pipeline_side_call_ledger_write_failed'),
    );
}

/**
 * ONE greppable line per generation, on EVERY exit path.
 *
 * The pipeline already logged `generation_cost_total` — but only on the
 * success path, after the audit turn and the media settle. The `cancelled`
 * and `timed_out` early returns skipped it entirely, so a run that stopped was
 * a run with no terminal record: `warm_generation_complete` never ran either,
 * and the only trace left was whatever partial rows reached the ledger. A run
 * that did not finish is exactly the one someone comes looking for.
 *
 * `reason` is always present, so `grep generation_terminal` gives one line per
 * generation and the outcome is a field rather than an event name. Never
 * throws — a log line is not worth failing a generation over.
 */
export function logGenerationTerminal(
  deps: FinalizeDeps,
  input: {
    projectId: string;
    generationId: string;
    userId?: string | null;
    /**
     * `container_lost` is a distinct member rather than a flavour of `failed`
     * because the two need different responses. `failed` means the generated code
     * or the engine is at fault and the run is worth reading; `container_lost`
     * means OUR sandbox went away underneath a run that may have been going
     * perfectly, and the thing to look at is the pool, not the prompt. It was
     * indistinguishable from `completed` until 2026-08-03.
     */
    reason: 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'container_lost';
    startedAt: number;
    perEngine: ReadonlyArray<{ llmUsd?: number | undefined; tokens?: RunTokenTotals | undefined }>;
    mediaUsd?: number;
    /**
     * Ledger-derived totals, when the caller has them.
     *
     * Preferred over summing `perEngine`, which only sees the engine runs the
     * caller happens to hold — not the plan turn, the repair turns each gate
     * ran and discarded, or the pre-engine side calls. On generation d2c13c7d
     * that difference was $0.16231 reported against $0.239302 spent.
     */
    total?: { llmUsd: number; tokens: RunTokenTotals } | undefined;
  },
): void {
  // EXACTLY ONE terminal event per generation.
  //
  // Every emit site is a straight-line early return inside
  // runGenerationInWarmContainer / runRefinementAstra, so a throw (or a
  // client disconnect that surfaces as a rejection rather than as
  // `killed: true`) unwound past ALL of them and the run ended with no
  // terminal record at all — web run-4 (eee44259) ended that way while the
  // engine kept billing for 14 more minutes. `ensureGenerationTerminal` is
  // the route-level net that closes that hole, which means a normal run now
  // reaches this method TWICE. The latch makes the first one win, so the
  // greppable one-line-per-generation invariant survives the net.
  if (deps.terminalEmitted.has(input.generationId)) return;
  deps.terminalEmitted.add(input.generationId);
  // Bounded: the latch only has to outlive the run that set it, and the
  // route's `finally` fires seconds after the pipeline returns. Insertion
  // order is Set iteration order, so this evicts oldest-first.
  if (deps.terminalEmitted.size > TERMINAL_LATCH_MAX) {
    for (const oldest of deps.terminalEmitted) {
      deps.terminalEmitted.delete(oldest);
      if (deps.terminalEmitted.size <= TERMINAL_LATCH_MAX) break;
    }
  }
  try {
    const tokens =
      input.total?.tokens ?? sumTokens(input.perEngine.map((e) => ({ tokens: e.tokens })));
    const llmUsd =
      input.total?.llmUsd ?? input.perEngine.reduce((sum, e) => sum + (e.llmUsd ?? 0), 0);
    const mediaUsd = input.mediaUsd ?? 0;
    deps.log.info(
      {
        projectId: input.projectId,
        generationId: input.generationId,
        userId: input.userId ?? null,
        reason: input.reason,
        duration_ms: Date.now() - input.startedAt,
        llm_usd: Number(llmUsd.toFixed(6)),
        media_usd: Number(mediaUsd.toFixed(6)),
        total_usd: Number((llmUsd + mediaUsd).toFixed(6)),
        billable_tokens: tokens.billable,
        cache_read_tokens: tokens.cache.read,
        engines: input.perEngine.length,
      },
      'generation_terminal',
    );
  } catch {
    /* a terminal log line must never be the reason a generation fails */
  }

  // COST RECONCILIATION — once per generation, here.
  //
  // Every ledger row this generation wrote is now in place, and this is the
  // one method every exit path passes through, so it is the only spot where
  // "ask the provider what it actually charged" is both complete and fires
  // exactly once. Deliberately NOT a cron: a timer sweep needs its own
  // watermark, re-asks about rows nobody will look at, and fails somewhere
  // with no generation to attribute the failure to.
  //
  // Fire-and-forget, bounded, fail-silent — see cost-reconciliation.ts. Only
  // side-call rows are candidates; engine rows have no provider id to look up.
  try {
    if (deps.llmUsage && deps.config.openrouter.apiKey) {
      reconcileProviderCostsInBackground({
        generationId: input.generationId,
        apiKey: deps.config.openrouter.apiKey,
        repo: deps.llmUsage,
        log: deps.log,
      });
    }
  } catch {
    /* as above */
  }
}

/**
 * The generation's FINAL totals, read back from the ledger.
 *
 * `logGenerationTerminal` falls back to summing `perEngine` when no `total`
 * is supplied, and `perEngine` only holds the engine runs the caller happens
 * to be holding — not the plan turn, not the repair turns each gate ran and
 * discarded, not the pre-engine side calls. On the cancelled/timed-out early
 * returns that fallback was ALL there was, which is why web run-4 reported
 * 58% of what it actually spent. Call this AFTER `flushPipelineSideCalls` so
 * the rows it reads are complete.
 *
 * Returns undefined when there is no ledger, the read fails, or the
 * generation has no rows — every one of which means "keep the old fallback",
 * never "report zero".
 */
export async function terminalTotals(
  deps: FinalizeDeps,
  generationId: string,
  userId?: string | null,
): Promise<{ llmUsd: number; tokens: RunTokenTotals } | undefined> {
  if (!deps.llmUsage) return undefined;
  try {
    const ledger = await deps.llmUsage.getGenerationTotals(generationId, userId ?? undefined);
    if (!ledger.hasData) return undefined;
    return {
      llmUsd: Number(ledger.costUsd ?? 0),
      tokens: {
        input: ledger.inputTokens,
        // completion_tokens already carries output+reasoning.
        output: ledger.completionTokens,
        reasoning: 0,
        cache: { read: ledger.cachedInputTokens, write: ledger.cacheCreationTokens },
        billable: ledger.inputTokens + ledger.completionTokens,
        total: ledger.totalTokens,
      },
    };
  } catch (err) {
    deps.log.warn({ err, generationId }, 'terminal_ledger_totals_read_failed');
    return undefined;
  }
}

/**
 * The safety net that guarantees a `generation_terminal` line for runs that
 * end in a way none of the pipeline's straight-line emit sites can see.
 *
 * `runGenerationInWarmContainer` and `runRefinementAstra` emit their terminal
 * event from four straight-line early returns, all of them AFTER the engine
 * promises settle. Anything that throws before that point — a gate, a
 * hydrate, a staging step, or an abort that surfaces as a rejection rather
 * than as `killed: true` — unwinds past every one of them, and the route's
 * catch records `failed_pipeline` without ever emitting a terminal event or
 * draining the side-call recorder. Web run-4 (eee44259) ended exactly that
 * way: no terminal event of ANY class, and 42% of the spend still sitting in
 * an undrained recorder.
 *
 * Call this from the route's `finally`, unconditionally. It is a no-op when
 * the pipeline already emitted (the `terminalEmitted` latch), and otherwise
 * flushes the ledger FIRST and emits with the real totals — so the numbers on
 * the line are the ones the run actually spent, read after the engine stopped
 * rather than when the status flipped.
 */
export async function ensureGenerationTerminal(
  deps: FinalizeDeps,
  input: {
    projectId: string;
    generationId: string;
    userId?: string | null;
    /** What the route believes happened. Only used if nothing was emitted yet. */
    reason: 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'container_lost';
    startedAt: number;
  },
): Promise<void> {
  if (deps.terminalEmitted.has(input.generationId)) return;
  try {
    await flushPipelineSideCalls(deps, input.generationId, input.projectId);
    const total = await terminalTotals(deps, input.generationId, input.userId);
    logGenerationTerminal(deps, {
      projectId: input.projectId,
      generationId: input.generationId,
      userId: input.userId ?? null,
      reason: input.reason,
      startedAt: input.startedAt,
      perEngine: [],
      ...(total ? { total } : {}),
    });
  } catch (err) {
    deps.log.warn(
      { err, projectId: input.projectId, generationId: input.generationId },
      'ensure_generation_terminal_failed',
    );
  }
}

/**
 * Phase 3 — extract /app → upload artifact (best-effort), boot a live preview
 * for single-engine successes, dehydrate /app back to the project volume, and
 * flip the final container state.
 */
export async function finalizeGeneration(
  deps: FinalizeDeps,
  /**
   * `FIGMA_FAITHFUL_HOME=1`, resolved by the caller. Opt-in and off by default:
   * the faithful page is a scale-to-fit STATIC render with no responsiveness and
   * no working nav or forms, so it is a high-fidelity FALLBACK and never the
   * default. Read as a parameter rather than from the environment, so this phase
   * has no hidden input - the same reasoning as the prepare phase's copy of it.
   */
  figmaFaithfulHome: boolean,
  spec: {
    containerId: string;
    projectId: string;
    userId: string;
    generationId: string;
    previewPort: number;
    single: boolean;
    ok: boolean;
    /**
     * Directory the WEB dev server boots from: `/app/website` for a dual
     * web+mobile run, else `/app`. Defaults to `/app` for back-compat (the
     * single-engine path).
     */
    webDir?: string;
    /**
     * Whether this run produced a web (Anton) app at all. A Dax-only run has no
     * browsable web preview (Expo/Metro is handled separately), so no web
     * dev-server is booted. Defaults to true for back-compat.
     */
    hasWeb?: boolean;
    /**
     * Whether this run produced a MOBILE (Dax/Expo) app. When true, core-services
     * registers the Expo Metro server as a preview-proxy target host-side (the
     * in-container DAX callback is disabled in the warm-container model). Lets the
     * `{projectId}<hostSuffix>` web iframe + Expo Go reach the app. Default false.
     */
    hasMobile?: boolean;
    /** Container bridge IP — the host the preview proxy forwards Expo traffic to. */
    bridgeIp?: string | null;
    /**
     * Host-published backend port (container :5000). For a data-driven MOBILE app
     * it runs the companion Node backend and derives the app's EXPO_PUBLIC_API_URL.
     */
    backendPort?: number | null;
    /**
     * D6 — this run generated a companion backend the user will keep developing
     * against (a partial/extend run), so it gets the LONGER-LIVED tier: the idle
     * reaper skips it and the container-state cache is held for the tier's TTL.
     * Default false keeps every greenfield app on the preview lifecycle.
     */
    liveBackendTier?: boolean;
    /** Figma frame (when attached) → inject a position-faithful home page. */
    figmaFileKey?: string | undefined;
    figmaNodeId?: string | undefined;
  },
): Promise<{
    ok: boolean;
    zipKey: string | null;
    previewUrl: string | null;
    /**
     * Second preview URL, present only for a DUAL web+mobile project whose mobile
     * lane came up: the `mobile-<projectId>` host. Additive — every existing caller
     * that only reads `previewUrl` is unaffected.
     */
    mobilePreviewUrl: string | null;
    /**
     * Whether this run's web lane ended with a real, verified database — null
     * when the web lane never booted at all (Dax-only run, or the boot threw
     * before reaching provisionAppDatabase). Additive, same reasoning as
     * `mobilePreviewUrl`: existing callers that ignore this field are unaffected.
     */
    adminDbProvisioned: boolean | null;
  }> {
  const { containerId, projectId, userId, generationId, previewPort, single, ok } = spec;
  const webDir = spec.webDir ?? '/app';
  const hasWeb = spec.hasWeb ?? true;
  const hasMobile = spec.hasMobile ?? false;
  const logPrefix = { projectId, generationId, userId };

  // Figma faithful-home path (OPT-IN, default OFF via FIGMA_FAITHFUL_HOME=1):
  // overwrite the generated home page with a position-faithful render of the
  // exact frame geometry. This yields a pixel-accurate but ABSOLUTE-positioned,
  // scale-to-fit STATIC page — no responsiveness, no working nav/forms — so it
  // is NOT the default: we ship the engine's real, responsive, functional page
  // (grounded by the inlined design brief + the staged /public assets) instead.
  // Kept behind the flag as a high-fidelity fallback. No-op without cache.
  if (
    figmaFaithfulHome &&
    ok && hasWeb && spec.figmaFileKey && spec.figmaNodeId && deps.figma
  ) {
    try {
      await deps.figma.injectFaithfulPage(containerId, spec.figmaFileKey, spec.figmaNodeId, webDir);
    } catch (err) {
      deps.log.warn({ err, ...logPrefix }, 'figma_faithful_inject_threw');
    }
  }

  // Extract /app → upload (best-effort; never fails the generation).
  let zipKey: string | null = null;
  try {
    const buf = await deps.container.extractWorkspace(containerId);
    const ref = await deps.storage.uploadZipBufferToSupabase(
      projectId,
      userId,
      generationId,
      buf,
    );
    zipKey = ref.zipKey;
    await deps.container.setState(projectId, { zipKey });
  } catch (err) {
    deps.log.warn({ err, ...logPrefix }, 'extract_upload_failed');
  }

  // Best-effort live WEB preview. Boots from the web dir — /app for a
  // single-engine web run, /app/website for a dual web+mobile run (the mobile
  // app is extracted but its Expo/Metro preview is served separately). A
  // Dax-only run (no web app) boots nothing here. `single` is preserved as a
  // gate alongside hasWeb so an existing single-web run is unchanged.
  let previewUrl: string | null = null;
  // Boot the web preview even when the engine exited non-zero (ok===false).
  // A non-fatal engine failure (e.g. a failed lint/type gate, exhausted
  // repair) frequently still leaves a COMPILING app — the exact case that
  // used to ship `not_registered` because registration was gated on `ok`
  // while the Figma path (which ends ok===true via injectFaithfulPage) always
  // registered. bootPreviewBestEffort is self-verifying: it only writes
  // running+port once waitForDevServerReady confirms the dev server actually
  // answers, and THROWS otherwise — so a genuinely-broken app stays
  // unregistered, mirroring the mobile lane's "register only if it's live".
  let webPreviewReady = false;
  // Kept so the terminal check below can report WHY the website lane produced
  // nothing (an unbootable workspace vs. a readiness-budget timeout).
  let webBootError: unknown = null;
  // Whether THIS run's database actually came up — null until the web lane's
  // provisionAppDatabase step actually runs and reports back (via the
  // bootPreviewBestEffort callback below). Surfaced so the post-generation
  // summary can tell an admin-panel build that never got a real database apart
  // from one that did, instead of congratulating both alike.
  let adminDbProvisioned: boolean | null = null;
  // THE POST-TERMINAL GUARD.
  //
  // `runGenerationInWarmContainer` now emits `generation_terminal` AFTER this
  // method returns, so on the normal path this is always false and the check
  // costs one Set lookup. It is here for the path that made the ordering worth
  // fixing: if the terminal line has ALREADY been emitted for this generation,
  // the only thing that can have emitted it is the route's
  // `ensureGenerationTerminal` net — which fires in a `finally`, i.e. the run
  // is being torn down around us. Booting a preview into that is how a
  // multi-step `sh -c` chain gets cut between its `mv` and its verify, which is
  // exactly the state project 6e418111's container was found in: a complete
  // `.env.local.next` next to an untouched `.env.local`.
  //
  // A generation-scoped provisioning run must not START after the generation is
  // terminal. `bootPreviewBestEffort` is the only thing here that provisions,
  // so declining to call it is the whole guard.
  const alreadyTerminal = deps.terminalEmitted.has(spec.generationId);
  if (alreadyTerminal) {
    deps.log.warn(
      { ...logPrefix, webDir },
      'finalize_preview_boot_skipped_generation_already_terminal',
    );
  }
  const shouldBootWeb = hasWeb && (single || webDir !== '/app') && !alreadyTerminal;
  if (shouldBootWeb) {
    try {
      // backendPort MUST be forwarded here too, not just on the mobile call site
      // below: a pairing-A extend run (web repo + a generated `server/`) boots its
      // web preview through THIS path, and without the port the companion backend
      // is never provisioned, never booted, and never registered in the container
      // state — so the `api-<projectId>` lane 503s for it.
      previewUrl = await deps.bootPreviewBestEffort(
        containerId,
        previewPort,
        projectId,
        webDir,
        false,
        spec.backendPort ?? undefined,
        spec.liveBackendTier ?? false,
        // lane, forceRestart: explicitly `undefined` (not `'web'`/`false`) so
        // this stays the exact same call the default-parameter values already
        // produced — only the trailing callback is new.
        undefined,
        undefined,
        (outcome) => {
          adminDbProvisioned = outcome.dbProvisioned;
        },
      );
      webPreviewReady = previewUrl !== null;
    } catch (err) {
      webBootError = err;
      deps.log.warn({ err, ...logPrefix, webDir, ok }, 'preview_boot_failed');
    }
  }

  // DAX/Expo MOBILE preview — register the proxy target HOST-SIDE.
  //
  // The DAX engine starts Metro (`expo start --web`) on a fixed in-container
  // port itself, but NOTHING registers `preview:target:{id}` that the proxy
  // reads: the in-container DAX→/internal/dax/preview callback is a no-op here
  // (core_service_url defaults to '' in the warm-container model), so the proxy
  // returned `not_registered` (the user-reported "Preview not available"). We
  // know the container bridge IP and DAX's fixed Metro port, so core-services
  // registers the target itself — exactly mirroring what the callback would
  // have sent, but from the host where the bridge IP is reliably known.
  //
  // MOBILE-ONLY runs (`!hasWeb`) take this path and keep the bare `<projectId>`
  // host. A DUAL run takes the second branch below: its mobile app gets its OWN
  // host (`mobile-<projectId>`) and its OWN container port, so the two previews
  // coexist instead of one hijacking the other's single subdomain.
  let mobilePreviewReady = false;
  let mobilePreviewUrl: string | null = null;
  // Kept for the same reason as webBootError: the terminal check below must be
  // able to tell an unbootable workspace (terminal by construction) from a
  // readiness-budget timeout (which FIX-A3/A4 defers rather than latches).
  let mobileBootError: unknown = null;
  if (hasMobile && !hasWeb && !alreadyTerminal) {
    // Astra world: there is no DAX engine to start Metro, so core-services boots
    // the Expo WEB preview itself. bootPreviewBestEffort detects the Expo app
    // (isExpoApp) and runs `expo start --web --port 3000` — the same INTERNAL_PORT
    // the web lane binds, published as previewPort — then self-verifies GET / and
    // registers it. So a mobile preview now reaches the user at the SAME
    // localhost:<previewPort> URL a web run does. (Replaces the old host-side
    // Dax-preview registration, which only PROBED port 19100 for a Metro server
    // the vanished DAX engine used to start → always unreachable → previewUrl null.)
    try {
      const mobileUrl = await deps.bootPreviewBestEffort(
        containerId,
        previewPort,
        projectId,
        '/app',
        false,
        spec.backendPort ?? undefined,
        spec.liveBackendTier ?? false,
      );
      if (mobileUrl) {
        mobilePreviewReady = true;
        previewUrl = previewUrl ?? mobileUrl;
      }
    } catch (err) {
      mobileBootError = err;
      // Surface WHY expo web didn't come up (missing web deps, a bundle error,
      // a port conflict, …) into the pm2 logs so it's diagnosable without
      // docker-exec'ing into the container for /app/.expo-web.log.
      const expoLog = await deps.makeExec(containerId)(
        'tail -30 /app/.expo-web.log 2>/dev/null || true',
      ).catch(() => '');
      deps.log.warn(
        { err, ...logPrefix, expoWebLog: expoLog.slice(-2000) },
        'mobile_preview_boot_failed',
      );
    }
  } else if (hasMobile && hasWeb && !alreadyTerminal) {
    // DUAL (D-007) — TWO previews, one container. The website already booted on
    // container :3000 above; now boot the Expo web build of /app/mobile-app on
    // container :3001 and register it as a SECOND upstream at
    // `mobile-<projectId>.<PREVIEW_HOST_SUFFIX>`, exactly mirroring the
    // `api-<projectId>` companion-backend lane (same wildcard cert, same nginx
    // server_name — `mobile-` + a UUID is still one dotless DNS label).
    //
    // SERIALIZED ON PURPOSE. This runs strictly AFTER the web boot has resolved,
    // never concurrently: the two boots each do an npm/deps reconcile and a first
    // bundle, and the sandbox is capped at DOCKER_MEMORY_LIMIT (4GiB) for BOTH
    // dev servers plus the engine. Running them in parallel is the documented way
    // to get the container OOM-killed and lose both previews; sequential costs
    // wall-clock and keeps peak RSS to one bundler at a time. Do not "optimize"
    // this into a Promise.all.
    //
    // The host port is Docker-assigned, so it is read back from inspect. A warm
    // container created before the :3001 binding shipped returns null — the dual
    // project then simply keeps its single web preview (no mobile tab), which is
    // exactly today's behaviour. Recycle the warm pool to pick the lane up.
    const mobilePort = await deps.container.inspectMobileHostPort(containerId).catch(() => null);
    if (!mobilePort) {
      deps.log.warn({ ...logPrefix, containerId }, 'dual_mobile_preview_no_published_port');
    } else {
      try {
        mobilePreviewUrl = await deps.bootPreviewBestEffort(
          containerId,
          mobilePort,
          projectId,
          '/app/mobile-app',
          false,
          // No companion backend on this lane — the container has one :5000 and
          // the web lane above already owns it. See bootPreviewBestEffort.
          undefined,
          false,
          'mobile',
        );
        deps.log.info(
          { ...logPrefix, mobilePort, mobilePreviewUrl },
          'dual_mobile_preview_registered',
        );
      } catch (err) {
        const expoLog = await deps.makeExec(containerId)(
          'tail -30 /app/mobile-app/.expo-web.log 2>/dev/null || true',
        ).catch(() => '');
        // Never fatal: the website preview is already live and is what the
        // default tab shows. The user just doesn't get the Mobile tab.
        deps.log.warn(
          { err, ...logPrefix, mobilePort, expoWebLog: expoLog.slice(-2000) },
          'dual_mobile_preview_boot_failed',
        );
        // FIX-1c — a fresh generation's mobile lane gets ONE 180s attempt (no
        // late watcher here; that's a resume-only concern — see
        // armMobileLaneWatcher on hydrateAndBootPreview). Record the terminal
        // state so the frontend's Phone tab can render "failed" instead of
        // reading an eternal null the same way it would read "still starting".
        await deps.container
          .setState(projectId, { mobileLane: 'failed' })
          .catch((e: unknown) => deps.log.warn({ err: e, ...logPrefix }, 'dual_mobile_lane_state_write_failed'));
      }
    }
  }

  // Flip BOTH stores to their final live state HERE — the instant the preview
  // is confirmed — and BEFORE the (slow) figma-cleanup + dehydrate below.
  // dehydrateWorkspace uploads the whole /app tree to the project volume and
  // can take many seconds; the client has ALREADY seen "preview ready" (Redis
  // running + the SSE event), so a page reload landing in that window used to
  // read the project_containers row still at 'provisioning' (set in
  // prepareGeneration) and flash "Provisioning" / "Starting…" until the 5s
  // status poll caught up once finalize finally flipped the row. Writing the
  // running state before dehydrate closes that window: a reload right after the
  // preview appears now reads 'running' immediately. (dehydrate persists the
  // filesystem, not the status — a later dehydrate hiccup doesn't invalidate a
  // container that is genuinely up and serving.)
  //
  // The preview PROXY's web-lookup (preview-proxy.server.ts::resolveTarget)
  // synthesizes its upstream target from this Redis state and REQUIRES `port`
  // (the host-published dev-server port) — without it resolveTarget returns
  // `not_registered` → 503 even while the container is live AND never fires the
  // self-heal (which only triggers once a target resolves). The greenfield
  // finalize writes it; the warm/partial-gen path must too. Write `port`
  // whenever a WEB preview is confirmed LIVE (webPreviewReady) — not only when
  // the engine exited clean (ok) — otherwise this setState would CLOBBER the
  // running+port that bootPreviewBestEffort just registered for a
  // compiling-but-non-zero-exit app, dropping it back to `not_registered`.
  // A MOBILE run reaches the user through the registered expo target
  // (preview:target), not this `port`, so a registered Metro preview also
  // counts as live (status running + startedAt) even when the engine reported
  // a non-fatal failure — otherwise the frontend showed "container failed"
  // over a working app.
  // `mobilePreviewUrl` is set ONLY by the dual lane (its own port + own host);
  // `mobilePreviewReady` stays the mobile-ONLY signal, which means "a server is
  // listening on previewPort". Keeping them separate matters below: the dual
  // mobile lane must never make `hasLiveDevServer` true, because that would
  // register `port: previewPort` for a website dev server that did not come up.
  const dualMobileReady = mobilePreviewUrl !== null;
  const liveForUser = ok || mobilePreviewReady || webPreviewReady || dualMobileReady;
  // `port` is the upstream the preview proxy's web-lookup forwards to, so it
  // must only be written when a dev server is ACTUALLY listening on
  // previewPort. For a WEB run that's `webPreviewReady`, or `ok` (the engine's
  // own dev server is up). For a MOBILE-only run the engine does NOT bind
  // previewPort — the Expo web server does, via bootPreviewBestEffort — so `ok`
  // alone must NOT register the port: a mobile app that generated fine (ok) but
  // whose `expo start --web` failed would otherwise register a DEAD port and
  // the proxy 503s forever against it. Gate mobile on mobilePreviewReady.
  //
  // `(ok && hasWeb)` used to be a third disjunct here and was strictly harmful.
  // `shouldBootWeb` is `hasWeb && (single || webDir !== '/app')`, and every web
  // run that reaches this line satisfies that — so whenever `hasWeb` held, the
  // boot above had ALREADY run: either it succeeded (webPreviewReady, covered) or
  // it failed. The disjunct could therefore ONLY ever fire in the failure case,
  // registering `port: previewPort` for a dev server that is NOT listening. The
  // preview proxy then resolved a target and forwarded to a dead upstream for as
  // long as the container lived — the client's "Starting your preview…" forever.
  const hasLiveDevServer = webPreviewReady || mobilePreviewReady;
  await deps.container.setState(projectId, {
    status: liveForUser ? 'running' : 'failed',
    containerId,
    ...(hasLiveDevServer ? { port: previewPort } : {}),
    ...(liveForUser ? { startedAt: Date.now() } : {}),
    previewUrl: previewUrl ?? '',
    // CLEAR a stale mobile lane whenever this run did not bring one up. Docker
    // assigns :3001 a FRESH host port on every container create, so a
    // `mobilePort` left over from a previous container would make the proxy
    // forward `mobile-<id>` to a dead — or, worse, a recycled — port. 0 is
    // falsy, so resolveTarget cleanly 503s instead. setState merges, so this is
    // the only place that can undo it.
    ...(dualMobileReady ? {} : { mobilePort: 0, mobilePreviewUrl: '' }),
  });

  // Nothing is serving on ANY lane, so no amount of polling will ever produce a
  // preview. Mirror the resume path's terminal write on the project row.
  //
  // WHAT ACTUALLY STOPS THE SPINNER is the absent `port` above, not this write:
  // with no upstream registered the proxy answers 503 `not_registered` instead of
  // resolving a target and forwarding to a dead port, which is what served
  // `previewInterstitialHtml` ("Starting your preview…", self-refreshing every 3s)
  // for the life of the container. This row write is the SECOND signal, and on the
  // warm generation path it is the weaker one: the route's own terminal write
  // (generation.routes.ts — `status: result.ok ? 'ready' : 'failed'`) runs after
  // finalize returns, so it only sticks when the engine ALSO failed. Kept for
  // parity with the resume path (which has no follow-up write) and so the reason
  // is recorded at the moment it is known.
  //
  // FIX-A3/A4 — but only once "nothing is serving" has actually been
  // ESTABLISHED. `deferUnbootableLatch` re-probes the port and checks whether a
  // dev server is still running; a lane that is merely past its readiness
  // budget while still bundling is "preview pending", not a failed project, and
  // is handed to a bounded watcher that registers it on arrival or writes this
  // same terminal state later. Production run 2d464e3b failed a project whose
  // Expo server answered 200 seconds after this line.
  if ((shouldBootWeb || hasMobile) && !webPreviewReady && !mobilePreviewReady && !dualMobileReady) {
    const deferred = await deps.deferUnbootableLatch({
      projectId,
      containerId,
      previewPort,
      cause: webBootError ?? mobileBootError,
    });
    if (!deferred) {
      await deps.failUnbootableWorkspace(projectId, containerId, webDir, webBootError);
    }
  }

  // Flip the project_containers row (created as 'provisioning' in
  // prepareGeneration) to 'running'. Done unconditionally — NOT gated on a
  // booted preview — for two reasons:
  //   1. The in-app Code panel must keep resolving this live container so the
  //      user can browse the generated code even when no live preview started
  //      (the code is still in /app and persisted to the vsl-ws-<id> volume).
  //   2. 'running' is the only status the inactivity reaper / state reconciler
  //      act on; leaving the row at 'provisioning' would leak the container
  //      forever. Flipping to 'running' (last_active_at=NOW()) starts the
  //      15-min idle clock so it is reaped once the user stops looking.
  // backend_port set in prepareGeneration is preserved (COALESCE) since this
  // call passes only previewPort.
  await deps.container.recordRunningProjectContainer({
    projectId,
    containerId,
    userId,
    previewPort,
  });

  // Drop the staged .figma design context and the staged .source conversion
  // data BEFORE dehydrating — both are generation-scoped reference material
  // (re-staged fresh each run) and must not persist into the project volume or
  // leak into future runs. .source is chmod a-w, so remove it as its OWNER.
  await deps.makeExec(containerId)('rm -rf /app/.figma').catch((err: unknown) => {
    deps.log.warn({ err, ...logPrefix }, 'figma_cleanup_before_dehydrate_failed');
  });
  await deps.makeExec(containerId, WORKSPACE_USER)(`rm -rf /app/${SOURCE_DATA_STAGE_DIR}`).catch(
    (err: unknown) => {
      deps.log.warn({ err, ...logPrefix }, 'source_data_cleanup_before_dehydrate_failed');
    },
  );

  // NO DEHYDRATE (ADR-0002). `/app` IS the workspace volume — `vsl-ws-<id>`,
  // bound at container creation — so the generated code reached durable storage
  // as the model wrote it, continuously, rather than in one copy at the end.
  // There is nothing to persist here, and nothing a failed run could clobber:
  // the `ok` gate below is gone with the copy it guarded.
  //
  // T106b — WHAT THIS CALL WAS ACTUALLY DOING. It was the last generation-path
  // caller left standing after T039 and T046 removed the other three, and on a
  // volume-backed /app `dehydrateWorkspace` is a SELF-copy: its helper binds the
  // same volume at /vol, stages a tree that deliberately EXCLUDES `.next`, then
  // parks every top-level entry of /vol into /vol/.old and promotes the staged
  // ones. So the last act of every successful generation was to delete
  // `.next/static` out from under the `next dev` server whose preview had just
  // been declared ready. Measured on the first real generation:
  // `workspace_dehydrated` at 21:40:10, `/app/.next` re-created at 21:40:20, and
  // `main-app.js`, `app-pages-internals.js` and `app/page.js` 404 for the rest of
  // that dev server's life — `next dev` does not re-emit a chunk it believes is
  // already on disk. `GET /` still answered 200 with the full HTML, so every
  // host-side probe called the preview healthy while no client JavaScript ran and
  // no 3D mounted. `dehydrateWorkspace` now REFUSES this shape outright, so a
  // fifth missed call site throws where it is written instead of silently
  // shipping a dead preview.
  deps.log.info({ ...logPrefix, ok }, 'generation_work_already_on_volume');

  deps.log.info(
    { ...logPrefix, ok, zipKey, previewUrl, mobilePreviewUrl, adminDbProvisioned },
    'warm_generation_complete',
  );
  return { ok, zipKey, previewUrl, mobilePreviewUrl, adminDbProvisioned };
}
