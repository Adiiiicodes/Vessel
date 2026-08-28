
// Sandbox pipeline service — orchestrates the code-generated → running container flow.

import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/index.js';
import type { StorageService } from './storage.service.js';
import type { ContainerService, WarmContainerPool } from './container.service.js';
import {
  resolveImageAssets,
  renderImageAssetsPrompt,
  type ImageAsset,
} from '../images/index.js';
import {
  briefRequestsVideo,
} from '../media/index.js';
import {
  MID_BUILD_QUESTIONS_FILE,
  MID_BUILD_QUESTIONS_MAX_BYTES,
  runMidBuildQuestionGate,
} from '../generation/questions/mid-build-questions.js';
import {
  COST_UPDATE_EVENT,
  EMPTY_RUN_TOKENS,
  buildRunCost,
  mediaSpendUsd,
  renderCostUpdate,
  sumTokens,
  type MediaSpendCounts,
  type RunTokenTotals,
} from './run-cost.js';

import { matchScene, renderSceneMatchPrompt } from './scene-catalog.js';
import { GenerationCancelRegistry } from './cancel-registry.js';
import { VolumeService } from './volume.service.js';
import {
  createSchemaDb,
  type SchemaColumnDb,
  type SchemaDb,
} from './schema-apply.js';
import {
  createAdminContentDb,
  type AdminContentDb,
} from './admin-content/admin-content-provision.js';
import { auditResumeSessionId } from './audit-session.js';
import {
  sameInvocationResumeSessionId,
  type SessionReuseDecision,
} from './session-reuse.js';
import {
  truncatedTurnFinding,
  type CleanBuildFinding,
} from './clean-build-gate.js';
import {
  shouldCheckPageWiring,
} from './page-wiring-gate.js';
import {
  shouldCheckImageUsage,
} from './image-usage-gate.js';
import {
  TS_ONLY_SERVER_RULE,
} from './ts-only-gate.js';
import { SideCallRecorder } from '../usage/side-call-recorder.js';
import { type RecordedUsage } from '../generation/openrouter.client.js';
import {
  buildAppCredentials,
  buildCredentialsEnvScript,
  renderCredentialsPromptBlock,
  type AppCredentials,
} from './app-credentials.js';
import { envWriteVerified } from './env-file-write.js';
import {
  type TimelineEntry,
} from './resume-timeline.js';

import { collectDeadFormAudit } from './dead-form-audit.js';
import { effectiveMotionLevel } from './three-d-intent.js';
import {
  buildDataIntentQuestion,
  dataIntentNeedsDatabase,
  dataIntentNeedsAdminPanel,
  readDataIntentMode,
} from '../generation/questions/data-intent.js';
import type { Question } from '../generation/questions/questions.types.js';
import {
  earlyRegisterPreviewWhenHealthy,
  probeBackendHealthy,
  probeHealthPath,
  probePreviewPortHealthy,
  reachableHost,
  restorePreviewAfterModelBuild,
  waitForDevServer,
  waitForDevServerReady,
} from '../run/preview.js';
import {
  basePackageName,
  ensureCompatibleDeps,
  ensureExpoProjectLocalEntry,
  extractMissingModules,
  healExpoEntryRoute,
  healGeneratedImports,
  healTailwindV4Theme,
  installResumeDeltaPackages,
  isExpoApp,
  launchSupervisedDevServer,
  materializeNodeModulesIfSymlinked,
  pickTemplateForWorkspace,
  readDevLogTail,
  reconcileResumeNodeModules,
  retargetStrategyCwd,
  seedResumeNodeModulesFromTemplate,
} from '../run/workspace-deps.js';
import {
  detectWorkspaceStack,
  detectWorkspaceUser,
  downloadFileFromContainer,
  inspectAppDir,
  makeExec,
  timedStep,
} from '../run/exec.js';
import { runRefinementAstra } from '../run/refine.js';
import {
  armLatePreviewWatcher,
  armMobileLaneWatcher,
  cancelMobileLaneWatcher,
  deferUnbootableLatch,
  detectResumeLayout,
  devServerProcessAlive,
  failUnbootableWorkspace,
  hydrateAndBootPreview,
  hydrateAndBootPreviewInner,
} from '../run/resume-boot.js';
import {
  introspectClonedRuntime,
  provisionDevWorkspace,
  waitForEngineServices,
} from '../run/dev-workspace.js';
import {
  SCROLL_VIDEO_FINALIZE_GRACE_MS,
  sceneBlockEligible,
  scrollVideoEligible,
  userRequestedFilm,
} from '../run/media-policy.js';
import {
  prepareScrollVideoHero,
  produceAndStageScrollVideo,
  runScrollVideoJob,
  sourceScrollVideoImage,
} from '../run/media.js';
import {
  bootMobileBackendBestEffort,
  provisionAdminContentFromEnvFile,
  provisionAppDatabase,
  provisionMobileBackend,
  readDsnFromEnvFile,
  reapplySchemaAfterModelEdit,
  writeCompanionApiEnv,
} from '../run/provision.js';
import {
  enforceBackendReady,
  waitForBackendHealthy,
  waitForSupervisedBackendHealthy,
} from '../run/backend.js';
import {
  abortAgentSessions,
  cancelEnginePipeline,
  cancelGeneration,
  escalateCancelIfStillRunning,
  getActiveGenerationForProject,
  getProjectIdForGeneration,
  releaseProjectContainer,
  scheduleCancelEscalation,
} from '../run/cancel.js';
import {
  decideOutputLayout,
  detectExistingEngineFromWorkspace,
  expandEngine,
  restructureExistingEngineDir,
} from '../run/layout.js';
import { bootPreviewBestEffort } from '../run/boot.js';
import {
  TERMINAL_LATCH_MAX,
  ensureGenerationTerminal,
  finalizeGeneration,
  flushPipelineSideCalls,
  logGenerationTerminal,
  sideCallSink,
  terminalTotals,
} from '../run/finalize.js';
import { discoverProbeRoutes, enforceCleanBuild } from '../run/gates.js';
import {
  enforceTsOnlyEverywhereWeWrote,
  enforceTsOnlyServer,
} from '../run/gates-ts-only.js';
import {
  collectImageUsageFinding,
  collectMotionGateFindings,
  collectPageWiringFinding,
  enforceSceneBaseline,
  enforceVisualVerify,
  runVisionCritique,
} from '../run/gates-scan.js';
import {
  probeAstraHealth,
  resolveRefineSessionReuse,
  resolveRefinementTag,
  runOneEngineAstra,
  runPlanTurn,
} from '../run/turn.js';
import {
  mediaContainerIsLive,
  persistProjectBrief,
  runStagePhase,
  stageConversionSourceData,
  stageMediaFiles,
  stageMobileBackendTemplate,
  stagePartialApiClient,
  type StagePhaseOutput,
} from '../run/stage.js';
import {
  runPreparePhase,
  type PrepareResult,
  type PrepareSpec,
} from '../run/prepare.js';
import {
  createRunContext,
  type RunContext,
  type RunPhaseName,
} from '../run/run-context.js';
import { routePhaseFailureToFinalize } from '../run/pipeline.js';
import type { WarmRunResult, WarmRunSpec } from '../run/warm-run.types.js';
// The prompt POLICY moved out of this file in T100: every rule constant, every
// injected block, and the ORDER they are assembled in now live in ../run/policy.ts.
// A rule and the block that contradicts it have to be readable side by side —
// T106's live defect was two of them 1,400 lines apart in here — and
// `run/policy.test.ts` asserts that no two of them ever argue again.
import {
  FUNCTIONALITY_AUDIT_PROMPT,
  buildAstraPrompt,
  companionBackendDirectives,
  type CompanionBackendMode,
  type MotionLevel,
} from '../run/policy.js';
export {
  CONTENT_LAYER_TEMPLATE,
  FUNCTIONALITY_AUDIT_PROMPT,
  buildAstraPrompt,
  buildContentLayerStageCmd,
} from '../run/policy.js';
export type { CompanionBackendMode, MotionLevel } from '../run/policy.js';
/** Lane label carried through the pipeline; renamed from the retired engine names in T016. */
export type Lane = 'web' | 'mobile';
import {
  planRestructure,
} from './workspace-layout.js';

/**
 * Which preview a boot owns inside a DUAL web+mobile container. Both lanes run in
 * the SAME container at the same time, each on its own container port and behind
 * its own public host — see bootPreviewBestEffort's `lane` parameter.
 */
export type PreviewLane = 'web' | 'mobile';

// "Nothing here to boot" moved to ./workspace-bootable.ts so run/boot.ts - the
// code that throws it - can have it without importing this file. Re-exported:
// resume.service.ts and three tests import it from this path.
export { WorkspaceNotBootableError, isWorkspaceNotBootableError } from './workspace-bootable.js';

import type { AstraPlatform, AstraOutcome } from '../controller/index.js';
import { NeonClient } from '../neon/neon.client.js';
import type { FigmaService } from '../figma/figma.service.js';
import type { AttachmentService } from '../generation/attachment.service.js';
import type { AttachmentRecord } from '../generation/attachment.repository.js';
import type { ProjectsRepository } from '../project/project.repository.js';
import type { LlmUsageRepository } from '../usage/llm-usage.repository.js';
import type { ProjectEngine } from '../project/types/project.types.js';
import type { ConfirmedSpec, PartialScope } from '../generation/types/partial-gen.types.js';
import { buildExistingCodeContext } from '../generation/partial/existing-context.js';

/** In-container path of the staged Figma context (pinned cross-repo contract). */
const FIGMA_CONTEXT_CONTAINER_PATH = '/app/.figma/figma-context.json';

/**
 * One driven Astra engine slot. `exitCode`/`killed`/`timedOut` are the legacy
 * perEngine contract the route reads; `sessionId`/`contextTokens` are the seam a
 * FOLLOW-UP turn in the same opencode process uses to continue the same session
 * (the functionality audit — see audit-session.ts).
 */
export interface AstraEngineRun {
  engine: Lane;
  exitCode: number;
  outputDir: string;
  killed: boolean;
  timedOut: boolean;
  /**
   * The hard spend cap tripped and this turn was aborted part-way.
   *
   * Surfaced here because the Controller has always set it and NOTHING ever read
   * it: a run killed at the cap simply ended, and whatever half-written state
   * happened to be on disk shipped as the finished app. The verification and
   * repair loops read it now to stop opening new fronts.
   */
  spendCapped: boolean;
  /**
   * Most of the budget is gone but the turn completed normally. The signal to
   * finish what exists rather than start anything new — see `spendWinddown` on
   * the Controller's result.
   */
  spendWinddown: boolean;
  /**
   * The turn ran out of continuations while still being cut off by the model's
   * per-response output cap, so the last tool call it emitted never ran.
   *
   * NOT a failure: the HTTP call returned 200 and the session went idle, so
   * `exitCode` is 0 and every terminal signal says "finished". What it means is
   * that the work the model announced is not on disk. The clean-build phase turns
   * it into a `truncated` finding so the repair loop finishes the job — see
   * `AstraRunResult.truncated` for the generation this was written for.
   */
  truncated: boolean;
  /** opencode session the turn ran in; null when it never got that far. */
  sessionId: string | null;
  /** Prompt tokens on the turn's LAST metered step ≈ end-of-turn context size. */
  contextTokens: number;
  /**
   * The caller demanded a warm session (`requireResume`), the session turned out
   * not to be live, and so NOTHING ran — no prompt sent, nothing spent. The
   * caller must rebuild its prompt for a cold session and retry.
   */
  resumeUnavailable?: boolean;
  /**
   * What this engine's turn cost in OpenRouter spend, and the tokens behind it.
   *
   * Carried on the result rather than left inside the Controller so the run can
   * report ONE true total (see `run-cost.ts`). A 'both' run has two of these and
   * they add up; reporting either alone would understate the generation.
   */
  llmUsd: number;
  tokens: RunTokenTotals;
}

// The five in-container Node scripts moved to ./heal-scripts.ts. They are
// JavaScript for a DIFFERENT runtime than ours, and 500 lines of foreign source
// in the middle of this file is 500 lines nobody could scroll past looking for
// the code that calls them. Re-exported: dep-scan tests import them from here.
export {
  EXPO_LOCAL_ENTRY_SCRIPT,
  buildDepScanScript,
  parseScannedMissingSpecs,
} from './heal-scripts.js';

// The once-only latch's bound moved with the latch, into run/finalize.ts.
export { TERMINAL_LATCH_MAX } from '../run/finalize.js';

/** Read a positive-integer millisecond budget from the env, falling back to `fallback`. */
function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/**
 * FIX-A1 — readiness budgets, per lane.
 *
 * `PREVIEW_READY_TIMEOUT_MS` (default 180_000, the historical hardcoded value)
 * governs Next/Vite/static lanes, where a first compile that has not answered in
 * three minutes really is a symptom.
 *
 * `EXPO_PREVIEW_READY_TIMEOUT_MS` (default 420_000) governs the Expo/Metro lane,
 * which is a genuinely different distribution. Metro cold-bundles the whole
 * dependency graph, and in this image that graph resolves through the SYMLINKED
 * baked-template `node_modules` — outside Metro's watched root, so every module
 * is transformed rather than served from the watcher's cache. Production run
 * 2d464e3b measured 37.3% bundled at the 180s mark, the readiness wait declared
 * the lane dead, and `curl 127.0.0.1:<port>` answered 200 seconds later with
 * `.expo-web.log` ending "Web Bundled 2047ms" — i.e. the budget, not the app,
 * was wrong. 420s is ~2.3x the observed cold-bundle wall clock at the point of
 * the kill, with the progress-grace below as the real backstop.
 *
 * `PREVIEW_READY_PROGRESS_GRACE_MS` / `..._MAX_EXTENSIONS`: even the raised
 * budget is a guess, so a deadline that expires while the dev server is ALIVE
 * and its log is still MOVING buys another grace window rather than declaring
 * death — bounded so a wedged-but-chatty process still goes terminal.
 */
const DEV_SERVER_READY_TIMEOUT_MS = envMs('PREVIEW_READY_TIMEOUT_MS', 180_000);
const EXPO_READY_TIMEOUT_MS = envMs('EXPO_PREVIEW_READY_TIMEOUT_MS', 420_000);
const READY_PROGRESS_GRACE_MS = envMs('PREVIEW_READY_PROGRESS_GRACE_MS', 60_000);
const READY_PROGRESS_MAX_EXTENSIONS = envMs('PREVIEW_READY_PROGRESS_MAX_EXTENSIONS', 3);

/**
 * Split a dev-server launch command we produced — `[<env> ]nohup <cmd> > <log>
 * 2>&1 &` — into the raw inner command (env prefix preserved) and its log file,
 * so the supervisor can run the inner command itself. Returns null for any shape
 * we didn't generate (caller then uses the legacy fire-and-forget launch).
 *
 * Exported for unit testing.
 */
export function parseSupervisableLaunch(
  command: string,
): { inner: string; logFile: string } | null {
  const m = /^(.*?)\bnohup\s+(.+?)\s*>\s*(\S+)\s+2>&1\s*&\s*$/.exec(command.trim());
  if (!m) return null;
  const envPrefix = m[1] ?? '';
  const cmd = m[2] ?? '';
  const logFile = m[3] ?? '';
  const inner = `${envPrefix}${cmd}`.trim();
  if (!inner || !logFile) return null;
  return { inner, logFile };
}

// B-M3-05 — mobile partial scopes build the missing MOBILE app (Dax); web scopes
// (frontend / backend / admin_panel / a web module) build with Anton. Set-based
// so it's forward-compatible as the mobile scope vocabulary grows (B-M3-06).
// `mobile_backend` (pairing C) is mobile on purpose even though what gets built is
// a server: the SOURCE repo is the Expo app, so routing it to dax keeps the final
// engine single ⇒ outputDirFor === '/app' ⇒ the `server/` workspace is staged
// beside the cloned app instead of the app being moved into /app/website.
const MOBILE_PARTIAL_SCOPES = new Set<string>(['mobile_app', 'mobile_backend']);

/** The engine that builds the MISSING half for a partial gap. */
export function engineForPartialScope(scope: PartialScope): Lane {
  return MOBILE_PARTIAL_SCOPES.has(scope) ? 'mobile' : 'web';
}

/**
 * Does this partial (extend) gap need the companion `server/` workspace staged
 * into the cloned repo?
 *
 * D1 — a generated backend is ALWAYS Fastify + Drizzle + Neon in `server/`, for
 * BOTH backend pairings: pairing A (`web_backend`, anton lane) and pairing C
 * (`mobile_backend`, dax lane). We never generate a framework-native backend.
 *
 * The other scopes are false on purpose. `web_frontend` / `mobile_app` build a
 * CLIENT over the backend the repo already has (pairings B and D) — staging a
 * second server there would give the new UI two backends to choose from.
 * `admin_panel` / `module` extend the existing app in place.
 *
 * Exported for unit testing: this used to be unreachable (`!spec.partial` in the
 * pipeline guard meant NO partial run could ever stage a companion backend), and
 * a wrong answer here fails silently — the agent just never gets a server to build.
 */
export function partialNeedsCompanionBackend(spec: ConfirmedSpec): boolean {
  return spec.partial_scope === 'web_backend' || spec.partial_scope === 'mobile_backend';
}

/**
 * Train #27 root-cause fix. An extend (spec.partial) run's UN-restructured
 * output dir ('/app') is never a fresh directory: Phase 1 already clones the
 * user's repo there before the staging loop runs. `stageStarterTemplate`'s own
 * greenfield check only looks for a root `package.json`, which a cloned
 * MONOREPO (e.g. `frontend/` + `backend/`, each with their own package.json,
 * no root one) does not have — so it misread an already-populated extend
 * workspace as empty and staged a fresh scaffold (web-crud-db, for an
 * `admin_panel` gap) OVER the cloned repo. That scaffold's package.json then
 * made the dev server and preview boot IT instead of the imported app, which
 * sat untouched and unserved in `frontend/` + `backend/` (see check3-full-tree
 * in the bug report — /app root grew `app/` + a fresh package.json alongside
 * the untouched `frontend/`/`backend/` dirs).
 *
 * A restructured DUAL subfolder ('/app/website', '/app/mobile-app') IS
 * genuinely fresh and is never '/app', so it is exempt from this guard and
 * still gets scaffolded normally — this only ever suppresses staging at the
 * shared extend root.
 */
export function isExtendModeRoot(hasPartial: boolean, outputDir: string): boolean {
  return hasPartial && outputDir === '/app';
}

// The committed API client the extend path stages moved with its writer, into
// run/stage.ts. Re-exported because `partial-companion-backend.test.ts` compiles
// it from this path - it is the one artifact in the pipeline that OUR tsc must
// check, because the AGENT's tsc is the only other thing that ever will.
export { PARTIAL_API_CLIENT_SOURCE } from '../run/stage.js';

/**
 * Heuristic: does this prompt call for a real persistent database? Drives the
 * `web-crud-db` scaffold (Drizzle + Neon pre-wired) over `web-blank`, plus the
 * matching DB steering preamble. Deliberately liberal on clear signals — a false
 * positive only stages a DB template the model can ignore, and a Neon project is
 * provisioned ONLY if the model actually writes a `pgTable` schema (gated in
 * provisionAppDatabase), so over-triggering costs nothing.
 */
export function promptNeedsDatabase(prompt: string): boolean {
  return /\b(database|postgres(ql)?|\bsql\b|drizzle|neon|persist(ed|ent|ence)?|\bcrud\b|sign[\s-]?up|sign[\s-]?in|log[\s-]?in|authentication|user\s+accounts?|save[sd]?\b[^.]{0,20}\b(db|database)|store[sd]?\b[^.]{0,20}\b(db|database)|survive\s+a?\s*refresh)\b/i.test(
    prompt,
  );
}

/**
 * Does this run stage the shared `server/` companion backend?
 *
 * Extracted from the pipeline so the DUAL rule is testable on its own — it is the
 * first link of I-1, and it was a one-line boolean buried 3,500 lines into a
 * method that needs a container to reach.
 *
 * THE DUAL RULE. `target: 'both'` means one product with two clients. Two clients
 * that cannot see the same rows are two unrelated apps, so a dual gets the shared
 * backend BY DEFINITION rather than by keyword. Gen c9e7ee62 asked for "Shared
 * data between web and app" in those exact words, scored 0 on
 * `promptNeedsDatabase`, and shipped two apps about two different books with no
 * server anywhere. `override` (the convert flow's explicit `false`) still wins —
 * an opt-out has to remain possible — and single-lane runs are untouched: a
 * mobile-only build still needs the prompt or the data-intent answer to say so.
 */
export function resolveCompanionBackend(opts: {
  /** Confirmed spec of an /import (extend) run, or null for greenfield. */
  partialSpec: Parameters<typeof partialNeedsCompanionBackend>[0] | null;
  engines: readonly Lane[];
  isDual: boolean;
  /** Caller's explicit decision; undefined ⇒ infer. */
  override: boolean | undefined;
  /** The prompt/answer-derived persistence signal. */
  needsDatabase: boolean;
}): boolean {
  if (opts.partialSpec) {
    return opts.override ?? partialNeedsCompanionBackend(opts.partialSpec);
  }
  // Greenfield: a backend only makes sense where a mobile client exists — a
  // web-only greenfield app gets the in-process web-db scaffold instead.
  if (!opts.engines.includes('mobile')) return false;
  return opts.override ?? (opts.isDual || opts.needsDatabase);
}

/**
 * Which starter template the WEB half of a greenfield run is built on.
 *
 * MOTION AND DATA ARE ORTHOGONAL. The old chain read `motion ? experience :
 * needsDatabase ? web-db : web`, which looked like "an animated build cannot have
 * a database" — I-1's fourth link. It never suppressed the BACKEND (staging is
 * decided by resolveCompanionBackend, which does not know about motion); it only
 * picks the template. With a companion backend the choice stops mattering: the
 * data lives in `server/`, so `web-experience` + `server/` is a perfectly good
 * animated, data-backed site and the two compose.
 *
 * `companionBackend` outranks `needsDatabase` for the same reason it does NOT
 * outrank motion: `web-crud-db` ships an in-process Drizzle layer, and pairing
 * that with a shared `server/` would give one app TWO databases — the exact thing
 * the D1 one-backend rule and the dual contract both forbid. An ADMIN PANEL still
 * outranks everything: the hosted panel edits rows through the web app itself.
 */
export function webScaffoldFor(opts: {
  adminPanel: boolean;
  isMotionBuild: boolean;
  companionBackend: boolean;
  needsDatabase: boolean;
}): 'web' | 'web-db' | 'web-experience' {
  if (opts.adminPanel) return 'web-db';
  if (opts.isMotionBuild) return 'web-experience';
  if (opts.companionBackend) return 'web';
  return opts.needsDatabase ? 'web-db' : 'web';
}

/**
 * WHOSE workspace the one `server/` is staged into.
 *
 * A dual's backend belongs to the WEBSITE lane, and this is a hard constraint
 * rather than a style choice: a container has exactly one :5000, so the preview
 * boot path runs the backend for the web lane and deliberately skips the mobile
 * lane (it would pkill the website's server and take the port). Staging under
 * `/app/mobile-app/server`, as this used to, produced a backend nothing ever
 * booted — `bootMobileBackendBestEffort` self-gates on `<webDir>/server/package.json`
 * and found nothing there. The mobile half reaches it over the `api-<id>` lane.
 */
export function companionBackendEngine(opts: {
  partial: boolean;
  engines: readonly Lane[];
  isDual: boolean;
}): Lane {
  // A partial run is single-engine, and its `server/` lands beside the cloned repo.
  if (opts.partial) return opts.engines[0] ?? 'mobile';
  return opts.isDual ? 'web' : 'mobile';
}

// The `.vessel-motion` marker parser moved to run/refine.ts, which is the only
// caller left once staging owns writing it. Re-exported for motion-routing.test.ts.
export { parseMotionMarker } from '../run/refine.js';

// The scroll film's pure rules moved to run/media-policy.ts, beside the I/O in
// run/media.ts that acts on them. Re-exported: scroll-video-wiring.test.ts and
// motion-routing.test.ts pin them from this path.
export * from '../run/media-policy.js';

// What one turn's traffic cost in WALL TIME, and the no-write budget derived
// from it - both moved to run/turn.ts with their only caller. Re-exported.
export { astraNoWriteBudgetMs, summariseTurnThroughput } from '../run/turn.js';
export type { TurnThroughput } from '../run/turn.js';

/**
 * What a warm generation ACHIEVED — the one statement of that rule.
 *
 * Two decisions used to be made independently from overlapping inputs: the `ok`
 * handed to finalize/the route (which decides whether /app is dehydrated over the
 * project volume, and, through `failed_pipeline`, whether the user is charged),
 * and the `reason` on `generation_terminal` (the greppable line everyone reads).
 * Because both were derived from the ENGINE exit codes, a run whose container was
 * destroyed after its turns exited 0 satisfied both: generation 70db5940 logged
 * `reason: completed`, `ok: true`, no preview, $0.65 spent, and the clean-build
 * gate that "passed" had verified literally nothing — every stage's `docker exec`
 * threw, so `findings` was empty and `clean` was computed as true.
 *
 * `containerLost` dominates on purpose. The engines can have exited 0 and the
 * generation still be a non-event: nothing to persist, nothing to serve, nothing
 * verified. Calling that `completed` describes the turns, not the thing the user
 * asked for.
 *
 * Exported for unit testing, like `astraWatchdogBudgets`.
 */
export function warmRunOutcome(input: { engineExitOk: boolean; containerLost: boolean }): {
  ok: boolean;
  reason: 'completed' | 'failed' | 'container_lost';
} {
  if (input.containerLost) return { ok: false, reason: 'container_lost' };
  return input.engineExitOk
    ? { ok: true, reason: 'completed' }
    : { ok: false, reason: 'failed' };
}

/**
 * The route's `TerminationReason` → the terminal event's `reason`.
 *
 * The two vocabularies are close but not the same: the route distinguishes
 * `completed_no_preview` (a real, billable success the user can't see yet) from
 * `completed`, while the terminal line does not — it answers "how did this run
 * end", and both of those ended by finishing. `aborted_by_user` is the one that
 * matters here: it must land as `cancelled`, never as `failed`, or the Stop
 * path becomes indistinguishable from a crash in the logs.
 *
 * Exported for unit testing, like `warmRunOutcome`.
 */
export function terminalReasonForTermination(
  reason: string,
): 'completed' | 'failed' | 'cancelled' | 'timed_out' {
  if (reason === 'completed' || reason === 'completed_no_preview') return 'completed';
  if (reason === 'aborted_by_user') return 'cancelled';
  if (reason === 'timed_out') return 'timed_out';
  return 'failed';
}

export { DUAL_LAYOUT_SUBDIRS, existingEngineFromWorkspaceProbe } from '../run/layout.js';

/**
 * Container-absolute directory where verbatim attachment bytes should be
 * staged for ONE engine's output — layout-aware via the same `outputDirFor`
 * decideOutputLayout hands the template-staging loop. web (anton) gets a
 * `public/attachments` subfolder (served by Next.js' static /public root, so
 * a staged file at `<outputDir>/public/attachments/<id>.png` is reachable at
 * `/attachments/<id>.png`); the mobile lane gets `assets/attachments` (Expo/RN
 * bundles `assets/` via `require`, it does not serve a URL). Exported for
 * unit testing (Feature A verbatim-attachment staging).
 */
export function attachmentAssetTargetDir(
  engine: Lane,
  outputDirFor: (engine: Lane) => string,
): string {
  return engine === 'mobile'
    ? `${outputDirFor(engine)}/assets/attachments`
    : `${outputDirFor(engine)}/public/attachments`;
}

// The workspace identity moved to ./workspace-user.ts so `container.service.ts`
// can have the string 'vessel' without importing this file. Re-exported here
// because 43 modules and tests import it from this path.
export { WORKSPACE_USER, containerUserForUid } from './workspace-user.js';

/**
 * FIX-P3b: the mover's identity has to match the entries' owner, because /app is
 * sticky and nothing in the sandbox can chown. `detectWorkspaceUser` answers a
 * different question — it stats /app/package.json to find the DEV SERVER's user
 * — and a cloned monorepo (frontend/ + backend/ + compose.yaml, no root
 * package.json) makes it fall through to its `astra` default even when every
 * entry is root-owned. That is precisely how the production failure happened, so
 * ask about the actual entries instead of inferring.
 *
 * The probe/move/verify scripts themselves now live in `workspace-layout.ts`
 * alongside the layout PLAN they execute; re-exported here so the pipeline's
 * seams stay importable from one place.
 */
export { buildRestructureScript, classifyRestructureOutcome } from './workspace-layout.js';

/**
 * Everything after the `deps` a `run/` phase takes first.
 *
 * The delegators below use it to state their parameters off the function they
 * forward to, rather than repeating a signature that already exists beside the
 * implementation. Two copies of a signature is one copy that goes stale.
 */
type Tail<T extends readonly unknown[]> = T extends readonly [unknown, ...infer R] ? R : never;

export class SandboxPipelineService {
  readonly volumes: VolumeService;
  readonly neon: NeonClient;
  /**
   * HOST-SIDE database access for schema verification + the DDL fallback apply.
   * It lives here, not in the container, precisely because core-services has
   * unrestricted egress while the sandbox's allowlist has historically not opened
   * Postgres/5432 — see schema-apply.ts.
   */
  readonly schemaDb: SchemaDb & SchemaColumnDb = createSchemaDb();
  /**
   * Host-side access to the app's `md_admin` content schema (P5 slice 1). Same
   * reasoning as schemaDb: it must reach Neon from core-services, not from inside
   * the egress-restricted sandbox. Inert unless `config.adminScaffold.enabled`.
   */
  readonly adminContentDb: AdminContentDb = createAdminContentDb();
  /**
   * FIX-1a — at most one bounded background watcher per project, keyed by
   * projectId. Armed by hydrateAndBootPreview when a dual resume's mobile lane
   * misses waitForDevServerReady's 180s deadline; aborted whenever a NEWER
   * resume supersedes it (cancelMobileLaneWatcher) or when its own poll notices
   * the container it was armed for is no longer the project's live one. See
   * armMobileLaneWatcher.
   */
  readonly mobileLaneWatchers = new Map<string, AbortController>();
  /**
   * FIX-A4 — the same shape as `mobileLaneWatchers` but for the PRIMARY preview
   * port, armed when a readiness budget expires on a lane whose dev server is
   * still alive. Deliberately a SEPARATE registry: a dual project can have both
   * a mobile-lane watcher (its own port) and a late primary-preview watcher, and
   * arming one must never cancel the other. See armLatePreviewWatcher.
   */
  readonly latePreviewWatchers = new Map<string, AbortController>();
  /**
   * ONE {@link RunContext} per project with a run in flight.
   *
   * Keyed by projectId rather than generationId because the phases do not all
   * receive one: `bootPreviewBestEffort` has never taken a generation id, and
   * giving it one to record a timing would change six call sites for no other
   * reason. A project has at most one generation in flight - the project lock
   * and the cancel registry both already rely on that - so the key is sound.
   *
   * Bounded the way `terminalEmitted` is, and released in
   * `runGenerationInWarmContainer`'s `finally`: a Map keyed by a live id is a
   * leak the moment one release path is missed.
   */
  private readonly runContexts = new Map<string, RunContext>();

  /**
   * The readiness budgets, handed to the boot phase rather than read by it.
   *
   * They come from the environment, and the environment is read in this file
   * and not in `run/` - a phase that reads `process.env` is a phase you cannot
   * test without setting one, and `run/boot.ts` now has no environment of its
   * own. Same reasoning as `figmaFaithfulHome` on the prepare phase.
   */
  readonly previewBudgets = {
    devServerReadyMs: DEV_SERVER_READY_TIMEOUT_MS,
    expoReadyMs: EXPO_READY_TIMEOUT_MS,
    progressGraceMs: READY_PROGRESS_GRACE_MS,
    progressMaxExtensions: READY_PROGRESS_MAX_EXTENSIONS,
  };

  /**
   * The run context for this project, creating it if this is the first phase
   * to ask. Phases call it at their delegator; the orchestrator calls it first
   * and supplies the ids and the intent, so every later caller gets that one.
   */
  private phaseContext(
    projectId: string,
    init?: {
      generationId?: string;
      userId?: string;
      platform?: AstraPlatform | null;
      lanes?: Lane[];
      motionLevel?: MotionLevel;
      interactive3d?: boolean;
      scrollFilmRequested?: boolean;
      abortSignal?: AbortSignal | null;
    },
  ): RunContext {
    const existing = this.runContexts.get(projectId);
    if (existing) return existing;
    if (this.runContexts.size > TERMINAL_LATCH_MAX) this.runContexts.clear();
    const ctx = createRunContext({
      ids: {
        projectId,
        generationId: init?.generationId ?? '',
        userId: init?.userId ?? '',
      },
      logger: this.log,
      ...(init?.platform !== undefined ? { platform: init.platform } : {}),
      ...(init?.lanes ? { lanes: init.lanes } : {}),
      ...(init?.motionLevel ? { motionLevel: init.motionLevel } : {}),
      ...(init?.interactive3d !== undefined ? { interactive3d: init.interactive3d } : {}),
      ...(init?.scrollFilmRequested !== undefined
        ? { scrollFilmRequested: init.scrollFilmRequested }
        : {}),
      ...(init?.abortSignal !== undefined ? { abortSignal: init.abortSignal } : {}),
    });
    this.runContexts.set(projectId, ctx);
    return ctx;
  }

  /** Drop a finished run's context. Safe to call twice. */
  private releaseRunContext(projectId: string): void {
    this.runContexts.delete(projectId);
  }

  /** Which phases a project's in-flight run has entered, in order. */
  phasesRunForProject(projectId: string): RunPhaseName[] {
    return (this.runContexts.get(projectId)?.timings ?? []).map((t) => t.phase);
  }

  /**
   * THE SEAM. These were `private readonly` until T100, and they are public
   * now for one reason: the phases in `run/` declare what they use as
   * `Pick<SandboxPipelineService, ...>`, and `keyof` cannot see a private
   * member. Making the list explicit is the point - a phase that reaches for
   * something it did not declare is a compile error, which is a stronger
   * guarantee than `private` gave when every caller was inside one class.
   *
   * Nothing outside `run/` should reach for them.
   */
  constructor(
    readonly storage: StorageService,
    readonly container: ContainerService,
    readonly redis: Redis,
    readonly config: AppConfig,
    readonly log: FastifyBaseLogger,
    readonly warmPool?: WarmContainerPool,
    /** Optional — when absent, figma staging degrades to a logged warning. */
    readonly figma?: FigmaService,
    /**
     * Optional — reads/writes the project's `engine` column to drive the
     * output-dir layout (single vs dual web+mobile) and the incremental
     * restructure. When absent the run treats the project as having no prior
     * engine (single-layout, no restructure) and skips the engine persist.
     */
    readonly projectsRepo?: ProjectsRepository,
    /** Optional — when absent, attachment staging degrades to a logged warning. */
    readonly attachmentService?: AttachmentService,
    /** Optional — persists the per-call token/cost ledger to llm_call_events
     *  (the Tokens tab). When absent, per-call usage simply isn't recorded. */
    readonly llmUsage?: LlmUsageRepository,
  ) {
    const docker = container.getDockerRef();
    this.volumes = new VolumeService(docker, log);
    this.neon = new NeonClient(config.neon.apiKey, config.neon.projectId, config.neon.orgId, log);
  }

  private cancelRegistryRef?: GenerationCancelRegistry;

  /**
   * In-flight generations and their abort controllers — see cancel-registry.ts.
   *
   * Lives on the SERVICE, not in a route closure, because every cancel entry
   * point reaches the service and only one of them could reach the closure.
   *
   * Lazy rather than constructor-assigned so it is also present on the
   * `Object.create(prototype)` instances the cancel unit tests build — a cancel
   * path that quietly no-ops under test is exactly the shape of the bug this
   * closes.
   */
  get cancelRegistry(): GenerationCancelRegistry {
    this.cancelRegistryRef ??= new GenerationCancelRegistry(this.redis, this.log);
    return this.cancelRegistryRef;
  }

  /**
   * Track a run's abort controller so any cancel route — generation-keyed,
   * project-keyed, or one that landed on a different PM2 worker — can stop it.
   * Call before the first await of the run; pair with `releaseInFlightGeneration`.
   */
  registerInFlightGeneration(
    generationId: string,
    projectId: string,
    controller: AbortController,
  ): void {
    this.cancelRegistry.register(generationId, projectId, controller);
  }

  /** Stop tracking a finished run. Safe to call twice. */
  releaseInFlightGeneration(generationId: string): void {
    this.cancelRegistry.release(generationId);
  }

  /** @see {@link expandEngine} — the implementation moved out of this class in T100. */
  private expandEngine(...args: Parameters<typeof expandEngine>): ReturnType<typeof expandEngine> {
    return expandEngine(...args);
  }

  /** @see {@link decideOutputLayout} — the implementation moved out of this class in T100. */
  private decideOutputLayout(...args: Parameters<typeof decideOutputLayout>): ReturnType<typeof decideOutputLayout> {
    return decideOutputLayout(...args);
  }

  /** @see {@link detectExistingEngineFromWorkspace} — the implementation moved out of this class in T100. */
  private async detectExistingEngineFromWorkspace(...args: Tail<Parameters<typeof detectExistingEngineFromWorkspace>>): ReturnType<typeof detectExistingEngineFromWorkspace> {
    return await detectExistingEngineFromWorkspace(this, ...args);
  }

  /** @see {@link restructureExistingEngineDir} — the implementation moved out of this class in T100. */
  private async restructureExistingEngineDir(...args: Tail<Parameters<typeof restructureExistingEngineDir>>): ReturnType<typeof restructureExistingEngineDir> {
    return await restructureExistingEngineDir(this, ...args);
  }

  /**
   * Run a generation INSIDE a warm-pool container (arch-v2 Tasks 4-7). Claims a
   * warm container, hydrates the project volume into /app, provisions a Neon
   * branch, execs the chosen pipeline(s) writing to /app (or /app/website +
   * /app/mobile-app for BOTH), extracts + uploads the artifact, boots a preview
   * (single-engine), and dehydrates /app back to the project volume. Streams the
   * pipeline's stdout via onChunk (headless pipelines log to stdout, so that is
   * the live progress channel). The container stays warm for iteration.
   */
  async runGenerationInWarmContainer(spec: WarmRunSpec): Promise<WarmRunResult> {
    // ONE context per run, created before the first phase and reachable from
    // every phase that follows by `projectId` — see `phaseContext`. It is what
    // makes "which phase did this run die in" a question with an answer.
    const runCtx = this.phaseContext(spec.projectId, {
      generationId: spec.generationId,
      userId: spec.userId,
      platform: spec.platform ?? null,
      lanes: spec.engines ?? [],
      motionLevel: spec.motionLevel ?? 'standard',
      interactive3d: spec.interactive3d !== false,
      scrollFilmRequested: spec.scrollFilmRequested === true,
      abortSignal: spec.abortSignal ?? null,
    });
    try {
      return await routePhaseFailureToFinalize(
        runCtx,
        () => this.runGenerationPhases(runCtx, spec),
        // THE TERMINAL GUARANTEE, reached from the one frame that knows which
        // phase died. The route's `finally` still calls this too and the
        // `terminalEmitted` latch makes the second call a no-op — but the route
        // only knows that something failed, so it files everything as `failed`.
        // Here a Stop during the agent turn is `cancelled` and a container that
        // vanished under the gates is `container_lost`, which is the difference
        // between billing a run and not billing it.
        (failure) =>
          this.ensureGenerationTerminal({
            projectId: spec.projectId,
            generationId: spec.generationId,
            userId: spec.userId,
            reason: failure.reason,
            startedAt: runCtx.startedAt,
          }),
      );
    } finally {
      this.releaseRunContext(spec.projectId);
    }
  }

  /**
   * The phases of one generation, in order: prepare, stage, turn, gates, boot,
   * finalize. Each is entered through `runPhase` at its delegator (see the
   * `run/` modules), so `runCtx.timings` is the record of what actually ran and
   * `runCtx.failure` names the first phase that did not.
   *
   * Still one long function, and honestly so: the phases share the run's forty
   * or so decisions — which engines, which layout, which template, which
   * credentials — and moving the SEQUENCE before the WORK would have produced a
   * shorter file and a longer argument list. What moved is each phase's
   * implementation; what stayed is the order they happen in.
   */
  private async runGenerationPhases(runCtx: RunContext, spec: WarmRunSpec): Promise<WarmRunResult> {
    const { projectId, userId, generationId, prompt } = spec;
    // Not read directly below: the phases reach this same object through
    // `phaseContext(projectId)`. Named here so the sequence is visible at the
    // top of the function that owns it.
    void runCtx;
    /** Wall clock for the terminal event — see `logGenerationTerminal`. */
    const runStartedAt = Date.now();

    // Clear any STALE user-cancel flag from a prior run of this project before we
    // start — otherwise a leftover `engine:cancel:{projectId}` (set by
    // cancelGeneration on Stop, polled by the in-container react_agent) would
    // instantly cancel this fresh generation.
    try {
      await this.redis.del(`engine:cancel:${projectId}`);
    } catch (err) {
      this.log.warn({ err, projectId, generationId }, 'cancel_flag_clear_failed');
    }

    // Phase 1 — claim + hydrate + neon (+ figma staging when attached). The
    // claim resolves the container's bridge IP, over which we drive the
    // ALREADY-RUNNING in-container engines + IC.
    const prep = await this.prepareForGeneration({
      projectId,
      userId,
      generationId,
      figmaFileKey: spec.figmaFileKey,
      figmaNodeId: spec.figmaNodeId,
      attachments: spec.attachments,
      // Partial mode: clone the user's repo into /app so Anton extends it.
      ...(spec.partial
        ? {
            partial: {
              repoFullName: spec.partial.repoFullName,
              branch: spec.partial.branch,
              isPublic: spec.partial.isPublic ?? false,
              ...(spec.partial.getInstallationToken
                ? { getInstallationToken: spec.partial.getInstallationToken }
                : {}),
              ...(spec.partial.sampleDesign !== undefined
                ? { sampleDesign: spec.partial.sampleDesign }
                : {}),
            },
          }
        : {}),
    });

    // Resolve the engine(s) to drive. Astra migration (D3): a project targets
    // exactly one platform — the old multi-engine IC-classify routing (SAFE/
    // SUSPICIOUS/MALICIOUS → ANTON/DAX/BOTH) is gone; `blocked`/`blockReason`
    // stay in the return shape below (always false/null now) only so existing
    // callers don't need to change shape.
    let engines: Lane[];
    let routingReason = 'static';
    if (spec.partial) {
      // Partial build: the gap scope fixes the engine — skip platform
      // resolution. A mobile gap (missing mobile app) → Dax; a web gap
      // (frontend/backend/admin) → Anton (FE+BE is a single Anton engine).
      // The existing half stays in /app (single) or is restructured into its
      // subfolder for a web+mobile DUAL build (below).
      const scope = spec.partial.confirmedSpec.partial_scope;
      engines = [engineForPartialScope(scope)];
      routingReason = `partial:${scope}->${engines[0]}`;
    } else {
      // Explicit platform (composer website/mobile selector) wins; otherwise
      // fall back to the project's persisted Astra platform (resume — set by
      // a prior generation's onSessionId callback), else default to web.
      const persisted = this.projectsRepo
        ? await this.projectsRepo.getAstraSession(projectId).catch((err: unknown) => {
            this.log.warn({ err, projectId, generationId }, 'astra_session_lookup_failed');
            return null;
          })
        : null;
      const platform: AstraPlatform = spec.platform ?? persisted?.platform ?? 'web';
      // One-shot 'both': the composer sent an explicit ENGINE SET, which no
      // single AstraPlatform can express. It wins over the platform fallback.
      if (spec.engines && spec.engines.length > 0) {
        engines = [...new Set(spec.engines)];
        routingReason = `explicit_target:${engines.join('+')}`;
      } else {
        engines = [platform === 'mobile' ? 'mobile' : 'web'];
        routingReason = spec.platform
          ? `explicit_target:${spec.platform}`
          : persisted?.platform
            ? 'resumed_platform'
            : 'static';
      }
    }
    spec.onEnginesResolved?.(engines, routingReason);

    // COST NOTE (not a gate). VESSEL_AGENT_MAX_SPEND_USD is applied PER ENGINE inside
    // runAstraOverHttp, so a concurrent two-engine run can spend up to 2x the
    // single-engine ceiling. That doubling is accepted for 'both' — this line
    // exists so a bill can always be reconciled against the engine count.
    if (engines.length > 1) {
      this.log.info(
        {
          projectId,
          generationId,
          engines,
          maxSpendUsdPerEngine: this.config.agent.maxSpendUsd,
          maxSpendUsdTotal: this.config.agent.maxSpendUsd * engines.length,
        },
        'dual_spend_note',
      );
    }

    // Decide the output-dir layout from the project's EXISTING engine + this
    // run's target engines. The final set (union) drives whether the project is
    // DUAL (web→/app/website, mobile→/app/mobile-app) or single (/app); a
    // previously-single project that gains the other engine also gets its old
    // /app root restructured into the named subfolder (below).
    // For a partial gen the project has no tracked engine yet — the "existing
    // half" is whatever was CLONED into /app (a web/backend repo ⇒ Anton, an
    // Expo/React-Native repo ⇒ Dax). Detecting it lets decideOutputLayout pick the
    // web+mobile DUAL layout (and restructure the existing half into its subfolder)
    // when the gap adds the OTHER half. Greenfield/resume keep the tracked engine.
    const existingEngine: ProjectEngine | null = spec.partial
      ? await this.detectExistingEngineFromWorkspace(prep.containerId)
      : this.projectsRepo
        ? await this.projectsRepo.getEngine(projectId).catch((err: unknown) => {
            this.log.warn({ err, projectId, generationId }, 'get_existing_engine_failed');
            return null;
          })
        : null;
    const layout = this.decideOutputLayout(existingEngine, engines);
    const both = layout.isDual;
    const outputDirFor = layout.outputDirFor;
    this.log.info(
      {
        projectId,
        generationId,
        existingEngine,
        targetEngines: engines,
        finalEngine: layout.finalEngine,
        isDual: layout.isDual,
        restructureFrom: layout.restructureFrom,
      },
      'output_layout_decided',
    );

    // INCREMENTAL: a project that was previously single (one engine at /app root)
    // and is now going dual must have its existing root moved into the named
    // subfolder BEFORE the new engine writes its own subfolder. Idempotent.
    if (layout.restructureFrom) {
      // A CLONED repo brings its own shape: the ingestion analysis already named
      // each workspace, so a monorepo's `backend` workspace is hoisted to the
      // sibling /app/backend instead of being buried inside /app/website. A
      // greenfield/resume project has no analysis and keeps the whole-dir move.
      const plan = planRestructure(layout.restructureFrom, spec.partial?.analysis.workspaces);
      const targets =
        plan.kind === 'whole'
          ? `/app/${plan.subdir}`
          : `/app/website (${plan.frontendFrom}) + /app/backend (${plan.backendFrom})`;
      spec.onChunk?.(
        engines[0] as Lane,
        `[layout] adding ${both ? 'second engine' : 'engine'} — moving existing /app into ${targets}\n`,
      );
      await this.restructureExistingEngineDir(prep.containerId, plan, {
        projectId,
        generationId,
      });
    }

    // Greenfield scaffold: stage each engine's starter template (Next.js/Expo,
    // with its own AGENTS.md build guide + frozen node_modules) into its output
    // dir when that dir is empty. This is what makes the model customize a real,
    // buildable project (package.json present → dehydrate persists → preview
    // boots) instead of improvising a bare static file. No-op for resume /
    // iterative / partial runs (their output dir already has a package.json).
    // AFTER any restructure so a newly-created dual subfolder is scaffolded too.
    // The hosted admin panel edits rows in a real database and reads/writes
    // `content/site.json`, so a GREENFIELD admin-panel build ALWAYS gets the
    // web-crud-db scaffold — the prompt heuristic is an override target here,
    // not a vote. `spec.adminPanel` is only ever set by the composer's
    // brand-new-app toggle, never by the /import wizard's admin_panel gap
    // (extend runs never scaffold at all — see isExtendModeRoot below).
    // An explicit answer OUTRANKS the prompt heuristic in both directions: the
    // user was asked the question directly, so "save my submissions" gets a
    // database even when the prompt never hinted at one, and "just a thank-you
    // message" is a decision rather than an oversight.
    const dataIntent = spec.dataIntent ?? null;
    // "…and give me a page to manage submissions" IS the admin panel — asking
    // for it in plain words has to reach the same place the composer toggle does,
    // or the user gets the database and no way to look at it.
    const adminPanel = spec.adminPanel === true || dataIntentNeedsAdminPanel(dataIntent);
    const needsDatabase = adminPanel || dataIntentNeedsDatabase(dataIntent) || promptNeedsDatabase(prompt);
    // Train #27 — unsupported-stack guard. `admin_panel` is an EXTEND gap: the
    // model is expected to wire the panel into the existing app's OWN database
    // connection (see buildExistingCodeContext), not the D1 Fastify+Drizzle+
    // Neon stack (that stack is reserved for the `web_backend`/`mobile_backend`
    // companion-backend gaps — see partialNeedsCompanionBackend). When the
    // existing app's detected database isn't Postgres (or wasn't detected at
    // all), a real hosted admin panel over the SAME data isn't something this
    // build can guarantee yet. Fail LOUD (warn log + a user-visible generation
    // note) instead of silently shipping a panel that may not actually persist
    // to the app's real data — the honest-degradation contract the figma/
    // attachment warnings below already follow. Full cross-stack wiring is
    // deferred (see knowledge/Features/Partial-Generation-And-Convert.md).
    if (spec.partial?.confirmedSpec.partial_scope === 'admin_panel') {
      const db = spec.partial.analysis.stack.database;
      if (db && db !== 'postgresql') {
        this.log.warn(
          { projectId, generationId, database: db },
          'admin_panel_unsupported_database_stack',
        );
        spec.onChunk?.(
          engines[0] as Lane,
          `[admin-panel] warning: this app's existing database is ${db}, not Postgres — the ` +
            `panel will be built to read/write your EXISTING ${db} connection in place; a ` +
            `hosted Postgres-backed admin panel isn't available for this stack yet, so please ` +
            `review the generated admin routes before relying on them.\n`,
        );
      } else if (!db) {
        this.log.warn({ projectId, generationId }, 'admin_panel_no_database_detected');
        spec.onChunk?.(
          engines[0] as Lane,
          `[admin-panel] warning: no existing database was detected in this repo — the admin ` +
            `panel needs one to persist data; review the generated code before relying on it.\n`,
        );
      }
    }
    // Composer motion level (standard/animated/3D). WEB-ONLY: a mobile (dax)
    // engine is forced back to 'standard' so the Expo scaffold and its prompt
    // stay byte-identical. Computed once here and reused by BOTH the template
    // staging below and the build prompt in Phase 2.
    // The composer's "3D" build type is not the only way a user says "3D" — a
    // great many of them pick "Website" and then describe a rotating product in
    // the prompt. Both tiers stage the SAME template with the same three.js, so
    // the only thing the build type was gating is how much the model is told:
    // the scene catalog, the 3D rules, and the pointer to the react-three-fiber
    // skill. Withholding all three from someone who asked for 3D in words is
    // what produces improvised, meaningless geometry.
    const motionRequest = effectiveMotionLevel(spec.motionLevel ?? 'standard', prompt);
    const requestedMotionLevel: MotionLevel = motionRequest.motionLevel;
    if (motionRequest.promoted) {
      this.log.info(
        { projectId, generationId, match: motionRequest.match },
        'three_d_intent_promoted_from_prompt',
      );
    }
    // The level the prompt is allowed to assert is the one STAGING CONFIRMED is on
    // disk — not the one the request asked for. Staging is a no-op when the output
    // dir already has a package.json (iterative run on an existing project), so a
    // `style` flag sent with a project_id must not make us hand the model the
    // web-experience preamble for a library that was never staged.
    const stagedMotionLevel = new Map<Lane, MotionLevel>();
    /** Did THIS run create the engine's workspace? (⇒ genuinely greenfield.) */
    const stagedFreshWorkspace = new Map<Lane, boolean>();
    /**
     * Which starter template each engine's workspace came from.
     *
     * Recorded so the page-wiring check can diff the delivered `app/page.tsx`
     * against the pristine one it was copied from. Left ABSENT for an extend
     * root, which is not staged from a template at all — and is therefore exactly
     * the case the check must never run on.
     */
    const stagedTemplate = new Map<Lane, string>();
    for (const engine of engines) {
      const dir = outputDirFor(engine);
      // See isExtendModeRoot's doc comment for the full Train #27 root-cause story.
      const isExtendRoot = isExtendModeRoot(Boolean(spec.partial), dir);
      if (isExtendRoot) {
        this.log.info(
          { projectId, generationId, engine, outputDir: dir },
          'starter_template_skipped_extend_root',
        );
        stagedMotionLevel.set(engine, 'standard');
        stagedFreshWorkspace.set(engine, false);
        continue;
      }
      const staged = await this.stageStarterTemplate(
        prep.containerId,
        engine,
        dir,
        {
          projectId,
          generationId,
          onChunk: (t) => spec.onChunk?.(engine, t),
        },
        needsDatabase,
        engine === 'mobile' ? 'standard' : requestedMotionLevel,
        // Web only: the content layer is a Next server-component contract and has
        // no meaning in the Expo workspace.
        adminPanel && engine !== 'mobile',
      );
      stagedMotionLevel.set(engine, staged.effective);
      stagedFreshWorkspace.set(engine, staged.stagedSource);
      stagedTemplate.set(engine, staged.template);
      // Durable statement of what this product IS, written beside the code.
      // It rides the volume, so every later refinement can read the brief
      // instead of inferring the product from the components — which is how a
      // follow-up turn ends up redesigning something it misread.
      if (spec.expandedBrief) {
        await this.persistProjectBrief(prep.containerId, dir, spec.expandedBrief);
      }
    }
    const motionLevelFor = (engine: Lane): MotionLevel =>
      engine === 'mobile' ? 'standard' : (stagedMotionLevel.get(engine) ?? 'standard');

    // CONVERT (FIX-H2): drop the source app's own data files into /app/.source so
    // the agent can transform REAL rows. Beside the starter template on purpose —
    // both are workspace preparation that must land before the engine starts —
    // and after it, so a template can never overwrite the staged reference copy.
    await this.stageConversionSourceData(prep.containerId, spec.conversionSourceFiles ?? [], {
      projectId,
      generationId,
      onChunk: (t) => spec.onChunk?.(engines[0] as Lane, t),
    });

    // Mobile apps can't run a server themselves (React Native has no backend
    // runtime), so a data-driven mobile app gets a COMPANION Node backend staged
    // into <appDir>/server (Fastify + Drizzle + Neon). Trigger it whenever a Dax
    // (mobile) engine is in play AND the product needs persistence/accounts — the
    // same signal that picks web-db for a web app. Greenfield-only (stage is a
    // no-op once server/package.json exists), and a false positive only stages a
    // backend the model can ignore, so over-triggering is cheap.
    // An explicit override (the convert flow passes `false`) wins; otherwise
    // auto-detect from the prompt. Gated on a mobile (dax) engine so a GREENFIELD
    // web gen never stages a backend (a data-driven web app gets the web-db
    // scaffold's in-process Drizzle layer), and a convert-to-mobile never gets one.
    //
    // PARTIAL (extend) runs are the exception, and used to be excluded outright by
    // a `!spec.partial` clause here — which meant no partial generation could ever
    // produce the companion backend. Under D1 the `server/` workspace is the one
    // and only generated backend stack for BOTH backend pairings, so the gap scope
    // decides (partialNeedsCompanionBackend) and the ANTON lane stages it too.
    //
    // DUAL IMPLIES SHARED DATA. A `target: 'both'` run is one product with two
    // clients; if the halves cannot read each other's data they are two unrelated
    // apps, which is what gen c9e7ee62 shipped ("Shared data between web and app"
    // scored ZERO on promptNeedsDatabase's keyword regex, so no backend was staged
    // and the lanes invented different content). A keyword match cannot be the
    // thing that decides this: sharing is the definition of the build type, not a
    // feature someone has to remember to ask for in the right words. So a dual
    // stages the backend unless the caller EXPLICITLY opts out (`mobileBackend:
    // false`, which the convert flow passes). Single-lane behaviour is unchanged —
    // a mobile-only run still needs the keyword/answer signal.
    const companionBackend = resolveCompanionBackend({
      partialSpec: spec.partial?.confirmedSpec ?? null,
      engines,
      isDual: layout.isDual,
      override: spec.mobileBackend,
      needsDatabase,
    });
    // Repo-relative path of the committed API client injected for an extend run
    // (D4). Named in the prompt so the agent imports the real file.
    let apiClientPath: string | null = null;
    if (companionBackend) {
      // A partial run is single-engine, so outputDirFor(engines[0]) is '/app' — the
      // template lands in `server/` BESIDE the cloned repo, in place.
      //
      // A DUAL stages it into the WEBSITE workspace, not the app's. That is not a
      // preference: the container has exactly ONE :5000, and the preview boot path
      // deliberately runs the backend for the web lane only and skips the mobile
      // lane so it cannot pkill the website's server and steal the port (see the
      // MOBILE LANE EXCEPTION in bootPreview…). Staging into /app/mobile-app/server
      // would therefore have produced a backend that boot NEVER LOOKS FOR — staged,
      // written by the model, and dead. The mobile half reaches the one backend
      // through the shared `api-<projectId>` lane instead.
      const backendEngine: Lane = companionBackendEngine({
        partial: Boolean(spec.partial),
        engines,
        isDual: layout.isDual,
      });
      const backendAppDir = outputDirFor(backendEngine);
      await this.stageMobileBackendTemplate(prep.containerId, backendAppDir, {
        projectId,
        generationId,
        onChunk: (t) => spec.onChunk?.(backendEngine, t),
      });
      // D4 — for an extend run the cloned repo has none of our client helpers, so
      // inject a COMMITTED one carrying the live base URL and tell the agent to
      // wire the existing screens through it. Greenfield skips this: the Expo
      // template already ships lib/api.ts.
      if (spec.partial) {
        apiClientPath = await this.stagePartialApiClient(
          prep.containerId,
          backendAppDir,
          projectId,
          prep.backendPort,
        );
      }
    }

    // Figma ingestion/staging failure degrades to a warning — the generation
    // CONTINUES without the design (pinned failure semantics).
    if (prep.figmaWarning) {
      spec.onChunk?.(engines[0] as Lane, `[figma] warning: ${prep.figmaWarning}\n`);
    }
    // Attachment staging failure degrades to a warning — same pinned
    // semantics as figma: the generation CONTINUES without the images.
    if (prep.attachmentWarning) {
      spec.onChunk?.(engines[0] as Lane, `[attachments] warning: ${prep.attachmentWarning}\n`);
    }

    // Verbatim asset staging (Feature A) — ADDITIONALLY stage each attached
    // image's ORIGINAL bytes into a servable location now that the output
    // layout is known (stageStarterTemplate above already created public/
    // assets in each engine's dir). One call PER TARGETED ENGINE so a dual
    // build's web half only hears about its own public/ paths and the mobile
    // half only its own assets/ paths. Best-effort — same degraded semantics
    // as the two blocks above: a failure here only costs the "use this exact
    // file" pointer, the transcribed reference design is still available.
    const verbatimAssetPaths = new Map<Lane, string[]>();
    if (this.attachmentService && spec.attachments && spec.attachments.length > 0) {
      for (const engine of engines) {
        const dir = attachmentAssetTargetDir(engine, outputDirFor);
        try {
          const paths = await this.attachmentService.stageAttachmentsIntoAssets(
            prep.containerId,
            spec.attachments,
            [dir],
          );
          verbatimAssetPaths.set(engine, paths);
        } catch (err) {
          this.log.warn(
            { err, projectId, generationId, engine, dir },
            'attachment_verbatim_stage_failed_continuing',
          );
        }
      }
    }

    // Readiness guard: block until Astra (opencode) answers on the bridge IP.
    // Warm containers boot it via entrypoint.sh so this is usually a
    // no-op; it surfaces a clear error if it's down.
    if (prep.bridgeIp) {
      await this.waitForEngineServices(prep.bridgeIp, prep.enginePorts);
    }

    // Phase 2 — DRIVE the chosen engine(s) over HTTP (hot path), streaming each
    // engine's SSE back via onChunk. BOTH runs both in parallel.
    // allSettled (not Promise.all) so an infra error in one engine of a BOTH run
    // doesn't reject the batch and skip Phase 3 — which would discard the sibling
    // engine's completed output. A non-zero engine exit is a value (not a throw);
    // only infra errors land as rejections. The hot path is the in-container
    // HTTP API; runOneEngineHttp falls back to the docker-exec recovery path
    // ONLY when the engine endpoint is unreachable.
    const bridgeIp = prep.bridgeIp;

    // SIGN-IN CREDENTIALS — provisioned BEFORE the build turn, not after.
    //
    // Order is the whole point. Next inlines `.env.local` at process start, and
    // more importantly the model has to be told these already exist before it
    // starts writing an auth page — otherwise it invents its own values (very
    // often the auth skill's literal `owner@example.com` /
    // `change-me-to-a-strong-passphrase` example) and the user is handed a
    // finished app with a login screen and no way through it.
    //
    // Written unconditionally for web builds rather than only when the brief
    // mentions auth: deciding mid-build that a page needs protecting is common,
    // three unused env lines cost nothing, and the alternative is a race between
    // that decision and this write. Best-effort — a failure here must not stop a
    // build, it just returns us to today's behaviour.
    let appCredentials: AppCredentials | null = null;
    let appCredentialsBlock = '';
    if (engines.includes('web')) {
      appCredentials = buildAppCredentials(spec.userEmail ?? null);
      // ROOT, deliberately — `/app` is mode 1777 (STICKY) and this rename has to
      // be able to replace a `.env.local` whoever created it. See
      // env-file-write.ts.
      //
      // `written` is decided by the marker the command echoes, NOT by the absence
      // of a throw: `makeExec` returns stdout+stderr and never inspects the exit
      // code, so the `.catch` below can only fire for a docker-level failure and
      // this used to report success for a write that had not happened.
      const credsOut = await this.makeExec(prep.containerId)(
        buildCredentialsEnvScript(outputDirFor('web'), appCredentials),
      ).catch((err: unknown) => {
        this.log.warn({ err, projectId, generationId }, 'app_credentials_write_failed');
        return '';
      });
      const written = envWriteVerified(credsOut);
      if (!written) {
        this.log.error(
          { projectId, generationId, out: credsOut.slice(-400) },
          'app_credentials_write_unverified',
        );
      }
      if (written) {
        appCredentialsBlock = renderCredentialsPromptBlock(appCredentials);
        this.log.info(
          { projectId, generationId, email: appCredentials.email },
          'app_credentials_provisioned',
        );
      } else {
        appCredentials = null;
      }
    }

    // Partial mode: the structured existing-codebase context Anton receives so it
    // builds only the missing half and integrates with the cloned code in /app.
    const existingCodeContext = spec.partial
      ? buildExistingCodeContext(spec.partial.analysis, spec.partial.confirmedSpec)
      : undefined;
    // P1 — publish the WEB preview the INSTANT the engine's own self-verify dev
    // server answers, IN PARALLEL with the engine run, so the public subdomain
    // goes live without waiting for Phase 2 + the Phase-3 verify/heal loop. Web
    // runs only (a Dax-only mobile run has no dev server on previewPort — its
    // Metro preview is registered separately). The probe is aborted the moment
    // Phase 2 returns, after which finalizeGeneration is authoritative (it either
    // confirms the running preview or marks the run failed). Best-effort.
    const earlyPreviewAbort = new AbortController();
    const hasWebForEarlyPreview =
      layout.finalEngine === 'web' || layout.finalEngine === 'both';
    if (hasWebForEarlyPreview) {
      this.earlyRegisterPreviewWhenHealthy({
        containerId: prep.containerId,
        projectId,
        previewPort: prep.previewPort,
        signal: earlyPreviewAbort.signal,
        // Web preview is served by the anton engine's dev server; relay the
        // early `preview_ready` through the same SSE forwarder the engines use.
        onEvent: (name, data) => spec.onEvent?.('web', name, data),
      });
    }
    // Image-to-app vision pre-pass — the codegen model is text-only, so transcribe
    // any attached design image(s) into a UI spec spliced into the build prompt.
    // Now runs for web AND mobile (the transcription is platform-agnostic and the
    // raw bytes are staged for both); best-effort — a null result degrades cleanly.
    let imageSpec: string | null = null;
    if (this.attachmentService && spec.attachments && spec.attachments.length > 0) {
      spec.onChunk?.(engines[0] as Lane, '[attachments] analyzing reference image(s)…\n');
      imageSpec = await this.attachmentService.describeForGeneration(spec.attachments, {
        apiKey: this.config.openrouter.apiKey,
        model: this.config.openrouter.visionModel,
        timeoutMs: this.config.openrouter.visionTimeoutMs,
        appUrl: this.config.github.frontendUrl,
        ...(((): { onUsage?: (u: RecordedUsage) => void } => {
          const sink = this.sideCallSink(
            { generationId: spec.generationId, projectId: spec.projectId, userId: spec.userId },
            'vision',
          );
          return sink ? { onUsage: sink } : {};
        })()),
      });
      if (imageSpec) {
        spec.onChunk?.(
          engines[0] as Lane,
          `[attachments] design transcribed (${imageSpec.length} chars) — building to match\n`,
        );
      }
    }

    // Real-image sourcing (Unsplash): when the prompt calls for real photos, fetch a
    // few and inject their URLs so the model uses real images instead of placeholders.
    // Best-effort + platform-agnostic queries; skipped for functional apps / no key.
    let imageAssets: ImageAsset[] = [];
    if (this.config.unsplash.enabled) {
      imageAssets = await resolveImageAssets(prompt, {
        ...(((): { onUsage?: (u: RecordedUsage) => void } => {
          const sink = this.sideCallSink(
            { generationId: spec.generationId, projectId: spec.projectId, userId: spec.userId },
            'image_plan',
          );
          return sink ? { onUsage: sink } : {};
        })()),
        enabled: this.config.unsplash.enabled,
        accessKey: this.config.unsplash.accessKey,
        timeoutMs: this.config.unsplash.timeoutMs,
        maxImages: this.config.unsplash.maxImages,
        openrouterApiKey: this.config.openrouter.apiKey,
        classifierModel: this.config.openrouter.classifierModel,
        llmTimeoutMs: this.config.openrouter.timeoutMs,
        appUrl: this.config.github.frontendUrl,
        log: this.log,
      });
      if (imageAssets.length > 0) {
        spec.onChunk?.(engines[0] as Lane, `[images] sourced ${imageAssets.length} real photo(s)\n`);
      }
    }

    // ── AI scroll-video hero ──────────────────────────────────────────────────
    // Runs ONCE per generation, OUTSIDE the engines.map below, and is owned by
    // the WEB (anton) half: a 'both' run drives web+mobile concurrently, and
    // running this inside the map would ask the user the same photo question
    // twice and fire two fal clips for one build. The mobile half is not even a
    // candidate — React Native cannot render the DOM canvas component.
    //
    // Everything here is best-effort and self-contained: prepareScrollVideoHero
    // never throws, returns an empty block when the feature does not engage, and
    // hands back a fire-and-forget promise that finalize waits on only briefly.
    // Did the user ASK for a film? Resolved once, here, from the explicit
    // signals only — the composer's switch or the words of the brief. (The
    // clarifying-question path feeds in through the prompt, which is what
    // `briefRequestsVideo` reads, so it needs no separate clause.)
    const filmRequested = userRequestedFilm({
      requestedByComposer: spec.scrollFilmRequested,
      requestedInBrief: briefRequestsVideo(prompt),
    });
    const mediaEligible =
      engines.includes('web') &&
      // Already cancelled before we even got here ⇒ do not open a paid path.
      spec.abortSignal?.aborted !== true &&
      scrollVideoEligible({
        platform: 'web',
        motionLevel: motionLevelFor('web'),
        isPartial: Boolean(spec.partial),
        adminPanel,
        userRequestedFilm: filmRequested,
        // "Greenfield" is not "no project row" — it is "this run staged the
        // template". A regenerate on an existing project keeps its code and must
        // not silently buy another clip.
        isResume: stagedFreshWorkspace.get('web') !== true,
        mediaEnabled: this.config.media.enabled,
      });
    // AN EXPLICIT ASK MUST NEVER FAIL SILENTLY.
    //
    // Measured on the VPS: the user switched "Scroll film" on, waited half an
    // hour, got a page with stock images and no film, and had no way to find out
    // why — because every clause below fails CLOSED and says nothing. The most
    // likely cause is also the most invisible one: `config.media.enabled` is
    // false whenever FAL_API_KEY is empty, so an unconfigured deployment silently
    // drops a feature the user just turned on.
    //
    // Silence is the right default when nobody asked for a film. It is the wrong
    // default once they have: this is a paid feature they deliberately enabled,
    // so name the blocking clause on the stream and in the log. No spend, no
    // behaviour change — only an explanation where there was none.
    if (filmRequested && !mediaEligible) {
      const blockers: string[] = [];
      if (!this.config.media.enabled) blockers.push('media_disabled');
      if (!engines.includes('web')) blockers.push('not_a_web_run');
      const requestedMotion = motionLevelFor('web');
      if (requestedMotion !== 'animated' && requestedMotion !== '3d') {
        blockers.push('motion_level_standard');
      }
      if (spec.partial) blockers.push('partial_build');
      if (adminPanel) blockers.push('admin_panel');
      if (stagedFreshWorkspace.get('web') !== true) blockers.push('not_greenfield');
      if (spec.abortSignal?.aborted === true) blockers.push('cancelled');

      this.log.warn(
        { projectId, generationId, blockers, motionLevel: requestedMotion },
        'scroll_video_requested_but_ineligible',
      );
      // `media_disabled` is the only one an operator can fix, and the only one
      // the user cannot possibly infer, so it gets said plainly.
      // LOUD, and repeated at both ends of the run. The first version of this
      // message was a single `[media]` line among hundreds of build chunks and
      // the user could not tell afterwards whether it had appeared at all —
      // which left the one question that matters ("is the fal key set?")
      // unanswerable without another 45-minute run. A banner is not noise here:
      // it is the difference between a diagnosable failure and a mystery.
      const banner =
        blockers.includes('media_disabled')
          ? '\n' +
            '════════════════════════════════════════════════════════════\n' +
            '  NO SCROLL FILM — video generation is not configured\n' +
            '  You switched the scroll film ON, but this server has no\n' +
            '  fal.ai API key (FAL_API_KEY), so no film can be produced.\n' +
            '  The site is being built without it. You have NOT been charged.\n' +
            '  Fix: set FAL_API_KEY in the server environment.\n' +
            '════════════════════════════════════════════════════════════\n'
          : '\n' +
            '════════════════════════════════════════════════════════════\n' +
            '  NO SCROLL FILM — not applicable to this build\n' +
            `  Reason: ${blockers.join(', ')}\n` +
            '  The site is being built without it. You have NOT been charged.\n' +
            '════════════════════════════════════════════════════════════\n';
      spec.onChunk?.('web', banner);
    }

    let mediaAssetsBlock = '';
    let mediaJob: Promise<void> | null = null;
    // What this run actually bought from fal. Incremented at the two points
    // where money is spent (a hero image is generated, a clip is produced), and
    // read once when the run total is assembled — so the cost we report is the
    // whole bill rather than just its OpenRouter half.
    const mediaSpend: MediaSpendCounts = { videoClips: 0, generatedImages: 0 };
    if (mediaEligible) {
      const media = await this.prepareScrollVideoHero({
        projectId,
        generationId,
        containerId: prep.containerId,
        prompt,
        webOutputDir: outputDirFor('web'),
        ...(spec.attachments ? { attachments: spec.attachments } : {}),
        ...(spec.questionEmitter ? { questionEmitter: spec.questionEmitter } : {}),
        ...(spec.abortSignal ? { abortSignal: spec.abortSignal } : {}),
        // The switch authorised this film, not the words of the brief — so the
        // classifier must describe the shot, not re-decide whether to have one.
        filmRequestedOutsideBrief: spec.scrollFilmRequested === true,
        // Counts what fal was actually paid for, so the reported cost is the
        // whole bill. Mutated by the media path at its real spend points.
        mediaSpend,
        // Metering hook — travels no further than the one place a clip is
        // actually produced. This `if (mediaEligible)` block is the SINGLE call
        // site (see the comment above), which is what makes "one clip, one
        // charge" structural rather than defensive.
        ...(spec.onMediaClipGenerated
          ? { onMediaClipGenerated: spec.onMediaClipGenerated }
          : {}),
        onChunk: (t) => spec.onChunk?.('web', t),
      });
      mediaAssetsBlock = media.promptBlock;
      mediaJob = media.job;
    }

    const settled = await Promise.allSettled(
      engines.map((engine) => {
        const platform: AstraPlatform = engine === 'mobile' ? 'mobile' : 'web';
        // Same effective motion level the template staging used (web-only).
        const motionLevel = motionLevelFor(engine);
        const isMotionBuild = motionLevel === 'animated' || motionLevel === '3d';
        // AstraRunSpec has no structured figma/attachment/extend-mode fields
        // (opencode is a general filesystem-aware coding agent, unlike Anton's
        // dedicated HTTP body fields) — fold them into the plain-text prompt
        // instead, pointing Astra at what's already staged in the workspace.
        const promptForEngine = buildAstraPrompt(prompt, {
          figmaDesign: engine === 'web' ? (prep.figmaPromptBlock ?? undefined) : undefined,
          figmaContextPath:
            prep.figmaStaged && spec.figmaFileKey && spec.figmaNodeId
              ? FIGMA_CONTEXT_CONTAINER_PATH
              : undefined,
          // Staged reference-image paths + the vision-transcribed design spec — now
          // for whichever engine runs (web or mobile), not anton-only.
          attachmentPaths: prep.attachmentPaths,
          imageSpec: imageSpec ?? undefined,
          // Verbatim-staged copy for THIS engine's own output dir (Feature A).
          verbatimAssetPaths: verbatimAssetPaths.get(engine),
          // Real Unsplash photos rendered for this engine's platform.
          imageAssetsBlock: renderImageAssetsPrompt(imageAssets, platform),
          // Deterministic 3D scene choice — '3d' web builds only (matchScene is
          // pure, so this costs nothing and cannot fail). Without it every brief
          // gets whichever abstract blob the model happens to like.
          // Also carried on its own, because THREE_D_RULE has to see the switch:
          // the scene-match block is only the ANSWER to that rule, and
          // suppressing the answer while still injecting "build a standing
          // scene" is what put an unwanted 3D element on two film-only pages.
          interactive3d: spec.interactive3d,
          ...(sceneBlockEligible({
            platform,
            motionLevel,
            isPartial: Boolean(spec.partial),
            adminPanel,
            interactive3d: spec.interactive3d,
          })
            ? { sceneMatchBlock: renderSceneMatchPrompt(matchScene(prompt)) }
            : {}),
          // Sign-in credentials the platform provisioned before this turn.
          // Web only: a mobile app signs in against the companion backend, which
          // has its own AUTH_SECRET and no `.env.local`.
          ...(engine === 'web' && appCredentialsBlock ? { credentialsBlock: appCredentialsBlock } : {}),
          // Scroll-video hero — web half only, and only when the feature actually
          // engaged (see the mediaEligible block above).
          ...(engine === 'web' && mediaAssetsBlock ? { mediaAssetsBlock } : {}),
          existingCodeContext: spec.partial ? existingCodeContext : undefined,
          partialScope: spec.partial ? spec.partial.confirmedSpec.partial_scope : undefined,
          moduleSpec: spec.partial ? (spec.partial.confirmedSpec.module_spec ?? undefined) : undefined,
          // Prepend the Next.js/Expo scaffold directives for a normal greenfield/
          // resume build (the workspace IS a staged template). Skip for partial
          // mode, which clones an arbitrary user repo that may be neither.
          // Partial mode gets NO scaffold/motion preamble (the workspace is an
          // arbitrary cloned repo, not a staged template) — but the companion-backend
          // directives must still reach the agent. Skipping the whole block here is
          // why a staged `server/` was previously invisible to an extend build.
          ...(spec.partial
            ? companionBackend
              ? {
                  // The cloned repo decides which extend variant: a mobile source
                  // repo routes to dax, a web/backend source repo to anton.
                  companionBackend: (engine === 'mobile'
                    ? 'extend-mobile'
                    : 'extend-web') satisfies CompanionBackendMode,
                  apiClientPath,
                }
              : {}
            : {
                // Motion takes precedence over the DB template — a motion build
                // is a landing/marketing site, and the staged template must
                // match the preamble the model is told to edit.
                // …except for an ADMIN-PANEL build, which outranks both: the
                // hosted panel edits real rows, so it must be the DB scaffold.
                //
                // MOTION AND DATA COMPOSE, they do not compete. The old ordering
                // read as "a motion build cannot have a database", which is why
                // I-1's fourth link looked like a suppression. It never suppressed
                // STAGING (companionBackend above is computed without reference to
                // motion) — it only picks the web TEMPLATE, and a companion backend
                // makes that choice moot: the data lives in `server/`, so the web
                // half needs no in-process Drizzle layer at all. `web-experience` +
                // `server/` is a perfectly good animated, data-backed site.
                //
                // companionBackend therefore outranks `needsDatabase` here and NOT
                // motion: with one shared server the `web-crud-db` scaffold would be
                // a SECOND data layer in the same app, which the dual contract (and
                // the D1 one-backend rule) explicitly forbids.
                scaffold:
                  platform === 'mobile'
                    ? 'mobile'
                    : webScaffoldFor({ adminPanel, isMotionBuild, companionBackend, needsDatabase }),
                motionLevel,
                // Web-only: the panel edits the WEB app's content manifest.
                ...(adminPanel && platform === 'web' ? { adminPanel: true } : {}),
                // What the user said should happen to form submissions. Web-only:
                // the question is about a website's forms, and a mobile app's
                // persistence goes through the companion-backend directives.
                // Suppressed when a companion backend is in play: its directive
                // says "insert through a server action / Drizzle schema", which is
                // the in-process web-db stack — the wrong backend, and a direct
                // contradiction of the one-backend rule the dual contract states.
                ...(dataIntent && platform === 'web' && !companionBackend ? { dataIntent } : {}),
                // BOTH HALVES MUST KNOW ABOUT `server/`. Telling only the dax lane
                // is I-1's third link: on the dual that shipped, the anton lane was
                // never told a shared server existed, so it hand-rolled its own
                // file-write persistence (which errored) while the mobile half read
                // static arrays. The web half owns the server, the mobile half
                // consumes it, and the contract text inside both modes is identical.
                ...(companionBackend
                  ? {
                      companionBackend: (layout.isDual
                        ? engine === 'mobile'
                          ? 'dual-mobile'
                          : 'dual-web'
                        : 'greenfield-mobile') satisfies CompanionBackendMode,
                    }
                  : {}),
                // One brief, both lanes, same words (dual only).
                ...(layout.isDual && spec.expandedBrief
                  ? { sharedProductFacts: spec.expandedBrief }
                  : {}),
              }),
        });
        return this.runOneEngineAstra({
          bridgeIp,
          port: prep.enginePorts.agent,
          containerId: prep.containerId,
          engine,
          platform,
          // Raises the watchdog budgets for a motion build (heavy silent build).
          motionLevel,
          projectId,
          generationId,
          userId,
          // This method IS the fresh-generation path — refinements go through
          // runRefinementAstra. Stated rather than inferred so the repair turns
          // that follow inherit `false` instead of re-deriving `true` from the
          // session id this very turn is about to persist.
          isRefinement: false,
          prompt: promptForEngine,
          outputDir: outputDirFor(engine),
          // PLAN FIRST — this is the one call site that should. It is the fresh
          // build, where the structure is still open and deciding it up front is
          // what stops the model settling the shape of the page while it is also
          // writing the page. The audit and repair turns below deliberately do
          // NOT plan: they already have a concrete error to work from, and a
          // planning turn there would re-decide a structure that is not what is
          // broken.
          planFirst: true,
          // Concurrent engines share ONE project row: only the web (anton) half
          // owns the scalar session/platform columns. A single-engine run is
          // always its own primary, so nothing changes off the 'both' path.
          primarySession: engines.length === 1 || engine === 'web',
          onChunk: (t) => spec.onChunk?.(engine, t),
          onEvent: (name, data) => spec.onEvent?.(engine, name, data),
          abortSignal: spec.abortSignal,
        });
      }),
    );
    // Phase 2 is done — stop the P1 early-preview probe. From here finalize (or
    // the cancelled/timedOut early returns below) owns the container state, so
    // the probe must not race a later authoritative 'failed' write back to
    // 'running'. abort() is idempotent + harmless if the probe already finished.
    earlyPreviewAbort.abort();
    const perEngine: AstraEngineRun[] = engines.map((engine, i) => {
      const s = settled[i];
      return s && s.status === 'fulfilled'
        ? s.value
        : {
            engine,
            exitCode: -1,
            outputDir: outputDirFor(engine),
            killed: false,
            timedOut: false,
            // An engine that threw never reached the output cap. It failed for a
            // different reason, and reporting a truncation would send the repair
            // loop after work the model never got as far as announcing.
            truncated: false,
            // A throw is not a budget breach. Claiming one would make the repair
            // loops stand down for the wrong reason — and this engine's failure
            // must not silently cancel its sibling's verification.
            spendCapped: false,
            spendWinddown: false,
            sessionId: null,
            contextTokens: 0,
            // A REJECTED engine promise means the turn threw before it could
            // report anything, so there is no metered spend to attribute. Zero
            // here is "unknown, and not ours to invent" — the LLM ledger
            // (llm_call_events) still holds whatever calls did complete.
            llmUsd: 0,
            tokens: { ...EMPTY_RUN_TOKENS, cache: { ...EMPTY_RUN_TOKENS.cache } },
          };
    });

    // Client disconnect → an engine was force-killed. Skip Phase 3 (don't
    // dehydrate a half-written /app over the project volume) and report
    // cancelled. `killed` is authoritative: it is
    // only set when the abort actually terminated a still-running engine.
    const cancelled = perEngine.some((e) => e.killed);
    // The INTERNAL total-duration timeout killed an engine (not the client).
    // Distinct from `cancelled` — see EngineHttpResult.timedOut.
    const timedOut = perEngine.some((e) => e.timedOut);
    if (cancelled) {
      // The user pressed Stop. Unlike a wedged/timed-out engine (below), a
      // user-cancel usually leaves a COHERENT partial /app the user wants to
      // inspect — so persist it to the project volume BEFORE returning, so the
      // code panel shows the real generated files after the container recycles
      // (the panel resumes from the volume; without this the partial work never
      // reached the volume and the file reads come back EMPTY — the reported
      // "files created but empty" on a stopped run). Best-effort: the
      // staging+sentinel swap in dehydrateWorkspace preserves the existing
      // volume if this fails. Trade-off (documented): cancelling a
      // RE-generation replaces a prior good volume with this partial build —
      // acceptable, since the user explicitly stopped THIS build to look at it.
      await this.makeExec(prep.containerId)('rm -rf /app/.figma').catch(() => {});
      // NO DEHYDRATE (ADR-0002). The partial build is already on the workspace
      // volume — /app IS the volume — so the code panel reads it straight after
      // the container recycles. The old copy existed because /app was a container
      // layer that died with the container. The try/catch that used to wrap this
      // went with the copy: `dehydrate_on_cancel_failed` had been unreachable
      // since T046 and there is nothing left here that can fail.
      this.log.info({ projectId, generationId }, 'cancel_partial_work_already_on_volume');
      // Flush before the early return. A cancelled or wedged run still SPENT
      // whatever it spent before it stopped, and without this those rows sit in
      // a recorder nobody drains — the money is invisible and the map keeps the
      // entry for the life of the process. A run that did not finish is exactly
      // the one whose cost someone will come looking for.
      await this.flushPipelineSideCalls(generationId, projectId);
      // Ledger-derived, not a perEngine sum: `perEngine` is only the engine
      // runs THIS scope holds, so a stopped run under-reported its own spend
      // (58% on web run-4). Read after the flush above so the rows are final.
      const cancelTotal = await this.terminalTotals(generationId, userId);
      this.logGenerationTerminal({
        projectId,
        generationId,
        userId,
        reason: 'cancelled',
        startedAt: runStartedAt,
        perEngine,
        ...(cancelTotal ? { total: cancelTotal } : {}),
      });
      return {
        ok: false,
        blocked: false,
        blockReason: null,
        engines,
        containerId: prep.containerId,
        previewPort: prep.previewPort,
        previewUrl: null,
        mobilePreviewUrl: null,
        zipKey: null,
        perEngine,
        cancelled: true,
        timedOut: false,
        // No credentials on a run that did not finish: a cancelled or wedged
        // generation must not congratulate the user with a login for an app
        // that may never have been built.
        appCredentials: null,
        // Neither check ran — irrelevant anyway, the route never composes a
        // summary message for a cancelled run.
        adminDbProvisioned: null,
        cleanBuildVerified: null,
      };
    }
    if (timedOut) {
      // A wedged engine was killed on the internal clock. Mirror the
      // `cancelled` early-return shape (skip Phase 3 — don't dehydrate a
      // half-written /app), but report timedOut so the route bills nothing
      // and marks the project 'failed' rather than 'ready' (user cancel).
      // Flush before the early return. A cancelled or wedged run still SPENT
      // whatever it spent before it stopped, and without this those rows sit in
      // a recorder nobody drains — the money is invisible and the map keeps the
      // entry for the life of the process. A run that did not finish is exactly
      // the one whose cost someone will come looking for.
      await this.flushPipelineSideCalls(generationId, projectId);
      // Ledger-derived — see the cancelled branch above.
      const timeoutTotal = await this.terminalTotals(generationId, userId);
      this.logGenerationTerminal({
        projectId,
        generationId,
        userId,
        reason: 'timed_out',
        startedAt: runStartedAt,
        perEngine,
        ...(timeoutTotal ? { total: timeoutTotal } : {}),
      });
      return {
        ok: false,
        blocked: false,
        blockReason: null,
        engines,
        containerId: prep.containerId,
        previewPort: prep.previewPort,
        previewUrl: null,
        mobilePreviewUrl: null,
        zipKey: null,
        perEngine,
        cancelled: false,
        timedOut: true,
        // No credentials on a run that did not finish: a cancelled or wedged
        // generation must not congratulate the user with a login for an app
        // that may never have been built.
        appCredentials: null,
        // Neither check ran — irrelevant anyway, the route never composes a
        // summary message for a timed-out run.
        adminDbProvisioned: null,
        cleanBuildVerified: null,
      };
    }

    const ok = perEngine.every((e) => e.exitCode === 0);

    /**
     * The sandbox this generation was running in stopped existing before it
     * finished. Set by the clean-build gate, which is the first thing that
     * touches the container after the engine turns and therefore the first thing
     * that can notice.
     *
     * It has to be tracked separately from `ok` because `ok` is a statement about
     * the ENGINE (did the turns exit 0?) and stays true when the container is
     * pulled out from under a finished build. That gap is what let generation
     * 70db5940 report `reason: completed` with no preview and $0.65 spent: the
     * build turn had exited 0 long before the container was recycled, so every
     * downstream check that asked `ok` got "yes".
     */
    let containerLost = false;
    /**
     * `clean_build_gate`'s own verdict for this run — see the doc comment on the
     * function's return type. null until (and unless) the gate block below
     * actually runs and resolves.
     */
    let cleanBuildVerified: boolean | null = null;

    // Persist the project's engine to reflect the FINAL set ('both' when dual,
    // else the single engine) so follow-up refine runs route correctly and a
    // later run can detect the existing layout. Only on success — a failed run
    // left the workspace half-built, so the prior engine value still describes
    // what's actually persisted. Best-effort; never fails the generation.
    if (ok && this.projectsRepo && layout.finalEngine !== existingEngine) {
      await this.projectsRepo.setEngine(projectId, layout.finalEngine).catch((err: unknown) => {
        this.log.warn(
          { err, projectId, generationId, finalEngine: layout.finalEngine },
          'set_final_engine_failed',
        );
      });
    }

    // Post-generation FUNCTIONALITY AUDIT (founder's #1 backstop). ONLY when the
    // primary build SUCCEEDED (`ok`) and this is a greenfield/resume build (NOT a
    // partial/convert clone — those extend arbitrary user repos where a
    // wire-everything audit is inappropriate), drive ONE more Astra turn over the
    // SAME container that audits every interactive element and fixes any dead/no-op
    // control BEFORE finalizeGeneration dehydrates /app — so generated apps ship
    // functional by default without the user re-prompting. The cancelled/timedOut
    // early-returns above already skipped this, so we only reach here on a clean
    // primary run. Gated INLINE behind VESSEL_AGENT_FUNCTIONALITY_AUDIT (default on).
    // BEST-EFFORT: a failed/timed-out/cancelled audit NEVER fails or rolls back the
    // generation (log + continue, exactly like the heals) and never mutates `ok`;
    // it is naturally bounded by the Astra spend/no-progress/wall-clock watchdog.
    // Runs opencode over HTTP only (npm run build inside the container) — it does
    // NOT boot a dev server, so the existing preview/finalize ordering is intact.
    // Set when the mid-build data-intent answer materialised a `server/` this run
    // was never configured for. Everything downstream that gates on
    // `companionBackend` has to see it, or the gate that would catch a JavaScript
    // server skips the workspace that just acquired one.
    let lateCompanionBackend = false;
    if (ok && !spec.partial && process.env.VESSEL_AGENT_FUNCTIONALITY_AUDIT !== 'false') {
      // MID-BUILD QUESTIONS — the one checkpoint where a question the model
      // raised can still be acted on. It wrote `.vessel/questions.json` during
      // the build and kept going; we ask the user here and hand the answers to
      // the audit turn below, which is already a real build turn.
      //
      // Read ONCE for the whole run, not per engine: a 'both' run shares one
      // workspace and one user, so asking twice would ask the same question
      // twice. Fail-open — an empty suffix leaves the audit turn unchanged.
      let midBuildSuffix = '';
      // A form the model added on its own initiative, in a workspace with
      // nowhere to put the data. The up-front question only covers surfaces the
      // BRIEF implied; this covers the ones the model decided a site of this
      // kind ought to have. Free static scan — no model call to find out whether
      // a model made a mistake.
      //
      // Scanned HERE, before the question gate, deliberately. Telling the model
      // to write `.vessel/questions.json` in the audit turn would be pointless:
      // the gate that reads that file has already run by then, so the question
      // would be written and never seen. We detect it ourselves and ask
      // directly, using the same fixed question the pre-build gate uses.
      let deadFormFindings = '';
      let deadFormQuestions: Question[] = [];
      if (engines.includes('web')) {
        deadFormFindings = await collectDeadFormAudit(
          this.makeExec(prep.containerId),
          outputDirFor('web'),
        );
        if (deadFormFindings) {
          this.log.info({ projectId, generationId }, 'dead_form_detected');
          spec.onChunk?.('web', '[audit] a form has nowhere to send submissions\n');
          // Only ask if the user has not already told us. They answered this
          // before the build if the brief implied a capture surface, and
          // re-asking would read as not listening.
          if (!dataIntent) deadFormQuestions = [buildDataIntentQuestion()];
        }
      }
      if (spec.questionEmitter) {
        const webDir = outputDirFor(engines.includes('web') ? 'web' : engines[0]!);
        const questionsPath = `${webDir}/${MID_BUILD_QUESTIONS_FILE}`;
        const exec = this.makeExec(prep.containerId);
        const gate = await runMidBuildQuestionGate(projectId, generationId, {
          redis: this.redis,
          log: this.log,
          emitter: spec.questionEmitter,
          isCancelled: () => spec.abortSignal?.aborted === true,
          readQuestionsFile: async () => {
            // `cat` on a missing file exits non-zero; treat every read failure
            // as "no questions" rather than distinguishing them — the outcome
            // is identical and the common case is simply that the file is
            // absent. Size is capped by head -c so a runaway write cannot be
            // pulled into memory.
            const out = await exec(
              `head -c ${MID_BUILD_QUESTIONS_MAX_BYTES + 1} '${questionsPath}' 2>/dev/null || true`,
            ).catch(() => '');
            return out && out.trim() !== '' ? out : null;
          },
          deleteQuestionsFile: async () => {
            await exec(`rm -f '${questionsPath}'`).catch(() => {});
          },
        }, deadFormQuestions);
        midBuildSuffix = gate.promptSuffix;
        if (midBuildSuffix) {
          this.log.info(
            { projectId, generationId, questionSetId: gate.questionSetId },
            'astra_mid_build_questions_answered',
          );
        }

        // ── I-2: A MID-BUILD "yes, save it" HAS TO CHANGE THE WORKSPACE ─────
        //
        // The question is answerable at two moments and only one of them used to
        // count. `needsDatabase` is consumed at template staging (+19s); this
        // question resolves when the build is already over (+18 min on gen
        // c9e7ee62). So the answer arrived as PROSE appended to the audit turn's
        // prompt — "submissions must actually be stored" — addressed to a model
        // standing in a `web-blank` workspace with no schema, no ORM, no database
        // and no way to acquire one. It did what anyone would: hand-rolled a
        // file write. It errored, the form stuck on "Saving", and nothing was
        // ever stored.
        //
        // Moving the question earlier is NOT the fix. The pre-build gate already
        // asks it whenever the BRIEF implies a capture surface
        // (detectDataCaptureIntent). This one only fires for a form the MODEL
        // decided to add — which nobody can know before the model has run. The
        // question is late because the fact is late.
        //
        // So make the late answer real instead. The seam already exists: an
        // /import run stages exactly this `server/` workspace into an arbitrary
        // cloned repo and wires it with a committed API client, and the preview
        // boot self-gates on `<webDir>/server/package.json`, so a backend that
        // appears here is picked up with no further plumbing. Same template, same
        // client, same extend-web directives — the audit turn is a real build
        // turn and can build against it.
        const lateDataIntent = readDataIntentMode(gate.answers ?? []);
        if (!dataIntent && dataIntentNeedsDatabase(lateDataIntent) && engines.includes('web')) {
          const lateWebDir = outputDirFor('web');
          this.log.info(
            { projectId, generationId, mode: lateDataIntent, workDir: lateWebDir },
            'mid_build_backend_materialized',
          );
          spec.onChunk?.('web', '[api] adding a backend so submissions are really stored…\n');
          await this.stageMobileBackendTemplate(prep.containerId, lateWebDir, {
            projectId,
            generationId,
            onChunk: (t) => spec.onChunk?.('web', t),
          });
          // The greenfield web template has no `@/lib/api`, so name a REAL file
          // rather than let the audit turn reach for a helper that is not there.
          const lateApiClientPath = await this.stagePartialApiClient(
            prep.containerId,
            lateWebDir,
            projectId,
            prep.backendPort,
          );
          // Appended AFTER the answer prose so the file rules qualify it, and the
          // TS-only rule rides along for the same reason it does everywhere else.
          midBuildSuffix +=
            companionBackendDirectives('extend-web', lateApiClientPath) + TS_ONLY_SERVER_RULE;
          // The gate + boot both self-gate on `server/`, which did not exist when
          // they were configured for this run. Turn them on for the rest of it.
          lateCompanionBackend = true;
        }
      }

      for (const engine of engines) {
        const auditPlatform: AstraPlatform = engine === 'mobile' ? 'mobile' : 'web';
        spec.onChunk?.(engine, '[audit] verifying interactivity…\n');
        // Motion builds only: scan the generated source for the two failure
        // classes `npm run build` CANNOT see — the model hand-rolling raw
        // WebGL/animation instead of composing the pre-built components, and a
        // remote asset URL that would hang <Suspense> forever in the offline
        // sandbox. Findings are APPENDED to the audit prompt so the SAME turn
        // fixes them: no extra Astra turn, no extra build, no extra spend.
        let motionFindings = '';
        if (motionLevelFor(engine) !== 'standard') {
          motionFindings = await this.collectMotionGateFindings(
            prep.containerId,
            outputDirFor(engine),
            { projectId, generationId, engine },
          );
          if (motionFindings) {
            spec.onChunk?.(engine, '[audit] motion/3D contract violations found — repairing…\n');
          }
        }
        // The dead-form findings (scanned before the question gate above) are
        // web-only: a mobile app's persistence goes through the companion
        // backend, not a <form>.
        const deadFormForEngine = engine === 'web' ? deadFormFindings : '';
        // CONTINUE the build's opencode session when it still has context
        // headroom. A cold audit session re-discovers the codebase from scratch
        // (measured: ~54% cache hits vs ~89% warm, 3.8x uncached input, plus an
        // @explore subagent that exists only to re-read what we just wrote).
        // Falls back to a fresh session when the build session is already close
        // to the context window — appending there would trigger auto-compaction
        // and throw away the very context we are trying to reuse. See
        // audit-session.ts for the gate.
        const buildRun = perEngine.find((e) => e.engine === engine);
        const auditSessionId = auditResumeSessionId(buildRun);
        this.log.info(
          {
            projectId,
            generationId,
            engine,
            reusedBuildSession: !!auditSessionId,
            buildContextTokens: buildRun?.contextTokens ?? 0,
          },
          'functionality_audit_session',
        );
        try {
          await this.runOneEngineAstra({
            bridgeIp,
            port: prep.enginePorts.agent,
            containerId: prep.containerId,
            engine,
            platform: auditPlatform,
            // The audit turn builds too, so it needs the same raised budgets.
            motionLevel: motionLevelFor(engine),
            projectId,
            generationId,
            userId,
            // Still the fresh-generation path — `resumeSessionId` below is THIS
            // generation's own build session, not a prior generation's.
            isRefinement: false,
            resumeSessionId: auditSessionId,
            // The user's answers come FIRST: they are a direct instruction
            // about what to build, and the audit's own findings are repairs to
            // whatever gets built. An answer that arrived after the model
            // guessed is the one thing in this prompt that can change the
            // shape of the page rather than fix it.
            prompt:
              midBuildSuffix +
              (motionFindings
                ? `${FUNCTIONALITY_AUDIT_PROMPT}\n\n--- Motion/3D contract violations (fix these too) ---\n${motionFindings}`
                : FUNCTIONALITY_AUDIT_PROMPT) +
              deadFormForEngine,
            outputDir: outputDirFor(engine),
            // Same primary rule as the build turn — the audit turn persists a
            // session id too, so it must not flip a dual project's platform.
            primarySession: engines.length === 1 || engine === 'web',
            onChunk: (t) => spec.onChunk?.(engine, t),
            onEvent: (name, data) => spec.onEvent?.(engine, name, data),
            abortSignal: spec.abortSignal,
          });
        } catch (err) {
          // Best-effort: never let the audit break a successful generation.
          this.log.warn(
            { err, projectId, generationId, engine },
            'functionality_audit_failed_continuing',
          );
        }
      }
    }

    // The audit turn builds. It runs before the preview boots, so there is no dev
    // server to protect here — but its isolated .next-verify output must not ride
    // along into the zip/dehydrate, so sweep every app dir before Phase 3.
    await this.restorePreviewAfterModelBuild({
      containerId: prep.containerId,
      projectId,
      cleanupDirs: engines.map((e) => outputDirFor(e)),
    });

    // MEDIA SETTLE — give a still-running scroll-video job a SHORT grace before
    // Phase 3. It is a race we are happy to lose: a fast fal run lands inside
    // this generation (and therefore inside the volume dehydrate below), a slow
    // one keeps going in the background and stages late, which the component's
    // ~2-minute manifest re-poll and the next page load both cover. What we never
    // do is BLOCK completion on it — that is the whole point of the split.
    if (mediaJob) {
      const settledInTime = await Promise.race([
        mediaJob.then(() => true),
        new Promise<boolean>((resolve) => {
          // unref: if the job wins the race, this timer must not hold the
          // process open for the rest of the grace window.
          setTimeout(() => resolve(false), SCROLL_VIDEO_FINALIZE_GRACE_MS).unref?.();
        }),
      ]);
      this.log.info(
        { projectId, generationId, settledInTime, graceMs: SCROLL_VIDEO_FINALIZE_GRACE_MS },
        settledInTime ? 'scroll_video_settled_before_finalize' : 'scroll_video_still_running_shipping_without',
      );
    }

    // CLEAN-BUILD GATE — prove it compiles and serves before Phase 3 ships it.
    //
    // Runs here, BEFORE finalize, for one concrete reason: finalize dehydrates
    // /app to the project volume. A repair applied after that point would live
    // only in a container that is about to be recycled, so the user would get
    // the broken code back on their next visit having watched it be fixed.
    //
    // Web only, and only for a run that otherwise succeeded — there is nothing
    // to verify about a failed or cancelled generation, and a mobile app has no
    // dev server to request pages from.
    if (ok && !spec.abortSignal?.aborted && layout.finalEngine !== 'mobile') {
      const webDirForGate = both ? '/app/website' : '/app';
      const webRun = perEngine.find((e) => e.engine === 'web');
      // Computed once: calling it twice (condition, then value) needed an `as`
      // cast to re-narrow a value TypeScript had already forgotten.
      const gateSession = sameInvocationResumeSessionId(webRun);

      // COMPLETENESS — the defects that compile.
      //
      // Scoped to a FRESH web workspace staged from a known template, because
      // that is the only case where "the page is byte-identical to the template"
      // is provably wrong. A refinement legitimately leaves the home page alone;
      // an extend/partial root was never staged from a template at all, and
      // `stagedTemplate` is deliberately absent for it.
      const gateTemplate = stagedTemplate.get('web');
      const wiringCheckable = shouldCheckPageWiring({
        partial: Boolean(spec.partial),
        freshWorkspace: stagedFreshWorkspace.get('web') === true,
        template: gateTemplate,
      });
      // IMAGES — the photos were sourced, listed in the prompt, and ignored.
      // Same scoping as the wiring check plus "photos were actually sourced":
      // when Unsplash is off or the planner classified this as a functional app,
      // `imageAssets` is empty and there is nothing to demand. See
      // image-usage-gate.ts for the generation this was found in.
      const imagesCheckable = shouldCheckImageUsage({
        partial: Boolean(spec.partial),
        freshWorkspace: stagedFreshWorkspace.get('web') === true,
        template: gateTemplate,
        assetCount: imageAssets.length,
      });
      // The truncation is a fact about the BUILD turn, so it is reported once and
      // then consumed: the repair turn continues its own truncations inside
      // session.ts, and re-asserting a stale one every attempt would keep the
      // loop alive after the work had actually landed.
      let truncationPending = webRun?.truncated === true;
      if (truncationPending) {
        this.log.warn(
          { projectId, generationId, engine: 'web' },
          'astra_build_turn_truncated_routing_to_repair',
        );
      }
      const extraFindings = async (): Promise<CleanBuildFinding[]> => {
        const found: CleanBuildFinding[] = [];
        if (truncationPending) {
          truncationPending = false;
          found.push(truncatedTurnFinding());
        }
        if (wiringCheckable && gateTemplate) {
          const wiring = await this.collectPageWiringFinding(
            prep.containerId,
            webDirForGate,
            gateTemplate,
            { projectId, generationId },
          );
          if (wiring) found.push(wiring);
        }
        if (imagesCheckable && gateTemplate) {
          const imagesFinding = await this.collectImageUsageFinding(
            prep.containerId,
            webDirForGate,
            gateTemplate,
            imageAssets,
            { projectId, generationId },
          );
          if (imagesFinding) found.push(imagesFinding);
        }
        return found;
      };

      const gateResult = await this.enforceCleanBuild({
        containerId: prep.containerId,
        bridgeIp,
        port: prep.enginePorts.agent,
        projectId,
        generationId,
        userId,
        platform: 'web',
        engine: 'web',
        workDir: webDirForGate,
        // Opportunistic: the model's own self-verify usually leaves a dev server
        // running here, in which case pages are actually requested. When it does
        // not, the gate reports that the route stage was skipped rather than
        // claiming pages it never fetched are fine.
        previewPort: prep.previewPort,
        motionLevel: motionLevelFor('web'),
        ...(gateSession ? { resumeSessionId: gateSession } : {}),
        extraFindings,
        // SELF-CONTAINED REPAIR (night3/admin-db-precedence, 2026-08-05) — see
        // `RepairPromptContext`'s doc comment. Re-embeds the SAME facts this
        // build turn's own prompt carried (template, brief, image URLs) so a
        // repair turn never depends on retrieving them from a resumed session
        // that may, by then, have accumulated hundreds of thousands of tokens.
        repairContext: {
          ...(gateTemplate ? { template: gateTemplate } : {}),
          ...(spec.expandedBrief ? { brief: spec.expandedBrief } : {}),
          ...(imageAssets.length > 0
            ? { imageAssetsBlock: renderImageAssetsPrompt(imageAssets, 'web') }
            : {}),
        },
        onChunk: (t) => spec.onChunk?.('web', t),
        onEvent: (name, data) => spec.onEvent?.('web', name, data),
        abortSignal: spec.abortSignal,
      }).catch((err: unknown) => {
        // Never let verification break a finished generation.
        this.log.warn({ err, projectId, generationId }, 'clean_build_gate_failed_continuing');
        return null;
      });
      // "Never let verification break a finished generation" above is about the
      // gate's own faults — a throw in the checker must not fail working code.
      // A container that no longer exists is the opposite case: there IS no
      // finished generation to protect. Nothing was verified, nothing can be
      // dehydrated, and no preview will ever answer, so the run has to be called
      // what it is.
      containerLost = gateResult?.containerLost === true;
      // Surfaced to the caller (see the return type doc comment): the gate
      // disabled/never-ran case stays null rather than reading as "unresolved".
      cleanBuildVerified = gateResult ? gateResult.clean : null;

      // BACKEND READINESS — the other half of "does this actually work?".
      //
      // Runs HERE, alongside the clean-build gate and before Phase 3, for the
      // same reason it does: finalize dehydrates /app to the project volume, so
      // a fix applied after that point would live only in a container about to
      // be recycled. It is deliberately AFTER the build gate — a backend whose
      // TypeScript does not compile has a build problem, not a boot problem, and
      // fixing that first means this rarely has anything left to do.
      await this.enforceBackendReady({
        containerId: prep.containerId,
        bridgeIp,
        port: prep.enginePorts.agent,
        projectId,
        generationId,
        userId,
        platform: 'web',
        engine: 'web',
        workDir: webDirForGate,
        backendPort: prep.backendPort,
        motionLevel: motionLevelFor('web'),
        ...(gateSession ? { resumeSessionId: gateSession } : {}),
        onChunk: (t) => spec.onChunk?.('web', t),
        onEvent: (name, data) => spec.onEvent?.('web', name, data),
        abortSignal: spec.abortSignal,
      }).catch((err: unknown) => {
        // Same contract as the gate above: verification must never be the reason
        // a finished generation fails.
        this.log.warn({ err, projectId, generationId }, 'backend_ready_gate_failed_continuing');
        return undefined;
      });

      // LANGUAGE — server code we wrote, in the wrong language.
      //
      // Not part of the clean-build gate because it is not lane-specific: the
      // same defect appears on a mobile-only run, which never reaches this
      // block (see the dax branch below). One method, called from both — and it
      // takes the RUN's output directories, not this block's web dir. See
      // `tsOnlyGateWorkspaces`: a `mobile_app` import over a web repo lands here
      // with finalEngine 'both', and `webDirForGate` is then the user's
      // restructured web side rather than the module we just generated.
      await this.enforceTsOnlyEverywhereWeWrote({
        containerId: prep.containerId,
        bridgeIp,
        port: prep.enginePorts.agent,
        projectId,
        generationId,
        userId,
        engines,
        outputDirFor,
        perEngine,
        motionLevelFor,
        partial: Boolean(spec.partial),
        companionBackend: companionBackend || lateCompanionBackend,
        baseSha: prep.partialAnalysis?.baseCommitSha ?? null,
        onChunk: (engine, t) => spec.onChunk?.(engine, t),
        onEvent: (engine, name, data) => spec.onEvent?.(engine, name, data),
        abortSignal: spec.abortSignal,
      });

      // THE FROZEN 3D SCENE LIBRARY — is it still the one the image shipped?
      //
      // Runs BEFORE the render probe, and before any repair turn, on purpose: a
      // hand-authored scene is a fact about the workspace, not about how the page
      // renders, and it must be reported from the state the model actually left
      // rather than from whatever a later repair turn edited on top of it.
      await this.enforceSceneBaseline({
        containerId: prep.containerId,
        projectId,
        generationId,
        workDir: webDirForGate,
        motionLevel: motionLevelFor('web'),
        onChunk: (t) => spec.onChunk?.('web', t),
        onEvent: (name, data) => spec.onEvent?.('web', name, data),
      }).catch((err: unknown) => {
        this.log.warn({ err, projectId, generationId }, 'scene_baseline_failed_continuing');
        return undefined;
      });

      // VISUAL VERIFICATION — the only gate that looks at a rendered pixel.
      //
      // Last of the three on purpose. A page that does not compile has a build
      // problem and a page whose API is down has a backend problem; both would
      // show up here as rendering faults and send a repair turn after the wrong
      // cause. By this point those are fixed, so what the browser still finds is
      // genuinely a rendering fault.
      await this.enforceVisualVerify({
        containerId: prep.containerId,
        bridgeIp,
        port: prep.enginePorts.agent,
        projectId,
        generationId,
        userId,
        platform: 'web',
        engine: 'web',
        workDir: webDirForGate,
        previewPort: prep.previewPort,
        motionLevel: motionLevelFor('web'),
        ...(gateSession ? { resumeSessionId: gateSession } : {}),
        // The vision critique is a paid call. Without this it would report to a
        // log line and nothing else — the exact gap the rest of this branch
        // exists to close, reintroduced by the newest call in the system.
        ...(((): { onUsage?: (u: RecordedUsage) => void } => {
          const sink = this.sideCallSink({ generationId, projectId, userId }, 'visual_critique');
          return sink ? { onUsage: sink } : {};
        })()),
        onChunk: (t) => spec.onChunk?.('web', t),
        onEvent: (name, data) => spec.onEvent?.('web', name, data),
        abortSignal: spec.abortSignal,
      }).catch((err: unknown) => {
        this.log.warn({ err, projectId, generationId }, 'visual_verify_failed_continuing');
        return undefined;
      });
    }

    // MOBILE-ONLY RUN — no build gate, but the BACKEND gate still applies.
    //
    // The block above is web-only for a good reason: a mobile app has no dev
    // server to request pages from, so the route stage and the render probe have
    // nothing to look at. But it also skipped the COMPANION BACKEND check, and
    // that reasoning does not carry: a full-stack mobile app's API is an ordinary
    // Node server on :5000, it fails in exactly the same ways, and "the backend
    // isn't up" is no less broken for the user because the client is an app.
    //
    // So a dax-only run gets the readiness gate on its own workspace. Skipped
    // silently when the app has no `server/` — which is most of them.
    if (ok && !spec.abortSignal?.aborted && layout.finalEngine === 'mobile') {
      const mobileRun = perEngine.find((e) => e.engine === 'mobile');
      const mobileSession = sameInvocationResumeSessionId(mobileRun);
      await this.enforceBackendReady({
        containerId: prep.containerId,
        bridgeIp,
        port: prep.enginePorts.agent,
        projectId,
        generationId,
        userId,
        platform: 'mobile',
        engine: 'mobile',
        workDir: outputDirFor('mobile'),
        backendPort: prep.backendPort,
        ...(mobileSession ? { resumeSessionId: mobileSession } : {}),
        onChunk: (t) => spec.onChunk?.('mobile', t),
        onEvent: (name, data) => spec.onEvent?.('mobile', name, data),
        abortSignal: spec.abortSignal,
      }).catch((err: unknown) => {
        this.log.warn(
          { err, projectId, generationId },
          'mobile_backend_ready_gate_failed_continuing',
        );
        return undefined;
      });

      // LANGUAGE — and this lane is the one the defect was reported on. An
      // import of a JavaScript MERN repo at scope `mobile_app` routes here ONLY
      // when the project is mobile-only; the same scope over a WEB repo makes
      // the project dual and takes the block above, which is why the workspace
      // set — not this block's engine — decides what gets checked.
      await this.enforceTsOnlyEverywhereWeWrote({
        containerId: prep.containerId,
        bridgeIp,
        port: prep.enginePorts.agent,
        projectId,
        generationId,
        userId,
        engines,
        outputDirFor,
        perEngine,
        motionLevelFor,
        partial: Boolean(spec.partial),
        companionBackend: companionBackend || lateCompanionBackend,
        baseSha: prep.partialAnalysis?.baseCommitSha ?? null,
        onChunk: (engine, t) => spec.onChunk?.(engine, t),
        onEvent: (engine, name, data) => spec.onEvent?.(engine, name, data),
        abortSignal: spec.abortSignal,
      });
    }

    // FLUSH THE PIPELINE'S NON-ENGINE SPEND — after every gate, not before.
    //
    // This sat inside the cost-reporting block above, which runs BEFORE the
    // clean-build, backend and visual gates. The visual gate's vision critique
    // is a paid call made inside those gates, so draining first recorded it into
    // a recorder nobody would ever read again — the row was built and thrown
    // away. Same mistake, same shape, as flushing the generation route's side
    // calls before its post-generation summary ran.
    //
    // Covers the image-to-app vision pre-pass, the image planner, the media
    // planner and the render gate's vision critique.
    await this.flushPipelineSideCalls(generationId, projectId);

    // THE AUTHORITATIVE COST FRAME — what this generation actually cost, as one
    // number.
    //
    // Every earlier `cost_update` on this stream is a single opencode
    // `step-finish` (controller/event-map.ts), i.e. ONE step of many. Consumers
    // that read "the last cost_update" were therefore quoting a fraction of the
    // run; this frame is last, and says so with `final: true`.
    //
    // > [!important] POSITION IS THE WHOLE POINT. This block used to sit
    // > immediately after the media settle — i.e. BEFORE the clean-build gate,
    // > the backend-ready gate and the visual verify, each of which drives
    // > further engine turns that stream their own per-step `cost_update`
    // > frames and write their own ledger rows. So the "final" frame was
    // > neither final nor complete: a later per-step frame always followed it
    // > on the wire, and its ledger read happened before the repair rounds had
    // > spent anything. Measured on generation feb1c2c2 (2026-08-02): the
    // > persisted chat card said "$0.0079 · 16k" — one gate step — against a
    // > ledger total of $1.0422 / 2,197,571 tokens. Anything moved above the
    // > gates reintroduces exactly that.
    //
    // Summed across engines on purpose: a 'both' run drives two, and either
    // alone understates the generation.
    //
    // Known limit: a fal job that outlives the grace window above is bought but
    // not counted here. `llm_call_events` + the Usage panel remain the ledger of
    // record; this frame is the live figure, and it errs low rather than
    // inventing a charge that never happened.
    //
    // Held, not logged, until Phase 3 has finished — the `generation_terminal`
    // line is emitted after `finalizeGeneration` returns so that it means what
    // every grep of it assumes it means. Null if the cost read below threw, in
    // which case the terminal line falls back to summing `perEngine`.
    let terminalCost: { mediaUsd: number; llmUsd: number; tokens: RunTokenTotals } | null = null;
    try {
      // MEDIA SPEND AND SIDE CALLS TO THE LEDGER FIRST.
      //
      // The frame below is read back FROM the ledger, so everything this
      // generation spent has to be in it before that read happens. The flush
      // immediately above already drained the pipeline's recorder; this call is
      // the belt to that braces (drain is idempotent — a second one returns
      // nothing) and keeps the invariant stated where the read depends on it.
      await this.flushPipelineSideCalls(generationId, projectId);
      // MEDIA SPEND, TO THE LEDGER.
      //
      // Clips and generated images are real money and were only ever a line in
      // the `generation_cost_total` log below — so the Usage panel, which reads
      // `llm_call_events`, reported a generation's cost with the media bought
      // during it silently missing. Written as rows in the same ledger (zero
      // tokens, provider 'fal', a `units` count) so one query answers "what did
      // this generation cost" rather than two that have to be added by hand.
      //
      // Best-effort, like everything else in this reporting block.
      if (this.llmUsage && (mediaSpend.videoClips > 0 || mediaSpend.generatedImages > 0)) {
        const recorder = new SideCallRecorder({
          generationId,
          projectId,
          userId,
          isRefinement: false,
        });
        recorder.recordMedia({
          stage: 'media_video',
          units: mediaSpend.videoClips,
          costUsd: mediaSpend.videoClips * this.config.media.videoUsdPerClip,
          model: 'fal/video',
        });
        recorder.recordMedia({
          stage: 'media_image',
          units: mediaSpend.generatedImages,
          costUsd: mediaSpend.generatedImages * this.config.media.imageUsdPerImage,
          model: 'fal/image',
        });
        const rows = recorder.drain();
        if (rows.length > 0) {
          await this.llmUsage
            .insertCallEvents(rows)
            .catch((err: unknown) =>
              this.log.warn({ err, projectId, generationId }, 'media_spend_ledger_write_failed'),
            );
        }
      }
      // THE FRAME ITSELF, FROM THE LEDGER.
      //
      // It used to be `perEngine.reduce((s, e) => s + e.llmUsd, 0)` — the sum of
      // the ENGINE RUNS this method holds references to. That is not the
      // generation: it excludes the plan turn, the clean-build/backend/visual
      // repair turns (each its own runOneEngineAstra, returned and discarded by
      // the gate that called it) and every pre-engine side call. Measured on
      // generation d2c13c7d: the frame said $0.16231, which is exactly the
      // astra_build rows; the ledger holds $0.239302. A third of the run's cost
      // was missing from the number shown to the user.
      //
      // Reading `llm_call_events` instead makes this frame and the usage panel
      // the same query, so they cannot disagree — and it picks up fal media
      // spend, which is written to the same ledger just above.
      const ledger = this.llmUsage
        ? await this.llmUsage.getGenerationTotals(generationId).catch((err: unknown) => {
            this.log.warn({ err, projectId, generationId }, 'generation_cost_ledger_read_failed');
            return null;
          })
        : null;

      const runCost = ledger?.hasData
        ? {
            tokens: {
              input: ledger.inputTokens,
              output: ledger.completionTokens,
              // completion_tokens already carries output+reasoning.
              reasoning: 0,
              cache: { read: ledger.cachedInputTokens, write: ledger.cacheCreationTokens },
              billable: ledger.inputTokens + ledger.completionTokens,
              total: ledger.totalTokens,
            },
            llmUsd: Number(ledger.costUsd ?? 0),
            // Media rows live in the ledger too, so they are already inside
            // llmUsd. Reported separately for readability only.
            mediaUsd: mediaSpendUsd(mediaSpend, {
              videoUsdPerClip: this.config.media.videoUsdPerClip,
              imageUsdPerImage: this.config.media.imageUsdPerImage,
            }),
            cost: Number(ledger.costUsd ?? 0),
            calls: ledger.numCalls,
          }
        : // No ledger wired, or nothing recorded: fall back to what this method
          // can see rather than reporting zero.
          (() => {
            const c = buildRunCost({
              calls: [],
              spentUsd: perEngine.reduce((sum, e) => sum + e.llmUsd, 0),
              media: mediaSpend,
              prices: {
                videoUsdPerClip: this.config.media.videoUsdPerClip,
                imageUsdPerImage: this.config.media.imageUsdPerImage,
              },
            });
            c.tokens = sumTokens(perEngine.map((e) => ({ tokens: e.tokens })));
            return c;
          })();

      spec.onEvent?.(
        'web',
        COST_UPDATE_EVENT,
        // This method is the fresh-generation path, so the frame says so
        // outright rather than leaving the client to infer it from turn order.
        renderCostUpdate('web', runCost, false),
      );

      this.log.info(
        {
          projectId,
          generationId,
          llm_usd: runCost.llmUsd,
          media_usd: runCost.mediaUsd,
          total_usd: runCost.cost,
          billable_tokens: runCost.tokens.billable,
          cache_read_tokens: runCost.tokens.cache.read,
          video_clips: mediaSpend.videoClips,
          generated_images: mediaSpend.generatedImages,
          from_ledger: Boolean(ledger?.hasData),
        },
        'generation_cost_total',
      );
      // The terminal line is NOT emitted here. It used to be, and that is what
      // made an ordinary Phase-3 step look like a rogue background job: the
      // pipeline logged `generation_terminal` at the end of the ENGINE phase and
      // then went on to boot the preview, so `provision_app_db` legitimately ran
      // six seconds AFTER the line everybody greps for to decide a run is over
      // (project 6e418111, 00:52:44 → 00:52:50). Held and emitted below, once
      // Phase 3 has actually finished — see `terminalCost`.
      terminalCost = { mediaUsd: runCost.mediaUsd, llmUsd: runCost.llmUsd, tokens: runCost.tokens };
    } catch (err) {
      // Reporting must never fail a finished generation.
      this.log.warn({ err, projectId, generationId }, 'generation_cost_total_failed');
    }

    // Phase 3 — extract + upload + preview + dehydrate. The WEB preview dev
    // server must run from the web dir — /app/website when dual, else /app.
    /**
     * What this RUN achieved, as opposed to what its engine turns returned.
     *
     * Everything from here on — dehydrating /app over the project volume, the
     * pipeline's `ok`, and therefore the route's termination reason and whether
     * the user is charged — reads this rather than `ok`. A generation whose
     * container was destroyed mid-run has nothing to persist and nothing to
     * show, and `failed_pipeline` (which the billing path already excludes) is
     * the honest label for it.
     */
    const runOk = warmRunOutcome({ engineExitOk: ok, containerLost }).ok;

    // (Mobile/Dax preview is separate/Expo and handled elsewhere.)
    const fin = await this.finalizeGeneration({
      containerId: prep.containerId,
      projectId,
      userId,
      generationId,
      previewPort: prep.previewPort,
      single: !both,
      ok: runOk,
      webDir: both ? '/app/website' : '/app',
      hasWeb: layout.finalEngine === 'web' || layout.finalEngine === 'both',
      hasMobile: layout.finalEngine === 'mobile' || layout.finalEngine === 'both',
      bridgeIp,
      backendPort: prep.backendPort,
      // D6 — only an EXTEND run's generated backend earns the longer-lived tier.
      liveBackendTier: Boolean(spec.partial) && companionBackend,
      figmaFileKey: spec.figmaFileKey,
      figmaNodeId: spec.figmaNodeId,
    });

    // NOW the run is over, and only now. Everything the user receives — the
    // preview, the zip, the app's own `.env.local` — was written by the call
    // above, so a `generation_terminal` emitted before it was a claim the
    // pipeline was not yet entitled to make. Moving it here is what makes
    // "provisioning ran after the generation was terminal" impossible rather
    // than merely unlikely: there is no longer any pipeline work after the line.
    //
    // The cost figures are the ones read at the end of the engine phase (Phase 3
    // spends nothing), so the numbers on the line are unchanged. If the cost read
    // itself threw, `terminalCost` is null and this falls back to summing
    // `perEngine`, exactly as `logGenerationTerminal` always has.
    this.logGenerationTerminal({
      projectId,
      generationId,
      userId,
      // Same function `runOk` is derived from, so the line that says what
      // happened and the flag that decides whether we bill for it cannot
      // disagree. See `warmRunOutcome`.
      reason: warmRunOutcome({ engineExitOk: ok, containerLost }).reason,
      startedAt: runStartedAt,
      perEngine,
      ...(terminalCost
        ? {
            mediaUsd: terminalCost.mediaUsd,
            total: { llmUsd: terminalCost.llmUsd, tokens: terminalCost.tokens },
          }
        : {}),
    });

    return {
      // `runOk`, not `ok`: the route reads this to pick the termination reason,
      // and `failed_pipeline` is what keeps a container-lost run out of billing.
      ok: runOk,
      blocked: false,
      blockReason: null,
      engines,
      containerId: prep.containerId,
      previewPort: prep.previewPort,
      previewUrl: fin.previewUrl,
      // DUAL only — the `mobile-<projectId>` preview, null everywhere else.
      mobilePreviewUrl: fin.mobilePreviewUrl,
      zipKey: fin.zipKey,
      perEngine,
      cancelled: false,
      timedOut: false,
      // Sign-in credentials this run provisioned, for the post-generation chat
      // message. Null when the run is not a web build or the env write failed.
      //
      // The SESSION_SECRET is deliberately NOT carried out of here: it signs the
      // cookie, the user never types it, and the only thing widening its blast
      // radius achieves is more places it can be logged.
      appCredentials: appCredentials
        ? { email: appCredentials.email, password: appCredentials.password }
        : null,
      // DELIVERY GROUNDING — see the return type doc comments. `fin`'s field
      // covers the DB check (web-lane specific); `cleanBuildVerified` is this
      // function's own local, set alongside `containerLost` above.
      adminDbProvisioned: fin.adminDbProvisioned,
      cleanBuildVerified,
    };
  }

  /**
   * Phase 1 — claim a warm container, mark the project running, ensure + hydrate
   * the per-project volume into /app, and provision a Neon branch (best-effort).
   * When a Figma frame is attached (figmaFileKey+figmaNodeId), the design
   * context is ingested and staged at /app/.figma/ AFTER the hydrate; any
   * ingestion/staging failure is degraded to `figmaWarning` (the generation
   * continues design-free — pinned failure semantics).
   * Runs during the prepare phase of generation.
   */
  async prepareForGeneration(spec: PrepareSpec): Promise<PrepareResult> {
    return await runPreparePhase(
      {
        ctx: this.phaseContext(spec.projectId, {
          generationId: spec.generationId,
          userId: spec.userId,
        }),
        spec,
        figmaFaithfulHome: process.env.FIGMA_FAITHFUL_HOME === '1',
      },
      this,
    );
  }

  /** @see {@link introspectClonedRuntime} — the implementation moved out of this class in T100. */
  async introspectClonedRuntime(...args: Tail<Parameters<typeof introspectClonedRuntime>>): ReturnType<typeof introspectClonedRuntime> {
    return await introspectClonedRuntime(this, ...args);
  }

  /** @see {@link probeAstraHealth} — the implementation moved out of this class in T100. */
  async probeAstraHealth(...args: Parameters<typeof probeAstraHealth>): ReturnType<typeof probeAstraHealth> {
    return await probeAstraHealth(...args);
  }

  /** @see {@link waitForEngineServices} — the implementation moved out of this class in T100. */
  async waitForEngineServices(...args: Tail<Parameters<typeof waitForEngineServices>>): ReturnType<typeof waitForEngineServices> {
    return await waitForEngineServices(this, ...args);
  }

  /**
   * One read-only planning turn, ahead of the build.
   *
   * Returns the session it ran in, so the caller can continue it — that shared
   * session IS the mechanism by which the builder gets the plan, and without it
   * this turn would be an expensive no-op.
   *
   * The user sees only the short half of the response. The full plan stays in
   * the session, unshown: it is written for the model, at whatever length the
   * decisions need, and pasting that into a chat bubble is precisely the "huge
   * dump" this two-part format exists to avoid.
   */
  private async runPlanTurn(
    bridgeIp: string,
    spec: {
      port: number;
      platform: AstraPlatform;
      projectId: string;
      generationId: string;
      userId: string;
      /** Generation-wide ledger tag — see `runOneEngineAstra`'s `isRefinement`. */
      isRefinement?: boolean | undefined;
      prompt: string;
      outputDir: string;
      onChunk?: ((text: string) => void) | undefined;
      onEvent?: ((eventName: string, data: string) => void) | undefined;
      abortSignal?: AbortSignal | undefined;
    },
    budgets: { noProgressMs: number; maxWallclockMs: number },
  ): Promise<{ sessionId: string; summary: string | null } | null> {
    return await runPlanTurn(this, bridgeIp, spec, budgets);
  }

  /**
   * Phase 2 (hot path, Astra) — drive ONE resolved engine slot over opencode's
   * HTTP surface (Controller's `runAstraOverHttp`) and stream its SSE back via
   * onChunk/onEvent. Replaces `runOneEngineHttp`/`runEngineOverHttp` (kept below,
   * unused from this call site — P4 deletes them along with the Anton/Dax
   * containers and the docker-exec recovery path). Unlike the old path, a
   * connect failure here is NOT retried via docker-exec — that whole recovery
   * mechanism is intentionally not ported; an unreachable opencode endpoint is
   * reported as a clean failure of this run. An engine-reported failure is
   * returned as a value, NOT a throw, so allSettled semantics hold.
   */
  async runOneEngineAstra(spec: {
    /** Reachable container address; null ⇒ no HTTP endpoint to drive at all. */
    bridgeIp: string | null;
    port: number;
    /** Docker container id — needed to restart opencode on the resume path. */
    containerId: string;
    engine: Lane;
    platform: AstraPlatform;
    /**
     * Effective motion level of THIS workspace (web-only — a mobile engine is
     * always 'standard'). Only picks the watchdog budgets; absent ⇒ 'standard'.
     */
    motionLevel?: MotionLevel | undefined;
    projectId: string;
    generationId: string;
    userId: string;
    prompt: string;
    /**
     * Run the read-only `plan` agent first, in the SAME session, and build to
     * its plan.
     *
     * Opt-in per call rather than global, because most callers must NOT plan:
     * the clean-build and backend repair loops are already working from a
     * concrete error, and a planning turn there would spend money re-deciding
     * a structure that is not the problem. Only a fresh generation asks for it.
     */
    planFirst?: boolean | undefined;
    /**
     * Ledger tag for this turn (`astra_build`, `astra_repair`, `astra_audit`).
     * Defaults to `astra_build`.
     */
    stage?: string | undefined;
    /**
     * Is the GENERATION this turn belongs to a refinement?
     *
     * Stated by the caller, because only the caller knows. It used to be
     * inferred per-turn from "does this project already have a persisted Astra
     * session?", which is wrong in a way that is invisible until you read the
     * ledger: the BUILD turn of a fresh generation persists a session id, so
     * every LATER turn of that SAME generation — the clean-build, backend and
     * visual repair rounds — read it back and tagged themselves `is_refinement`.
     * A first-ever generation therefore produced a mix of true and false rows,
     * and the panel's `bool_or` over them badged generation 1 as a REFINEMENT.
     *
     * Absent ⇒ inherited from the first turn of the same generation, falling
     * back to the session lookup. See `resolveRefinementTag`.
     */
    isRefinement?: boolean | undefined;
    outputDir: string;
    /**
     * CONTINUE this opencode session instead of creating a fresh one.
     *
     * Two callers set it, for the same reason (a warm session already knows the
     * code, so the turn skips re-discovery entirely) but with different proof
     * that the session is live:
     *   • the functionality-audit turn — the session was created by THIS pipeline
     *     invocation moments ago, so liveness is structural.
     *   • a refinement — liveness is PROBED (`decideRefineSessionReuse` →
     *     `OpencodeClient.sessionExists`), because a persisted id is not live
     *     after a container recycle.
     * Both go through the same headroom gate in `session-reuse.ts`. The Controller
     * re-probes as a safety net and silently opens a fresh session if the id has
     * gone away between our check and the prompt.
     */
    resumeSessionId?: string | undefined;
    /**
     * The prompt assumes the resumed session is warm, so a silent fallback to a
     * fresh session is not acceptable — see `AstraRunSpec.requireResume`. The
     * turn returns `resumeUnavailable` having done nothing, and the caller
     * retries with a prompt built for a cold session.
     */
    requireResume?: boolean | undefined;
    /**
     * Is this engine the project's PRIMARY surface? Only the primary writes the
     * scalar `projects.astra_session_id`/`platform` columns; every engine always
     * writes its own key in the per-platform `astra_sessions` map. For a one-shot
     * 'both' run the two engines drive CONCURRENTLY against the same row, so
     * without this the mobile engine's callback would clobber the web engine's
     * pointer AND flip the project's platform to 'mobile' (last write wins), and
     * a later resume would regenerate an arbitrary half. Web is the primary
     * surface of a dual project — the same rule migration 034 backfilled with.
     * Defaults to TRUE ⇒ single-engine runs are byte-identical to before.
     */
    primarySession?: boolean | undefined;
    onChunk?: ((text: string) => void) | undefined;
    onEvent?: ((eventName: string, data: string) => void) | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<AstraEngineRun> {
    return await runOneEngineAstra(this, spec);
  }

  /** @see {@link enforceCleanBuild} — the implementation moved out of this class in T100. */
  async enforceCleanBuild(...args: Tail<Parameters<typeof enforceCleanBuild>>): ReturnType<typeof enforceCleanBuild> {
    return await enforceCleanBuild(this, ...args);
  }

  /** @see {@link waitForSupervisedBackendHealthy} — the implementation moved out of this class in T100. */
  private async waitForSupervisedBackendHealthy(...args: Tail<Parameters<typeof waitForSupervisedBackendHealthy>>): ReturnType<typeof waitForSupervisedBackendHealthy> {
    return await waitForSupervisedBackendHealthy(this, ...args);
  }

  /** @see {@link waitForBackendHealthy} — the implementation moved out of this class in T100. */
  private async waitForBackendHealthy(...args: Tail<Parameters<typeof waitForBackendHealthy>>): ReturnType<typeof waitForBackendHealthy> {
    return await waitForBackendHealthy(this, ...args);
  }

  /** @see {@link enforceBackendReady} — the implementation moved out of this class in T100. */
  private async enforceBackendReady(...args: Tail<Parameters<typeof enforceBackendReady>>): ReturnType<typeof enforceBackendReady> {
    return await enforceBackendReady(this, ...args);
  }

  /** @see {@link runVisionCritique} — the implementation moved out of this class in T100. */
  private async runVisionCritique(...args: Tail<Parameters<typeof runVisionCritique>>): ReturnType<typeof runVisionCritique> {
    return await runVisionCritique(this, ...args);
  }

  /** @see {@link enforceSceneBaseline} — the implementation moved out of this class in T100. */
  private async enforceSceneBaseline(...args: Tail<Parameters<typeof enforceSceneBaseline>>): ReturnType<typeof enforceSceneBaseline> {
    return await enforceSceneBaseline(this, ...args);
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
  private async enforceVisualVerify(spec: {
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
  }): Promise<void> {
    return await enforceVisualVerify(this, spec);
  }

  /** @see {@link collectPageWiringFinding} — the implementation moved out of this class in T100. */
  private async collectPageWiringFinding(...args: Tail<Parameters<typeof collectPageWiringFinding>>): ReturnType<typeof collectPageWiringFinding> {
    return await collectPageWiringFinding(this, ...args);
  }

  /** @see {@link collectImageUsageFinding} — the implementation moved out of this class in T100. */
  private async collectImageUsageFinding(...args: Tail<Parameters<typeof collectImageUsageFinding>>): ReturnType<typeof collectImageUsageFinding> {
    return await collectImageUsageFinding(this, ...args);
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
  private async enforceTsOnlyEverywhereWeWrote(spec: {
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
  }): Promise<void> {
    return await enforceTsOnlyEverywhereWeWrote(this, spec);
  }

  /** @see {@link enforceTsOnlyServer} — the implementation moved out of this class in T100. */
  private async enforceTsOnlyServer(...args: Tail<Parameters<typeof enforceTsOnlyServer>>): ReturnType<typeof enforceTsOnlyServer> {
    return await enforceTsOnlyServer(this, ...args);
  }

  /** @see {@link discoverProbeRoutes} — the implementation moved out of this class in T100. */
  private async discoverProbeRoutes(...args: Parameters<typeof discoverProbeRoutes>): ReturnType<typeof discoverProbeRoutes> {
    return await discoverProbeRoutes(...args);
  }

  /**
   * Should this refinement CONTINUE the project's opencode session?
   *
   * The expensive half of a refinement is not the edit — it is the model working
   * out what it is editing. A continued session already knows, so this decision
   * is the single biggest cost lever on the refine path.
   *
   * Fail-cold by construction: no repository, no persisted id, no recorded
   * context size, a different container, or an unreachable engine all resolve to
   * "start fresh", which is exactly what every refinement did before. The only
   * way to get a warm start is for every check to affirmatively pass, ending with
   * a live `GET /session/:id` against the engine we are about to drive.
   */
  async decideRefineSessionReuse(input: {
    projectId: string;
    platform: AstraPlatform;
    containerId: string;
    bridgeIp: string | null;
    port: number;
  }): Promise<SessionReuseDecision> {
    return await resolveRefineSessionReuse(this, input);
  }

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
  async runRefinementAstra(spec: {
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
  }): Promise<{ outcome: AstraOutcome }> {
    return await runRefinementAstra(this, spec);
  }

  /**
   * Phase 3 — extract /app → upload artifact (best-effort), boot a live preview
   * for single-engine successes, dehydrate /app back to the project volume, and
   * flip the final container state.
   */
  async finalizeGeneration(spec: {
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
  }): Promise<{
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
    return await finalizeGeneration(this, process.env.FIGMA_FAITHFUL_HOME === '1', spec);
  }

  /** @see {@link restorePreviewAfterModelBuild} — the implementation moved out of this class in T100. */
  async restorePreviewAfterModelBuild(...args: Tail<Parameters<typeof restorePreviewAfterModelBuild>>): ReturnType<typeof restorePreviewAfterModelBuild> {
    return await restorePreviewAfterModelBuild(this, ...args);
  }

  makeExec(containerId: string, user?: string): (cmd: string) => Promise<string> {
    return makeExec(this, containerId, user);
  }

  /** @see {@link detectWorkspaceUser} — the implementation moved out of this class in T100. */
  async detectWorkspaceUser(...args: Tail<Parameters<typeof detectWorkspaceUser>>): ReturnType<typeof detectWorkspaceUser> {
    return await detectWorkspaceUser(this, ...args);
  }

  /** @see {@link collectMotionGateFindings} — the implementation moved out of this class in T100. */
  private async collectMotionGateFindings(...args: Tail<Parameters<typeof collectMotionGateFindings>>): ReturnType<typeof collectMotionGateFindings> {
    return await collectMotionGateFindings(this, ...args);
  }

  // ─── AI scroll-video hero (host-side media production) ────────────────────

  /** @see {@link prepareScrollVideoHero} — the implementation moved out of this class in T100. */
  private async prepareScrollVideoHero(...args: Tail<Parameters<typeof prepareScrollVideoHero>>): ReturnType<typeof prepareScrollVideoHero> {
    return await prepareScrollVideoHero(this, ...args);
  }

  /** @see {@link sourceScrollVideoImage} — the implementation moved out of this class in T100. */
  private async sourceScrollVideoImage(...args: Tail<Parameters<typeof sourceScrollVideoImage>>): ReturnType<typeof sourceScrollVideoImage> {
    return await sourceScrollVideoImage(this, ...args);
  }

  /**
   * The BACKGROUND half: generate the clip, decode it, and stage the frames.
   *
   * Three guarantees, because this promise is deliberately not awaited by the
   * build:
   *   • ONE overall deadline, not a sum of per-step ceilings — a step that hangs
   *     under its own timeout would otherwise keep the promise (and the temp dir)
   *     alive indefinitely;
   *   • a total error boundary — it resolves, never rejects;
   *   • the temp workDir is removed on EVERY path, staged or not.
   */
  private async runScrollVideoJob(spec: {
    projectId: string;
    generationId: string;
    containerId: string;
    webOutputDir: string;
    workDir: string;
    imageUrl: string;
    motionPrompt: string;
    abortSignal?: AbortSignal | undefined;
    /** Tally of fal purchases — incremented once the clip actually exists. */
    mediaSpend?: MediaSpendCounts | undefined;
    /** Billing hook — see runGenerationInWarmContainer's spec. */
    onMediaClipGenerated?: (() => void) | undefined;
    onChunk?: ((text: string) => void) | undefined;
  }): Promise<void> {
    return await runScrollVideoJob(this, spec);
  }

  /** The actual produce → guard → stage sequence. See runScrollVideoJob. */
  private async produceAndStageScrollVideo(
    spec: {
      projectId: string;
      generationId: string;
      containerId: string;
      webOutputDir: string;
      workDir: string;
      imageUrl: string;
      motionPrompt: string;
      abortSignal?: AbortSignal | undefined;
      /** Tally of fal purchases — incremented once the clip actually exists. */
      mediaSpend?: MediaSpendCounts | undefined;
      /** Billing hook — see runGenerationInWarmContainer's spec. */
      onMediaClipGenerated?: (() => void) | undefined;
      onChunk?: ((text: string) => void) | undefined;
    },
    ctx: { projectId: string; generationId: string },
  ): Promise<'staged' | 'skipped' | 'failed'> {
    return await produceAndStageScrollVideo(this, spec, ctx);
  }

  /** @see {@link mediaContainerIsLive} — the implementation moved out of this class in T100. */
  async mediaContainerIsLive(...args: Tail<Parameters<typeof mediaContainerIsLive>>): ReturnType<typeof mediaContainerIsLive> {
    return await mediaContainerIsLive(this, ...args);
  }

  /** @see {@link stageMediaFiles} — the implementation moved out of this class in T100. */
  async stageMediaFiles(...args: Tail<Parameters<typeof stageMediaFiles>>): ReturnType<typeof stageMediaFiles> {
    return await stageMediaFiles(this, ...args);
  }

  /** @see {@link persistProjectBrief} — the implementation moved out of this class in T100. */
  private async persistProjectBrief(...args: Tail<Parameters<typeof persistProjectBrief>>): ReturnType<typeof persistProjectBrief> {
    return await persistProjectBrief(this, ...args);
  }

  async stageStarterTemplate(
    containerId: string,
    engine: Lane,
    outputDir: string,
    ctx: { projectId: string; generationId: string; onChunk?: (t: string) => void },
    needsDatabase = false,
    motionLevel: MotionLevel = 'standard',
    adminPanel = false,
  ): Promise<StagePhaseOutput> {
    return await runStagePhase(
      {
        ctx: this.phaseContext(ctx.projectId, { generationId: ctx.generationId }),
        containerId,
        engine,
        outputDir,
        run: ctx,
        needsDatabase,
        motionLevel,
        adminPanel,
      },
      this,
    );
  }

  /** @see {@link stageConversionSourceData} — the implementation moved out of this class in T100. */
  private async stageConversionSourceData(...args: Tail<Parameters<typeof stageConversionSourceData>>): ReturnType<typeof stageConversionSourceData> {
    return await stageConversionSourceData(this, ...args);
  }

  /** @see {@link stageMobileBackendTemplate} — the implementation moved out of this class in T100. */
  private async stageMobileBackendTemplate(...args: Tail<Parameters<typeof stageMobileBackendTemplate>>): ReturnType<typeof stageMobileBackendTemplate> {
    return await stageMobileBackendTemplate(this, ...args);
  }

  /** @see {@link stagePartialApiClient} — the implementation moved out of this class in T100. */
  private async stagePartialApiClient(...args: Tail<Parameters<typeof stagePartialApiClient>>): ReturnType<typeof stagePartialApiClient> {
    return await stagePartialApiClient(this, ...args);
  }

  /** @see {@link isExpoApp} — the implementation moved out of this class in T100. */
  async isExpoApp(...args: Parameters<typeof isExpoApp>): ReturnType<typeof isExpoApp> {
    return await isExpoApp(...args);
  }

  /** @see {@link retargetStrategyCwd} — the implementation moved out of this class in T100. */
  retargetStrategyCwd(...args: Parameters<typeof retargetStrategyCwd>): ReturnType<typeof retargetStrategyCwd> {
    return retargetStrategyCwd(...args);
  }

  /**
   * Resume a project's live preview FROM ITS PERSISTED VOLUME into an
   * already-provisioned warm container: restore /app from the vsl-ws-<id>
   * volume (the same source the generation flow dehydrates to), boot the dev
   * server, and record the running project_containers row. Returns the preview
   * URL (or null if no dev-server strategy matched).
   *
   * This is the volume-faithful resume path: a resumed preview reflects exactly
   * the code the last generation persisted, not a divergent Anton snapshot.
   */
  /**
   * Time one preview/resume phase and log it as a single structured line.
   *
   * WHY: the resume path is a chain of ~6 phases and, until now, logged only
   * `resume_complete` with no durations — so "resume is slow" could not be
   * attributed to a phase without guessing. Every phase emits
   * `{op:'preview.step', step, resume, durationMs}`, which makes one grep over a
   * VPS log a full breakdown. The timing wrapper never swallows: it re-throws
   * after logging, so a failing phase is still timed.
   */
  async timedStep<T>(
    projectId: string,
    step: string,
    resume: boolean,
    fn: () => Promise<T>,
    /**
     * Whether the step's RESULT counts as a success, for steps where "did not
     * throw" is not the same thing as "worked".
     *
     * Added for `provision_app_db`, which logged `ok:true` for a run that
     * applied a schema to Neon and then failed to put the DSN anywhere the app
     * could read it (project 6e418111) — the step returned a value describing
     * that failure and nothing looked at it. Omitted everywhere else, where a
     * throw remains the only failure mode, so those lines are unchanged.
     */
    okOf?: (result: T) => boolean,
  ): Promise<T> {
    return await timedStep(this, projectId, step, resume, fn, okOf);
  }

  /**
   * Open per-project step collectors, keyed by projectId.
   *
   * A Map rather than a field because a service instance handles every project;
   * an entry exists only for the duration of one resume, and its absence is what
   * makes `timedStep` a no-op for the generation path. Concurrent resumes of the
   * SAME project cannot overlap — the resume advisory lock already serialises
   * them — so one entry per project is sufficient.
   */
  readonly resumeTimelines = new Map<string, TimelineEntry[]>();

  /**
   * One side-call recorder per generation, keyed by generationId.
   *
   * ONE, not one per call site, and this is the whole reason it is a map rather
   * than a local: `SideCallRecorder` allocates call indices from -1 downwards to
   * stay clear of the engine's 0..N, and `llm_call_events` is uniquely indexed
   * on (generation_id, call_index). Two independently-constructed recorders in
   * the same generation would BOTH start at -1, and the idempotent ingest would
   * silently drop the collision — losing a paid call while looking like it
   * recorded one.
   */
  readonly pipelineSideCalls = new Map<string, SideCallRecorder>();

  /**
   * generationId → the refinement-ness of that whole generation, latched by its
   * FIRST engine turn.
   *
   * Refinement-ness is a property of the GENERATION, not of a turn. There is no
   * `generations` table to hang it on, so the ledger rows carry it — and every
   * row of one generation has to agree, or the panel's roll-up has to guess.
   * Latching it here is what makes them agree: the first turn decides, every
   * later turn in the same generation (repair rounds, the audit turn) inherits.
   *
   * Cleared by `flushPipelineSideCalls`, which runs on every exit path, so this
   * cannot grow without bound.
   */
  readonly generationRefinementTag = new Map<string, boolean>();

  /**
   * generationIds that have already emitted their `generation_terminal` line.
   *
   * The pipeline's own emit sites and the route-level `ensureGenerationTerminal`
   * net both call `logGenerationTerminal`; this is what keeps the "one line per
   * generation" contract (and the once-per-generation cost reconciliation the
   * same method kicks off) true when both fire.
   */
  readonly terminalEmitted = new Set<string>();

  /** @see {@link resolveRefinementTag} — the implementation moved out of this class in T100. */
  private resolveRefinementTag(...args: Tail<Parameters<typeof resolveRefinementTag>>): ReturnType<typeof resolveRefinementTag> {
    return resolveRefinementTag(this, ...args);
  }

  /** @see {@link logGenerationTerminal} — the implementation moved out of this class in T100. */
  logGenerationTerminal(...args: Tail<Parameters<typeof logGenerationTerminal>>): ReturnType<typeof logGenerationTerminal> {
    return logGenerationTerminal(this, ...args);
  }

  /** @see {@link terminalTotals} — the implementation moved out of this class in T100. */
  private async terminalTotals(...args: Tail<Parameters<typeof terminalTotals>>): ReturnType<typeof terminalTotals> {
    return await terminalTotals(this, ...args);
  }

  /** @see {@link ensureGenerationTerminal} — the implementation moved out of this class in T100. */
  async ensureGenerationTerminal(...args: Tail<Parameters<typeof ensureGenerationTerminal>>): ReturnType<typeof ensureGenerationTerminal> {
    return await ensureGenerationTerminal(this, ...args);
  }

  /** @see {@link sideCallSink} — the implementation moved out of this class in T100. */
  sideCallSink(...args: Tail<Parameters<typeof sideCallSink>>): ReturnType<typeof sideCallSink> {
    return sideCallSink(this, ...args);
  }

  /** @see {@link flushPipelineSideCalls} — the implementation moved out of this class in T100. */
  async flushPipelineSideCalls(...args: Tail<Parameters<typeof flushPipelineSideCalls>>): ReturnType<typeof flushPipelineSideCalls> {
    return await flushPipelineSideCalls(this, ...args);
  }

  /** @see {@link detectResumeLayout} — the implementation moved out of this class in T100. */
  async detectResumeLayout(...args: Tail<Parameters<typeof detectResumeLayout>>): ReturnType<typeof detectResumeLayout> {
    return await detectResumeLayout(this, ...args);
  }

  async hydrateAndBootPreview(
    containerId: string,
    projectId: string,
    userId: string,
    previewPort: number,
    /** Host-published backend port (container :5000) — re-boots a mobile app's companion backend on resume. */
    backendPort?: number,
  ): Promise<string | null> {
    return await hydrateAndBootPreview(this, containerId, projectId, userId, previewPort, backendPort);
  }

  /** @see {@link hydrateAndBootPreviewInner} — the implementation moved out of this class in T100. */
  private async hydrateAndBootPreviewInner(...args: Tail<Parameters<typeof hydrateAndBootPreviewInner>>): ReturnType<typeof hydrateAndBootPreviewInner> {
    return await hydrateAndBootPreviewInner(this, ...args);
  }

  /** @see {@link armMobileLaneWatcher} — the implementation moved out of this class in T100. */
  armMobileLaneWatcher(...args: Tail<Parameters<typeof armMobileLaneWatcher>>): ReturnType<typeof armMobileLaneWatcher> {
    return armMobileLaneWatcher(this, ...args);
  }

  /** @see {@link cancelMobileLaneWatcher} — the implementation moved out of this class in T100. */
  cancelMobileLaneWatcher(...args: Tail<Parameters<typeof cancelMobileLaneWatcher>>): ReturnType<typeof cancelMobileLaneWatcher> {
    return cancelMobileLaneWatcher(this, ...args);
  }

  /** @see {@link failUnbootableWorkspace} — the implementation moved out of this class in T100. */
  async failUnbootableWorkspace(...args: Tail<Parameters<typeof failUnbootableWorkspace>>): ReturnType<typeof failUnbootableWorkspace> {
    return await failUnbootableWorkspace(this, ...args);
  }

  /** @see {@link devServerProcessAlive} — the implementation moved out of this class in T100. */
  private async devServerProcessAlive(...args: Tail<Parameters<typeof devServerProcessAlive>>): ReturnType<typeof devServerProcessAlive> {
    return await devServerProcessAlive(this, ...args);
  }

  /** @see {@link deferUnbootableLatch} — the implementation moved out of this class in T100. */
  async deferUnbootableLatch(...args: Tail<Parameters<typeof deferUnbootableLatch>>): ReturnType<typeof deferUnbootableLatch> {
    return await deferUnbootableLatch(this, ...args);
  }

  /** @see {@link armLatePreviewWatcher} — the implementation moved out of this class in T100. */
  private armLatePreviewWatcher(...args: Tail<Parameters<typeof armLatePreviewWatcher>>): ReturnType<typeof armLatePreviewWatcher> {
    return armLatePreviewWatcher(this, ...args);
  }

  /**
   * Apply the generated Drizzle schema to the app's OWN Neon branch and make the
   * branch connection string available to the running dev server.
   *
   * WHY THIS EXISTS: the db_schema agent designs the schema and the engine writes
   * `src/db/schema.ts`, and a per-app Neon branch is created up front
   * (`branchCreateForApp`), but until now NOTHING pushed the schema to that
   * branch. A Neon branch is a copy of its parent, which has none of the app's
   * freshly-designed tables — so every generated Route Handler that queries a
   * table 500s at runtime with `relation "<table>" does not exist`, and the
   * preview looks fine only until you open a DB-backed page. The ENGINE cannot do
   * this itself: its subprocess env SCRUBS `DATABASE_URL` (a platform secret), so
   * `drizzle-kit push` from inside the LLM loop has no DSN. core-services holds
   * the authoritative branch DSN, so it applies the schema here — deterministic,
   * outside the LLM loop, once codegen is done and right before the dev server
   * boots.
   *
   * It also writes the branch DSN into `/app/.env.local` so `next dev` picks it
   * up (Next.js auto-loads `.env.local` from the server cwd), guaranteeing the
   * running app connects to ITS OWN branch regardless of whether the out-of-image
   * entrypoint exports `DATABASE_URL` — which is exactly "the project uses that
   * project's specific keys in the .env".
   *
   * Best-effort + idempotent: a static (no-schema) app is a no-op; an apply failure
   * is logged loudly but never fails the preview boot; re-running is safe.
   *
   * VERIFIED, NOT ASSUMED (FIX-G). The apply is no longer "run drizzle-kit push and
   * believe its exit code". Production produced an app whose Neon branch had ZERO
   * tables while `.vessel-schema-hash` recorded a successful apply, so every resume
   * skipped the push forever and the site looked fine (every loader catches and
   * returns []). The push is now followed by a HOST-SIDE check of
   * `information_schema.tables`, with an offline-DDL + host-side-apply fallback when
   * the tables really are missing, and the resume marker is written ONLY when the
   * check passes. schema-apply.ts holds the mechanism and the full analysis.
   *
   * NOTE (infra): `drizzle-kit push` connects to Neon over Postgres/TLS (5432),
   * whereas the app's runtime `@neondatabase/serverless` driver uses HTTPS (443).
   * If the sandbox egress allowlist does not permit 5432 the in-container push
   * cannot land — which is why the fallback path deliberately runs from
   * core-services (unrestricted egress) instead of retrying inside the container.
   *
   * Returns whether the app is a candidate for the one-time auto-seed; the caller
   * runs that AFTER the dev server is ready (the seed route needs the app running).
   */
  async provisionAppDatabase(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    workDir: string,
    resume = false,
  ): Promise<{
    seedPending: boolean;
    /**
     * Whether this app actually ended this call with a REAL, verified database —
     * i.e. a `pgTable` schema exists AND it is confirmed applied to a live Neon
     * branch (or a resume proved the previously-applied schema is still fresh).
     * Surfaced (night3/admin-db-precedence, 2026-08-05) so the post-generation
     * chat message can tell an admin-panel build that never got a real database
     * apart from one that did — see `bootPreviewBestEffort`'s
     * `onDbProvisionOutcome` callback, which is how this reaches
     * `finalizeGeneration` and, from there, the route.
     *
     * As of night3/env-injection-truth this ALSO requires the DSN to be in the
     * app's `.env.local`. A branch with tables the app cannot connect to is not
     * a provisioned database — it is the exact state project 6e418111 shipped in.
     */
    dbProvisioned: boolean;
    /**
     * Did the `.env.local` write for this call actually land?
     *
     * `null` when no write was attempted (no schema, no real Neon branch, or a
     * resume that proved the DSN was already on disk) — those are legitimate
     * no-ops, not failures. `false` is the one value that must never be reported
     * as a successful step: it means the app is holding a database handle it
     * cannot use. `timedStep`'s `ok` reads exactly this.
     */
    envInjected: boolean | null;
  }> {
    return await provisionAppDatabase(this, exec, projectId, workDir, resume);
  }

  /** @see {@link reapplySchemaAfterModelEdit} — the implementation moved out of this class in T100. */
  async reapplySchemaAfterModelEdit(...args: Tail<Parameters<typeof reapplySchemaAfterModelEdit>>): ReturnType<typeof reapplySchemaAfterModelEdit> {
    return await reapplySchemaAfterModelEdit(this, ...args);
  }

  /** @see {@link readDsnFromEnvFile} — the implementation moved out of this class in T100. */
  private async readDsnFromEnvFile(...args: Tail<Parameters<typeof readDsnFromEnvFile>>): ReturnType<typeof readDsnFromEnvFile> {
    return await readDsnFromEnvFile(this, ...args);
  }

  /** @see {@link provisionAdminContentFromEnvFile} — the implementation moved out of this class in T100. */
  private async provisionAdminContentFromEnvFile(...args: Tail<Parameters<typeof provisionAdminContentFromEnvFile>>): ReturnType<typeof provisionAdminContentFromEnvFile> {
    return await provisionAdminContentFromEnvFile(this, ...args);
  }

  /** @see {@link bootPreviewBestEffort} — the implementation moved out of this class in T100. */
  async bootPreviewBestEffort(...args: Tail<Parameters<typeof bootPreviewBestEffort>>): ReturnType<typeof bootPreviewBestEffort> {
    return await bootPreviewBestEffort(this, ...args);
  }

  /** @see {@link writeCompanionApiEnv} — the implementation moved out of this class in T100. */
  async writeCompanionApiEnv(...args: Tail<Parameters<typeof writeCompanionApiEnv>>): ReturnType<typeof writeCompanionApiEnv> {
    return await writeCompanionApiEnv(this, ...args);
  }

  /** @see {@link bootMobileBackendBestEffort} — the implementation moved out of this class in T100. */
  async bootMobileBackendBestEffort(...args: Tail<Parameters<typeof bootMobileBackendBestEffort>>): ReturnType<typeof bootMobileBackendBestEffort> {
    return await bootMobileBackendBestEffort(this, ...args);
  }

  /** @see {@link provisionMobileBackend} — the implementation moved out of this class in T100. */
  private async provisionMobileBackend(...args: Tail<Parameters<typeof provisionMobileBackend>>): ReturnType<typeof provisionMobileBackend> {
    return await provisionMobileBackend(this, ...args);
  }

  /** @see {@link waitForDevServerReady} — the implementation moved out of this class in T100. */
  async waitForDevServerReady(...args: Tail<Parameters<typeof waitForDevServerReady>>): ReturnType<typeof waitForDevServerReady> {
    return await waitForDevServerReady(this, ...args);
  }

  /** @see {@link seedResumeNodeModulesFromTemplate} — the implementation moved out of this class in T100. */
  async seedResumeNodeModulesFromTemplate(...args: Tail<Parameters<typeof seedResumeNodeModulesFromTemplate>>): ReturnType<typeof seedResumeNodeModulesFromTemplate> {
    return await seedResumeNodeModulesFromTemplate(this, ...args);
  }

  /** @see {@link pickTemplateForWorkspace} — the implementation moved out of this class in T100. */
  pickTemplateForWorkspace(...args: Tail<Parameters<typeof pickTemplateForWorkspace>>): ReturnType<typeof pickTemplateForWorkspace> {
    return pickTemplateForWorkspace(this, ...args);
  }

  /** @see {@link reconcileResumeNodeModules} — the implementation moved out of this class in T100. */
  async reconcileResumeNodeModules(...args: Tail<Parameters<typeof reconcileResumeNodeModules>>): ReturnType<typeof reconcileResumeNodeModules> {
    return await reconcileResumeNodeModules(this, ...args);
  }

  /** @see {@link installResumeDeltaPackages} — the implementation moved out of this class in T100. */
  async installResumeDeltaPackages(...args: Tail<Parameters<typeof installResumeDeltaPackages>>): ReturnType<typeof installResumeDeltaPackages> {
    return await installResumeDeltaPackages(this, ...args);
  }

  /** @see {@link materializeNodeModulesIfSymlinked} — the implementation moved out of this class in T100. */
  async materializeNodeModulesIfSymlinked(...args: Tail<Parameters<typeof materializeNodeModulesIfSymlinked>>): ReturnType<typeof materializeNodeModulesIfSymlinked> {
    return await materializeNodeModulesIfSymlinked(this, ...args);
  }

  /** @see {@link launchSupervisedDevServer} — the implementation moved out of this class in T100. */
  async launchSupervisedDevServer(...args: Parameters<typeof launchSupervisedDevServer>): ReturnType<typeof launchSupervisedDevServer> {
    return await launchSupervisedDevServer(...args);
  }

  /** @see {@link provisionDevWorkspace} — the implementation moved out of this class in T100. */
  async provisionDevWorkspace(...args: Tail<Parameters<typeof provisionDevWorkspace>>): ReturnType<typeof provisionDevWorkspace> {
    return await provisionDevWorkspace(this, ...args);
  }

  /** @see {@link reachableHost} — the implementation moved out of this class in T100. */
  async reachableHost(...args: Tail<Parameters<typeof reachableHost>>): ReturnType<typeof reachableHost> {
    return await reachableHost(this, ...args);
  }

  /** @see {@link probeHealthPath} — the implementation moved out of this class in T100. */
  private async probeHealthPath(...args: Parameters<typeof probeHealthPath>): ReturnType<typeof probeHealthPath> {
    return await probeHealthPath(...args);
  }

  /** @see {@link probePreviewPortHealthy} — the implementation moved out of this class in T100. */
  async probePreviewPortHealthy(...args: Tail<Parameters<typeof probePreviewPortHealthy>>): ReturnType<typeof probePreviewPortHealthy> {
    return await probePreviewPortHealthy(this, ...args);
  }

  /** @see {@link probeBackendHealthy} — the implementation moved out of this class in T100. */
  async probeBackendHealthy(...args: Parameters<typeof probeBackendHealthy>): ReturnType<typeof probeBackendHealthy> {
    return await probeBackendHealthy(...args);
  }

  /** @see {@link earlyRegisterPreviewWhenHealthy} — the implementation moved out of this class in T100. */
  private earlyRegisterPreviewWhenHealthy(...args: Tail<Parameters<typeof earlyRegisterPreviewWhenHealthy>>): ReturnType<typeof earlyRegisterPreviewWhenHealthy> {
    return earlyRegisterPreviewWhenHealthy(this, ...args);
  }

  /** @see {@link readDevLogTail} — the implementation moved out of this class in T100. */
  async readDevLogTail(...args: Tail<Parameters<typeof readDevLogTail>>): ReturnType<typeof readDevLogTail> {
    return await readDevLogTail(this, ...args);
  }

  /** @see {@link extractMissingModules} — the implementation moved out of this class in T100. */
  extractMissingModules(...args: Tail<Parameters<typeof extractMissingModules>>): ReturnType<typeof extractMissingModules> {
    return extractMissingModules(this, ...args);
  }

  /** @see {@link basePackageName} — the implementation moved out of this class in T100. */
  private basePackageName(...args: Parameters<typeof basePackageName>): ReturnType<typeof basePackageName> {
    return basePackageName(...args);
  }

  /** @see {@link ensureCompatibleDeps} — the implementation moved out of this class in T100. */
  async ensureCompatibleDeps(...args: Tail<Parameters<typeof ensureCompatibleDeps>>): ReturnType<typeof ensureCompatibleDeps> {
    return await ensureCompatibleDeps(this, ...args);
  }

  /** @see {@link healGeneratedImports} — the implementation moved out of this class in T100. */
  async healGeneratedImports(...args: Tail<Parameters<typeof healGeneratedImports>>): ReturnType<typeof healGeneratedImports> {
    return await healGeneratedImports(this, ...args);
  }

  /** @see {@link healTailwindV4Theme} — the implementation moved out of this class in T100. */
  async healTailwindV4Theme(...args: Tail<Parameters<typeof healTailwindV4Theme>>): ReturnType<typeof healTailwindV4Theme> {
    return await healTailwindV4Theme(this, ...args);
  }

  /** @see {@link healExpoEntryRoute} — the implementation moved out of this class in T100. */
  async healExpoEntryRoute(...args: Tail<Parameters<typeof healExpoEntryRoute>>): ReturnType<typeof healExpoEntryRoute> {
    return await healExpoEntryRoute(this, ...args);
  }

  /** @see {@link ensureExpoProjectLocalEntry} — the implementation moved out of this class in T100. */
  async ensureExpoProjectLocalEntry(...args: Tail<Parameters<typeof ensureExpoProjectLocalEntry>>): ReturnType<typeof ensureExpoProjectLocalEntry> {
    return await ensureExpoProjectLocalEntry(this, ...args);
  }

  /** @see {@link releaseProjectContainer} — the implementation moved out of this class in T100. */
  async releaseProjectContainer(...args: Tail<Parameters<typeof releaseProjectContainer>>): ReturnType<typeof releaseProjectContainer> {
    return await releaseProjectContainer(this, ...args);
  }

  /** @see {@link cancelGeneration} — the implementation moved out of this class in T100. */
  async cancelGeneration(...args: Tail<Parameters<typeof cancelGeneration>>): ReturnType<typeof cancelGeneration> {
    return await cancelGeneration(this, ...args);
  }

  /** @see {@link getActiveGenerationForProject} — the implementation moved out of this class in T100. */
  async getActiveGenerationForProject(...args: Tail<Parameters<typeof getActiveGenerationForProject>>): ReturnType<typeof getActiveGenerationForProject> {
    return await getActiveGenerationForProject(this, ...args);
  }

  /** @see {@link cancelEnginePipeline} — the implementation moved out of this class in T100. */
  async cancelEnginePipeline(...args: Tail<Parameters<typeof cancelEnginePipeline>>): ReturnType<typeof cancelEnginePipeline> {
    return await cancelEnginePipeline(this, ...args);
  }

  /** @see {@link abortAgentSessions} — the implementation moved out of this class in T100. */
  private async abortAgentSessions(...args: Tail<Parameters<typeof abortAgentSessions>>): ReturnType<typeof abortAgentSessions> {
    return await abortAgentSessions(this, ...args);
  }

  /** @see {@link scheduleCancelEscalation} — the implementation moved out of this class in T100. */
  private scheduleCancelEscalation(...args: Tail<Parameters<typeof scheduleCancelEscalation>>): ReturnType<typeof scheduleCancelEscalation> {
    return scheduleCancelEscalation(this, ...args);
  }

  /** @see {@link escalateCancelIfStillRunning} — the implementation moved out of this class in T100. */
  private async escalateCancelIfStillRunning(...args: Tail<Parameters<typeof escalateCancelIfStillRunning>>): ReturnType<typeof escalateCancelIfStillRunning> {
    return await escalateCancelIfStillRunning(this, ...args);
  }


  /** @see {@link getProjectIdForGeneration} — the implementation moved out of this class in T100. */
  async getProjectIdForGeneration(...args: Tail<Parameters<typeof getProjectIdForGeneration>>): ReturnType<typeof getProjectIdForGeneration> {
    return await getProjectIdForGeneration(this, ...args);
  }



  /** @see {@link detectWorkspaceStack} — the implementation moved out of this class in T100. */
  async detectWorkspaceStack(...args: Tail<Parameters<typeof detectWorkspaceStack>>): ReturnType<typeof detectWorkspaceStack> {
    return await detectWorkspaceStack(this, ...args);
  }

  /** @see {@link inspectAppDir} — the implementation moved out of this class in T100. */
  async inspectAppDir(...args: Tail<Parameters<typeof inspectAppDir>>): ReturnType<typeof inspectAppDir> {
    return await inspectAppDir(this, ...args);
  }

  /** @see {@link waitForDevServer} — the implementation moved out of this class in T100. */
  async waitForDevServer(...args: Tail<Parameters<typeof waitForDevServer>>): ReturnType<typeof waitForDevServer> {
    return await waitForDevServer(this, ...args);
  }



  /** @see {@link downloadFileFromContainer} — the implementation moved out of this class in T100. */
  private async downloadFileFromContainer(...args: Parameters<typeof downloadFileFromContainer>): ReturnType<typeof downloadFileFromContainer> {
    return await downloadFileFromContainer(...args);
  }
}
