
// Sandbox pipeline service — orchestrates the code-generated → running container flow.

import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/index.js';
import type { StorageService } from './storage.service.js';
import type { ContainerService, WarmContainerPool } from './container.service.js';
import { isBuiltin } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import {
  resolveImageAssets,
  renderImageAssetsPrompt,
  searchImageCandidates,
  triggerChosenDownload,
  type ImageAsset,
  type UnsplashPhoto,
} from '../images/index.js';
import {
  briefRequestsVideo,
  downloadToFile,
  generateHeroImage,
  HERO_IMAGE_DOWNLOAD_TIMEOUT_MS,
  pickCameraMove,
  withNoCuts,
  renderChoreography,
  resolveChoreography,
  resolveFfmpegPath,
  planHeroImageSource,
  planMediaIntent,
  renderScrollVideoPrompt,
  resolveScrollVideo,
  type ScrollVideoAsset,
} from '../media/index.js';
import { askImageChoice } from '../generation/questions/image-choice.js';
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
  type MediaSpendPrices,
  type RunTokenTotals,
} from './run-cost.js';

/**
 * Prices for a context that buys no media — the per-ENGINE cost, which is
 * OpenRouter spend only. fal spend belongs to the generation, not to an engine
 * turn, and is added once when the run total is assembled.
 */
const MEDIA_PRICES_NONE: MediaSpendPrices = { videoUsdPerClip: 0, imageUsdPerImage: 0 };
import type { QuestionEmitter } from '../generation/questions/pre-build-gate.js';
import { matchScene, renderSceneMatchPrompt, type SceneMatch } from './scene-catalog.js';
import {
  VERIFY_BUILD_INSTRUCTION,
  VERIFY_DIST_DIR,
  buildVerifyDistCleanupCommand,
  buildProdChunksProbeCommand,
  buildLiveDistResetCommand,
  sawProdChunksInLiveDist,
} from './verify-build.js';
import { GenerationCancelRegistry } from './cancel-registry.js';
import {
  pinDevServerToInternalPort,
  applyDevServerAllowedHosts,
  deriveFrameworkHint,
  appHealthPath,
  detectClonedRepoRunner,
  type DevServerStrategy,
  type FrameworkHint,
} from './dev-server.strategy.js';
import {
  describeRecipe,
  detectStack,
  type StackDetection,
} from './stack-detector.js';
import { introspectRuntime, type IntrospectPhase, type RuntimeInfo } from './runtime-introspector.js';
import { buildCleanEnvDetachedCommand } from './install-runner.js';
import { VolumeService } from './volume.service.js';
import {
  EXPO_WEB_TRIO,
  buildDeltaInstallScript,
  buildDeltaListScript,
  buildMissingProbeScript,
  buildSymlinkFarmScript,
  collectDeclaredDeps,
  deltaInstallOk,
  farmOk,
  parseDeltaNewPackages,
  parseMissingNames,
  planResumeDeps,
} from './resume-deps.js';
import {
  applySchemaWithVerification,
  buildAppliedGuardCmd,
  buildSchemaReadCmd,
  createSchemaDb,
  reapplySchemaIfChanged,
  seedAppOnce,
  verifyMarkerAgainstLiveDb,
  SCHEMA_APPLIED_MARKER,
  SEED_TIMEOUT_MS,
  type SchemaColumnDb,
  type SchemaDb,
} from './schema-apply.js';
import {
  createAdminContentDb,
  provisionAdminContent,
  type AdminContentDb,
} from './admin-content/admin-content-provision.js';
import { auditResumeSessionId, contextTokensFromCalls } from './audit-session.js';
import {
  decideRefineSessionReuse,
  sameInvocationResumeSessionId,
  type SessionReuseDecision,
} from './session-reuse.js';
import {
  runCleanBuildGate,
  renderRepairPrompt,
  renderUnresolvedSummary,
  renderUnreachableRouteWarning,
  truncatedTurnFinding,
  type CleanBuildResult,
  type CleanBuildFinding,
  type RepairPromptContext,
} from './clean-build-gate.js';
import {
  TEMPLATES_ROOT,
  buildPageWiringProbe,
  parsePageWiringProbe,
  pageWiringFinding,
  shouldCheckPageWiring,
} from './page-wiring-gate.js';
import {
  buildImageUsageProbe,
  imageUsageFinding,
  parseImageUsageProbe,
  shouldCheckImageUsage,
} from './image-usage-gate.js';
import {
  TS_ONLY_SERVER_RULE,
  buildTsOnlyProbe,
  parseTsOnlyProbe,
  renderTsOnlyRepairPrompt,
  serverJsOffenders,
  shouldCheckTsOnly,
  tsOnlyFinding,
  tsOnlyGateWorkspaces,
} from './ts-only-gate.js';
import { requiresDevServerRestart, ChangedFileTracker } from './dev-server-restart.js';
import { SideCallRecorder, type SpendStage } from '../usage/side-call-recorder.js';
import { reconcileProviderCostsInBackground } from '../usage/cost-reconciliation.js';
import {
  buildProbeCommand,
  parseProbeReport,
  evaluateVisualVerify,
  renderVisualRepairPrompt,
  renderVisionPrompt,
  parseVisionVerdict,
  visualVerifyRequired,
  type VisionVerdict,
} from './visual-verify.js';
import {
  buildSceneBaselineCommand,
  evaluateSceneBaseline,
  parseSceneBaselineOutput,
  renderSceneBaselineSummary,
} from './scene-baseline.js';
import { describeImages, type RecordedUsage } from '../generation/openrouter.client.js';
import {
  buildAppCredentials,
  buildCredentialsEnvScript,
  renderCredentialsPromptBlock,
  type AppCredentials,
} from './app-credentials.js';
import { buildEnvMergeCommand, envWriteVerified } from './env-file-write.js';
import {
  renderPlanPrompt,
  parsePlanResponse,
  renderBuildAfterPlanPreamble,
} from './plan-phase.js';
import {
  summarizeTimeline,
  renderTimeline,
  type TimelineEntry,
} from './resume-timeline.js';
import {
  backendPresenceScript,
  parseBackendPresence,
  backendLogTailScript,
  classifyBackendFailure,
  renderBackendRepairPrompt,
  renderBackendDownWarning,
  buildBackendPortFreeScript,
  parseFreedPids,
  backendPortInUse,
  lastLaunchSlice,
  BACKEND_INTERNAL_PORT,
} from './backend-health.js';

/**
 * How long the companion backend gets to answer before we treat it as failed.
 *
 * Generous: a cold `tsx` start plus a Drizzle connection over TLS to a Neon
 * branch is genuinely slow inside gVisor, and calling a healthy-but-slow backend
 * dead would send a repair turn after a server that was about to come up.
 */
const BACKEND_READY_TIMEOUT_MS = 90_000;

/**
 * opencode's built-in read-only planning agent.
 *
 * Read-only is the whole point: the plan turn must not start writing files, and
 * this agent's own permissions enforce that rather than relying on the prompt
 * asking nicely.
 */
const PLAN_AGENT = 'plan';

/**
 * Call-index band for the plan turn's ledger rows.
 *
 * The ledger is uniquely indexed on (generation_id, call_index) and both the
 * plan turn and the build turn number their own calls from 0. Without a band,
 * one set is silently discarded by the ON CONFLICT DO NOTHING ingest — which
 * looks exactly like the planning turn being free.
 */
const PLAN_CALL_INDEX_BASE = 1_000_000;

/** How many of the probe's screenshots the vision critique looks at. */
const VISION_MAX_SCREENSHOTS = 2;

/** Refuse a screenshot larger than this rather than pull it into memory. */
const VISION_MAX_SCREENSHOT_BYTES = 3_000_000;

/** How often to re-probe while waiting. Cheap — it is a loopback fetch. */
const BACKEND_POLL_INTERVAL_MS = 1_500;
import { collectDeadFormAudit } from './dead-form-audit.js';
import { effectiveMotionLevel } from './three-d-intent.js';
import {
  buildDataIntentQuestion,
  dataIntentDirective,
  dataIntentNeedsDatabase,
  dataIntentNeedsAdminPanel,
  readDataIntentMode,
  type DataIntentMode,
} from '../generation/questions/data-intent.js';
import type { Question } from '../generation/questions/questions.types.js';
import { buildProjectContextPrimer } from './project-context.js';
import { OpencodeClient } from '../controller/opencode-client.js';
/** Lane label carried through the pipeline; renamed from the retired engine names in T016. */
export type Lane = 'web' | 'mobile';
import { resolveSandboxContainer, MOBILE_DEV_SERVER_PORT } from './container-launcher.js';
import {
  checkComposeEnforcement,
  checkOfflineAssets,
  formatGateFindings,
  type MotionGateSourceFile,
} from './motion-gates.js';
import { checkCinematicQuality, formatCinematicFindings } from './cinematic-gate.js';
import {
  buildBackendUrl,
  buildPreviewUrl,
  buildMobilePreviewUrl,
} from '../../utils/preview-url.util.js';
import {
  buildLayoutMarkerReadScript,
  buildLayoutMarkerWriteScript,
  buildLayoutReindexScript,
  buildPlanScript,
  classifyRestructureOutcome as classifyOutcome,
  parseLayoutMarker,
  planRestructure,
  type RestructurePlan,
} from './workspace-layout.js';
import type { ContainerState } from './sandbox.types.js';

/**
 * Which preview a boot owns inside a DUAL web+mobile container. Both lanes run in
 * the SAME container at the same time, each on its own container port and behind
 * its own public host — see bootPreviewBestEffort's `lane` parameter.
 */
export type PreviewLane = 'web' | 'mobile';

/**
 * A workspace has nothing this platform knows how to boot.
 *
 * `chooseDevServer` NEVER throws — when no strategy matches it returns the inert
 * `{ command: '', label: 'none' }` shape, and `bootPreviewBestEffort` used to
 * turn that into a bare `null`. The caller could not tell that apart from
 * "the preview is merely slow / this lane has no preview", so it logged a warning
 * and reported SUCCESS: the container was recorded running, no project row ever
 * reached a terminal state, and the client sat on "Starting your preview…"
 * forever (the observed infinite-boot loop on partial/import runs that were
 * killed mid-generation).
 *
 * This error is that missing signal — a discriminable, terminal "there is nothing
 * to boot here". It is thrown on BOTH the resume and the generation path: every
 * generation caller already wraps the boot in a try/catch, and a typed throw
 * carries strictly more information than the silent `null` it replaced.
 */
export class WorkspaceNotBootableError extends Error {
  /** Tag for structural (cross-realm-safe) discrimination, not just `instanceof`. */
  readonly kind = 'workspace_not_bootable' as const;

  constructor(
    readonly projectId: string,
    readonly workDir: string,
  ) {
    super(
      `no dev-server strategy matched in ${workDir} for project ${projectId} — ` +
        `the workspace has nothing bootable (a generation that never produced a runnable app)`,
    );
    this.name = 'WorkspaceNotBootableError';
  }
}

/** True for the tagged unbootable-workspace signal, however it crossed a boundary. */
export function isWorkspaceNotBootableError(err: unknown): err is WorkspaceNotBootableError {
  return (
    err instanceof WorkspaceNotBootableError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { kind?: unknown }).kind === 'workspace_not_bootable')
  );
}

import { runAstraOverHttp } from '../controller/index.js';
import type { AstraPlatform, AstraOutcome } from '../controller/index.js';
import type { AstraCallEvent } from '../controller/types.js';
import { NeonClient } from '../neon/neon.client.js';
import { buildTarArchive, type TarEntry } from '../figma/figma.service.js';
import type { FigmaService } from '../figma/figma.service.js';
import type { AttachmentService } from '../generation/attachment.service.js';
import type { AttachmentRecord } from '../generation/attachment.repository.js';
import type { ProjectsRepository } from '../project/project.repository.js';
import type { LlmUsageRepository, LlmCallRow } from '../usage/llm-usage.repository.js';
import type { ProjectEngine } from '../project/types/project.types.js';
import type { ConfirmedSpec, PartialScope } from '../generation/types/partial-gen.types.js';
import { buildExistingCodeContext } from '../generation/partial/existing-context.js';
import { cloneUserRepository, type ContainerExec } from '../ingestion/repo-clone.util.js';
import { createContainerFileSystem } from '../ingestion/container-fs.js';
import { analyzeRepository } from '../ingestion/analyzer.js';
import type { AnalysisResult } from '../ingestion/types.js';
import { sampleDesignFiles, sampleSourceDataFiles, type SampledFile } from '../ingestion/design-sampler.js';
import { SOURCE_DATA_STAGE_DIR } from '../conversion/prompt-builder.js';
import { publishPreviewReadiness } from './preview-readiness.js';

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

/**
 * Known-compatible versions for packages the preview self-heal installs. A bare
 * `npm install <pkg>` resolves to `latest`, whose newest major can break against
 * the API the code generator emits. Pin those here.
 *
 * - zustand: codegen emits the v4 store API —
 *   `create<T>()(persist(..., { storage: createJSONStorage(() => localStorage) }))`.
 *   zustand v5 reworked exports/peer requirements and breaks that import in a
 *   Next.js 14 build, so pin to the last stable v4. Update deliberately if the
 *   generator is moved to the v5 API.
 */
const PINNED_HEAL_DEP_VERSIONS: Record<string, string> = {
  zustand: '4.5.5',
};

/**
 * Node scanner run INSIDE the container to install undeclared dependencies. It
 * walks the app source, extracts bare import specifiers, resolves each to its
 * base package name (`@scope/pkg/sub` → `@scope/pkg`, `pkg/sub` → `pkg`), skips
 * relative/absolute/`@/`-alias paths and always-present packages, and
 * `npm install`s any that are missing from node_modules — pinning the ones in
 * `__PIN__` to a known-compatible version. Package names are validated against a
 * strict npm-name regex before they ever reach `npm install`. Delivered base64
 * to sidestep shell-escaping the regex. Emits `INSTALLED <spec>` /
 * `INSTALL_FAILED <spec>` lines the caller parses.
 *
 * `__INSTALL__` is the routing switch (see buildDepScanScript): `false` makes this
 * a pure SCAN — it still prints `INSTALL_MISSING <spec>` for every gap but never
 * runs npm, so the host can install through the resume delta prefix instead of
 * writing into a node_modules that is a symlink/farm over the read-only template.
 */
const DEP_SCAN_SCRIPT = `
const fs = require('fs'), path = require('path'), cp = require('child_process');
const PIN = __PIN__;
const APP_DIR = __APPDIR__;
// Always-present framework packages PLUS every Node built-in (path, url, fs, os,
// http, ...). Without the built-ins a bare \`import 'path'\` was scanned as a
// missing npm package and \`npm install path\` was attempted and failed
// (preview_dep_scan_all_failed). node:-prefixed specs are already rejected by
// NAME_RE (the colon), so only the bare built-ins needed excluding here.
const BUILTIN = new Set(['next', 'react', 'react-dom', ...require('module').builtinModules]);
const NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\\/)?[a-z0-9][a-z0-9._-]*$/;
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', '.turbo', 'coverage', '.vercel']);
// A nested package.json is a SEPARATE npm workspace: node resolves its imports
// against ITS node_modules, not this one, so its files must not be scanned here.
// Without this, every full-stack mobile project scanned /app/server/src (the
// companion Fastify backend) against the Expo app's node_modules and reported
// fastify, @fastify/cors, drizzle-orm, @neondatabase/serverless, zod and
// drizzle-kit as "missing" — the backend template's entire dependency set.
// Generation 9dd12d42 then tried to install all six into the APP's delta prefix
// (resume_delta_install_failed → preview_dep_scan_via_delta ok:false). Had it
// SUCCEEDED it would have been worse: six backend packages spliced into the
// Expo app's symlink farm, a second copy of shared deps at a different realpath.
function isNestedWorkspace(p) {
  try { return fs.existsSync(path.join(p, 'package.json')); } catch (e) { return false; }
}
function walk(dir, acc) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!isNestedWorkspace(p)) walk(p, acc); }
    else if (/\\.(tsx?|jsx?|mjs|cjs)$/.test(e.name)) acc.push(p);
  }
  return acc;
}
// Walk the WHOLE app tree (skipping vendored/build dirs) so an undeclared bare
// import anywhere — src/store, src/hooks, lib/, etc. — is caught, not just the
// few hardcoded roots an app might not use.
const files = fs.existsSync(APP_DIR) ? walk(APP_DIR, []) : [];
const mods = new Set();
const re = /(?:from|require\\(|import\\()\\s*['"]([^'"]+)['"]/g;
for (const f of files) {
  let s; try { s = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
  let m;
  while ((m = re.exec(s)) !== null) {
    const spec = m[1];
    if (!spec || spec[0] === '.' || spec[0] === '/' || spec.startsWith('@/')) continue;
    const pkg = spec[0] === '@' ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
    // BUILTIN is the ONLY exclusion set — it already contains every Node built-in
    // (see above). A second set was referenced here but never declared, so this
    // line threw ReferenceError on the FIRST non-framework import of every app,
    // killing the scanner before SCAN_DONE and silently disabling this whole pass
    // (the caller parses for INSTALLED/INSTALL_FAILED; a crash produces neither).
    if (pkg && NAME_RE.test(pkg) && !BUILTIN.has(pkg)) mods.add(pkg);
  }
}
for (const pkg of mods) {
  if (fs.existsSync(path.join(APP_DIR, 'node_modules', pkg))) continue;
  const spec = PIN[pkg] ? pkg + '@' + PIN[pkg] : pkg;
  console.log('INSTALL_MISSING ' + spec);
  // Scan-only: the host installs these through the delta prefix instead, because
  // node_modules here is a symlink/farm over the read-only baked template.
  if (!__INSTALL__) continue;
  try { cp.execSync('npm install ' + spec, { cwd: APP_DIR, stdio: ['ignore', 'ignore', 'pipe'] }); console.log('INSTALLED ' + spec); }
  catch (e) {
    // Capture WHY npm failed (registry/network/EACCES) so a wholesale failure is
    // diagnosable instead of an opaque list. Collapse to one capped line; the
    // caller still parses the bare 'INSTALL_FAILED <spec>' prefix.
    const reason = String((e && e.stderr) || (e && e.message) || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
    console.log('INSTALL_FAILED ' + spec + (reason ? ' :: ' + reason : ''));
  }
}
console.log('SCAN_DONE');
`;

/**
 * Materialize DEP_SCAN_SCRIPT for one workspace.
 *
 * `install: true`  — the scanner npm-installs each gap itself, inside the app.
 *                    Only correct when node_modules is a REAL, writable tree.
 * `install: false` — report-only: the scanner prints `INSTALL_MISSING <spec>` and
 *                    stops there, so the host can install through the resume delta
 *                    prefix and re-splice the symlink farm. This is the mode used
 *                    whenever node_modules is a symlink/farm over the read-only
 *                    baked template, where an in-app `npm install` would reify
 *                    over the farm and re-download the whole tree.
 */
export function buildDepScanScript(args: { workDir: string; install: boolean }): string {
  return DEP_SCAN_SCRIPT.replace('__PIN__', JSON.stringify(PINNED_HEAL_DEP_VERSIONS))
    .replace('__APPDIR__', JSON.stringify(args.workDir))
    .replace('__INSTALL__', args.install ? 'true' : 'false');
}

/**
 * Specs the scanner reported as missing. Returns null when `SCAN_DONE` is absent
 * (a crashed / truncated scan) so a broken scan can never read as "nothing
 * missing" — that is exactly how the NODE_BUILTINS ReferenceError hid for so long.
 */
export function parseScannedMissingSpecs(raw: string): string[] | null {
  if (!raw.includes('SCAN_DONE')) return null;
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = /^INSTALL_MISSING\s+(\S+)$/.exec(line.trim());
    if (m && m[1] && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

// In-container heal for the generated app's BROKEN module imports — the #1 cause
// of a dev-server 500 / blank preview. The LLM frequently emits `@/`-aliased
// imports that either (a) have the WRONG CASING — e.g. `@/components/ui/Button`
// when the real shadcn file is `button.tsx`, which resolves on a case-insensitive
// macOS box but 404s on the case-sensitive Linux container — or (b) point at a
// module it never generated (`@/lib/schemas`, `@/components/ui/Link`). Both make
// `next dev` throw "Module not found" and 500 every request. Runs after deps are
// installed and BEFORE the dev server boots: rewrites case-mismatched specifiers
// to the real file's casing (only a single unambiguous match, only for imports
// that don't already resolve), and stubs the truly-missing modules with a
// permissive placeholder so the app COMPILES and renders instead of crashing.
// Best-effort: only ever touches non-resolving imports + creates files at paths
// that don't exist, so a working app is left untouched. `@/` aliases `src/`.
const IMPORT_HEAL_SCRIPT = `
const fs = require('fs'), path = require('path');
const APP_DIR = __APPDIR__;
const SRC = path.join(APP_DIR, 'src');
const SKIP = new Set(['node_modules','.next','.git','dist','build','.turbo','coverage','.vercel']);
const SRC_RE = /\\.(tsx?|jsx?|mjs|cjs)$/;
const EXTS = ['','.tsx','.ts','.jsx','.js','.mjs','.cjs','/index.tsx','/index.ts','/index.jsx','/index.js'];
function walk(dir, acc) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (SRC_RE.test(e.name)) acc.push(p);
  }
  return acc;
}
function resolvesAt(base) {
  for (const e of EXTS) { try { if (fs.statSync(base + e).isFile()) return true; } catch (x) {} }
  return false;
}
// Re-case a path under SRC segment-by-segment when each segment has a UNIQUE
// case-insensitive match; returns the corrected SRC-relative path (no extension).
function caseFix(sub) {
  const segs = sub.split('/').filter(Boolean);
  let cur = SRC;
  for (let i = 0; i < segs.length; i++) {
    const want = segs[i], last = i === segs.length - 1;
    let ents; try { ents = fs.readdirSync(cur); } catch (x) { return null; }
    if (ents.indexOf(want) !== -1) { cur = path.join(cur, want); continue; }
    const lw = want.toLowerCase();
    const matches = ents.filter(function (n) {
      if (n.toLowerCase() === lw) return true;
      if (last) return n.replace(SRC_RE, '').toLowerCase() === lw;
      return false;
    });
    if (matches.length !== 1) return null;
    cur = path.join(cur, matches[0]);
  }
  return path.relative(SRC, cur).split(path.sep).join('/').replace(SRC_RE, '');
}
const files = fs.existsSync(SRC) ? walk(SRC, []) : [];
const missing = new Map();
function recordMissing(spec, clause) {
  if (!missing.has(spec)) missing.set(spec, new Set());
  const set = missing.get(spec);
  const named = clause.match(/\\{([^}]*)\\}/);
  if (named) named[1].split(',').forEach(function (p) {
    const parts = p.trim().split(/\\s+as\\s+/);
    const nm = parts[parts.length - 1].trim();
    if (/^[A-Za-z_$][\\w$]*$/.test(nm)) set.add(nm);
  });
  const def = clause.replace(/\\{[^}]*\\}/, '').replace(/\\*\\s+as\\s+[\\w$]+/, '').split(',')[0].trim();
  if (/^[A-Za-z_$][\\w$]*$/.test(def)) set.add('__default__');
}
const importRe = /import\\s+([^;]+?)\\s+from\\s*['"](@\\/[^'"]+)['"]/g;
const anyRe = /(from\\s*['"]|import\\(\\s*['"]|require\\(\\s*['"])(@\\/[^'"]+)(['"])/g;
let fixed = 0;
for (const f of files) {
  let s; try { s = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
  let im;
  while ((im = importRe.exec(s)) !== null) {
    const clause = im[1], spec = im[2];
    if (resolvesAt(path.join(SRC, spec.slice(2)))) continue;
    if (caseFix(spec.slice(2))) continue;
    recordMissing(spec, clause);
    console.log('IMPORT_MISSING ' + spec);
  }
  let changed = false;
  s = s.replace(anyRe, function (m, pre, spec, post) {
    if (resolvesAt(path.join(SRC, spec.slice(2)))) return m;
    const c = caseFix(spec.slice(2));
    if (c && ('@/' + c) !== spec) { console.log('IMPORT_FIXED ' + spec + ' -> @/' + c); fixed++; changed = true; return pre + '@/' + c + post; }
    return m;
  });
  if (changed) { try { fs.writeFileSync(f, s); } catch (e) { console.log('IMPORT_FIX_WRITE_FAILED'); } }
}
let stubbed = 0;
for (const entry of missing) {
  const spec = entry[0], names = entry[1];
  const target = path.join(SRC, spec.slice(2));
  if (resolvesAt(target)) continue;
  let isComp = false; names.forEach(function (n) { if (/^[A-Z]/.test(n)) isComp = true; });
  const file = target + (isComp ? '.tsx' : '.ts');
  if (fs.existsSync(file)) continue;
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e) {}
  let body = '';
  body += '// Auto-generated stub for a missing import — prevents a hard preview crash.\\n';
  body += 'const __stub: any = new Proxy(function () { return null; }, { get: function () { return __stub; }, apply: function () { return null; } });\\n';
  names.forEach(function (n) { if (n !== '__default__') body += 'export const ' + n + ' = __stub;\\n'; });
  body += 'export default __stub;\\n';
  try { fs.writeFileSync(file, body); stubbed++; console.log('IMPORT_STUBBED ' + spec + ' -> ' + path.relative(APP_DIR, file)); } catch (e) { console.log('IMPORT_STUB_FAILED ' + spec); }
}
// PASS 2 — heal a MISSING NAMED EXPORT from a module that DOES resolve, e.g.
// import { SecondaryButton } from '@/components/ui/PrimaryButton' where that file
// exists but never exports SecondaryButton (PASS 1 skips it because the module
// resolves). That is TS2305 AND the #1 runtime crash ("Element type is invalid
// ... got undefined"). Re-export the name from wherever it IS defined in the
// project; if it is defined nowhere, add a no-op component stub so the app renders
// instead of crashing. Re-reads exports each run, so a second pass is a no-op.
function declaredExports(src) {
  const out = {}; let m;
  const r1 = /export\\s+(?:async\\s+)?(?:const|let|var|function|class)\\s+([A-Za-z_$][\\w$]*)/g;
  while ((m = r1.exec(src)) !== null) out[m[1]] = 1;
  const r2 = /export\\s*\\{([^}]*)\\}/g;
  while ((m = r2.exec(src)) !== null) m[1].split(',').forEach(function (p) {
    const a = p.trim().split(/\\s+as\\s+/); const nm = (a[a.length - 1] || '').trim();
    if (/^[A-Za-z_$][\\w$]*$/.test(nm)) out[nm] = 1;
  });
  return out;
}
function resolveFile(spec) {
  const base = path.join(SRC, spec.slice(2));
  for (const e of EXTS) { try { if (fs.statSync(base + e).isFile()) return base + e; } catch (x) {} }
  return null;
}
const exCache = {};
function exportsCached(file) {
  if (exCache[file]) return exCache[file];
  let s = ''; try { s = fs.readFileSync(file, 'utf8'); } catch (e) {}
  return (exCache[file] = declaredExports(s));
}
const exIndex = {};
for (const f of files) {
  const ex = exportsCached(f);
  const rel = path.relative(SRC, f).split(path.sep).join('/').replace(SRC_RE, '');
  for (const n in ex) (exIndex[n] = exIndex[n] || []).push(rel);
}
const want = {};
const namedImp = /import\\s+(?:type\\s+)?\\{([^}]*)\\}\\s+from\\s*['"](@\\/[^'"]+)['"]/g;
for (const f of files) {
  let s; try { s = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
  let m;
  while ((m = namedImp.exec(s)) !== null) {
    const tgt = resolveFile(m[2]); if (!tgt) continue;
    const tex = exportsCached(tgt);
    m[1].split(',').forEach(function (p) {
      const t = p.trim(); if (/^type\\s/.test(t)) return;
      const nm = (t.split(/\\s+as\\s+/)[0] || '').trim();
      if (!/^[A-Za-z_$][\\w$]*$/.test(nm) || tex[nm]) return;
      (want[tgt] = want[tgt] || {})[nm] = 1;
    });
  }
}
let exportFixed = 0;
for (const tgt in want) {
  let s; try { s = fs.readFileSync(tgt, 'utf8'); } catch (e) { continue; }
  const have = exportsCached(tgt);
  const tgtRel = path.relative(SRC, tgt).split(path.sep).join('/').replace(SRC_RE, '');
  let add = '';
  for (const nm in want[tgt]) {
    if (have[nm]) continue;
    const srcs = (exIndex[nm] || []).filter(function (r) { return r !== tgtRel; });
    if (srcs.length) {
      add += '\\nexport { ' + nm + ' } from ' + JSON.stringify('@/' + srcs[0]) + ';';
    } else {
      const declared = new RegExp('(?:const|let|var|function|class)\\\\s+' + nm + '\\\\b').test(s);
      add += declared ? ('\\nexport { ' + nm + ' };') : ('\\nexport const ' + nm + ': any = function () { return null; };');
    }
    have[nm] = 1; exportFixed++;
    console.log('IMPORT_EXPORT_HEALED ' + tgtRel + ' :: ' + nm);
  }
  if (add) { try { fs.writeFileSync(tgt, s + '\\n' + add + '\\n'); } catch (e) { console.log('IMPORT_EXPORT_WRITE_FAILED ' + tgtRel); } }
}
// PASS 3 — heal an UNDEFINED JSX COMPONENT: <Textarea .../> used in a file that
// never imports OR declares it. At runtime that is "ReferenceError: Textarea is
// not defined", which makes \`next dev\` render "something went wrong" — even
// though the component exists at @/components/ui/textarea. PASS 1/2 only touch
// EXISTING import statements, so a component used with NO import line slips
// through entirely. If the name IS exported somewhere in src (reuse exIndex from
// PASS 2), inject the missing import at the top of the file. We never stub here:
// a name absent from src is likely a 3rd-party/typo we must not silently mask.
function fileBindings(src) {
  const out = {}; let m;
  const impRe = /import\\s+([^;]+?)\\s+from\\s*['"][^'"]+['"]/g;
  while ((m = impRe.exec(src)) !== null) {
    const clause = m[1];
    const named = clause.match(/\\{([^}]*)\\}/);
    if (named) named[1].split(',').forEach(function (p) {
      const a = p.trim().split(/\\s+as\\s+/); const nm = (a[a.length - 1] || '').trim();
      if (/^[A-Za-z_$][\\w$]*$/.test(nm)) out[nm] = 1;
    });
    const rest = clause.replace(/\\{[^}]*\\}/, '');
    const ns = rest.match(/\\*\\s+as\\s+([A-Za-z_$][\\w$]*)/);
    if (ns) out[ns[1]] = 1;
    const def = rest.replace(/\\*\\s+as\\s+[\\w$]+/, '').split(',')[0].trim();
    if (/^[A-Za-z_$][\\w$]*$/.test(def)) out[def] = 1;
  }
  const decl = /(?:const|let|var|function|class)\\s+([A-Za-z_$][\\w$]*)/g;
  while ((m = decl.exec(src)) !== null) out[m[1]] = 1;
  const des = /(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=/g;
  while ((m = des.exec(src)) !== null) m[1].split(',').forEach(function (p) {
    const a = p.trim().split(/[:\\s]/); const nm = (a[a.length - 1] || a[0] || '').trim();
    if (/^[A-Za-z_$][\\w$]*$/.test(nm)) out[nm] = 1;
  });
  return out;
}
let compFixed = 0;
const jsxRe = /(?:^|[\\s(){}\\[\\],;=>&|?:])<([A-Z][A-Za-z0-9_$]*)/g;
for (const f of files) {
  if (!/\\.(tsx|jsx)$/.test(f)) continue;
  let s; try { s = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
  const avail = fileBindings(s);
  const used = {}; let mm;
  while ((mm = jsxRe.exec(s)) !== null) used[mm[1]] = 1;
  const tgtRel = path.relative(SRC, f).split(path.sep).join('/').replace(SRC_RE, '');
  const adds = [];
  for (const nm in used) {
    if (avail[nm]) continue;
    const srcs = (exIndex[nm] || []).filter(function (r) { return r !== tgtRel; });
    if (!srcs.length) continue;
    srcs.sort(function (a, b) {
      const au = /components\\/ui\\//.test(a) ? 0 : 1, bu = /components\\/ui\\//.test(b) ? 0 : 1;
      return au - bu || a.length - b.length;
    });
    adds.push('import { ' + nm + " } from '@/" + srcs[0] + "';");
    avail[nm] = 1; compFixed++;
    console.log('IMPORT_COMPONENT_HEALED ' + tgtRel + ' :: ' + nm + ' -> @/' + srcs[0]);
  }
  if (adds.length) {
    const dir = s.match(/^\\s*['"]use (?:client|server)['"];?\\s*\\n/);
    const at = dir ? dir[0].length : 0;
    s = s.slice(0, at) + adds.join('\\n') + '\\n' + s.slice(at);
    try { fs.writeFileSync(f, s); } catch (e) { console.log('IMPORT_COMPONENT_WRITE_FAILED ' + tgtRel); }
  }
}
console.log('IMPORT_HEAL_DONE fixed=' + fixed + ' stubbed=' + stubbed + ' exportFixed=' + exportFixed + ' compFixed=' + compFixed);
`;

// In-container heal for the OTHER common dev-server 500: a Tailwind v4 globals.css
// (\`@import "tailwindcss"\`) that uses colour utilities like \`@apply border-border\`
// / \`bg-background\` but never registers those colours via an \`@theme\` block — so
// the utility is unknown and \`next dev\` 500s ("Cannot apply unknown utility class
// border-border"). The colours exist only as \`:root\` CSS vars. This injects an
// \`@theme inline { --color-<name>: var(--<name>); ... }\` block derived from those
// vars (inline → dark-mode \`.dark { --x }\` overrides still apply). Only touches v4
// files that have NO @theme yet, so a correctly-generated app is left untouched.
const TAILWIND_HEAL_SCRIPT = `
const fs = require('fs'), path = require('path');
const APP_DIR = __APPDIR__;
const SRC = path.join(APP_DIR, 'src');
const SKIP = new Set(['node_modules','.next','.git','dist','build','.turbo','coverage','.vercel']);
function walk(dir, acc) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return acc; }
  for (const e of ents) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (/\\.css$/.test(e.name)) acc.push(p);
  }
  return acc;
}
const files = fs.existsSync(SRC) ? walk(SRC, []) : [];
let healed = 0;
for (const f of files) {
  let s; try { s = fs.readFileSync(f, 'utf8'); } catch (e) { continue; }
  if (!/@import\\s+['"]tailwindcss['"]/.test(s)) continue;
  if (/@theme\\b/.test(s)) continue;
  const rootM = s.match(/:root\\s*\\{([^}]*)\\}/);
  if (!rootM) continue;
  const names = []; const seen = {};
  const declRe = /(--[A-Za-z0-9-]+)\\s*:/g; let m;
  while ((m = declRe.exec(rootM[1])) !== null) { if (!seen[m[1]]) { seen[m[1]] = 1; names.push(m[1]); } }
  if (!names.length) continue;
  // Map each :root var into the correct Tailwind v4 @theme namespace so the
  // utilities resolve: a var whose name starts with a theme namespace (font-,
  // radius-, shadow-, ...) passes through under that namespace (so @apply
  // font-display works), everything else is treated as a colour (--color-<name>,
  // so border-border / bg-background work).
  const NS = ['color','font','text','radius','shadow','spacing','leading','tracking','breakpoint','ease','animate','blur','aspect'];
  let theme = '@theme inline {\\n';
  for (const n of names) {
    const base = n.slice(2);
    const key = NS.indexOf(base.split('-')[0]) !== -1 ? '--' + base : '--color-' + base;
    theme += '  ' + key + ': var(' + n + ');\\n';
  }
  theme += '}\\n';
  const imp = s.match(/@import\\s+['"]tailwindcss['"][^;]*;/);
  if (imp) s = s.replace(imp[0], imp[0] + '\\n' + theme); else s = theme + s;
  try { fs.writeFileSync(f, s); healed++; console.log('TAILWIND_THEME_INJECTED ' + path.relative(APP_DIR, f) + ' vars=' + names.length); } catch (e) { console.log('TAILWIND_HEAL_WRITE_FAILED'); }
}
console.log('TAILWIND_HEAL_DONE healed=' + healed);
`;

// In-container heal for the mobile ENTRY ROUTE. A web->app conversion routinely
// leaves the Expo template's placeholder `app/index.tsx` ("Welcome to Astra"
// starter) in place while building the real home in `app/(tabs)/index.tsx`.
// Both resolve to "/" in expo-router and the top-level index SHADOWS the tab
// home, so the app opens on the starter splash instead of the real app. When a
// `(tabs)` group with its own index home exists, remove the shadowing starter so
// "/" resolves to the tab navigator's home. A genuine `<Redirect>` entry is left
// untouched. Idempotent: a no-op once the starter is gone (e.g. on resume).
const MOBILE_ENTRY_HEAL_SCRIPT = `
const fs = require('fs');
const path = require('path');
const APP_DIR = __APPDIR__;
const appRoot = path.join(APP_DIR, 'app');
try {
  const hasTabsHome =
    fs.existsSync(path.join(appRoot, '(tabs)', 'index.tsx')) ||
    fs.existsSync(path.join(appRoot, '(tabs)', 'index.jsx'));
  if (hasTabsHome) {
    for (const name of ['index.tsx', 'index.jsx']) {
      const rootIndex = path.join(appRoot, name);
      if (fs.existsSync(rootIndex)) {
        const cur = fs.readFileSync(rootIndex, 'utf8');
        if (!/Redirect/.test(cur)) {
          fs.unlinkSync(rootIndex);
          console.log('MOBILE_ENTRY_HEALED removed app/' + name + ' (shadowed (tabs) home)');
        }
      }
    }
  }
} catch (e) { console.log('MOBILE_ENTRY_HEAL_ERROR ' + (e && e.message)); }
console.log('MOBILE_ENTRY_HEAL_DONE');
`;

// In-container heal that makes an Expo app's ENTRY MODULE live inside the project.
//
// THE BUG IT FIXES: the Expo templates declare `"main": "expo-router/entry"`, i.e.
// the entry module resolves through `node_modules` — which we SYMLINK to the baked
// read-only template (`/opt/resources/templates/<t>/node_modules`) so a resume
// doesn't have to reinstall 478 MB. Metro then computes the entry's path relative
// to the project root, and because the real file sits OUTSIDE /app it emits a
// bundle URL that escapes the root:
//   <script src="/../opt/resources/templates/mobile-expo/node_modules/expo-router/entry.bundle">
// The browser normalises `/../opt/...` to `/opt/...`, Metro tries to resolve that
// as a module under the project root (`/app/./opt/...`) and answers
//   404 {"type":"UnableToResolveError", ...}
// so NO JavaScript ever reaches the page. Expo server-renders the HTML, so the app
// still LOOKS correct — but React never hydrates, no event handler is ever
// attached, and every tap/click inside the preview does nothing (the reported
// "can't tick the todo checkbox"). It also means `GET / <500` cannot be used as
// proof that an Expo preview works.
//
// THE FIX (the pattern Expo documents for custom/monorepo entries): re-export the
// package entry from a project-local file and point `main` at that. `index.js` is
// inside the root, so Metro emits `/index.bundle` and serves it. Native (Expo Go /
// APK) reads the same `main`, so this is equally valid there — it is a redirection,
// not a web-only shim.
//
// Idempotent: a `main` that already resolves to a file inside the project is left
// alone, so re-running on resume/refine is a no-op. `main` is only rewritten when
// it is a bare PACKAGE specifier (the broken shape); a relative path is already
// project-local. The original specifier is what gets re-exported, so a non-router
// Expo app (`expo/AppEntry.js`) is redirected just as correctly as expo-router.
// Exported for the unit test, which runs this exact script against fixture
// workspaces (the decision table is the whole risk surface: a wrong "already
// local" verdict silently leaves the preview un-clickable).
export const EXPO_LOCAL_ENTRY_SCRIPT = `
const fs = require('fs');
const path = require('path');
const APP_DIR = __APPDIR__;
try {
  const pkgPath = path.join(APP_DIR, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies);
  if (!deps.expo) { console.log('EXPO_ENTRY_SKIP not-expo'); return; }
  const main = typeof pkg.main === 'string' ? pkg.main.trim() : '';
  // Already project-local (relative path, or a bare filename that exists here)?
  const isRelative = main.startsWith('./') || main.startsWith('../');
  const localCandidate = main && !isRelative && !main.includes('/')
    ? fs.existsSync(path.join(APP_DIR, main))
    : false;
  if (!main) { console.log('EXPO_ENTRY_SKIP no-main'); return; }
  if (isRelative || localCandidate) { console.log('EXPO_ENTRY_OK already-local main=' + main); return; }
  // main is a package specifier (e.g. expo-router/entry) → redirect through a
  // project-local file so Metro's entry path stays inside the project root.
  const entryName = 'index.js';
  const entryPath = path.join(APP_DIR, entryName);
  if (!fs.existsSync(entryPath)) {
    fs.writeFileSync(entryPath, "import '" + main + "';\\n");
  }
  pkg.main = entryName;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\\n');
  console.log('EXPO_ENTRY_HEALED main=' + main + ' -> ' + entryName);
} catch (e) { console.log('EXPO_ENTRY_HEAL_ERROR ' + (e && e.message)); }
`;

/**
 * TTL for the gen:<generationId>:project Redis binding written at prepare
 * time. The /internal/figma/* routes require this binding, so it must outlive
 * the longest possible generation (workflow execution timeout is 30 min) with
 * a comfortable margin.
 */
const GENERATION_PROJECT_BINDING_TTL_SECONDS = 2 * 60 * 60;

/**
 * How many generationIds the `generation_terminal` once-only latch remembers.
 *
 * The latch only has to outlive one run (the pipeline emits, the route's
 * `finally` re-checks seconds later), so this is a bound against unbounded
 * growth in a long-lived process, not a real capacity target.
 */
const TERMINAL_LATCH_MAX = 512;

/**
 * FIX-1a — bounds on the late-registration mobile-lane watcher. 10 minutes is
 * generous relative to the observed 42-161s PER ATTEMPT cold Metro re-bundle
 * (several attempts, plus the heal loop's own restarts, can plausibly exceed
 * the primary 180s readiness budget without indicating a truly dead lane);
 * bounded so a genuinely broken lane still goes terminal instead of polling
 * forever. 12s between polls is cheap (one `GET /` on the host) and frequent
 * enough that the user doesn't wait much past the moment Metro actually binds.
 */
const MOBILE_LANE_WATCHER_MAX_MS = 10 * 60_000;
const MOBILE_LANE_WATCHER_POLL_MS = 12_000;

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
 * FIX-A4 — sentinel-prefixed dev-server process probe.
 *
 * The "is this lane still alive?" question is asked from paths whose `exec` is
 * frequently a stub, so the answer must not be inferable from arbitrary output:
 * every matched `ps` line is prefixed with this token and ONLY prefixed lines
 * count. An exec that returns something else (or nothing) reads as "not alive",
 * which is the conservative direction — it latches the failure exactly as before.
 */
const DEV_PROC_SENTINEL = 'MD_DEVPROC ';

/** `ps` for a live dev server/bundler, prefixing each hit with DEV_PROC_SENTINEL. */
function buildDevServerAliveProbe(): string {
  return (
    "ps aux | grep -E '[e]xpo start|[m]etro|[n]ext dev|[n]ext-server|[n]pm run dev|[v]ite|[p]ython3 -m http.server' " +
    `| head -5 | sed 's|^|${DEV_PROC_SENTINEL}|' || true`
  );
}

/**
 * Overall deadline for figma ingestion + staging during prepare. The prepare
 * step has a 5-minute budget — a slow or
 * rate-limiting Figma must surface HERE as a catchable (degradeable) error so
 * the generation continues design-free, instead of timing out the activity
 * and hard-failing the workflow (pinned 'warn and continue' semantics).
 */
const FIGMA_STAGE_DEADLINE_MS = 90_000;

/** Same rationale as FIGMA_STAGE_DEADLINE_MS, applied to attachment staging. */
const ATTACHMENT_STAGE_DEADLINE_MS = 90_000;

/** Reject after `ms` with `message` while still settling with the promise when it wins. */
function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err: unknown) => { clearTimeout(timer); reject(err); },
    );
  });
}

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

/**
 * Motion level from the composer's standard/animated/3D selector. Web-only:
 * 'animated' and '3d' both stage the `web-experience` template (pre-built
 * motion + 3D component library) and inject MOTION_RULE; '3d' additionally
 * injects THREE_D_RULE. 'standard' is the unchanged default.
 */
export type MotionLevel = 'standard' | 'animated' | '3d';

/**
 * Fold the old Anton-specific structured request fields (Figma design
 * reference, staged image attachments, partial/extend-mode context) into the
 * plain-text prompt Astra (opencode) receives. `AstraRunSpec` has no
 * structured equivalents — opencode is a general filesystem-aware coding
 * agent driven purely by `prompt` + `directory`, so pointing it at what's
 * already staged in the workspace is sufficient for it to pick them up.
 * Exported for unit testing.
 */
/**
 * Sharp scaffold directives prepended to the prompt. opencode DOES auto-load the
 * template's AGENTS.md, but DeepSeek followed it only loosely and wrote a raw
 * static `app/*.html` instead of editing the Next.js page. The user message is
 * the strongest signal, so restate the non-negotiables here.
 */
/**
 * Prepended (as the last bullet) to every scaffold preamble. Kills the AI-hype
 * marketing voice in generated copy — the #1 tell that a site/app was written by
 * an AI. The copywriting skill already bans this, but it is NOT reliably injected
 * (only the ui-ux-design skill is), so restate it in the prompt where it always
 * lands.
 */
const NO_HYPE_COPY_RULE =
  '- Write ALL user-facing copy (headlines, subheads, buttons, feature blurbs, empty ' +
  'states, toasts, seed data) the way a real person writes for a real product: plain, ' +
  'specific, concrete. Do NOT use marketing hype or AI-buzzword adjectives — banned ' +
  'outright: "revolutionary", "cutting-edge", "world-class", "game-changing", "seamless", ' +
  '"unleash", "elevate", "empower", "supercharge", "unlock", "transform your", "next-level", ' +
  '"effortless", "one-stop", "seamlessly", "harness the power", plus gratuitous exclamation ' +
  'marks. Hype reads as AI-generated — state the concrete benefit plainly instead.\n' +
  // THE TRUTH BOUNDARY. Demonstration data is design material and should be authored
  // at full fidelity; a commercial CLAIM is not, and a fabricated one is a trust
  // problem for whoever ships this site, not a style problem.
  '- NEVER invent commercial or factual claims — prices, customer or partner names, logos, ' +
  'benchmarks, certifications, review counts, awards, or capabilities the product does not have. ' +
  'Sample and demo data may be authored at full fidelity; a claim about the real world may not.\n';

// DESIGN + PRODUCT SKILL ROUTING. opencode shows the model only each skill's `name`
// and `description` and loads the body ON DEMAND, so a skill the prompt never names
// is a skill the model never reads. `ui-ux-design` is the one exception — it is
// force-injected into every session — which is exactly why everything below has to
// be called for by name.
/**
 * TYPOGRAPHY. Applies to EVERY web tier, not just motion builds.
 *
 * The web templates shipped with NO font setup at all — no `next/font`, no
 * `fontFamily` in the Tailwind config, no `font-family` in globals.css — so
 * every generated site fell back to the OS default sans stack and read as
 * unstyled however good the layout was. That was not an oversight so much as a
 * dead end: `next/font/google` fetches at BUILD time and the sandbox is offline,
 * so the obvious approach hangs forever with no error (the same trap as drei's
 * `<Environment preset>`), and whoever hit it evidently backed out and shipped
 * nothing.
 *
 * The templates now ship the `geist` package, whose .woff2 files live inside
 * node_modules — zero network — wired through `--font-geist-sans` /
 * `--font-geist-mono` onto `font-sans` / `font-mono`. So the baseline is already
 * a real typeface; this rule is about USING type well on top of that, which is
 * the part no package can do.
 */
const TYPOGRAPHY_RULE =
  '- TYPOGRAPHY IS A DESIGN DECISION, NOT A DEFAULT. The template already loads a real typeface ' +
  '(Geist, via `next/font` from the `geist` package — already wired in app/layout.tsx and ' +
  'tailwind.config.ts). NEVER import from `next/font/google`: the sandbox is offline, that fetch ' +
  'hangs forever, and the page never renders with a green build and a clean console. If a brief ' +
  'genuinely needs a different voice, use a family that ships its own files in node_modules.\n' +
  '- Type is most of what makes a page look designed, so treat it deliberately: set a real scale ' +
  '(a display size that is genuinely large — `text-6xl`/`text-7xl`/`text-8xl` on a hero, not ' +
  '`text-3xl`), tighten display tracking (`tracking-tight`/`tracking-tighter`) and loosen small ' +
  'caps labels (`tracking-[0.2em] uppercase text-xs`), and keep body copy at a readable measure ' +
  '(`max-w-prose` or `max-w-2xl`, `leading-relaxed`). Contrast the weights hard — a 600/700 ' +
  'display against a 400 body reads as art direction; everything at one weight reads as a draft.\n' +
  '- Never leave headings at browser defaults, never centre long body copy, and never set body ' +
  'text below 16px.\n';

const VISUAL_DIRECTION_RULE =
  '- VISUAL DIRECTION: before writing any styling, load the `art-direction` skill, pick ONE named ' +
  'visual world, and set its three dials (density / variance / motion). Record the choice as a ' +
  'short comment at the top of app/layout.tsx and hold to it for every section — do not blend two ' +
  'worlds. For a data or admin tool the answer is usually the restrained utility-console world, ' +
  'not spectacle. Do NOT land on cream + serif + terracotta, purple glow on slate-900, or an ' +
  'indigo-to-purple gradient hero unless the brief actually asks for it — those are the three ' +
  'most over-trained looks there are. Load `design-and-style` for the token ladders, the audited ' +
  'palettes and the layout archetypes.\n';

// A BUILD-FAILURE class, not a taste one: shadcn is in the model's weights, so it
// imports `@/components/ui/dialog` from memory and the build dies on a module that
// was never vendored. Only button.tsx + card.tsx ship everywhere (plus table.tsx in
// the dashboard tier and input/label/textarea in the CRUD tier), and there is no Radix.
const MISSING_PRIMITIVES_RULE =
  '- The template vendors ONLY the files actually present in components/ui/ — LIST THAT ' +
  'DIRECTORY before you import from it. Button and Card are everywhere; there is NO Skeleton, ' +
  'Dialog, Badge, Sheet, Tabs, Select, Toast, Popover or Tooltip, and no Radix at all, so ' +
  'importing one fails the build. Build what you need from Tailwind + native elements — the ' +
  "`design-and-style` skill's references/component-recipes.md carries copy-ready recipes " +
  'including the focus-trap, roving-tabindex and aria-live behaviour Radix would have given you. ' +
  'There is also no --destructive and no --popover token, so `bg-destructive` will not compile.\n';

// The most visible miss in the shipped product: `BRAND = 'App'` in lib/seo.ts means
// every generated site keeps "App" in its <title>. The opengraph clause is a real
// offline build failure — next/og bundles a Latin font, and one emoji makes it try
// to fetch another.
const IDENTITY_RULE =
  '- IDENTITY: set the real product name in BOTH app/metadata.ts (SITE_NAME) and lib/seo.ts ' +
  '(BRAND) — shipping the placeholder "App" in the <title> is a defect. Replace app/icon.svg ' +
  "with the product's own mark, and put the real headline in app/opengraph-image.tsx using " +
  'ASCII/Latin characters ONLY: an emoji or a non-Latin glyph makes next/og try to fetch a font ' +
  'and the offline build FAILS. Load the `brand-identity` skill for wordmark and SVG-mark ' +
  'construction.\n';

const PRODUCT_SKILLS_RULE =
  '- SKILLS: before building any view that fetches data or submits a form, load ' +
  '`ui-states-and-feedback` (loading / empty / error / optimistic states) and ' +
  '`forms-and-validation` — those two are what turn "it renders" into "it works". If the app ' +
  'shows metrics or charts, load `charts-and-dataviz` FIRST: this workspace may already vendor a ' +
  'chart component, and you cannot install another. AGENTS.md lists the rest of the skills that ' +
  'matter for this template, including the ones to load when the app embeds an AI feature.\n';

// FUNCTIONALITY IS THE #1 REQUIREMENT (testing-team + founder feedback): generated
// apps repeatedly shipped with dead UI — buttons/forms/switches that look right but
// do nothing, forcing the user to re-prompt just to make basic interactions work.
// This rule is injected into every scaffold so the model wires every interactive
// element the first time. It is prompt-level so it applies from the next deploy with
// no sandbox image rebuild; the post-generation functionality audit is the backstop.
const FUNCTIONALITY_RULE =
  '- FUNCTIONALITY IS THE #1 REQUIREMENT: every interactive element MUST actually work — ' +
  'no dead UI. Wire every button, link, tab, switch/toggle, dropdown/select, checkbox, ' +
  'radio, slider, modal/dialog, drawer, accordion, form, search, filter, sort and ' +
  'pagination to a real handler that updates state, navigates, or persists data. A ' +
  'control with no handler, a form that does not submit, an href="#", or a modal/menu ' +
  'that never opens is a BUG — fix it before you finish.\n' +
  '- Forms use controlled inputs with real validation, a working submit that does ' +
  'something concrete (save, navigate, or call a Server Action/handler), and visible ' +
  'success/error feedback. Navigation (navbar, tabs, links, back buttons) must route to ' +
  'real, existing pages — every route you link to must exist.\n' +
  '- Before you stop, click through every screen in your head and confirm NOTHING is ' +
  'inert — the user must never have to re-prompt just to make a basic interaction work.\n';

// Post-generation FUNCTIONALITY AUDIT prompt (founder's #1 backstop). After the
// MAIN build succeeds, ONE extra Astra turn re-checks every interactive element
// over the SAME container and fixes any that are dead/no-op BEFORE the workspace
// is dehydrated — so generated apps are functional by default without the user
// re-prompting. Complements the prompt-level FUNCTIONALITY_RULE (which steers the
// first build); this VERIFIES it. Best-effort + gated by VESSEL_AGENT_FUNCTIONALITY_AUDIT
// (default on); naturally bounded by the Astra spend/no-progress/wall-clock watchdog.
export const FUNCTIONALITY_AUDIT_PROMPT =
  'Audit EVERY interactive element (buttons, links, forms + submit + validation, ' +
  'switches/toggles, tabs, dropdowns, modals/dialogs, nav) in this app. For each, ' +
  'confirm it has a real working handler and performs a real action (state update, ' +
  "navigation, or data persistence). FIX any that are dead / no-op / href='#' so they " +
  'work. Do NOT change working code, copy, or the visual design.\n' +
  // SCOPE FENCE, added 2026-08-15 after run 82b88e90 (88 minutes).
  //
  // This turn's brief and FUNCTIONALITY_RULE both say "performs a real action …
  // or data persistence", and on a tier with no database the model reads that as
  // permission to BUILD one. The main build had already produced lib/auth.ts,
  // lib/session.ts, middleware.ts and a data/*.json store off the same wording;
  // an audit turn that repeats it unqualified is a second invitation to do it
  // again, on top of a page that already works.
  //
  // The fence is stated as "this is already correct" rather than "do not do X",
  // because the failure mode is the model deciding a working front-end form is
  // INCOMPLETE. It has to be told the bar it is auditing against, not just the
  // thing to avoid.
  'SCOPE: you are fixing what is DEAD, not adding what is missing. A form that validates, ' +
  'shows a success or error state and keeps its values in component state is ALREADY CORRECT — ' +
  'do not "upgrade" it. Add NO new dependencies, auth, sessions, cookies, middleware, API routes, ' +
  'database or filesystem/JSON persistence, and no new pages or sections. If something genuinely ' +
  'cannot work without a server, leave the interface honest and move on.\n' +
  `Then verify: ${VERIFY_BUILD_INSTRUCTION}. Fix any errors, and stop.`;

// Real, DB-backed auth (user decision): a generated login/signup must create/verify a
// real account, never a no-op button or a fake success. web-db only — any auth-shaped
// prompt already routes to the DB scaffold via promptNeedsDatabase.
const AUTH_RULE =
  '- If the product has sign-up / sign-in / accounts, implement REAL authentication ' +
  'backed by the database — never a mock, a fake success, or a button that does nothing. ' +
  'Add a users table to lib/db/schema.ts (unique email + a HASHED password using ' +
  "Node's built-in crypto scrypt/pbkdf2 — do NOT add npm dependencies), Server Actions or " +
  'Route Handlers that register (insert) and log in (verify) against the DB, a signed ' +
  'httpOnly session cookie that keeps the user logged in across refreshes, route ' +
  'protection that redirects unauthenticated users, and a working sign-out. Create ' +
  'Account and Log In MUST create/verify a real DB row and establish a session, then ' +
  'navigate — verify the whole flow works end to end.\n';

/**
 * BUILD ISOLATION — a prohibition, not a finishing instruction.
 *
 * The existing rule reads "when finished, run `npm run build:verify`", and the
 * model on web run-4 obeyed something else entirely: partway through, on its own
 * initiative ("run the build to verify"), it ran a plain `next build`. That
 * writes into `.next` — the SAME directory the live preview's `next dev` is
 * serving from — so the production chunk graph replaced the dev one underneath a
 * running server. Every `/_next/static` request 404'd from then on, and it never
 * self-healed: Next read the manifests once at startup.
 *
 * Phrased as an unconditional rule about the COMMAND rather than about the end
 * of the turn, because the failure happened in the middle of one. The sandbox
 * also defaults `NEXT_DIST_DIR` to the throwaway dir so a model that ignores
 * this anyway cannot take the preview down (sandbox-base/Dockerfile) — this rule
 * is the half that keeps the model's mental model correct, not the half that
 * makes it safe.
 */
const BUILD_ISOLATION_RULE =
  '\nBUILDING (applies at ANY point in the turn, not just at the end): a dev server ' +
  'is ALREADY running against this workspace and serving the live preview. ' +
  `Whenever you want to check that the project compiles, ${VERIFY_BUILD_INSTRUCTION}. ` +
  'This is not a finishing step — it is the ONLY build command that is ever ' +
  'correct here, including mid-task "let me just verify" builds.\n';

/**
 * ASKING THE USER, mid-build.
 *
 * The counterpart to `mid-build-questions.ts` — that module reads the file,
 * this is what tells the model the file exists. Without both halves the feature
 * is inert.
 *
 * Deliberately narrow. The model is told to KEEP BUILDING and to ask only about
 * something it genuinely cannot choose well, because the failure mode the user
 * named is a product that interrogates instead of building. A question that
 * merely confirms a sensible default costs the user a five-minute decision and
 * buys nothing.
 */
/**
 * Warm refinement: this turn continues the very session that built the app, so
 * the entire build conversation — every file written and why — is already in
 * context.
 *
 * The rule exists because the standing build directives further down the prompt
 * are written as if for a fresh brief, and without something saying otherwise a
 * model reads them as "orient yourself first" and re-surveys a project it
 * already knows. That survey is the single most expensive thing a refinement
 * can do, and it buys nothing here.
 */
const WARM_REFINE_RULE =
  '\n\n--- Continuing your own session ---\n' +
  'This is a follow-up on the app you just built in this same conversation. You ' +
  'already know its structure, its files and the decisions behind them.\n' +
  '- Do NOT re-explore. No directory listings, no reading files "to check", no ' +
  'subagent survey of the project. Go straight to the change.\n' +
  '- Open only the specific files this change touches, and only if you need to ' +
  'see their current contents to edit them correctly.\n' +
  '- Change the smallest surface that satisfies the request. Everything else in ' +
  'the app is already approved — leave it exactly as it is.\n' +
  '- If the request is ambiguous, apply the reading most consistent with the app ' +
  'you have already built rather than starting a new direction.\n';

const ASK_THE_USER_RULE =
  '\n\n--- If something is genuinely unclear, you may ask ---\n' +
  '- Write `.vessel/questions.json` with 1-3 multiple-choice questions and CARRY ON ' +
  'BUILDING your best guess. Do NOT wait for an answer and do NOT stop working — ' +
  'the answers arrive before your next turn, and you will revise then.\n' +
  '- Format: {"questions":[{"id":"q1","text":"...","multiSelect":false,' +
  '"options":[{"id":"a","label":"...","description":"...","recommended":true},' +
  '{"id":"b","label":"..."}]}]}. Exactly one option per question is "recommended" — ' +
  'that is the guess you are building, so a silent user still gets a coherent site.\n' +
  '- ONLY ask when the answer would visibly change what you build and the brief ' +
  'genuinely does not say. Plain language, never technical (no frameworks, ' +
  'libraries, file layout — those are yours to choose).\n' +
  '- ONE EXCEPTION, and it matters: if you are building a form, sign-up, booking ' +
  'or anything else a visitor submits, and the brief never said where that ' +
  'information should GO, ask. Not "should I use a database" — ask what should ' +
  'happen to what people send: stored so the owner can read every one, or just a ' +
  'thank-you message and nothing kept. That is a product decision only the user ' +
  'can make, and getting it wrong silently throws away real enquiries.\n' +
  '- Do NOT ask to confirm a reasonable default, do not ask more than once, and if ' +
  'nothing is genuinely open, write no file at all. That is the normal outcome.\n';

// ADMIN PANEL (composer toggle). The hosted panel does not read the user's JSX —
// it reads `content/site.json` and writes values back into it. So a string that
// stays hardcoded in a component is a string the owner can NEVER edit, and the
// panel renders a near-empty form. The template's AGENTS.md already states this
// contract; repeating it in the build prompt is what makes the model actually
// externalize the copy instead of treating site.json as a nice-to-have.
const ADMIN_PANEL_RULE =
  '\n\n--- Admin panel (the owner will EDIT this site through a hosted panel) ---\n' +
  '- `content/site.json` IS the admin panel. Whatever is not in it cannot be edited.\n' +
  '- EVERY user-facing string must be a field in `content/site.json` and read from there ' +
  '— headings, subheadings, body copy, button/CTA labels, nav labels, form labels and ' +
  'helper text, empty/error states, footer text, SEO title + description. No hardcoded ' +
  'user-facing copy anywhere in the components.\n' +
  '- Structure it as `{ content_version: 1, pages: [{ route, label, sections: [{ id, label, ' +
  'fields: [{ key, label, type, value }] }] }] }`. One entry per ROUTE you actually build, ' +
  'sections that match the visible sections of that page, and a `value` holding the real ' +
  'copy you wrote (never a placeholder like "Lorem ipsum" or "TODO").\n' +
  '- COVERAGE IS THE POINT: be generous. A section the owner can see on the page but cannot ' +
  'find in the panel is a bug. Give every field a human `label` the owner will understand ' +
  '("Hero headline", not "h1_txt"), and a `help` line wherever the purpose is not obvious.\n' +
  // WRITING site.json is only half the contract, and on its own it is worthless:
  // the panel then edits copy that the site does not render. The restaurant build
  // of 2026-08-05 did exactly this — 79 fields extracted, md_admin seeded, publish
  // returned a new version, and the page still rendered its hardcoded literals,
  // because nothing ever told the model about the READ side. State it inline; the
  // template AGENTS.md cannot be relied on (only web-crud-db ever carried it).
  '- READ SIDE — this is what makes an edit actually appear on the site, and it is NOT ' +
  'optional. `lib/content.ts` already exists (do not edit it). In EVERY page that renders ' +
  'content:\n' +
  "    export const dynamic = 'force-dynamic';\n" +
  "    import { getPageContent } from '@/lib/content';\n" +
  "    const t = await getPageContent('/your-route');   // then use t('sectionId', 'fieldKey')\n" +
  '  The route string passed to `getPageContent` MUST equal the `route` you used in ' +
  '`content/site.json`, and the section/field ids MUST match too — that pairing is the ' +
  'whole mechanism. A page that hardcodes its copy, or that omits `force-dynamic`, can ' +
  'NEVER show a published edit: without `force-dynamic` Next prerenders the page once at ' +
  'build time and the owner\'s changes are invisible forever.\n' +
  '- IMAGES ARE CONTENT. Every image the site renders — hero/banner background, section ' +
  'imagery, gallery items, avatars, logos, card thumbnails, og image — must be a field ' +
  "with `\"type\": \"image\"` whose `value` is the image URL, plus a sibling `_alt` text " +
  'field. Render them via `t(...)` exactly like strings (`<img src={t("hero","image")} ' +
  'alt={t("hero","image_alt")} />`). A gallery of N images means N image fields (or one ' +
  'field per slot) — the owner must be able to swap ANY picture on the site from the ' +
  'panel. Hardcoding an image URL in JSX is the same bug as hardcoding a headline.\n' +
  '- Links that belong to the content (CTA href, contact email, phone, social URLs) are ' +
  'fields too — `"type": "text"`.\n' +
  '- Field `type` is one of `text`, `textarea`, `richtext`, `image`. Anything else renders ' +
  'read-only in the panel.\n' +
  '- Because the panel also manages DATA, the database schema you write must be real ' +
  'Drizzle tables (the web-crud-db scaffold) — not in-memory or mock stores.\n';

/**
 * The template that OWNS the read side of the admin content contract. Every web
 * template ships `lib/content.ts` + `content/site.json`, but this one is the
 * reference copy we fall back to.
 */
export const CONTENT_LAYER_TEMPLATE = '/opt/resources/templates/web-crud-db';

/**
 * Guarantee the read side of the content contract exists in the workspace.
 *
 * WHY THIS IS NOT JUST "pick the right template": template choice is made by
 * motion level FIRST (`animated`/`3d` → web-experience) and only then by database
 * need, so an admin-panel build with any motion at all used to land on a template
 * that had no `lib/content.ts` and no `content/site.json` at all. The model then
 * did the half of the contract it was told about — it wrote `content/site.json`,
 * provisioning seeded `md_admin`, the panel listed all 79 fields and publish
 * returned a new version — while every page still rendered hardcoded literals. A
 * publish could not possibly show up on the site, and nothing in the pipeline
 * noticed. Making the content layer a property of "this build has an admin panel"
 * rather than of "this build happened to pick web-crud-db" is what closes that.
 *
 * Runs on resume/iterative runs too (it is outside the greenfield branch), so a
 * workspace staged before this existed gains the helper on its next turn. Both
 * copies are `if [ ! -f ... ]` guarded, so a model-edited site.json is never
 * clobbered.
 */
export function buildContentLayerStageCmd(
  outputDir: string,
  layerSrc: string = CONTENT_LAYER_TEMPLATE,
): string {
  return (
    `if [ ! -f "${outputDir}/lib/content.ts" ] && [ -f "${layerSrc}/lib/content.ts" ]; then ` +
    `mkdir -p "${outputDir}/lib" && cp -a "${layerSrc}/lib/content.ts" "${outputDir}/lib/content.ts" && ` +
    `echo STAGED_CONTENT_HELPER; fi; ` +
    `if [ ! -f "${outputDir}/content/site.json" ] && [ -f "${layerSrc}/content/site.json" ]; then ` +
    `mkdir -p "${outputDir}/content" && cp -a "${layerSrc}/content/site.json" "${outputDir}/content/site.json" && ` +
    `echo STAGED_CONTENT_SEED; fi; `
  );
}

// STRUCTURE COMES FROM THE USER (founder feedback, 2026-07-29): "we do not always
// want that four step on scroll three element section, there should be no strict
// sections, we will get all the info from the user only, by asking him questions."
//
// Every other block in a build prompt — the motion/3D directives below, the
// template's AGENTS.md, the skills, the example page being edited — is written as
// an imperative, because each one exists to stop a specific defect. Read together
// they land as a REQUIRED page formula, and every site comes out with the same
// section list in the same order whatever the brief said. This rule is the
// precedence statement that turns all of them back into defaults, and it sits
// directly under the brief (and the clarifying answers appended to it) so the
// user's own words are what it points at.
//
// Deliberately NOT softened here: the budgets and taste rules. We are removing
// rigidity, not craft — an unbudgeted page is a worse page, not a freer one.
const STRUCTURE_FROM_BRIEF_RULE =
  '\n\n--- Page structure comes from the USER, not from a formula ---\n' +
  '- The brief above — including any "USER PREFERENCES (from clarifying questions)" block in it ' +
  '— IS the specification for which sections this site has, how many there are, and what order ' +
  'they come in. Read it clause by clause and build the sections it asks for. If the user named ' +
  'sections, build exactly those. If the user said the page should NOT have something, do not ' +
  'add it back.\n' +
  '- Everything after this point (the directives below, AGENTS.md, the skills, the example page ' +
  'you are editing) is a DEFAULT for whatever the brief leaves open — never a required shape. ' +
  'There is no mandatory section list, no mandatory section order, no mandatory number of steps ' +
  'in a scroll sequence, and no mandatory alternation of section styles. Where a default and the ' +
  "user's brief disagree, THE BRIEF WINS.\n" +
  '- Do NOT pad. A page gets the sections its content justifies and no more — inventing a ' +
  'process, a stat band, a testimonial wall or a pricing table the user never mentioned is a ' +
  'defect, not thoroughness. An honest four-section page beats a padded ten-section one.\n' +
  '- Budgets and taste rules are NOT structure, and they still apply in full: one signature hero ' +
  'moment, at most one pinned scroll section, restraint everywhere else, transform and opacity ' +
  'only, prefers-reduced-motion respected, real specific copy with no hype, and no dead UI.\n';

// MOTION (composer 'animated' + '3d'): the web-experience template ships a
// hand-built, reduced-motion-safe motion library. Left to itself the model
// hand-rolls raw motion/gsap/requestAnimationFrame (and the occasional <canvas>)
// with invented durations, which reads as jitter and ignores prefers-reduced-motion.
// Force composition from the pre-built components + the shared presets/theme.
const MOTION_RULE =
  // SKILL ROUTING. opencode shows the model only each skill's name + description and
  // loads the body ON DEMAND, so a skill nobody names is a skill nobody reads. One
  // sentence buys the whole component catalog, the timing tokens and the anti-slop
  // checklist for free.
  '- MOTION: load the `motion-and-3d` skill BEFORE you write any section — it is the contract ' +
  "for this template's frozen component library (every prop, the timing tokens, and the " +
  'anti-slop checklist you will be audited against).\n' +
  // PRE-EMPTING THE COMPOSE GATE. checkComposeEnforcement (motion-gates.ts) runs on
  // every non-standard build and each finding buys a repair turn. Stating its rules
  // up front is strictly cheaper than paying for them afterwards. The canvas clause
  // is deliberately narrower than it used to be: the gate allows a 2D chart canvas,
  // and the old blanket ban talked legitimate sparklines out of existence.
  '- COMPOSE ONLY. Build every animation out of the pre-built components in components/motion/* ' +
  '(Reveal, RevealGroup, KineticHeading, Marquee, MagneticButton, ParallaxLayer, ' +
  'CustomCursor, ScrollProgress, AnimatedCounter, StickyScrollSection). OUTSIDE ' +
  'components/motion/, components/three/, components/media/ and lib/motion/ you may NOT import ' +
  '`motion/react`, `motion/react-m`, `framer-motion`, `gsap`, `@gsap/react`, `three` or ' +
  '`@react-three/*`, may NOT call requestAnimationFrame, may NOT hand-write a <canvas> for 3D ' +
  'or for a scroll-scrubbed frame sequence (an ordinary 2D chart canvas is fine), and may NOT ' +
  "drive a video's .currentTime from scroll. A post-build gate scans for exactly these and " +
  'every hit costs a repair turn.\n' +
  '- For in-page interactive UI (modals, menus, tabs, accordions, tooltips) use the ' +
  'tailwindcss-animate classes (`animate-in fade-in zoom-in-95 duration-200`), not ' +
  'AnimatePresence.\n' +
  '- Pick ONE art direction from lib/motion/presets.ts and stay consistent with it across ' +
  'the whole site — do not mix directions section by section.\n' +
  '- Always use a semantic transition from lib/motion/theme.ts (snap / ui / gentle / lively / ' +
  'ambient) plus a stagger; never invent your own durations or easings.\n' +
  '- Choreograph sections with RevealGroup (ordered, staggered entrances) instead of giving ' +
  'every element the same fade.\n' +
  '- Every animation MUST respect prefers-reduced-motion — the pre-built components already ' +
  'do, which is exactly why you must use them instead of rolling your own.\n' +
  '- Animate ONLY transform and opacity, and do not over-animate: motion should support the ' +
  'content, not fight it. Read AGENTS.md.\n' +
  // Two defects that ship GREEN — nothing in tsc, next build or the gates catches
  // either. `animate-pulse` on a status dot is the single most recognisable AI tell;
  // `layout`/`layoutId`/`drag` need the domMax bundle and MotionProvider loads
  // domAnimation, so they compile and then silently do nothing.
  '- NO looped attention-seeking motion: no pulsing or glowing status dots, no breathing CTAs, ' +
  'no `animate-pulse` on a badge or an indicator (skeleton loaders are the one exception). And ' +
  'NEVER use `layout`, `layoutId` or `drag` — MotionProvider loads the `domAnimation` bundle, ' +
  'so they compile and then silently do nothing; build a sliding indicator with a CSS transform ' +
  'instead.\n' +
  '- Exits are ~75% the duration of their enter and travel less: entrances decelerate, exits ' +
  'accelerate. Give every button an `active:scale-[0.97]` and every interactive element a ' +
  'visible hover/focus response.\n' +
  // The thresholds checkCinematicQuality (cinematic-gate.ts) already scores the page
  // on, which the model was never told. Numbers it can self-audit against are worth
  // far more than "do not over-animate".
  '- CINEMATIC BUDGET (a post-build quality gate measures these): keep the whole page under ' +
  '~500 words of body copy and no single section past ~250 — captions, not essays. Size a ' +
  'pinned scroll track 150-400vh; a stepped story is (steps+1)*100vh and must stay under 700vh. ' +
  'Use at most 3 motion components in one section. Never give two adjacent sections the same ' +
  'heading treatment AND the same reveal props.\n' +
  // What the staged app/page.tsx ACTUALLY contains. This used to assert it
  // "renders ONE <Hero3D>", which the template stopped doing — <Hero3D> now
  // appears only inside a JSX comment explaining when to reach for it, while the
  // page really ships two other 3D elements. Naming a component that is not
  // there sends the model hunting for it and leaves the real ones in place
  // because nothing pointed at them.
  //
  // Worded by DIRECTORY rather than by component on purpose: this is the 2D
  // tier, and naming the 3d tier's scroll-driven story here would read as an
  // instruction to build one (motion-routing.test.ts pins that boundary).
  '- app/page.tsx ships a DEMO PAGE for a fictional product, with pre-built 3D elements imported ' +
  'from components/three/. None of it belongs in your build. Delete every one you do not ' +
  'deliberately want, COMPLETELY — the element AND its import — because a dangling import fails ' +
  'the build. This is the 2D tier, so keep AT MOST ONE, and only if the brief genuinely calls ' +
  'for it. Never add another.\n' +
  // web-experience has no Drizzle/Neon layer, and its preamble forbids new deps.
  // Without this the model fakes a signup in React state: green build, and the
  // user's account silently vanishes on refresh.
  '- This tier has NO database. Persist anything the user enters with client-side state plus ' +
  'localStorage, and keep the UI honest about it (no fake "account created" that cannot survive a ' +
  'refresh). Never claim server-side accounts you cannot back.\n' +
  // MEASURED, 2026-08-15 (run 82b88e90, 88 minutes): asked for "a reservation
  // form" and "a serial-number lookup", this tier produced lib/auth.ts,
  // lib/session.ts, middleware.ts, lib/reservations.ts, data/reservations.json
  // and two vendored shadcn primitives — an entire invisible backend on a
  // scaffold with no database, while the visible page it was hired to build got
  // a stock-photo hero.
  //
  // The cause is a CONFLICT between two rules, not a missing one. The bullet
  // above already said "no database", but FUNCTIONALITY_RULE says a submit must
  // "persist data" and calls itself "the #1 REQUIREMENT" — so the model
  // reasonably concluded it had to invent a store, and a JSON file was the only
  // one available. Stating which rule wins, and naming the exact artefacts, is
  // what stops it; a general "keep it simple" would not have.
  // A "Sign in" appeared in the header of a brand site that had asked for no
  // such thing and had no route behind it. Chrome the model adds by reflex —
  // because marketing sites usually have one — and it is worse than useless: it
  // is a visible promise the site cannot keep.
  '- NO ACCOUNT CHROME THE BRIEF DID NOT ASK FOR. Do not add a "Sign in", "Log in", "Sign up", ' +
  '"My account" or cart affordance unless the brief actually asks for one. On a brand or ' +
  'portfolio site it is a dead end that goes nowhere, and every nav item must route to a page ' +
  'you have actually built.\n' +
  '- A FORM ON THIS TIER IS A FRONT-END FORM, and that is the WHOLE job: validate the fields, ' +
  'show a real success or error state, keep the values in component state (localStorage if it ' +
  'should survive a refresh). That fully satisfies the functionality requirement here — do NOT ' +
  'build auth, sessions, cookies, middleware.ts, API routes, a `data/*.json` store or any ' +
  'filesystem write to back it. The container filesystem is ephemeral, so a JSON store is a lie ' +
  'that also costs you the time you needed for the page itself. If the brief asks for something ' +
  'that genuinely needs a server (real accounts, real orders, a real lookup), build the ' +
  'INTERFACE for it honestly and say in the UI that it is not yet connected.\n';

/**
 * Injected when the user turned "Interactive 3D" OFF — almost always because the
 * scroll film is switched on and the film is meant to be the whole picture.
 *
 * SUPPRESSING THREE_D_RULE WAS NOT ENOUGH, and the reason is the template. The
 * starter `app/page.tsx` is a 513-line demo page that already contains a
 * `<Hero3D scene="ShaderGradient">`, a `<Product3D>` stage and a
 * `<Scene3DStory>`. The model EDITS that page rather than replacing it, so with
 * no rule saying otherwise the 3D simply survives — and MOTION_RULE, which fires
 * on this tier too, actively said "keep AT MOST ONE of them", which reads as
 * permission to keep exactly one.
 *
 * So "no 3D" has to be stated positively rather than merely not-ordered. Absence
 * of an instruction is not an instruction: what is already on the page wins by
 * default, every time.
 *
 * Measured three times (2026-08-15/16): film-only builds shipped with an
 * interactive 3D object in the middle of the page, and asking for its removal in
 * a refinement worked immediately — nothing wanted it there.
 */
const NO_INTERACTIVE_3D_RULE =
  '- NO 3D ON THIS PAGE. The user explicitly switched interactive 3D OFF for this build. Delete ' +
  'EVERY 3D element the starter page ships with — <Hero3D>, <Product3D>, <Scene3DStory>, ' +
  '<Scene3DBackdrop> — along with their imports, and add none of your own. Do not keep one ' +
  '"because it fits", do not swap one for another, and do not write a <Canvas> or import from ' +
  '`three` / `@react-three/*`. A 3D object sitting in the middle of this page is the single most ' +
  'reported defect in these builds, and it is always a leftover from the demo page rather than a ' +
  'decision anyone made.\n' +
  '- The scroll film is what carries this page. If the brief asks for something the film cannot ' +
  'show, use photography or type — never 3D.\n';

// 3D (composer '3d' only): the sandbox is OFFLINE, so any drei helper that fetches
// an HDRI/font/model/texture hangs forever and the page never renders. Constrain
// 3D to the single pre-built, poster-fallback Hero3D loader.
const THREE_D_RULE =
  // TIER DECLARATION, first line. The `motion-and-3d` skill gates its own 3D
  // guidance on "the site's tier is 3d" — but nothing ever TOLD the model what
  // tier it was in, so that condition was unfalsifiable and the skill's own
  // advice biased it away from 3D even with three.js sitting in node_modules.
  // One sentence makes the rest of the skill usable.
  '- THIS SITE IS THE 3D TIER. three.js, @react-three/fiber, @react-three/drei and the full ' +
  '`components/three/` library are installed and available. Where a skill says "only in the 3d ' +
  'tier", that condition is met here.\n' +
  // MEASURED, 2026-08-15: a 3D build shipped a hero that was a plain <img>, a
  // second section that was another plain <img>, and the 3D scene buried
  // mid-page where it read as an ornament rotating for no reason. Nothing in
  // this rule said where the 3D goes, only which component to use — so the model
  // put the images first (they are easier) and the scene wherever it landed.
  // MEASURED, 2026-08-15 (run 10:28-11:14): asked for a workshop, the model
  // WROTE ITS OWN SCENE — components/three/scenes/VantageWorkshop.tsx, six
  // edits — and then edited two FROZEN library files (scene-params.ts and
  // Hero3DLoader.tsx) to register it. The result was a hand-authored three.js
  // scene that looked exactly as good as an LLM writing raw WebGL by hand, in
  // place of the film that was supposed to show that workshop.
  //
  // Nothing forbade it. The rule said "pick a scene that DEPICTS the product",
  // the 28-scene catalogue has no workshop, and "read a file when you are about
  // to EDIT it" is not a prohibition on editing. So the ban is explicit, names
  // the two files it actually touched, and — the load-bearing half — tells it
  // what to do INSTEAD, because "don't" alone leaves a model with an
  // unsatisfiable brief and it will invent something anyway.
  '- NEVER WRITE A NEW 3D SCENE, AND NEVER EDIT `components/three/`. Do not create a file under ' +
  '`components/three/scenes/`, do not add a scene to `scene-params.ts` or `Hero3DLoader.tsx`, ' +
  'and do not hand-write geometry, materials, shaders or a <Canvas> anywhere. That library is ' +
  'FROZEN and pre-built. If no catalogue scene depicts the subject exactly, pick the closest ' +
  'one and BRAND it through `params` (primary/accent/background, density, speed, variant, look) ' +
  '— an abstract scene in the right palette and grade reads as art direction; a hand-authored ' +
  'scene reads as broken, every time.\n' +
  '- THE 3D IS THE FIRST THING THE VISITOR SEES — UNLESS A FILM WAS STAGED. With no film, the ' +
  'opening viewport is carried by the 3D (<Scene3DBackdrop> behind the whole page, or ' +
  '<Hero3D frame="bleed">/<Product3D> as the hero), NEVER by a plain <img>/background-image ' +
  'hero: a 3D site whose first screen is a stock photo has thrown away the reason it is a 3D ' +
  'site. If a staged-film block appears below, that block WINS — the film is the opening and the ' +
  'environment, the 3D composites over it, and you follow the nesting that block gives you. ' +
  'Either way photos belong in the SUPPORTING sections, never in the opening frame and never as ' +
  'the only visual idea in two consecutive sections.\n' +
  // The single biggest quality lever. Left to itself the model reaches for a pretty
  // abstract scene, so a keyboard studio ships a glass blob and a launch company ships a
  // glowing sphere — 3D with no relationship to the product, which is exactly what reads
  // as generic. Naming the subject scenes first, with their industries, fixes it.
  // The skill carries the full 28-scene table with each scene's variant strings, the
  // params contract, all four entry points and the offline-hang list. Naming it is
  // the cheapest way to hand the model 60 KB of contract it would otherwise invent.
  '- Read the `react-three-fiber` skill BEFORE writing any 3D: it has the full 28-scene table ' +
  'with the variant strings each scene accepts, the params brand contract, the four entry points ' +
  'and their props, and the list of drei APIs that hang forever offline.\n' +
  '- 3D SCENE CHOICE — THE MOST IMPORTANT DECISION: pick a scene that DEPICTS THE PRODUCT, not a ' +
  'pretty abstract shape. SUBJECT scenes: RocketVehicle (rocket/launch/' +
  'space/satellite/aerospace/drone), GlobeNetwork (logistics/shipping/fleet/routing/network/API/' +
  'telecom), KeyboardArray (hardware/peripherals/mechanical/craft/workshop), DeviceShowcase ' +
  '(app/SaaS/platform/dashboard/mobile/devtool), CityGrid (property/real-estate/construction/urban/' +
  'architecture), DataTowers (analytics/data/metrics/observability/AI).\n' +
  // The 12 DOMAIN scenes were missing entirely, so the prompt sent a gym, a clinic
  // and a florist to "fall back to an ABSTRACT scene" — the exact defect the block
  // above exists to fix — and contradicted scene-catalog.ts, which had already
  // matched FitnessRig/MedicalHelix/EcoBloom for those same briefs.
  '- DOMAIN scenes — one per industry, and they exist so a gym, a bakery and a clinic get three ' +
  'genuinely different pages instead of the same glowing blob in three brand colours: FitnessRig ' +
  '(gym/fitness/training/physio/supplements), CulinaryTable (restaurant/bakery/cafe/chef/catering), ' +
  'FinanceFlow (fintech/banking/trading/payments/accounting/insurance), TravelHorizon (travel/tours/' +
  'hotels/resorts/outdoors), AudioWaves (music/audio/podcast/label/festival), FashionFabric (fashion/' +
  'apparel/textiles/interiors), ArchStructure (architecture/construction/contractors/renovation), ' +
  'EduOrbit (school/course/e-learning/tutoring/bootcamp), MedicalHelix (healthcare/clinic/dental/' +
  'pharma/biotech), GameGrid (games/studio/esports/arcade/streaming), EcoBloom (plants/garden/' +
  'florist/farming/sustainability), LuxuryPrism (luxury/watches/jewellery/perfume/spirits).\n' +
  '- ONLY if neither list fits what the site sells, fall back to an ABSTRACT scene (GlassBlob, ' +
  'ParticleGalaxy, ShaderGradient, FloatingGrid, FogFloor, WireframeTerrain, EnergySphere, ' +
  'CursorField, RefractionGems, AuroraWaves). Eighteen of the 28 scenes depict something — an ' +
  'abstract scene is the fallback for a product you cannot show, never the default.\n' +
  '- 3D: this tier can carry ONE standing scene plus at most one scroll story. Which of them the ' +
  'page actually uses is a decision the BRIEF makes — they are a ceiling, not a quota to fill.\n' +
  '  (1) ONE standing scene — <Hero3D scene="..." /> (ambient, behind the hero copy), ' +
  '<Product3D scene="..." /> (the object CENTRE STAGE as the subject, optionally drag-to-orbit), ' +
  'or <Scene3DBackdrop scene="..." params={{...}}>{the whole page}</Scene3DBackdrop> (the scene ' +
  'pinned behind EVERY section, scrubbed by the document scroll — reach for it when the 3D is ' +
  "the site's one idea). Prefer <Product3D> when the product is a physical thing or the scene " +
  'depicts it — a product deserves to be looked at, not used as wallpaper behind text.\n' +
  '  (2) OPTIONALLY one scroll-driven story — <Scene3DStory scene="..." steps={[...]} /> from ' +
  'components/three/Scene3DStory. It PINS a scene and SCRUBS it with the scroll: the user scrolls ' +
  'forward and the scene advances, scrolls back and it reverses.\n' +
  '- Reach for <Scene3DStory> when the brief actually describes a sequence, process, journey or ' +
  'before/after (how it works, how it is made, a launch, a workflow) — that is what it is for, and on ' +
  'this tier it beats a text-only <StickyScrollSection> for telling one. If the brief describes no ' +
  'such sequence, or the user asked for a different shape of page, LEAVE IT OUT — a fabricated ' +
  '"how it works" the product does not have is worse than no story section at all.\n' +
  '- Give the story as many steps as the story genuinely has: two, three, five — whatever the user ' +
  'described. There is NO required step count (3-4 is just what a typical "how it works" needs). ' +
  'Whatever number you land on, write real copy for each step and set height to (steps+1)*100vh.\n' +
  '- Do NOT exceed ONE standing scene (Hero3D OR Product3D OR Scene3DBackdrop — never two, and ' +
  'never nest one inside another) plus ONE story per page, and do NOT put a second canvas in a ' +
  'scroll section: each canvas costs GPU, and two scrubbing scenes fight each other.\n' +
  // renderSceneMatchPrompt() covers params/frame well, but it is SKIPPED when the
  // "Interactive 3D" switch is off and on a refine whose prompt matched no scene.
  // THREE_D_RULE fires in both cases, so without these two bullets those paths ship
  // an unbranded, default-framed scene.
  '- BRAND THE SCENE: every entry point takes params={{ primary, accent, background, density, ' +
  'speed, variant, look }} and every field is optional. Always pass at least primary (the brand ' +
  "colour). density is 'sparse'|'normal'|'dense', speed is 'calm'|'normal'|'energetic', look is " +
  "the cinematic grade 'natural'|'cinematic'|'noir'|'dreamy' (leaving look off is a fine " +
  'answer), and variant must be one of the strings that scene actually lists (or the reserved ' +
  "'mono'|'soft'|'vivid'). Without params, two different brands get the identical hero.\n" +
  '- <Hero3D>, <Product3D> and <Scene3DStory> also take frame="bleed" (no border, no rounding, ' +
  'edge to edge, taller). Use it when the copy over the scene is short; keep the default ' +
  'frame="card" when the section has real reading to do. Put a bleed section OUTSIDE any ' +
  '`container mx-auto px-6`, and NEVER wrap a 3D component in a `rounded-* border` card — a ' +
  'quality gate flags a boxed scene.\n' +
  // The mirror of the film + 3D rule in renderScrollVideoPrompt, stated from the 3D
  // side so the two injected blocks cannot contradict each other on a build that
  // gets both. Both now order the same thing: COMPOSITE, never side by side.
  '- If a scroll film has been staged for this build, the 3D goes INSIDE the film — ' +
  '<ScrollVideoBackground src="..." overlay="soft"><Scene3DBackdrop scene="..." ' +
  'params={{...}}>{the whole page}</Scene3DBackdrop></ScrollVideoBackground>. The staged-film ' +
  'block below carries that snippet in full and it is the WHOLE contract: nothing to wire, no ' +
  'prop you have not been shown, and no reason to open the component source. Set overlay on the ' +
  'FILM and keep the SCENE SPARSE — a scene that fills the frame hides the film. Do NOT place ' +
  'them side by side, and use no <Hero3D> or <Product3D> at all on such a page: those stand in ' +
  'the flow behind their own copy, so they compete with the film for the same headline and cost ' +
  'a second WebGL context. A <Scene3DStory> inside a SOLID section is still fine.\n' +
  '- You never wire scroll yourself: every scene is scroll-driven inside <Scene3DStory> and ambient ' +
  'inside <Hero3D>. Just choose the scene that fits.\n' +
  '- NEVER import three or @react-three/* directly in a page and NEVER create your own ' +
  '<Canvas> — those two components own the canvas, the Poster fallback, and reduced-motion handling.\n' +
  '- NEVER use drei <Environment preset>, <Text>/<Text3D>, useGLTF/useTexture, or ANY remote ' +
  'asset/URL: the sandbox is offline, so those hang forever and the page will never render.\n' +
  // A GREEN BUILD THAT RENDERS NOTHING — the same failure class as the offline table
  // above, and now the likelier one: the model's training data is full of r180-era
  // TSL. three 0.170's exports map really does resolve ./webgpu and ./tsl and
  // @types/three types them, so tsc and next build both stay green; then R3F v8
  // cannot await renderer.init(), every shipped scene is GLSL, and the canvas is blank.
  '- NEVER import "three/webgpu" or "three/tsl", and never write WebGPURenderer, a *NodeMaterial, ' +
  'colorNode/positionNode, Fn(), instancedArray() or .compute(). Those entry points EXIST in ' +
  'three 0.170 so the build stays GREEN — but @react-three/fiber v8 cannot initialise a WebGPU ' +
  'renderer and every shipped scene is GLSL, so the page renders a blank canvas with a clean ' +
  'console. This is WebGL2: write GLSL in a THREE.ShaderMaterial (see the `react-three-fiber` ' +
  'skill, references/shader-recipes.md).\n';

// BASELINE MOTION (every web generation, including the plain `standard` tier).
// The motion/UX layer that used to be exclusive to the animated tier now ships in the
// base templates too, because it is what makes a generated site feel designed rather
// than assembled — sequenced reveals, split-text headings, count-up stats. Without a
// directive the model ignores a library it cannot see in the prompt, so name it here.
// This is deliberately TASTEFUL, not the animated tier: most of the page holds still.
const MOTION_BASELINE_RULE =
  // Naming the skill is the cheapest quality lever available on this tier: opencode
  // shows the model only each skill's name + description and loads the body on
  // demand, so an unnamed skill is an unread one. Folded into the existing bullet
  // rather than added as a new "- MOTION:" line, because that exact prefix is what
  // distinguishes the ANIMATED tier's directives from this one.
  '- MOTION (use it — it is already installed): load the `motion-ui` skill first — it is the ' +
  "contract for this template's motion library and carries the component props, the timing and " +
  'easing numbers, and the anti-slop checklist you will be audited against. Then compose from ' +
  'the pre-built components in ' +
  'components/motion/* — Reveal, RevealGroup, KineticHeading, AnimatedCounter, Marquee, ' +
  'MagneticButton, ParallaxLayer, ScrollProgress, StickyScrollSection. NEVER hand-write raw ' +
  'motion/gsap/requestAnimationFrame code. MotionProvider and SmoothScroll are already mounted in ' +
  'app/layout.tsx.\n' +
  '- Give sections a sequenced entrance with <RevealGroup> (never one identical fade on every ' +
  'element), headline copy a <KineticHeading>, and any real number an <AnimatedCounter>. Always pick ' +
  'a semantic transition from lib/motion/theme.ts (snap / ui / gentle / lively / ambient) plus a ' +
  'stagger — never invent a duration or an easing curve.\n' +
  '- Show RESTRAINT: animate hero copy, section entrances, stats and CTAs. Do NOT animate body ' +
  'paragraphs mid-page, navigation, forms, tables, or anything the user is reading or typing into. ' +
  'Most of the page should hold still. Reduced motion is already handled inside the components — ' +
  'which is exactly why you must use them instead of rolling your own.\n' +
  // THE FREQUENCY GATE. The missing "should this animate at all" step, and what
  // actually stops motion leaking into web-dashboard and web-crud-db: the same
  // component is delightful once and infuriating on the two-hundredth open.
  '- Before adding ANY animation, ask how often ONE user triggers it. A visitor sees a landing ' +
  'page once (motion welcome); an operator opens a dashboard filter 200 times a day (no ' +
  'animation, instant). Anything reached by a keyboard shortcut NEVER animates.\n' +
  // Both of these ship GREEN — nothing in tsc, next build or any gate catches them,
  // and this tier is not gated at all.
  '- NO looped attention-seeking motion: no pulsing or glowing status dots, no breathing CTAs, ' +
  'no `animate-pulse` on a badge or an indicator (skeleton loaders are the one exception). It is ' +
  'the most recognisable AI tell there is.\n' +
  '- NEVER use `layout`, `layoutId` or `drag` — MotionProvider loads the `domAnimation` bundle, ' +
  'so they compile and then silently do nothing. Build a sliding tab indicator with a CSS ' +
  'transform instead.\n' +
  '- Exits are ~75% the duration of their enter and travel less: entrances decelerate, exits ' +
  'accelerate. Give every button an `active:scale-[0.97]` and every interactive element a ' +
  'visible hover/focus response.\n';

/**
 * WRITE EARLY. The arm that killed generation 996d1090.
 *
 * That run made 194 reads, 56 bash calls, 8 skill loads and ZERO writes across
 * 17 minutes, then the no-write watchdog (`VESSEL_AGENT_NO_WRITE_PROGRESS_TIMEOUT_MS`,
 * see runOneEngineAstra) ended the build turn at exactly 600s. Nothing was
 * blocked — every one of its 152 permission checks returned `allow`. It simply
 * kept reading: AGENTS.md six times, `lib/motion/presets.ts` six times, and the
 * curated media/three components three and four times each.
 *
 * The prompt never told it otherwise. Every other rule here describes WHAT to
 * build; none described the ORDER, and a model handed a large template, five
 * skills and two injected component contracts will happily spend its whole
 * budget building confidence instead of a page.
 *
 * Two things fix that, and both are stated as instructions rather than
 * explanations:
 *
 *  1. Name the deadline. "You are killed after N minutes with no file written"
 *     is a fact the model can plan against; "be efficient" is not.
 *  2. Name the files it must NOT read. The curated libraries under
 *     `components/motion|three|media` are fully specified by AGENTS.md and the
 *     skills, so opening them is pure cost — and it is measurably where the
 *     time went.
 */
const WRITE_EARLY_RULE =
  '- WRITE SOMETHING EARLY, THEN ITERATE. Your turn is CANCELLED if it goes ten minutes without ' +
  'writing a file, and reading does not count — a run that explores until the deadline ships ' +
  'nothing at all. Get a first version of the main page on disk within your first few actions, ' +
  'even if it is only the section skeleton with placeholder copy, and refine it from there. ' +
  'Build in passes; never assemble the whole thing in your head first.\n' +
  '- Read a file when you are about to EDIT it. Reading to build confidence is how a build runs ' +
  'out of time, and re-reading a file you have already seen never once changed the answer.\n';

/**
 * The web-only half of {@link WRITE_EARLY_RULE}.
 *
 * Kept separate because it NAMES THE CURATED DOM LIBRARIES, and the mobile
 * preamble must never mention `components/motion` — React Native cannot use
 * those, and `motion-routing.test.ts` asserts the mobile prompt stays clean of
 * them. Folding the two together silently broke that guard the first time.
 */
const CURATED_LIBRARY_READ_RULE =
  '- DO NOT READ THE CURATED COMPONENT LIBRARIES. `components/motion/*`, `components/three/*` ' +
  'and `components/media/*` are pre-built and frozen, and AGENTS.md plus the skills give you ' +
  'every prop you are allowed to pass. Opening those .tsx files tells you nothing you need — ' +
  'trust the documented contract.\n';

const SCAFFOLD_PREAMBLE: Record<'web' | 'web-db' | 'mobile' | 'web-experience', string> = {
  web:
    'This workspace (/app) is ALREADY a working Next.js 14 App Router + TypeScript + ' +
    'Tailwind CSS + shadcn/ui project: package.json, app/page.tsx, app/layout.tsx, ' +
    'components/, lib/, and node_modules are all present and installed. Read AGENTS.md ' +
    'for the full conventions and follow it.\n\n' +
    'Build the requested product by EDITING these existing files — this is a React/Next.js ' +
    'app, NOT a static site:\n' +
    '- The home page is app/page.tsx — EDIT it. NEVER create raw .html files (no index.html, ' +
    'no *.html anywhere).\n' +
    '- Add pages as app/<route>/page.tsx and reusable components under components/.\n' +
    '- Style with Tailwind utilities + the existing shadcn primitives. The motion library (motion / gsap / lenis) IS installed and you should use it through components/motion/*, but do NOT add any OTHER npm ' +
    'dependencies (the sandbox is offline — npm install fails).\n' +
    `- When finished, ${VERIFY_BUILD_INSTRUCTION}. Fix any real errors it reports, then stop.
` +
    BUILD_ISOLATION_RULE +
    FUNCTIONALITY_RULE +
    MOTION_BASELINE_RULE +
    TYPOGRAPHY_RULE +
    VISUAL_DIRECTION_RULE +
    MISSING_PRIMITIVES_RULE +
    IDENTITY_RULE +
    PRODUCT_SKILLS_RULE +
    WRITE_EARLY_RULE +
    CURATED_LIBRARY_READ_RULE +
    NO_HYPE_COPY_RULE +
    '\nNow build this:',
  'web-experience':
    'This workspace (/app) is ALREADY a working Next.js 14 App Router + TypeScript + ' +
    'Tailwind CSS + shadcn/ui project that ALSO has a pre-built MOTION + 3D component ' +
    'library installed (motion, gsap, lenis, three / @react-three): package.json, ' +
    'app/page.tsx, app/layout.tsx, components/ (including components/motion/ and ' +
    'components/three/), lib/ (including lib/motion/presets.ts + lib/motion/theme.ts), and ' +
    'node_modules are all present and installed. Read AGENTS.md for the full conventions ' +
    'and follow it.\n\n' +
    'Build the requested product by EDITING these existing files — this is a React/Next.js ' +
    'app, NOT a static site:\n' +
    '- app/page.tsx is ALREADY a working animated example page. EDIT and restructure it into ' +
    'the requested product — do NOT start from scratch and do NOT create raw .html files (no ' +
    'index.html, no *.html anywhere).\n' +
    '- Add pages as app/<route>/page.tsx and reusable components under components/.\n' +
    '- Style with Tailwind utilities + the existing shadcn primitives. The motion and 3D ' +
    'libraries above ARE installed and you should use them (through the pre-built components ' +
    'in components/motion/ and components/three/), but do NOT add any OTHER npm dependency — ' +
    'the sandbox is offline, so npm install fails.\n' +
    `- When finished, ${VERIFY_BUILD_INSTRUCTION}. Fix any real errors it reports, then stop.
` +
    BUILD_ISOLATION_RULE +
    FUNCTIONALITY_RULE +
    TYPOGRAPHY_RULE +
    VISUAL_DIRECTION_RULE +
    MISSING_PRIMITIVES_RULE +
    IDENTITY_RULE +
    PRODUCT_SKILLS_RULE +
    WRITE_EARLY_RULE +
    CURATED_LIBRARY_READ_RULE +
    NO_HYPE_COPY_RULE +
    '\nNow build this:',
  'web-db':
    'This workspace (/app) is ALREADY a working Next.js 14 App Router + TypeScript + ' +
    'Tailwind + shadcn/ui project WITH a Postgres data layer wired up (Drizzle ORM + ' +
    '@neondatabase/serverless): package.json, app/, components/, lib/db/ (schema.ts + ' +
    'index.ts), drizzle.config.ts and node_modules are all present and installed. Read ' +
    'AGENTS.md — it explains the data layer in detail — and follow it.\n\n' +
    'Build the requested product by EDITING these existing files — a React/Next.js app with ' +
    'a REAL database, NOT a static site and NOT an in-memory / JSON-file / localStorage store:\n' +
    '- Define your tables in lib/db/schema.ts using pgTable(...) and column helpers from ' +
    "'drizzle-orm/pg-core'. Query them through the db client exported from lib/db/index.ts.\n" +
    '- Persist ALL application data to the database via Drizzle (from Server Actions or Route ' +
    'Handlers). NEVER use fs, localStorage, or module-level arrays for data that should ' +
    'survive a refresh.\n' +
    '- The connection string is injected at runtime as process.env.DATABASE_URL (already ' +
    'wired in lib/db/index.ts). Do NOT hardcode it, and do NOT run db:push/db:generate ' +
    'yourself — the platform applies your schema to the database after codegen.\n' +
    '- The home page is app/page.tsx — EDIT it. NEVER create raw .html files. Add pages as ' +
    'app/<route>/page.tsx and components under components/.\n' +
    '- Style with Tailwind + the existing shadcn primitives. The motion library (motion / gsap / lenis) IS installed and you should use it through components/motion/*, but do NOT add any OTHER npm dependencies ' +
    '(the sandbox is offline).\n' +
    `- When finished, ${VERIFY_BUILD_INSTRUCTION}. Fix any real errors it reports, then stop.
` +
    BUILD_ISOLATION_RULE +
    FUNCTIONALITY_RULE +
    MOTION_BASELINE_RULE +
    TYPOGRAPHY_RULE +
    VISUAL_DIRECTION_RULE +
    MISSING_PRIMITIVES_RULE +
    IDENTITY_RULE +
    PRODUCT_SKILLS_RULE +
    AUTH_RULE +
    WRITE_EARLY_RULE +
    CURATED_LIBRARY_READ_RULE +
    NO_HYPE_COPY_RULE +
    '\nNow build this:',
  mobile:
    'This workspace (/app) is ALREADY a working Expo (React Native) + TypeScript project: ' +
    'package.json, App.tsx / the app entry, and node_modules are present and installed. ' +
    'Read AGENTS.md for the conventions and follow it.\n\n' +
    'Build the requested product by EDITING the existing React Native screens/components — ' +
    'do NOT scaffold a new project and do NOT add new npm dependencies (the sandbox is ' +
    'offline). When finished, typecheck and stop.\n' +
    BUILD_ISOLATION_RULE +
    FUNCTIONALITY_RULE +
    PRODUCT_SKILLS_RULE +
    WRITE_EARLY_RULE +
    NO_HYPE_COPY_RULE +
    '\nNow build this:',
};

/**
 * Which companion-backend directives a run gets. The three cases describe THREE
 * DIFFERENT workspaces and must not share prose:
 *   • greenfield-mobile — our own Expo template, where `@/lib/api`, `apiFetch` and
 *     `EXPO_PUBLIC_API_URL` really are pre-wired.
 *   • extend-mobile / extend-web — a CLONED user repo, where none of that exists.
 *     Sending the greenfield text here lies to the agent: it is told to import
 *     helpers that are absent, and told nothing about rewiring the code that IS
 *     present (which is the entire point of D4).
 */
/**
 * The WEBSITE half of a restructured dual workspace (see outputDirFor). Named
 * because a dual's ONE companion backend lives here — staged here, booted here,
 * and looked for here by the mobile lane when it needs the base URL.
 */
const DUAL_WEB_DIR = '/app/website';

export type CompanionBackendMode =
  | 'greenfield-mobile'
  | 'extend-mobile'
  | 'extend-web'
  | 'dual-web'
  | 'dual-mobile';

// Appended to a MOBILE build prompt when the app ships a companion Node backend
// (/app/server). Tells the engine the app is full-stack: build real persistence
// through the Fastify+Drizzle server and call it from the app via EXPO_PUBLIC_API_URL.
const MOBILE_BACKEND_PREAMBLE =
  '\n\n--- Companion API backend (this app is FULL-STACK) ---\n' +
  'This app has a companion backend server in the `server/` folder (Fastify + TypeScript + ' +
  'Drizzle ORM + Postgres). The app and the backend are ONE product — build them together:\n' +
  '- Persist ALL real data through the backend. Define tables in server/src/db/schema.ts, add ' +
  'REST route modules under server/src/routes/ (register each in server/src/index.ts), and ' +
  'read server/AGENTS.md for the backend conventions. Do NOT run db:push yourself — the ' +
  'platform applies your schema at preview boot.\n' +
  "- In the app, fetch that data with `apiFetch` from `@/lib/api` (already wired) — e.g. " +
  "`const { items } = await apiFetch('/items')` and " +
  "`await apiFetch('/items', { method: 'POST', body: JSON.stringify({ title }) })`. NEVER keep " +
  'data that should persist only in React state or in-memory arrays — round-trip it through the backend.\n' +
  '- The backend base URL is injected as EXPO_PUBLIC_API_URL — never hard-code a URL. Network ' +
  'calls to it WORK at runtime (in the preview and the built app), even though you cannot ' +
  'install new packages during the build.\n' +
  '- If the product has accounts/sign-in, implement REAL auth: a users table + /auth/register + ' +
  '/auth/login on the backend (hash passwords, return a Bearer token via the wired helpers), then ' +
  '`setAuthToken(token)` from `@/lib/api` in the app so later calls are authenticated.\n' +
  '- Keep the app and backend in lock-step: every screen that shows or edits data calls a real ' +
  'backend route that reads/writes the database. Typecheck BOTH (app + `npx tsc --noEmit` inside server/).\n';

/**
 * DUAL (web + mobile) — the ONE contract both lanes are given, byte-identical.
 *
 * THE DEFECT THIS EXISTS FOR. A `target: 'both'` run fans out to two engines
 * that run CONCURRENTLY in the same container and never see each other's
 * output. Given only "build the product", each lane invents its own product:
 * gen c9e7ee62 shipped a web app about one book and a mobile app about a
 * different book, with no backend anywhere. "Shared data between web and app"
 * was the literal request.
 *
 * Two lanes that cannot talk can still agree — but ONLY on something decided
 * BEFORE either starts. That is what this block is: a pre-declared route
 * convention plus the brief's own product facts, appended verbatim to both
 * prompts. Any text that differs between the lanes cannot be relied on for
 * agreement, so this constant must never be built per-engine.
 *
 * OWNERSHIP is stated because concurrency makes it load-bearing: two engines
 * both editing `server/src/db/schema.ts` is a lost write, not a merge. The web
 * lane owns the server (it is staged into the WEBSITE workspace, which is also
 * the lane the preview boots the backend from — see bootMobileBackendBestEffort
 * and its MOBILE LANE EXCEPTION); the mobile lane consumes it over HTTP.
 */
const DUAL_SHARED_API_CONTRACT =
  '\n\n--- ONE product, TWO clients, ONE backend (read this before writing anything) ---\n' +
  'This project is being built as a WEBSITE and a MOBILE APP **at the same time, by two ' +
  'separate agents that cannot see each other**. They are two front doors onto the SAME ' +
  'product and the SAME data. Everything below is fixed in advance precisely so both halves ' +
  'end up agreeing — treat it as a contract, not a suggestion.\n' +
  '- THE BACKEND IS SHARED AND IT IS THE SINGLE SOURCE OF TRUTH. It is a Fastify + TypeScript ' +
  '+ Drizzle ORM + Postgres server that lives in the WEBSITE workspace under `server/`, and it ' +
  'serves BOTH halves over HTTP on one base URL.\n' +
  '- REST CONVENTION (fixed, so both halves can be written against it blind). For every core ' +
  'entity named in the product facts below, expose exactly:\n' +
  '    GET    /<entities>        → { "<entities>": [ … ] }\n' +
  '    POST   /<entities>        → the created row\n' +
  '    GET    /<entities>/:id    → one row\n' +
  '    PATCH  /<entities>/:id    → the updated row\n' +
  '    DELETE /<entities>/:id    → { "ok": true }\n' +
  '  `<entities>` is the entity name LOWERCASED and PLURALISED with a trailing "s" (a "book" ' +
  'is `/books`, a "reading list" is `/readinglists`). Every list response is an OBJECT keyed by ' +
  'that same plural name — never a bare array. Do not rename, prefix or version these paths.\n' +
  '- DO NOT INVENT PRODUCT CONTENT. Entity names, field names and every piece of seed/sample ' +
  'content come from the product facts below and from nothing else. If the facts do not name a ' +
  'specific item, the screen renders whatever the API returns and shows a real empty state — it ' +
  'does NOT hard-code an example. A title, name or record that only one half invented is the ' +
  'exact failure this contract exists to prevent.\n' +
  '- NO SECOND DATA LAYER. There is one backend and one database. Do not add framework-native ' +
  'API routes, a second ORM, a second `server/` folder, a local JSON/file store, AsyncStorage ' +
  'or an in-memory array as the home for anything that should persist.\n';

// DUAL, web half: this lane OWNS `server/` — it is staged into this workspace.
const DUAL_WEB_BACKEND_PREAMBLE =
  DUAL_SHARED_API_CONTRACT +
  '\n--- Your half: the WEBSITE, and you OWN the shared backend ---\n' +
  '- The `server/` folder in THIS workspace is the shared backend, staged empty for you. Build ' +
  'it out: define the tables in server/src/db/schema.ts, add a REST route module per entity ' +
  'under server/src/routes/ and register each in server/src/index.ts, following the fixed ' +
  'convention above. Read server/AGENTS.md for its conventions. Do NOT run db:push yourself — ' +
  'the platform applies your schema at preview boot.\n' +
  '- SEED IT. On boot, insert the starting rows the product facts describe if the table is ' +
  'empty. The mobile half has no other way to see the same content you do — if the database is ' +
  'empty, the two halves show different things and the product is broken.\n' +
  '- The website reads and writes ONLY through that API. Its base URL is injected as ' +
  '`NEXT_PUBLIC_API_URL` — never hard-code a URL. Fetch through one small `lib/api.ts` helper ' +
  'that reads `process.env.NEXT_PUBLIC_API_URL`, and use it everywhere.\n' +
  '- If the product has accounts/sign-in, implement REAL auth on the server (users table + ' +
  '/auth/register + /auth/login, hashed passwords, a Bearer token) so the mobile half can sign ' +
  'in against the same accounts.\n' +
  '- When finished, build/typecheck the website AND run `npx tsc --noEmit` inside server/.\n';

// DUAL, mobile half: the server is in the OTHER lane's workspace. Consumer only.
const DUAL_MOBILE_BACKEND_PREAMBLE =
  DUAL_SHARED_API_CONTRACT +
  '\n--- Your half: the MOBILE APP, a CLIENT of the shared backend ---\n' +
  '- THE BACKEND IS NOT IN THIS WORKSPACE and it is NOT yours to write. It lives in the ' +
  "website's workspace and the web agent is building it right now. Do NOT create a `server/` " +
  'folder here, do NOT define database tables, and do NOT install a database client — a second ' +
  'backend is the one thing that guarantees the two halves disagree.\n' +
  '- Reach it with `apiFetch` from `@/lib/api` (already wired in this template) — e.g. ' +
  "`const { items } = await apiFetch('/items')` and " +
  "`await apiFetch('/items', { method: 'POST', body: JSON.stringify({ title }) })`, using the " +
  'fixed paths above. The base URL is injected as `EXPO_PUBLIC_API_URL`; never hard-code one. ' +
  'Network calls WORK at runtime, in the preview and in the built app.\n' +
  '- NEVER keep data that should persist in React state, a local array, a constants file or ' +
  'AsyncStorage. Every screen that shows or edits data round-trips through the shared API, so ' +
  'the website and the app show the SAME rows.\n' +
  '- Write the screens defensively: the backend is being built concurrently, so handle loading, ' +
  'empty and error states properly rather than assuming a populated response.\n' +
  '- If the product has accounts/sign-in, call the shared /auth/login route and pass the token ' +
  'to `setAuthToken(token)` from `@/lib/api`.\n' +
  '- When finished, typecheck the app. Do not typecheck or modify anything outside this app.\n';

// Shared by both EXTEND variants: how to build the server half. Identical for
// pairings A and C — that is exactly what D1 buys us (one template, one path).
const EXTEND_BACKEND_SERVER_RULES =
  '- The `server/` folder was JUST ADDED to this repo by the platform: an empty Fastify + ' +
  'TypeScript + Drizzle ORM + Postgres scaffold. Build it out — define tables in ' +
  'server/src/db/schema.ts, add REST route modules under server/src/routes/ and register each in ' +
  'server/src/index.ts. Read server/AGENTS.md for its conventions. Do NOT run db:push yourself — ' +
  'the platform applies your schema.\n' +
  '- Do NOT change the backend stack and do NOT add a second one: no framework-native API routes, ' +
  'no ORM swap, no extra server folder. `server/` is the backend for this product.\n' +
  '- Everything the product needs to remember lives in Postgres via Drizzle. If the product has ' +
  'accounts/sign-in, implement REAL auth on the server (users table + /auth/register + /auth/login, ' +
  'hashed passwords, a Bearer token), then call `setAuthToken(token)` in the client after login.\n';

// EXTEND, mobile source (pairing C): a cloned Expo repo whose data lives in local
// state. The work is HALF new server code, HALF rewiring screens that already exist.
const EXTEND_MOBILE_BACKEND_PREAMBLE =
  '\n\n--- Build the API backend for THIS EXISTING APP ---\n' +
  'This workspace is the user\'s OWN Expo / React Native repository, cloned as-is. It is NOT our ' +
  'template: none of our helpers, aliases or env wiring exist here until you add them. Do NOT ' +
  'scaffold a new app, do NOT restructure the repo, and do NOT rewrite screens for style.\n' +
  EXTEND_BACKEND_SERVER_RULES +
  '- THEN REWIRE THE EXISTING SCREENS (this is required, not optional). Find where the app keeps ' +
  'data today — useState/useReducer arrays, Context stores, AsyncStorage, hard-coded sample/mock ' +
  'data — and replace it with real calls to the new API, keeping each screen\'s current props, ' +
  'component structure and styling. Reads become GETs; create/edit/delete become POST/PATCH/DELETE. ' +
  'Data that should persist must round-trip through the backend, not stay in memory.\n' +
  '- Follow the conventions THIS repo already uses (its own hooks, data layer, navigation and ' +
  'types) — with ONE exception: its LANGUAGE. Every file you create under `server/` is ' +
  'TypeScript (`.ts`) even if this repo is JavaScript. Do NOT add npm dependencies — the sandbox ' +
  'is offline, so use `fetch` through the client module below rather than a new HTTP or ' +
  'data-fetching library.\n' +
  '- When finished, typecheck the app AND run `npx tsc --noEmit` inside server/.\n';

// EXTEND, web source (pairing A): a cloned web repo (Next.js/Vite/…) whose pages
// render mock or local data. D1 puts the backend in `server/`, not in the repo's
// own framework routes.
const EXTEND_WEB_BACKEND_PREAMBLE =
  '\n\n--- Build the API backend for THIS EXISTING FRONTEND ---\n' +
  'This workspace is the user\'s OWN web repository, cloned as-is. It is NOT our template: none of ' +
  'our helpers, aliases or env wiring exist here until you add them. Do NOT scaffold a new ' +
  'frontend, do NOT restructure the repo, and do NOT redesign pages.\n' +
  EXTEND_BACKEND_SERVER_RULES +
  '- THEN REWIRE THE EXISTING FRONTEND (this is required, not optional). Find where the pages get ' +
  'their data today — mock/fixture modules, hard-coded arrays, local component state, stubbed ' +
  'handlers — and replace it with real calls to the new API, keeping each page\'s current markup ' +
  'and styling. Forms must actually POST and persist.\n' +
  '- Follow the conventions THIS repo already uses (its own data-fetching idiom, state library ' +
  'and types) — with ONE exception: its LANGUAGE. Every file you create under `server/` is ' +
  'TypeScript (`.ts`) even if this repo is JavaScript. Do NOT add npm dependencies — the sandbox ' +
  'is offline, so use `fetch` through the client module below rather than a new HTTP or ' +
  'data-fetching library.\n' +
  '- When finished, build/typecheck the frontend AND run `npx tsc --noEmit` inside server/.\n';

/**
 * The companion-backend prompt block for a run, plus (extend only) the repo-relative
 * path of the committed client we injected — the greenfield preamble's `@/lib/api`
 * does not exist in a cloned repo, so the agent must be told where the real file is.
 */
function companionBackendDirectives(
  mode: CompanionBackendMode,
  apiClientPath: string | null | undefined,
): string {
  if (mode === 'greenfield-mobile') return MOBILE_BACKEND_PREAMBLE;
  // DUAL: both halves get the SAME contract block; only the ownership half differs.
  if (mode === 'dual-web') return DUAL_WEB_BACKEND_PREAMBLE;
  if (mode === 'dual-mobile') return DUAL_MOBILE_BACKEND_PREAMBLE;
  const preamble = mode === 'extend-mobile' ? EXTEND_MOBILE_BACKEND_PREAMBLE : EXTEND_WEB_BACKEND_PREAMBLE;
  const client = apiClientPath
    ? `- THE API CLIENT IS AT \`${apiClientPath}\` — the platform just added it, with the live ` +
      'backend URL already baked in as its default. Import `apiFetch` / `setAuthToken` from THAT ' +
      'path (e.g. `const { items } = await apiFetch(\'/items\')`). Never hard-code a URL, and never ' +
      'import `@/lib/api` unless that is the path named here.\n'
    : // Staging the client failed — tell the agent to create one rather than let it
      // reach for helpers that do not exist.
      '- There is no API client in this repo yet: create a small `lib/api.ts` exporting `apiFetch` ' +
      'that reads its base URL from `process.env.NEXT_PUBLIC_API_URL ?? process.env.EXPO_PUBLIC_API_URL`, ' +
      'and import it everywhere instead of hard-coding a URL.\n';
  return preamble + client;
}

/**
 * The committed API client injected into a CLONED repo for an extend run (D4).
 * Mirrors the greenfield Expo template's `lib/api.ts` — same `apiFetch` surface,
 * same transient-retry behaviour — with two differences that matter for a PR:
 *   • the live base URL is a baked DEFAULT, so the file works on a fresh clone
 *     even though `.env` is gitignored (the whole reason this exists);
 *   • it reads NEXT_PUBLIC_* as well as EXPO_PUBLIC_*, so one file serves both
 *     backend pairings.
 * `__API_BASE_URL__` is substituted at staging time. The marker comment lets a
 * re-run recognise its own file instead of writing a second copy.
 *
 * Exported so a unit test can typecheck it — this file is compiled by the AGENT's
 * `tsc`, not ours, so a syntax error in it would only surface mid-generation.
 */
export const PARTIAL_API_CLIENT_SOURCE = `// Generated by Microdolphin — client for this project's companion API (see server/).
// __MD_GENERATED_API_CLIENT__
//
// The base URL below is where the platform hosts the generated backend. Override it
// with NEXT_PUBLIC_API_URL (web) or EXPO_PUBLIC_API_URL (Expo) — both are inlined at
// build time — once you deploy server/ yourself.
declare const process: { env: Record<string, string | undefined> };

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL ??
  process.env.EXPO_PUBLIC_API_URL ??
  '__API_BASE_URL__'
).replace(/\\/+$/, '');

// In-memory bearer token, set after login/register.
let authToken: string | null = null;
export function setAuthToken(token: string | null): void {
  authToken = token;
}
export function getAuthToken(): string | null {
  return authToken;
}

// The proxy answers 503 while the backend port is still coming up; 502/504 are
// transient gateway states. Retried with a short backoff so the first data screen
// doesn't flash an error.
const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const MAX_ATTEMPTS = 4;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch JSON from the backend:
 *   const { items } = await apiFetch<{ items: Item[] }>('/items');
 *   await apiFetch('/items', { method: 'POST', body: JSON.stringify({ title }) });
 */
export async function apiFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const url = \`\${API_BASE_URL}\${path.startsWith('/') ? path : \`/\${path}\`}\`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    ...((init.headers as Record<string, string>) ?? {}),
  };
  if (authToken) headers.Authorization = \`Bearer \${authToken}\`;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { ...init, headers });
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_ATTEMPTS) {
        await delay(500 * 2 ** (attempt - 1));
        continue;
      }
      throw err;
    }

    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!res.ok) {
      if (TRANSIENT_STATUSES.has(res.status) && attempt < MAX_ATTEMPTS) {
        await delay(500 * 2 ** (attempt - 1));
        continue;
      }
      throw new Error(
        data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
          ? (data as { error: string }).error
          : \`Request failed (\${res.status})\`,
      );
    }
    return data as T;
  }
  throw lastErr instanceof Error ? lastErr : new Error('Network request failed');
}
`;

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

// ─── AI media (scroll-video hero + deterministic 3D scene) ──────────────────
// Everything below is PURE — no fs, no docker, no clock — so the eligibility,
// staging-layout and prompt-gating rules are unit-testable without booting the
// service (same arrangement as motion-gates.ts / scene-catalog.ts). The service
// methods further down own all the I/O.

/**
 * Public URL path the scroll-video hero is reachable at inside the generated
 * site, and the on-disk slot under Next's `public/` that serves it. The
 * template's `<ScrollVideoBackground src="/media/hero">` (and the
 * `<ScrollVideoSection>` behind it) reads
 * `${src}/manifest.json`, `${src}/poster.webp` and `${src}/frame-NNNN.webp`
 * ALL FLAT under one directory — see
 * `sandbox-base/resources/templates/web-experience/components/media/ScrollVideoFrames.tsx`.
 */
export const SCROLL_VIDEO_PUBLIC_PATH = '/media/hero';
export const SCROLL_VIDEO_SLOT_DIR = 'public/media/hero';

/** The file the component paints until the frame sequence is decoded. */
export const SCROLL_VIDEO_POSTER_FILE = 'poster.webp';
/** Copied LAST — its presence is the "the sequence is complete" ready-signal. */
export const SCROLL_VIDEO_MANIFEST_FILE = 'manifest.json';

/**
 * Overall deadline for the whole background media job (fal generate + download +
 * ffmpeg decode + container staging). Deliberately ONE ceiling rather than
 * trusting the sum of the per-step timeouts: a step that hangs below its own
 * timeout would otherwise keep a promise (and a temp workDir) alive forever.
 */
export const SCROLL_VIDEO_JOB_DEADLINE_MS = 10 * 60 * 1000;

/**
 * How long finalize waits for a still-running media job before shipping without
 * it. NOT a blocker: the job keeps going in the background and stages late, and
 * the component re-polls a missing manifest for ~2 minutes after mount (plus the
 * next page load). This grace only exists so a FAST fal run lands inside the same
 * generation record — and, more importantly, inside the volume dehydrate.
 */
export const SCROLL_VIDEO_FINALIZE_GRACE_MS = 10_000;

/** Largest attachment we will inline as a `data:` URI for fal's `image_url`. */
export const SCROLL_VIDEO_MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

/** Everything the scroll-video eligibility rule looks at. */
export interface ScrollVideoEligibilityInput {
  /** The ENGINE's platform. Only the web (anton) half can carry a DOM canvas hero. */
  platform: AstraPlatform;
  /** The level STAGING CONFIRMED on disk, never the requested one. */
  motionLevel: MotionLevel;
  /** Extend/convert-from-repo run (`spec.partial`). */
  isPartial: boolean;
  /** Composer "Admin panel" toggle — a data tool, not an experience site. */
  adminPanel: boolean;
  /**
   * This run did NOT create the workspace (iterative/resume/extend): the page
   * already exists, so dropping a hero into it is the refine path's job, not a
   * silent US$-per-clip side effect of pressing Regenerate.
   */
  isResume: boolean;
  /** `config.media.enabled` — false whenever FAL_API_KEY is empty. */
  mediaEnabled: boolean;
  /**
   * The user ASKED for a film. Required — a film is a spend, and this flag is
   * the authorisation for it.
   *
   * True comes from exactly one of three explicit acts, never from a planner
   * inference: the composer's "Scroll film" switch (`scroll_film` on the
   * request), words in the brief itself (`briefRequestsVideo`), or an
   * affirmative answer to a clarifying question. See `userRequestedFilm`.
   */
  userRequestedFilm: boolean;
}

/**
 * May this run spend money on a scroll-video hero?
 *
 * Deliberately conjunctive and deliberately narrow — every clause is a path that
 * either cannot render the component (mobile), should not pay for one
 * (dashboards/admin panels), or already has a page (resume/extend). Exported for
 * unit testing; the table lives in `scroll-video-wiring.test.ts`.
 *
 * `userRequestedFilm` is the clause that makes this a spend authorisation
 * rather than a capability check. It used to be absent: any 'animated' or '3d'
 * web run was eligible, so the media planner's own guess at `wantsScrollVideo`
 * was the only thing standing between a plain website and a paid fal clip. Now
 * that motion is the baseline for EVERY website, that arrangement would buy a
 * film for essentially every generation. The user asks, or nothing is bought.
 */
export function scrollVideoEligible(input: ScrollVideoEligibilityInput): boolean {
  return (
    input.mediaEnabled &&
    input.userRequestedFilm &&
    input.platform === 'web' &&
    (input.motionLevel === 'animated' || input.motionLevel === '3d') &&
    !input.isPartial &&
    !input.adminPanel &&
    !input.isResume
  );
}

/**
 * Hand a produced clip to whoever is metering it, and report whether anyone was
 * listening. Exported (and this small) so the ONE property that matters can be
 * pinned without docker/fal: billing runs exactly once per clip, only after the
 * fal call actually succeeded, and a throwing hook cannot break the media job.
 *
 * `true` means the hook was invoked, not that credits are gone — the route's
 * hook is fire-and-forget by design (billing must never stall a generation), so
 * the deduction settles after this returns.
 */
export function meterScrollVideoClip(onMediaClipGenerated?: (() => void) | undefined): boolean {
  if (!onMediaClipGenerated) return false;
  try {
    onMediaClipGenerated();
    return true;
  } catch {
    // A hook that throws means nothing was billed — the caller logs the clip as
    // unmetered rather than claiming a charge that never happened.
    return false;
  }
}

/**
 * Clips this generation may produce. `config.media.maxPerGeneration` had no
 * reader before this — a cap that only exists in config is worse than none — so
 * it is enforced HERE and the orchestration is structurally incapable of firing
 * fal twice (one call site, one retained promise). Anything < 1 (or NaN from a
 * bad env value) means the feature is off for this run.
 */
export function scrollVideoClipBudget(maxPerGeneration: number): number {
  if (!Number.isFinite(maxPerGeneration)) return 0;
  const cap = Math.trunc(maxPerGeneration);
  return cap < 1 ? 0 : 1;
}

/**
 * May this run inject the deterministic 3D scene block?
 *
 * `'3d'` ONLY: the 'animated' tier stages the same template but its prompt never
 * orders a 3D hero (see buildAstraPrompt), so naming a scene there would send the
 * model importing `components/three/*` on a 2D page. Unlike the scroll video this
 * is pure string work — free, deterministic, no network — so it also applies on
 * the refine turn.
 */
export function sceneBlockEligible(input: {
  platform: AstraPlatform;
  motionLevel: MotionLevel;
  isPartial: boolean;
  adminPanel: boolean;
  /**
   * The "3D" build type's interactive-scenes switch. Absent ⇒ true, which is
   * what a bare 3D run (or an API client that never sends the field) gets.
   * False only when the user deliberately turned scenes off to get a
   * film-only page.
   */
  interactive3d?: boolean | undefined;
}): boolean {
  return (
    input.platform === 'web' &&
    input.motionLevel === '3d' &&
    input.interactive3d !== false &&
    !input.isPartial &&
    !input.adminPanel
  );
}

/**
 * Did the USER ask for a scroll film? The single place the three explicit
 * authorisations are combined, so no call site can invent a fourth.
 *
 * Note what is NOT here: anything the media planner inferred. The planner
 * decides what a film should look like, never whether to buy one.
 */
export function userRequestedFilm(input: {
  /** The composer's "Scroll film" switch (`scroll_film` on the request). */
  requestedByComposer?: boolean | undefined;
  /** The brief itself asks for video/film/footage or describes a camera move. */
  requestedInBrief: boolean;
  /** An affirmative answer to a clarifying question about a scroll film. */
  requestedInAnswers?: boolean | undefined;
}): boolean {
  return (
    input.requestedByComposer === true ||
    input.requestedInBrief ||
    input.requestedInAnswers === true
  );
}

/**
 * True when `matchScene` found NO evidence in the prompt and fell back to the
 * abstract default. On a GREENFIELD build that fallback is still the better
 * answer (a deterministic choice beats the model guessing), but on a REFINE turn
 * the "prompt" is something like "make the hero bolder" — which matches nothing,
 * and an unconditional block would then order the model to re-skin a site that
 * already has a deliberate scene. Keyed off the rationale format matchScene
 * documents (`matched "x", "y" (score N)`), and pinned by a test that runs the
 * real matcher on both a matching and a non-matching brief.
 */
export function sceneMatchIsFallback(match: SceneMatch): boolean {
  return !/\(score \d+\)/.test(match.rationale);
}

/** One host file → its container destination, for the media staging tar. */
export interface MediaStagingFile {
  /** Absolute path on the HOST, inside the job's temp workDir. */
  hostPath: string;
  /** Container-absolute destination path. */
  containerPath: string;
}

/**
 * Container-absolute directory the scroll-video slot occupies for one web output
 * dir (`/app` when single, `/app/website` when the project is dual).
 */
export function scrollVideoTargetDir(webOutputDir: string): string {
  return `${webOutputDir.replace(/\/+$/, '')}/${SCROLL_VIDEO_SLOT_DIR}`;
}

/** Zero-padded, 1-based frame file name — `frame-0001.webp`. */
export function scrollVideoFrameName(index1Based: number, ext: string): string {
  return `frame-${String(index1Based).padStart(4, '0')}.${ext}`;
}

/**
 * THE LAYOUT MAPPING. `resolveScrollVideo` reports its output through
 * `framesDir` (frames + manifest) and `posterPath` (poster) — which is what this
 * reads, so it is correct whether the producer writes them side by side or in a
 * `frames/` subdirectory. The generated component reads them ALL FLAT under one
 * URL prefix, so everything lands directly in `<webOutputDir>/public/media/hero/`.
 *
 * Order is load-bearing:
 *   1. `poster.webp`      — so a partial drop still paints something,
 *   2. `frame-0001…N`     — the full-size sequence,
 *   3. `m/frame-0001…N`   — the phone-sized rung, when one was produced,
 *   4. `manifest.json`    — LAST, because its presence is the ready-signal the
 *                           component polls for; shipping it first would make the
 *                           canvas start requesting frames that are not there yet.
 *
 * The mobile rung sits BEFORE the manifest for that same reason and AFTER the
 * full-size one for a second: the manifest is what tells the component the rung
 * exists, so as long as it lands last the component can never ask for an `m/`
 * frame that has not been staged.
 *
 * `video.mp4` is NEVER in this list: it is the intermediate the frames were
 * decoded from (tens of MB), and nothing in the generated site loads it. Explicit
 * per-file patterns, never a blanket directory copy, for exactly that reason.
 */
export function planScrollVideoStaging(
  asset: ScrollVideoAsset,
  webOutputDir: string,
): MediaStagingFile[] {
  const dir = scrollVideoTargetDir(webOutputDir);
  const files: MediaStagingFile[] = [
    { hostPath: asset.posterPath, containerPath: `${dir}/${SCROLL_VIDEO_POSTER_FILE}` },
  ];
  for (let i = 1; i <= asset.frameCount; i += 1) {
    const name = scrollVideoFrameName(i, asset.ext);
    files.push({
      hostPath: nodePath.join(asset.framesDir, name),
      containerPath: `${dir}/${name}`,
    });
  }
  const mobile = asset.mobile;
  if (mobile) {
    for (let i = 1; i <= mobile.frameCount; i += 1) {
      const name = scrollVideoFrameName(i, asset.ext);
      files.push({
        hostPath: nodePath.join(asset.framesDir, mobile.path, name),
        containerPath: `${dir}/${mobile.path}/${name}`,
      });
    }
  }
  files.push({
    hostPath: nodePath.join(asset.framesDir, SCROLL_VIDEO_MANIFEST_FILE),
    containerPath: `${dir}/${SCROLL_VIDEO_MANIFEST_FILE}`,
  });
  return files;
}

/**
 * The Controller watchdog budgets for ONE Astra turn. A motion (animated/3D)
 * build gets the raised ceilings: the watchdog's progress timer resets only on
 * inbound Astra events and opencode's bash tool streams none, so the heavy
 * `web-experience` template's cold `next build` can sit silent past the standard
 * no-progress budget and the pipeline SIGKILLs a perfectly healthy container
 * mid-gen; the extra scenes/assets also eat the wall-clock ceiling. Applies to
 * EVERY build turn (main gen, functionality audit, refine). Standard and mobile
 * turns keep today's values exactly, and the spend cap is never raised — cost is
 * still bounded by VESSEL_AGENT_MAX_SPEND_USD. Exported for unit testing.
 */
export function astraWatchdogBudgets(
  motionLevel: MotionLevel | undefined,
  agent: Pick<
    AppConfig['agent'],
    'noProgressMs' | 'maxWallclockMs' | 'motionNoProgressMs' | 'motionMaxWallclockMs'
  >,
): { noProgressMs: number; maxWallclockMs: number } {
  return motionLevel === 'animated' || motionLevel === '3d'
    ? { noProgressMs: agent.motionNoProgressMs, maxWallclockMs: agent.motionMaxWallclockMs }
    : { noProgressMs: agent.noProgressMs, maxWallclockMs: agent.maxWallclockMs };
}

/**
 * How long a build/repair turn may run WITHOUT WRITING A FILE, per motion level.
 *
 * The flat ceiling was the proximate cause of generation 996d1090's failure: a
 * `3d` build that also had a staged film was cancelled at exactly 600s with 194
 * reads and zero writes. Raising it is NOT the real fix — {@link WRITE_EARLY_RULE}
 * is, because a model that would not have written by minute ten usually will not
 * write by minute fifteen either, and every extra minute is spend. But the flat
 * value is genuinely mis-sized for one case, and this is that case:
 *
 * | motion   | prompt carries                                   | ceiling |
 * | -------- | ------------------------------------------------ | ------- |
 * | standard | the scaffold preamble                            | base    |
 * | animated | + MOTION_BASELINE_RULE, motion-and-3d skill      | base    |
 * | 3d       | + THREE_D_RULE (28 scenes), react-three-fiber,   | x1.5    |
 * |          |   and, with a film, the whole scroll-video block  |         |
 *
 * A `3d` build reads several thousand more tokens of contract before it can
 * responsibly write its first line, so its first write is legitimately later.
 * Only `3d` is raised — `animated` keeps today's value exactly, because nothing
 * has been measured to justify moving it.
 *
 * 1.5x rather than 2x deliberately: this arm exists to end runaway reading loops
 * (it is the one that would have ended web run-4 at ten minutes instead of
 * thirty-four), so it has to stay tight enough to still do that job. `0` on the
 * config value disables the arm entirely and is preserved through untouched.
 *
 * Exported for unit testing.
 */
export const THREE_D_NO_WRITE_MULTIPLIER = 1.5;

/**
 * The message a user gets when the film died AFTER the poster was staged.
 *
 * This is the state that has cost the most debugging time on this feature, and
 * it cost it because it is INVISIBLE: `poster.webp` is staged synchronously, so
 * the page renders with a background image and simply never scrubs. From the
 * outside that is indistinguishable from a broken component, a bad camera prompt
 * or an unsupported browser — and the actual cause (fal rejected the request, the
 * clip would not decode, the frames did not stage) is only in a server log the
 * person looking at the page cannot read.
 *
 * The old text was one grey line among hundreds of build chunks:
 * `[media] video generation failed — shipping poster-only`. Across five runs
 * nobody could say afterwards whether it had appeared. A banner is not noise
 * here — it is the difference between a diagnosable failure and five more runs
 * of guessing.
 *
 * Deliberately says WHICH stage gave up, because the three outcomes have three
 * different fixes and the user can act on none of them without being told which
 * one happened.
 */
export function posterOnlyBanner(
  outcome: 'failed' | 'deadline' | 'threw',
  elapsedMs: number,
  detail?: string,
): string {
  const seconds = Math.round(elapsedMs / 1000);
  const cause =
    outcome === 'deadline'
      ? `The media job ran past its ${Math.round(SCROLL_VIDEO_JOB_DEADLINE_MS / 60000)}-minute\n` +
        `  deadline (${seconds}s elapsed) and was abandoned.`
      : outcome === 'threw'
        ? `The media job threw: ${(detail ?? 'unknown error').slice(0, 120)}`
        : 'fal did not return a usable clip, or the clip could not be\n' +
          '  decoded into frames, or the frames failed to stage.';
  return (
    '\n' +
    '════════════════════════════════════════════════════════════\n' +
    '  SCROLL FILM FAILED — the page is showing the POSTER ONLY\n' +
    `  ${cause}\n` +
    '  The background will NOT move on scroll. This is a media\n' +
    '  failure, not a bug in the page the model built.\n' +
    '  Server log: grep scroll_video_ in the core-services log.\n' +
    '════════════════════════════════════════════════════════════\n'
  );
}

/** What one turn's LLM traffic actually cost in WALL TIME. See {@link summariseTurnThroughput}. */
export interface TurnThroughput {
  calls: number;
  outputTokens: number;
  /** First → last `callTs`, in ms. Excludes the first call's own latency (unknowable). */
  spanMs: number;
  /** `outputTokens / spanMs`. INCLUDES tool execution — see the note below. */
  tokensPerSecond: number;
  /** The single largest gap between consecutive calls, in ms. */
  slowestCallMs: number;
}

/**
 * Turn a turn's per-call events into the one number that answers "why did this
 * generation take an hour".
 *
 * Run 82b88e90 spent 48.6 of its 88 minutes inside LLM streams, and there was no
 * way to tell from any log whether that was the MODEL being slow (OpenRouter
 * serves `deepseek/deepseek-v4-pro` from 16 upstreams that differ by roughly 14x
 * in throughput, and we hard-pin to a two-entry order for PRICE reasons, not
 * speed) or simply a lot of steps. Guessing between those two would mean either
 * loosening a price pin that exists for a measured reason, or swapping the model
 * on a hunch. This measures it instead.
 *
 * > [!important] `tokensPerSecond` is a FLOOR, not the provider's rate.
 * > `callTs` marks when a step FINISHED, so each interval contains that call's
 * > generation AND whatever tool calls ran before the next one. A low number
 * > therefore means "slow provider OR tool-heavy turn"; a HIGH number rules the
 * > provider out. That asymmetry is the useful part, and it is why the raw
 * > inputs are reported alongside the ratio rather than replaced by it.
 *
 * Pure and total: no clock, no I/O. `null` when there is nothing to measure —
 * fewer than two calls leaves no interval to time.
 */
export function summariseTurnThroughput(calls: readonly AstraCallEvent[]): TurnThroughput | null {
  // NOT `Array.isArray(...)`: on a typed `readonly T[]` that predicate narrows to
  // `any[]`, which silently discards the element type and turns every field read
  // below into an unchecked `any` access.
  if (calls === null || calls === undefined || calls.length < 2) return null;

  const stamps: number[] = [];
  for (const c of calls) {
    const t = Date.parse(c.callTs);
    if (Number.isFinite(t)) stamps.push(t);
  }
  if (stamps.length < 2) return null;
  stamps.sort((a, b) => a - b);

  const spanMs = stamps[stamps.length - 1]! - stamps[0]!;
  // The FIRST call's tokens are excluded deliberately: its generation happened
  // before the first timestamp, so counting it would inflate the rate by
  // attributing tokens to an interval they were not produced in.
  const outputTokens = calls
    .slice(1)
    .reduce((sum, c) => sum + (Number.isFinite(c.tokens?.output) ? c.tokens.output : 0), 0);

  let slowestCallMs = 0;
  for (let i = 1; i < stamps.length; i += 1) {
    const gap = stamps[i]! - stamps[i - 1]!;
    if (gap > slowestCallMs) slowestCallMs = gap;
  }

  return {
    calls: calls.length,
    outputTokens,
    spanMs,
    tokensPerSecond: spanMs > 0 ? Math.round((outputTokens / spanMs) * 1000 * 10) / 10 : 0,
    slowestCallMs,
  };
}

export function astraNoWriteBudgetMs(
  motionLevel: MotionLevel | undefined,
  noWriteProgressMs: number,
): number {
  // 0 is the documented "disable this arm" value and must survive the scaling,
  // as must a NaN/negative that positiveInt would already have rejected upstream.
  if (!Number.isFinite(noWriteProgressMs) || noWriteProgressMs <= 0) return 0;
  return motionLevel === '3d'
    ? Math.round(noWriteProgressMs * THREE_D_NO_WRITE_MULTIPLIER)
    : noWriteProgressMs;
}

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

/**
 * Does this build get STRUCTURE_FROM_BRIEF_RULE?
 *
 * Every WEB build (the structure it is about is a page's sections) plus any motion
 * turn, which covers refine — refine passes a motion level and no scaffold, and a
 * follow-up like "add a pricing section" is exactly where a template formula would
 * otherwise reassert itself. Mobile is excluded on purpose: an Expo app is
 * screen-driven, not section-driven, so the rule would be noise in its prompt.
 */
function structureRuleApplies(
  scaffold: 'web' | 'web-db' | 'mobile' | 'web-experience' | undefined,
  motionLevel: MotionLevel | undefined,
): boolean {
  if (scaffold === 'web' || scaffold === 'web-db' || scaffold === 'web-experience') return true;
  if (scaffold === 'mobile') return false;
  return motionLevel === 'animated' || motionLevel === '3d';
}

export function buildAstraPrompt(
  basePrompt: string,
  extra: {
    figmaContextPath?: string | undefined;
    /** Full extracted Figma design system + exact copy + multi-page plan (FigmaBuildSpec prompt block). */
    figmaDesign?: string | undefined;
    attachmentPaths?: string[] | undefined;
    /** Vision-transcribed UI spec from an attached design image (image-to-app). */
    imageSpec?: string | undefined;
    /**
     * In-container absolute paths where the attachments' ORIGINAL bytes are
     * ALSO staged verbatim (public/assets, layout-aware — see
     * `attachmentAssetTargetDir` and AttachmentService.stageAttachmentsIntoAssets).
     * Additive to `imageSpec`/`attachmentPaths` above: the transcription stays
     * the style reference, this is the "use this EXACT file" pointer. Absent/
     * empty ⇒ no block, prompt unchanged.
     */
    verbatimAssetPaths?: string[] | undefined;
    existingCodeContext?: string | undefined;
    /**
     * Pre-rendered workspace INDEX from renderProjectContext(), injected verbatim
     * on a refinement whose opencode session could not be continued.
     *
     * It carries its own heading and its own "do not go exploring" instruction,
     * because that instruction is the entire point: a cold refine session used to
     * survey the whole tree before touching anything. Placed immediately after
     * the edit request so it is the first thing qualifying it — parked at the
     * bottom, the generic build directives would out-shout it and the model would
     * go looking anyway. Undefined/'' ⇒ no block, prompt unchanged.
     */
    projectContext?: string | undefined;
    /**
     * This refinement CONTINUES the opencode session that built the app, so the
     * whole build conversation is already in context. Appends the warm-start
     * rule; mutually exclusive with `projectContext` (one replaces the other).
     */
    refineWarmStart?: boolean | undefined;
    partialScope?: PartialScope | undefined;
    moduleSpec?: string | undefined;
    /** Prepend the Next.js/Expo scaffold directives. Omit for partial/arbitrary repos. */
    scaffold?: 'web' | 'web-db' | 'mobile' | 'web-experience' | undefined;
    /**
     * Composer motion level. 'animated'/'3d' append the motion (and, for '3d',
     * the 3D) directives; undefined/'standard' leaves the prompt unchanged.
     */
    motionLevel?: MotionLevel | undefined;
    /** Pre-rendered REAL IMAGES block from renderImageAssetsPrompt(). Injected verbatim. */
    imageAssetsBlock?: string | undefined;
    /**
     * Pre-rendered 3D SCENE block from renderSceneMatchPrompt(). Injected
     * verbatim, immediately after THREE_D_RULE because it QUALIFIES that rule
     * (which scene, with which params) — parked at the bottom of the prompt the
     * generic guidance above would out-shout it. Only ever set for a '3d' web
     * build; undefined/'' ⇒ no block, prompt unchanged.
     */
    sceneMatchBlock?: string | undefined;
    /**
     * The composer's "Interactive 3D" switch, on a '3d' build type.
     *
     * `false` means the user deliberately asked for a 3D-TIER build with NO
     * standing scene — almost always because they turned the scroll film on
     * instead and want the film to be the whole picture. Absent ⇒ true, which is
     * what a bare 3D run and every pre-existing caller gets.
     *
     * MEASURED, twice, 2026-08-15: with the switch off and the film on, the page
     * still shipped a 3D element sitting in the middle of the screen, and asking
     * for its removal in a refinement worked — proving nothing wanted it there in
     * the first place. THREE_D_RULE was injected on `motionLevel === '3d'` alone,
     * so the model was being told to build a standing scene by a rule that could
     * not see the switch. `sceneBlockEligible` already honoured it; only the
     * prompt rule did not.
     */
    interactive3d?: boolean | undefined;
    /**
     * Sign-in credentials the PLATFORM has already written into `.env.local`
     * (app-credentials.ts). Present on every fresh web build.
     *
     * The block never carries the literal password — the model reads it from
     * `process.env`, and a secret in the prompt is a secret in every log and
     * token ledger. What it carries is the instruction not to invent its own,
     * which is the actual defect: the model used to write its own values (often
     * the auth skill's `owner@example.com` example) and nobody told the user.
     */
    credentialsBlock?: string | undefined;
    /**
     * Pre-rendered SCROLL-VIDEO HERO block from renderScrollVideoPrompt().
     * Injected verbatim, same pattern as imageAssetsBlock. Set ONLY when the
     * media feature actually engaged (intent said yes AND a source image was
     * secured AND its poster is staged) — a silent no-op must stay silent, and
     * describing a `/media/hero` directory that does not exist would send the
     * model composing a component against 404s.
     */
    mediaAssetsBlock?: string | undefined;
    /**
     * This run ships a companion Node backend in `<appDir>/server` — append the
     * full-stack directives for the right WORKSPACE (our template vs a cloned
     * mobile/web repo). Undefined ⇒ no backend, no block.
     */
    companionBackend?: CompanionBackendMode | undefined;
    /**
     * Extend runs only: repo-relative path of the COMMITTED API client we injected
     * into the cloned repo (stagePartialApiClient). Named in the prompt because the
     * greenfield helpers the mobile preamble talks about do not exist in a user repo.
     */
    apiClientPath?: string | null | undefined;
    /**
     * DUAL runs only: the expanded brief, appended VERBATIM and IDENTICALLY to
     * both lanes' prompts as the one set of product facts they may draw on.
     *
     * Both lanes already receive the same `basePrompt`, and both get the same
     * brief written to `.vessel/brief.md` — which is exactly why the divergence in
     * gen c9e7ee62 is instructive: a file the model may or may not open is not
     * grounding. Nothing in the prompt named the brief, so each lane filled the
     * gaps between the brief's sentences on its own and the two halves came back
     * about different books. Undefined ⇒ no block (every single-lane run).
     */
    sharedProductFacts?: string | undefined;
    /**
     * The user asked for a hosted ADMIN PANEL. Appends the content-manifest
     * contract: every user-facing string must live in `content/site.json`,
     * because that manifest IS the panel's editing surface. Undefined/false ⇒
     * no block, prompt unchanged.
     */
    adminPanel?: boolean | undefined;
    /**
     * What the user answered about form submissions. Appends the matching
     * contract — including, for 'ui_only', an explicit instruction NOT to fake a
     * backend, because a submit handler that mimics saving is worse than one
     * that plainly does not. Undefined ⇒ no block, prompt unchanged.
     */
    dataIntent?: DataIntentMode | undefined;
  },
): string {
  const parts = extra.scaffold ? [`${SCAFFOLD_PREAMBLE[extra.scaffold]}\n\n${basePrompt}`] : [basePrompt];
  // STRUCTURE PRECEDENCE — this must be the FIRST block after the brief.
  //
  // `basePrompt` is the user's prompt with the clarifying answers already appended
  // to it (`USER PREFERENCES (from clarifying questions)`, built by
  // prompt-suffix.util.ts and concatenated at the route). Everything pushed BELOW
  // this line is a default written as an imperative, and later text out-shouts
  // earlier text — so the answers only actually win if something states the
  // precedence explicitly, immediately under the words it is protecting.
  if (structureRuleApplies(extra.scaffold, extra.motionLevel)) {
    parts.push(STRUCTURE_FROM_BRIEF_RULE);
  }
  // The workspace index, for a refine that starts without session memory. Must
  // sit here — directly under the edit request — so "you already know this
  // project, don't go looking" qualifies the request itself.
  if (extra.projectContext) {
    parts.push(extra.projectContext);
  } else if (extra.refineWarmStart) {
    parts.push(WARM_REFINE_RULE);
  }
  // You may ask. Placed with the other build-shaping contracts because it
  // changes how the model treats a thin brief: guess and move on, but say what
  // you guessed about.
  parts.push(ASK_THE_USER_RULE);
  // Admin panel: right after the scaffold preamble, alongside the other
  // build-shaping contracts — the content rules change how EVERY page is
  // written, so they must not sit below the design/context blocks.
  // Where submitted data goes. Sits with the other build-shaping contracts,
  // above the design blocks: it decides whether a form is real, which is not a
  // styling question.
  if (extra.dataIntent) {
    parts.push(dataIntentDirective(extra.dataIntent));
  }
  if (extra.adminPanel) {
    parts.push(ADMIN_PANEL_RULE);
  }
  // Full-stack mobile: fold in the companion-backend directives right after the
  // scaffold preamble so they're high-priority context for the build.
  if (extra.companionBackend) {
    parts.push(companionBackendDirectives(extra.companionBackend, extra.apiClientPath));
  }
  // The dual contract's "product facts below" — immediately below it, because it
  // is the referent of every "come from the product facts" rule in that block.
  if (extra.sharedProductFacts?.trim()) {
    parts.push(
      '\n\n--- SHARED PRODUCT FACTS (identical text was given to the other half) ---\n' +
        'This is the agreed description of the product. Both halves were handed this exact ' +
        'text. Names, entities, features and any concrete content come from HERE — where it is ' +
        'silent, build the general capability and let the API supply the content; do not invent ' +
        'a specific example and treat it as real.\n\n' +
        extra.sharedProductFacts.trim() +
        '\n',
    );
  }
  // LANGUAGE PRECEDENCE — server code we write is TypeScript, whatever the
  // subject repo is written in.
  //
  // Position is the whole point. It sits IMMEDIATELY under the companion-backend
  // block (the file-emission rules for server code: "define tables in
  // server/src/db/schema.ts, add route modules under server/src/routes/") and
  // ABOVE `existingCodeContext`, which is the text that carries
  // `Stack: languages=javascript` and "follow the conventions THIS repo uses".
  // Placed at the bottom of the prompt it would be a footnote under the
  // instruction it exists to qualify. See ts-only-gate.ts for the run that
  // shipped a JavaScript backend without it.
  if (
    shouldCheckTsOnly({
      partial: Boolean(extra.existingCodeContext ?? extra.partialScope),
      companionBackend: Boolean(extra.companionBackend),
    })
  ) {
    parts.push(TS_ONLY_SERVER_RULE);
  }
  // Motion/3D: same placement rationale as the mobile backend block — right
  // after the scaffold preamble so the composition rules land as high-priority
  // instructions, ahead of the figma/image/existing-code context.
  // THE STAGED FILM COMES FIRST, ahead of every motion/3D rule.
  //
  // It used to be pushed LAST — after the scaffold preamble, the motion rules,
  // THREE_D_RULE, figma, images and the existing-code context — while the motion
  // rules were deliberately placed early "so the composition rules land as
  // high-priority instructions". On a build that has a film, that ordering is
  // exactly backwards: the film block is the one that says what the page IS
  // (empty app/page.tsx, wrap everything in <ScrollVideoBackground>), and it was
  // the lowest-priority text in a ~24,000-character prompt.
  //
  // Measured 2026-08-16: builds shipped the template's default 3D demo page with
  // the frames sitting unused in public/media. The film had been produced,
  // staged and described — and out-shouted. Every rule added since (typography,
  // write-early, no-3D, curated-library) lands early and loud, so the gap only
  // widened.
  //
  // When a film exists it is the page's defining decision, so it is stated
  // before the rules that merely describe how to decorate it.
  if (extra.mediaAssetsBlock) {
    parts.push(extra.mediaAssetsBlock);
  }
  if (extra.motionLevel === 'animated' || extra.motionLevel === '3d') {
    parts.push(`\n\n--- Motion (this is an ANIMATED build) ---\n${MOTION_RULE}`);
    // `interactive3d === false` is a deliberate "3D tier, but NO standing scene"
    // — the user turned the switch off, almost always because the scroll film is
    // meant to be the whole picture. THREE_D_RULE orders a standing scene and
    // tells the model the 3D carries the opening viewport, so injecting it here
    // was an instruction to build the exact element the user had switched off.
    // `sceneBlockEligible` already respected the switch; this did not.
    // The switch OFF is a positive instruction, not merely the absence of one:
    // the starter page already contains 3D, so saying nothing leaves it there.
    if (extra.motionLevel === '3d' && extra.interactive3d === false) {
      parts.push(NO_INTERACTIVE_3D_RULE);
    }
    if (extra.motionLevel === '3d' && extra.interactive3d !== false) {
      parts.push(THREE_D_RULE);
      // The deterministic scene choice belongs HERE, right where THREE_D_RULE
      // tells the model to pick a scene — it is the answer to that instruction.
      if (extra.credentialsBlock) {
        parts.push(`\n\n${extra.credentialsBlock}`);
      }
      if (extra.sceneMatchBlock) {
        parts.push(`\n\n${extra.sceneMatchBlock}`);
      }
    }
  }
  if (extra.existingCodeContext) {
    parts.push(
      `\n\n--- Existing codebase context (extend build${
        extra.partialScope ? `, scope: ${extra.partialScope}` : ''
      }) ---\n${extra.existingCodeContext}`,
    );
  }
  if (extra.moduleSpec) {
    parts.push(`\n\n--- Module spec ---\n${extra.moduleSpec}`);
  }
  if (extra.figmaDesign) {
    // The full extracted design system + verbatim copy + multi-page inheritance
    // plan. Inline it (not just a pointer) so the model builds to the EXACT tokens
    // and copy — this is what makes the rebuild faithful instead of a lookalike.
    parts.push(`\n\n${extra.figmaDesign}`);
  } else if (extra.figmaContextPath) {
    parts.push(
      `\n\nA Figma design reference is staged at ${extra.figmaContextPath} — read it and match the layout, spacing, and colors exactly.`,
    );
  }
  if (extra.imageSpec) {
    // Image-to-app: the codegen model is text-only, so lead with the vision
    // model's transcription of the attached design as the authoritative visual
    // spec. (The raw image is also staged under /app/.attachments for a future
    // vision-capable build model, but a text model can only act on this spec.)
    parts.push(
      `\n\n--- REFERENCE DESIGN (transcribed from the user's attached image) ---\n` +
        `The user attached a reference design. Rebuild the UI to match it as closely as ` +
        `possible — layout, structure, colors (use the exact hex values), typography, spacing, ` +
        `and components. Treat this as the authoritative visual specification:\n\n${extra.imageSpec}`,
    );
  } else if (extra.attachmentPaths && extra.attachmentPaths.length > 0) {
    parts.push(
      `\n\nReference image attachment(s) staged at: ${extra.attachmentPaths.join(', ')} — use them as visual reference.`,
    );
  }
  if (extra.verbatimAssetPaths && extra.verbatimAssetPaths.length > 0) {
    // BOTH uses stated explicitly: the block(s) above are the STYLE reference
    // (transcribed or pointed-at, may be regenerated to match); this is the
    // "use this EXACT file, do not regenerate it" pointer.
    parts.push(
      `\n\n--- Verbatim asset file(s) ---\n` +
        `The user's attached image file(s) are ALSO staged VERBATIM (unmodified, original bytes) at: ` +
        `${extra.verbatimAssetPaths.join(', ')}. When the user's prompt asks to use a SPECIFIC image ` +
        `(a logo, a product photo, a named asset), reference these exact files directly in the app ` +
        `(e.g. \`/attachments/<id>.png\` from the public/ or assets/ folder they were staged into) — ` +
        `do NOT regenerate, recreate, or substitute them with a placeholder or a different image. When ` +
        `the prompt only wants the overall LOOK replicated (not a specific asset reused), use the ` +
        `reference design above instead.`,
    );
  }
  if (extra.imageAssetsBlock) {
    // Real, relevant photos (Unsplash) the model should use instead of placeholders.
    parts.push(extra.imageAssetsBlock);
  }
  return parts.join('');
}

/** Classify the EXISTING half of a cloned repo from a /app marker probe: an
 *  Expo / React-Native repo (`expo` in the probe) ⇒ Dax (mobile); else Anton. */
export function existingEngineFromWorkspaceProbe(probeStdout: string): ProjectEngine {
  return /\bexpo\b/i.test(probeStdout) ? 'mobile' : 'web';
}

/** The two named subfolders a DUAL (web+mobile) ENGINE layout uses — the dirs an
 *  engine writes to. `/app/backend` is a third sibling the restructure can create
 *  for a cloned monorepo's own backend, but no engine targets it; the full list
 *  lives in workspace-layout's APP_LAYOUT_DIRS. */
export const DUAL_LAYOUT_SUBDIRS = ['website', 'mobile-app'] as const;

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

/**
 * The in-container identity that OWNS a generated/cloned workspace: `astra`,
 * uid 1100 in the sandbox image, and the ONLY identity that writes /app — the
 * agent, the staged starter template, the hydrated volume and the
 * partial/convert repo clone all run as it.
 *
 * It used to be one uid by necessity: /app was root-owned mode 1777 + sticky
 * with no CAP_CHOWN to reconcile a mismatch. Since T042 it is one uid by
 * DESIGN — /app is owned by this user at 0755 — which is why an exec here
 * should name this constant rather than a literal. Four staging execs still
 * said 'astra', a user the image stopped having at T040, and would have failed
 * on the first template stage.
 */
export const WORKSPACE_USER = 'vessel';

/** uid → the in-container user name a `docker exec` should run as. Unknown uids
 *  are passed through numerically, which Docker's `User` field accepts. */
export function containerUserForUid(uid: number): string {
  if (uid === 0) return 'root';
  if (uid === 1100) return WORKSPACE_USER;
  if (uid === 1000) return 'dax'; // legacy image
  return String(uid);
}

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

export class SandboxPipelineService {
  private readonly volumes: VolumeService;
  private readonly neon: NeonClient;
  /**
   * HOST-SIDE database access for schema verification + the DDL fallback apply.
   * It lives here, not in the container, precisely because core-services has
   * unrestricted egress while the sandbox's allowlist has historically not opened
   * Postgres/5432 — see schema-apply.ts.
   */
  private readonly schemaDb: SchemaDb & SchemaColumnDb = createSchemaDb();
  /**
   * Host-side access to the app's `md_admin` content schema (P5 slice 1). Same
   * reasoning as schemaDb: it must reach Neon from core-services, not from inside
   * the egress-restricted sandbox. Inert unless `config.adminScaffold.enabled`.
   */
  private readonly adminContentDb: AdminContentDb = createAdminContentDb();
  /**
   * FIX-1a — at most one bounded background watcher per project, keyed by
   * projectId. Armed by hydrateAndBootPreview when a dual resume's mobile lane
   * misses waitForDevServerReady's 180s deadline; aborted whenever a NEWER
   * resume supersedes it (cancelMobileLaneWatcher) or when its own poll notices
   * the container it was armed for is no longer the project's live one. See
   * armMobileLaneWatcher.
   */
  private readonly mobileLaneWatchers = new Map<string, AbortController>();
  /**
   * FIX-A4 — the same shape as `mobileLaneWatchers` but for the PRIMARY preview
   * port, armed when a readiness budget expires on a lane whose dev server is
   * still alive. Deliberately a SEPARATE registry: a dual project can have both
   * a mobile-lane watcher (its own port) and a late primary-preview watcher, and
   * arming one must never cancel the other. See armLatePreviewWatcher.
   */
  private readonly latePreviewWatchers = new Map<string, AbortController>();

  constructor(
    private readonly storage: StorageService,
    private readonly container: ContainerService,
    private readonly redis: Redis,
    private readonly config: AppConfig,
    private readonly log: FastifyBaseLogger,
    private readonly warmPool?: WarmContainerPool,
    /** Optional — when absent, figma staging degrades to a logged warning. */
    private readonly figma?: FigmaService,
    /**
     * Optional — reads/writes the project's `engine` column to drive the
     * output-dir layout (single vs dual web+mobile) and the incremental
     * restructure. When absent the run treats the project as having no prior
     * engine (single-layout, no restructure) and skips the engine persist.
     */
    private readonly projectsRepo?: ProjectsRepository,
    /** Optional — when absent, attachment staging degrades to a logged warning. */
    private readonly attachmentService?: AttachmentService,
    /** Optional — persists the per-call token/cost ledger to llm_call_events
     *  (the Tokens tab). When absent, per-call usage simply isn't recorded. */
    private readonly llmUsage?: LlmUsageRepository,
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
  private get cancelRegistry(): GenerationCancelRegistry {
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

  /** Expand a stored `ProjectEngine` into the set of concrete engines it owns. */
  private expandEngine(engine: ProjectEngine | null | undefined): Set<Lane> {
    if (engine === 'both') return new Set<Lane>(['web', 'mobile']);
    if (engine === 'web' || engine === 'mobile') return new Set<Lane>([engine]);
    return new Set<Lane>();
  }

  /**
   * Decide the per-engine output-dir layout for this run.
   *
   * `finalSet` is the union of the project's EXISTING engine(s) and the engine(s)
   * this run targets ('both' expands to {anton,dax}). When the final set holds
   * BOTH web (anton) and mobile (dax) the project is DUAL and each engine writes
   * its named subfolder (anton→/app/website, dax→/app/mobile-app); otherwise it
   * is single and writes /app.
   *
   * `restructureFrom` is set ONLY for the incremental SINGLE→DUAL transition: a
   * project that previously generated exactly one engine at the /app root and is
   * now adding the other. The existing root content must be moved into its named
   * subfolder ('website' if the prior lane was web, else 'mobile-app')
   * BEFORE the new engine writes its own subfolder. Null when no move is needed
   * (already dual, staying single, or no prior engine).
   */
  private decideOutputLayout(
    existingEngine: ProjectEngine | null,
    targetEngines: Lane[],
  ): {
    finalEngine: ProjectEngine;
    isDual: boolean;
    outputDirFor: (engine: Lane) => string;
    restructureFrom: 'website' | 'mobile-app' | null;
  } {
    const existing = this.expandEngine(existingEngine);
    const finalSet = new Set<Lane>([...existing, ...targetEngines]);
    const isDual = finalSet.has('web') && finalSet.has('mobile');
    const finalEngine: ProjectEngine = isDual
      ? 'both'
      : finalSet.has('mobile')
        ? 'mobile'
        : 'web';
    const outputDirFor = (engine: Lane): string =>
      isDual ? (engine === 'web' ? '/app/website' : '/app/mobile-app') : '/app';

    // Incremental restructure only when the project WAS single (exactly one
    // prior engine, its content at /app root) and this run makes it dual. If it
    // was already dual, or stays single, the /app root is already in the right
    // shape.
    let restructureFrom: 'website' | 'mobile-app' | null = null;
    const wasSingle = existing.size === 1;
    if (isDual && wasSingle) {
      restructureFrom = existing.has('web') ? 'website' : 'mobile-app';
    }

    return { finalEngine, isDual, outputDirFor, restructureFrom };
  }

  /**
   * B-M3-05 — detect the EXISTING half of a partial-gen's cloned /app so
   * decideOutputLayout can pick web+mobile DUAL when the gap adds the other half.
   * An Expo/React-Native repo (app.json present, or an `expo`/`react-native` dep)
   * ⇒ Dax (mobile); anything else ⇒ Anton (web/backend). Never throws.
   */
  private async detectExistingEngineFromWorkspace(containerId: string): Promise<ProjectEngine> {
    try {
      const r = await this.container.execCapture(
        containerId,
        'if [ -f /app/app.json ] || grep -qE \'"(expo|react-native)"[[:space:]]*:\' /app/package.json 2>/dev/null; ' +
          'then echo expo; else echo web; fi',
      );
      return existingEngineFromWorkspaceProbe(r.stdout);
    } catch (err) {
      this.log.warn({ err, containerId }, 'detect_existing_engine_failed');
      return 'web';
    }
  }

  /**
   * Incremental SINGLE→DUAL restructure: lay the existing /app content out as
   * NAMED SIBLINGS so the new engine can write its own dir beside it.
   *
   *   plan 'whole' → /app/<subdir>                     (unchanged behaviour)
   *   plan 'split' → /app/website + /app/backend        (cloned monorepo)
   *
   * The split exists because a cloned MERN monorepo used to end up as
   * /app/website/{frontend,backend} — the user's backend NESTED inside a dir
   * called "website". See workspace-layout.ts for the full mapping rationale.
   *
   * Idempotent: the persisted marker short-circuits a re-run, and the move scripts
   * skip the sibling dirs so a partially-applied layout is never re-nested.
   *
   * FAILS THE GENERATION rather than continuing (P3). It used to log-and-continue,
   * which is how production shipped a half-restructured tree: the moves were all
   * EPERM (see buildRestructureScript for the sticky-bit/root analysis) yet the
   * run carried on and both engines built on a layout where the web app was still
   * at the root AND a `/app/website` existed. A corrupt layout produces a
   * plausible-looking but wrong build, which is strictly worse than a clear error.
   */
  private async restructureExistingEngineDir(
    containerId: string,
    plan: RestructurePlan,
    log: { projectId: string; generationId: string },
  ): Promise<void> {
    const subdir = plan.kind === 'whole' ? plan.subdir : 'website';
    // ALREADY DONE? The marker is written only after a verified move, so its
    // presence is the one authoritative "this workspace is already laid out"
    // signal — stronger than the scripts' own skip-the-sibling-dirs guard, which
    // cannot tell a finished split from a half-finished one.
    const existing = parseLayoutMarker(
      await this.makeExec(containerId)(buildLayoutMarkerReadScript()).catch(() => ''),
    );
    if (existing) {
      this.log.info(
        { ...log, containerId, gitRoot: existing.gitRoot, moves: existing.moves },
        'incremental_restructure_already_applied',
      );
      return;
    }
    // T042: no ownership probe. /app is owned by ONE user and is not sticky, so
    // the workspace owner can rename anything in it.
    //
    // What this replaces: /app was root-owned mode 1777, and the sticky bit
    // permits a rename only to the entry's OWNER — with no capability exempting
    // root. So the mover had to BE the owner, and the owner differed by
    // provenance: greenfield was uid 1100, a clone by an older build was root.
    // `chooseRestructureUser` probed the entries and picked the majority uid,
    // warning when the tree was mixed and no single identity could move it all.
    // With one owner there is no majority to compute and no mixed case to warn
    // about.
    const user = await this.detectWorkspaceUser(containerId);
    // An EMPTY sibling dir is the fingerprint of a PRIOR failed attempt: the
    // `mkdir` succeeded and every `mv` after it failed. One sweep as the owner
    // clears it — /app is no longer sticky, so this no longer needs a second
    // pass as root to cover whichever identity created it. `rmdir` refuses a
    // non-empty dir, so a real prior restructure is never touched. Best-effort.
    // A SPLIT additionally needs /app/website + /app/backend absent, because its
    // moves are plain renames: an existing destination would nest the source
    // inside it, which is the exact bug this layout removes.
    const targets = plan.kind === 'whole' ? [subdir] : ['website', 'backend'];
    const rmdir = targets.map((d) => `rmdir /app/${d} 2>/dev/null`).join('; ') + '; true';
    await this.makeExec(containerId, user)(rmdir).catch(() => undefined);
    // Run the mkdir AND the moves as that one identity, in a single script — the
    // destination dir must be owned by whoever renames the entries into it.
    const out = await this.makeExec(containerId, user)(buildPlanScript(plan)).catch(
      (err: unknown) => `exec_failed: ${String(err)}`,
    );
    const outcome = classifyOutcome(out);
    if (!outcome.ok) {
      this.log.error(
        { ...log, containerId, plan: plan.kind, subdir, user, ...outcome, out: out.slice(-1200) },
        'incremental_restructure_failed',
      );
      throw new Error(
        `Failed to restructure /app into ${targets.map((d) => `/app/${d}`).join(' + ')} ` +
          `(exit=${String(outcome.exitCode)}, unmoved: ${outcome.leftover.join(', ') || 'unknown'}). ` +
          `The workspace layout would be corrupt, so the generation is aborted.`,
      );
    }
    // A SPLIT leaves .git at /app while its worktree content moved into sibling
    // dirs, so git would report the whole repo deleted and an unrelated tree
    // appeared. Re-syncing the index turns that into RENAMES, which delivery can
    // cancel out against the recorded mapping. Best-effort: without it the PR is
    // noisy, never wrong.
    if (plan.kind === 'split') {
      const reindex = await this.makeExec(containerId, user)(
        buildLayoutReindexScript(plan.marker.gitRoot),
      ).catch((err: unknown) => `exec_failed: ${String(err)}`);
      if (!/__LAYOUT_REINDEX_EXIT=0/.test(reindex)) {
        this.log.warn(
          { ...log, containerId, out: reindex.slice(-600) },
          'incremental_restructure_reindex_failed',
        );
      }
    }
    // Persist the mapping LAST: delivery reverses it to put the user's own repo
    // paths back on the PR, and every consumer treats its absence as "no
    // restructure happened", so it must only exist once the move truly succeeded.
    const marker = await this.makeExec(containerId, user)(
      buildLayoutMarkerWriteScript(plan.marker),
    ).catch((err: unknown) => `exec_failed: ${String(err)}`);
    if (!/__LAYOUT_MARKER_EXIT=0/.test(marker)) {
      this.log.warn(
        { ...log, containerId, out: marker.slice(-600) },
        'incremental_restructure_marker_write_failed',
      );
    }
    this.log.info(
      { ...log, containerId, plan: plan.kind, user, moves: plan.marker.moves },
      'incremental_restructure_done',
    );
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
  async runGenerationInWarmContainer(spec: {
    projectId: string;
    userId: string;
    generationId: string;
    /**
     * Explicit platform target (composer website/mobile selector). Optional:
     * when omitted, falls back to the project's persisted Astra platform
     * (`projects.platform`, set by a prior run's `onSessionId` callback), else
     * defaults to 'web'. A project targets ONE platform per engine (D3) — this
     * replaced the old IC-classify routing (`staticEnginesReason?` / `classify?`)
     * entirely; the only multi-engine input left is the EXPLICIT `engines` below,
     * which the composer's "Web + mobile app" build type sets. The safety BLOCK
     * gate now runs PRE-CLAIM in the route (Controller's `evaluatePromptSafety`),
     * before this method is ever invoked, so there is no in-pipeline block
     * path anymore.
     */
    platform?: AstraPlatform;
    /**
     * EXPLICIT ENGINE SET — the one-shot `target: 'both'` path. `AstraPlatform` is
     * 'web' | 'mobile' and a project's PLATFORM stays per-engine, so "both" cannot
     * be expressed as a platform; it travels here instead. When present it wins
     * over `platform` for engine selection (the platform each engine runs under is
     * still derived per-engine below: dax ⇒ mobile, anton ⇒ web).
     * Absent ⇒ engines are derived from `platform` exactly as before.
     */
    engines?: Lane[];
    /**
     * Composer "Admin panel" toggle. Forces the `web-crud-db` scaffold (the hosted
     * panel needs a real database) regardless of what promptNeedsDatabase inferred,
     * and appends the content-manifest section to the build prompt so every
     * user-facing string lands in `content/site.json` — the panel's editing
     * surface. Authorization (kill switch + plan feature) is enforced in the
     * ROUTE, before this is ever set. Absent/false ⇒ unchanged generation.
     */
    adminPanel?: boolean;
    /**
     * What the user answered when asked what should happen to form submissions
     * (questions/data-intent.ts). This is the ONLY signal that catches a data
     * surface which came from the DOMAIN rather than the prompt — a clinic site
     * gets a booking form whether or not the word "database" was ever typed, and
     * `promptNeedsDatabase` is a keyword match on the prompt, so it never could.
     *
     * 'database'/'database_admin' force a real database scaffold; 'ui_only' is
     * an explicit decision that submissions are not stored, which the build
     * prompt then states outright so the model does not fake a backend to look
     * finished. Absent ⇒ unchanged inference.
     */
    dataIntent?: DataIntentMode;
    /**
     * The expanded brief (questions/brief-expander.ts), when the request was
     * thin enough to warrant one. Written to `.vessel/brief.md` in the workspace
     * so it survives into the project volume and every later refinement can read
     * what this product IS without re-deriving it from the code. Absent ⇒ nothing
     * written.
     */
    expandedBrief?: string;
    /**
     * Motion level from the composer's standard/animated/3D selector. WEB-ONLY —
     * forced back to 'standard' for a mobile platform. 'animated'/'3d' stage the
     * `web-experience` template (which takes precedence over the DB template: a
     * motion site is a landing/marketing site) and inject the motion directives.
     * Absent ⇒ 'standard' ⇒ zero behavior change.
     */
    motionLevel?: MotionLevel;
    /**
     * "3D" build type sub-options, sent as a pair by the route when (and only
     * when) `motionLevel` is '3d'.
     *
     * `interactive3d` absent ⇒ true (a bare 3D run builds scenes).
     * `scrollFilmRequested` absent ⇒ false — a film is a spend, so it is opted
     * into, never defaulted into. See `userRequestedFilm`.
     */
    interactive3d?: boolean;
    scrollFilmRequested?: boolean;
    prompt: string;
    /**
     * The operator's own email, used as `ADMIN_EMAIL` for any sign-in the
     * generated app ships (app-credentials.ts).
     *
     * Optional: absent falls back to a neutral `admin@yourapp.local`, never to
     * the auth skill's `owner@example.com` example — which is the literal
     * address users have been finding baked into their generated apps.
     */
    userEmail?: string | undefined;
    llmEnv: Record<string, string>;
    /** Figma frame attachment (optional — absent → zero behavior change). */
    figmaFileKey?: string | undefined;
    figmaNodeId?: string | undefined;
    /**
     * Resolved image attachments (optional — absent → zero behavior change).
     * Staged into the container at /app/.attachments/<id>.<ext> and their
     * in-container paths passed to the Anton engine dispatch. Web-only for
     * now (Dax's internal endpoint takes no image fields) — see
     * roadmap/phase6.md "refine support deferred (main generation only)".
     */
    attachments?: AttachmentRecord[];
    /**
     * The SAME emitter the route already builds for `runPreBuildQuestionGate`
     * (live SSE write + durable persist). Threaded so the media pipeline can ASK
     * the user which photo should drive the scroll-video hero. The pipeline
     * already owns `this.redis`, so only the emitter needs to travel.
     *
     * ABSENT ⇒ the feature degrades to auto-picking the top-relevance candidate;
     * it never crashes and never blocks. Routes that start a PARTIAL/extend
     * generation deliberately do not pass one — media is greenfield-only.
     */
    questionEmitter?: QuestionEmitter | undefined;
    /**
     * Fired ONCE, from the background media job, the moment a fal clip has
     * actually been produced (and only then — never on the not-wanted, no-source,
     * cancelled or fal-failed paths). The ROUTE owns what this means in money:
     * this service deliberately knows nothing about credits.
     *
     * ABSENT ⇒ the clip is produced and logged as UNMETERED, exactly as it was
     * before this hook existed. Must not throw and must not block: it is called
     * synchronously from a fire-and-forget job (see meterScrollVideoClip).
     */
    onMediaClipGenerated?: (() => void) | undefined;
    onChunk?: (engine: Lane, text: string) => void;
    /**
     * Per-engine STRUCTURED SSE relay — the route forwards these (real Anton/Dax
     * event names + payloads) to the browser so the live agent feed populates.
     */
    onEvent?: (engine: Lane, eventName: string, data: string) => void;
    /** Called once the engines are resolved (lets the route emit routing/project SSE). */
    onEnginesResolved?: (engines: Lane[], reason: string) => void;
    /** Abort → force-kill the in-flight engine exec(s) (inline cancel path). */
    abortSignal?: AbortSignal | undefined;
    /**
     * Partial App Generation mode (B-M1-25). When set: clone the source repo into
     * /app (extend target), run a SINGLE Anton engine in extend mode (web FE+BE is
     * one engine — NOT dual; no IC routing, the gap scope fixes the engine) at the
     * single-engine /app layout, and pass existing_code_context (built from the
     * analysis + frozen spec) + partial_scope + module_spec to the engine. Absent
     * ⇒ ordinary greenfield generation, unchanged.
     */
    partial?:
      | {
          analysis: AnalysisResult;
          confirmedSpec: ConfirmedSpec;
          repoFullName: string;
          branch: string;
          isPublic?: boolean;
          getInstallationToken?: (userId: string) => Promise<string>;
          /**
           * Conversion mode: sample the cloned repo's design/purpose-signal files
           * (threaded to prepareForGeneration). Absent/false ⇒ no sampling.
           */
          sampleDesign?: boolean;
        }
      | undefined;
    /**
     * Explicit companion-backend override. Undefined ⇒ derived: a data-driven
     * greenfield MOBILE app gets a Fastify+Drizzle+Neon backend in <appDir>/server,
     * and a PARTIAL run gets one when the gap scope is the backend itself (D1 —
     * see partialNeedsCompanionBackend). The convert flow passes `false`: a web→app conversion
     * builds an ON-DEVICE app (its prompt seeds local sample data and explicitly
     * says "no backend in this build"), so the always-present "persist it
     * on-device"/"sign in" phrasing must NOT trip promptNeedsDatabase into staging
     * a companion backend the converted app would never call.
     */
    mobileBackend?: boolean | undefined;
    /**
     * CONVERT mode (FIX-H2): the source app's own data files, staged read-only
     * into `/app/.source/<path>` before the agent runs so it can transform real
     * rows verbatim rather than re-imagining their bodies. A conversion is a
     * GREENFIELD run — there is no clone at generate time — so these travel on
     * the persisted ConversionSpec from analyze. Absent/empty ⇒ no staging.
     */
    conversionSourceFiles?: Array<{ path: string; content: string }> | undefined;
  }): Promise<{
    ok: boolean;
    /** true ⇢ IC BLOCKed the prompt; nothing ran. `engines` is empty. */
    blocked: boolean;
    blockReason: string | null;
    engines: Lane[];
    containerId: string | null;
    previewPort: number;
    previewUrl: string | null;
    /**
     * Second preview URL of a DUAL web+mobile project — the `mobile-<projectId>`
     * host serving the Expo web build from /app/mobile-app. null for every
     * single-engine project, and for a dual project whose mobile lane didn't come
     * up. Purely additive: callers that only read `previewUrl` keep working.
     */
    mobilePreviewUrl: string | null;
    zipKey: string | null;
    perEngine: AstraEngineRun[];
    /** true if the client disconnected and an engine was force-killed. */
    cancelled: boolean;
    /**
     * true if ANY engine's HTTP drive was killed by the INTERNAL total-duration
     * timeout (engine-http.client's timeoutCtl) rather than the client — a
     * wedged engine, not a user cancel. NOT billed; the route maps this to
     * termination reason 'timed_out' (status 'failed', same as failed_pipeline).
     */
    timedOut: boolean;
    /**
     * Sign-in credentials this run provisioned into the app's `.env.local`, for
     * the post-generation chat message that tells the user what they are.
     *
     * Null when the run has no web half or the env write failed. The
     * SESSION_SECRET is deliberately not carried: it signs the cookie, the user
     * never types it, and widening where it travels only adds places it can be
     * logged.
     */
    appCredentials: { email: string; password: string } | null;
    /**
     * DELIVERY GROUNDING (night3/admin-db-precedence, 2026-08-05) — facts the
     * post-generation summary message is gated on, so it can never claim more
     * than the run actually delivered. Both null when the underlying check never
     * ran (cancelled/timed-out run, mobile-only run for the gate, no web lane for
     * the DB check) — the route only consults these when `warmTerminationReason
     * === 'completed'`, so a null here is never mistaken for a negative finding.
     */
    adminDbProvisioned: boolean | null;
    /**
     * `clean_build_gate`'s own verdict for this run — false when the gate ran out
     * its repair budget without reaching a clean build (`clean_build_gate_unresolved`),
     * true when it reported clean, null when the gate is disabled or never ran
     * (mobile-only run, engine exited non-zero before the gate block, or the
     * gate threw and was swallowed). `warmTerminationReason` is derived from
     * engine exit codes alone and does NOT already carry this — a run can exit
     * 0 and still never have gotten a clean, verified build.
     */
    cleanBuildVerified: boolean | null;
  }> {
    const { projectId, userId, generationId, prompt } = spec;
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
  async prepareForGeneration(spec: {
    projectId: string;
    userId: string;
    generationId: string;
    figmaFileKey?: string | undefined;
    figmaNodeId?: string | undefined;
    /** Resolved image attachments to stage (optional — absent → zero behavior change). */
    attachments?: AttachmentRecord[] | undefined;
    /**
     * Partial App Generation mode. When set, AFTER hydrate (empty for a new
     * partial-gen project) and BEFORE the engines run, the user's repo is cloned
     * into /app and statically analyzed. Absent ⇒ ordinary greenfield generation,
     * unchanged. `getInstallationToken` is required for private repos.
     */
    partial?:
      | {
          repoFullName: string;
          branch: string;
          isPublic?: boolean;
          getInstallationToken?: (userId: string) => Promise<string>;
          /**
           * Conversion mode: after the clone + static analysis, sample a bounded,
           * representative set of design/purpose-signal files (palette, typography,
           * screens) so the caller can build a conversion brief. Absent/false ⇒ the
           * returned partialAnalysis.sampledFiles is [] and nothing extra is read.
           */
          sampleDesign?: boolean;
        }
      | undefined;
  }): Promise<{
    containerId: string;
    previewPort: number;
    /**
     * Container's docker-network IP, resolved at claim time. The warm-container
     * hot path drives the ALREADY-RUNNING in-container engines (Anton :8000, Dax
     * :8001) and IC (:8080) over this IP. Null when inspect couldn't surface an
     * IP (rare IPAM lag / reaped container) — the caller treats that as fatal for
     * the HTTP path and may fall back to docker exec.
     */
    bridgeIp: string | null;
    /**
     * Host + the Astra (opencode) port to reach the in-container service.
     * PROD: host = bridge IP, port = the fixed in-container port. LOCAL DEV:
     * host = 127.0.0.1, port = the docker-published host port.
     */
    enginePorts: { agent: number };
    /** Host-published port for the container's :5000 backend (companion mobile API). */
    backendPort: number | null;
    neonUrl: string | null;
    /** true ⇢ /app/.figma/figma-context.json is in the container. */
    figmaStaged: boolean;
    /** Set when figma was requested but ingestion/staging failed (degraded). */
    figmaWarning: string | null;
    /** Injectable Figma design block (design system + exact copy + multi-page plan); null when no design. */
    figmaPromptBlock: string | null;
    /** In-container absolute paths of staged image attachments; [] when none requested. */
    attachmentPaths: string[];
    /** Set when attachments were requested but staging failed (degraded). */
    attachmentWarning: string | null;
    /**
     * Partial mode only: the cloned repo's base commit SHA + static AnalysisResult,
     * plus the sampled design/purpose files when `partial.sampleDesign` was set
     * (conversion mode) — an empty array otherwise.
     */
    partialAnalysis?:
      | {
          baseCommitSha: string;
          analysis: AnalysisResult;
          sampledFiles: SampledFile[];
          /** Source DATA files read whole, for verbatim staging (FIX-H2). */
          sourceDataFiles: SampledFile[];
        }
      | undefined;
  }> {
    const { projectId, userId, generationId } = spec;
    if (!this.warmPool) {
      throw new Error('prepareForGeneration: warm pool not configured');
    }

    // Bind the generation to its project. The /internal/figma/* routes verify
    // this binding so a compromised container can't pass an arbitrary
    // projectId+generationId pair to read another project's design data.
    // Best-effort write: a Redis hiccup degrades figma tool calls (401) but
    // must not fail the generation itself.
    await this.redis
      .setex(`gen:${generationId}:project`, GENERATION_PROJECT_BINDING_TTL_SECONDS, projectId)
      .catch((err: unknown) => {
        this.log.warn({ err, projectId, generationId }, 'generation_project_binding_write_failed');
      });

    // Inverse binding (project → currently-active generation) so a cancel keyed
    // by projectId (POST /projects/:id/cancel) can resolve the generationId it
    // needs to cancel — the frontend doesn't always hold the generationId (e.g.
    // a first-generation handed off from the home page). A new generation for
    // the same project overwrites this; the shared TTL bounds staleness, and a
    // terminal cancel clears it (see cancelGeneration). Best-effort, same as
    // above.
    await this.redis
      .setex(`project:${projectId}:active_gen`, GENERATION_PROJECT_BINDING_TTL_SECONDS, generationId)
      .catch((err: unknown) => {
        this.log.warn({ err, projectId, generationId }, 'project_active_gen_binding_write_failed');
      });

    const claimed = await this.warmPool.claimContainer(projectId);
    const { containerId, previewPort } = claimed;
    // Resolve the container's docker-network IP NOW — the hot path addresses the
    // already-running in-container engines + IC over it. The warm-pool claim
    // returns a PoolEntry WITHOUT the bridge IP (it's assigned at docker create,
    // not persisted on the pool row), so we re-inspect by container id.
    // Resolve the reachable host + per-engine ports. PROD: bridge IP + fixed
    // ports. LOCAL DEV (publishHostPorts): 127.0.0.1 + docker-published host
    // ports. The hot path drives the already-running engines + IC over these.
    const endpoints = await this.container.getContainerEndpoints(containerId);
    const bridgeIp = endpoints?.host ?? null;
    const enginePorts = endpoints?.ports ?? { agent: this.config.agent.opencodePort };
    this.log.info(
      { projectId, generationId, userId, containerId, previewPort, bridgeIp, enginePorts },
      'warm_container_claimed',
    );
    await this.container.setState(projectId, {
      projectId,
      generationId,
      userId,
      status: 'running',
      containerId,
    });

    // Record the project_containers row NOW (status='provisioning') so the
    // in-app Code panel (GET /sandbox/files/:projectId/*) can resolve this live
    // container and browse /app *while* the engine is still writing code — and
    // afterwards, even if no live preview boots. Without this the panel 404s
    // ("No sandbox container exists") for the whole build. 'provisioning' is
    // reaper-invisible (the inactivity/reconcile/watchdog loops filter on
    // status='running'), so a long generation can't be reaped mid-build;
    // finalizeGeneration flips it to 'running'. Best-effort (method swallows
    // its own errors — a DB hiccup must never fail the generation).
    await this.container.recordGeneratingProjectContainer({
      projectId,
      containerId,
      userId,
      previewPort,
      backendPort: claimed.backendPort,
      host: claimed.host,
    });

    // (Removed in T009.) This used to pkill by the retired engines' unix users,
    // which do not exist in the image — so it never killed anything and cost two
    // container exec round-trips on every claim.

    // NO HYDRATE HERE (ADR-0002). The claim bound this workspace's volume at
    // /app before the container started, so the prior run's code is ALREADY
    // there — there is nothing to copy in. The old restore-into-/app step is
    // now not merely redundant but wrong: it would copy a snapshot over the
    // live volume the container is already reading.
    //
    // `ensureProjectVolume` is likewise gone from here: `claimContainer` calls
    // it, because it needs the volume's name to bind it.
    //
    // hydrateWorkspace / dehydrateWorkspace remain, as an explicit backup and
    // restore API — which is what their staging-and-sentinel-swap machinery was
    // always better suited to than being on the hot path.

    // Remove any stale .figma/ left by a previous generation — a design-free
    // generation
    // must not see a previous generation's context, and a figma generation
    // must not accumulate old assets under the fresh staging.
    await this.makeExec(containerId)('rm -rf /app/.figma').catch((err: unknown) => {
      this.log.warn({ err, projectId, generationId, containerId }, 'stale_figma_cleanup_failed');
    });

    // ── Partial App Generation: clone the user's repo into /app + analyze it ──
    // Gated entirely on spec.partial, so the greenfield path below is unchanged.
    let partialAnalysis:
      | {
          baseCommitSha: string;
          analysis: AnalysisResult;
          sampledFiles: SampledFile[];
          /** Source DATA files read whole, for verbatim staging (FIX-H2). */
          sourceDataFiles: SampledFile[];
        }
      | undefined;
    if (spec.partial) {
      // FIX-P3b — CLONE AS THE WORKSPACE OWNER (astra, uid 1100), not root.
      //
      // This exec used to be root (execCapture sets no `User`, and the sandbox's
      // default user IS root), so `git clone … /app` produced a wholly ROOT-OWNED
      // tree. /app is mode 1777 with the STICKY bit and the sandbox runs
      // CapDrop:ALL — no CAP_CHOWN, no CAP_FOWNER — so nothing inside the
      // container can repair that afterwards, and two things break downstream:
      //
      //   1. The uid-1100 engine cannot WRITE the very files an extend run is
      //      supposed to extend (it can only add new ones).
      //   2. The single→dual restructure moves the /app root into /app/website as
      //      uid 1100, and the sticky bit permits a rename only to the entry's
      //      OWNER — so every `mv` is EPERM. Production (project acb5c4b4, a MERN
      //      monorepo going dual) failed exactly there:
      //      `mv: cannot move '/app/.git' to '/app/website/.git': Operation not
      //      permitted`, leftover [.git, compose.yaml, frontend, backend].
      //
      // Cloning as astra makes the workspace astra-owned from the start, which is
      // the same ownership a greenfield staged template and a hydrated volume
      // already have (volume.service's busybox helper chowns to 1100 for the same
      // reason). The clone util runs ALL of its git commands through this exec, so
      // .git and the working tree land under one consistent uid.
      const exec: ContainerExec = (cid, cmd) =>
        this.container.execCaptureAsUser(cid, WORKSPACE_USER, cmd);
      // NOTE — the safe.directory exception is NOT registered here any more.
      //
      // /app itself stays ROOT-owned (mode 1777, and nothing in the sandbox can
      // chown it), so after this astra clone the worktree and the gitdir have
      // different owners and git's ownership check rejects the repo for BOTH
      // identities: astra (clone/scrub/rev-parse) and root (collectChangeSet's
      // diff/ls-files at delivery). The first shape of this fix ran
      // `git config --global --add safe.directory '*'` as root — but `--global`
      // is $HOME/.gitconfig and a `docker exec` with a `User` does NOT re-resolve
      // HOME (it stays /root, exactly as agent-server.sh documents for setpriv),
      // so the exception landed in a 0700 root home astra cannot read and the
      // scrub still died: `repo-clone: scrub remote failed (exit 128) … detected
      // dubious ownership in repository at '/app'`.
      // Every git command core-services runs against /app now carries its own
      // HOME-independent, per-uid exception (utils/sandbox-git.util.ts), which
      // also covers delivery against a resumed container that never cloned.
      //
      // Clean /app so the clone has an empty target (hydrate restores nothing for
      // a new partial-gen project; defend against any baseline content). Keep the
      // /app dir itself so its ownership/perms persist for the engines. This must
      // clear the astra-owned /app/.opencode the warm-boot server created — a
      // plain root rm can't (CapDrop:ALL, no CAP_DAC_OVERRIDE) — or the clone
      // aborts on a non-empty /app; resetAppDir sweeps as both root and astra.
      await this.container.resetAppDir(containerId);
      const cloneResult = await cloneUserRepository(
        {
          exec,
          getInstallationToken:
            spec.partial.getInstallationToken ??
            ((): Promise<string> =>
              Promise.reject(new Error('partial clone: getInstallationToken required for a private repo'))),
        },
        {
          containerId,
          userId,
          repoFullName: spec.partial.repoFullName,
          branch: spec.partial.branch,
          isPublic: spec.partial.isPublic ?? false,
        },
      );
      const fs = createContainerFileSystem(containerId, exec);
      const analysis = await analyzeRepository(fs);
      // Conversion mode: sample a bounded, representative set of design/purpose
      // files (manifests, theme/token files, global CSS, home/screens) so the
      // caller can summarize the source's palette/typography/screens into a
      // conversion brief. Gated on sampleDesign — extend mode pays nothing ([]).
      const sampledFiles = spec.partial.sampleDesign ? await sampleDesignFiles(fs) : [];
      // FIX-H2 — a SECOND, higher-fidelity pass over just the DATA files. The
      // design sample clips every file at 12 KiB and spends its budget across 36
      // files, which is right for a palette + screen list and hopeless for a
      // catalogue; these are read whole (≤5 files / ≤64 KiB) and staged verbatim
      // into the target workspace so the agent transforms real rows instead of
      // re-imagining their bodies. Same `sampleDesign` gate — extend mode pays
      // nothing ([]). This is the LAST moment the source repo exists: the convert
      // generate runs greenfield in a fresh /app with no clone.
      const sourceDataFiles = spec.partial.sampleDesign ? await sampleSourceDataFiles(fs) : [];
      partialAnalysis = {
        baseCommitSha: cloneResult.baseCommitSha,
        analysis,
        sampledFiles,
        sourceDataFiles,
      };
      this.log.info(
        {
          projectId,
          generationId,
          repo: spec.partial.repoFullName,
          branch: spec.partial.branch,
          baseSha: cloneResult.baseCommitSha,
          projectType: analysis.project_type,
          frameworks: analysis.stack.frameworks,
          missing: analysis.missing.map((m) => m.kind),
        },
        'partial_gen_clone_analyze_complete',
      );
    }

    // Figma staging — AFTER hydrate (so the hydrate can't clobber .figma/),
    // BEFORE the engine exec. Failure is non-fatal: log + warn + continue
    // design-free, and report figmaStaged=false so buildEnv omits MD_FIGMA_*.
    let figmaStaged = false;
    let figmaWarning: string | null = null;
    // Faithful design block (tokens + verbatim copy + multi-page plan) inlined into
    // the build prompt so the rebuild is exact + functional, not a lookalike.
    let figmaPromptBlock: string | null = null;
    if (spec.figmaFileKey && spec.figmaNodeId) {
      if (
        process.env.FIGMA_FAITHFUL_HOME === '1' &&
        this.figma &&
        this.figma.hasFaithfulCache(spec.figmaFileKey, spec.figmaNodeId)
      ) {
        // FAITHFUL-HOME mode only (opt-in): cached geometry present → the faithful
        // page is injected in Phase 3 from cache, so skip the live ingest. When
        // faithful home is OFF (default), we DON'T skip — we always run the live
        // ingest so the real content assets are (re)staged into public/ every
        // generation and the LLM's responsive page has working images.
        this.log.info(
          { projectId, generationId, containerId, fileKey: spec.figmaFileKey, nodeId: spec.figmaNodeId },
          'figma_stage_skipped_faithful_cache',
        );
        // Inline the faithful design brief from the local cache (no Figma fetch).
        figmaPromptBlock =
          this.figma.buildSpecFromFaithfulCache(spec.figmaFileKey, spec.figmaNodeId)?.promptBlock ?? null;
      } else if (!this.figma) {
        figmaWarning = 'Figma service is not wired on this worker — continuing without the design.';
        this.log.warn(
          { projectId, generationId, containerId },
          'figma_stage_skipped_service_missing',
        );
      } else {
        try {
          const stagedResult = await withDeadline(
            this.figma.fetchAndStageContext(
              containerId,
              projectId,
              userId,
              spec.figmaFileKey,
              spec.figmaNodeId,
            ),
            FIGMA_STAGE_DEADLINE_MS,
            `figma staging exceeded ${FIGMA_STAGE_DEADLINE_MS}ms deadline`,
          );
          figmaStaged = true;
          figmaPromptBlock = stagedResult.promptBlock;
        } catch (err) {
          figmaWarning =
            'Figma design could not be loaded right now — continuing the generation without it.';
          this.log.warn(
            { err, projectId, generationId, containerId, fileKey: spec.figmaFileKey, nodeId: spec.figmaNodeId },
            'figma_stage_failed_continuing_without_design',
          );
        }
      }
    }

    // Attachment staging — AFTER hydrate (mirrors the figma cleanup above:
    // a stale volume must not leak a previous generation's images), BEFORE
    // the engine exec. Failure degrades to a warning — the generation
    // CONTINUES without the images (same pinned semantics as figma).
    let attachmentPaths: string[] = [];
    let attachmentWarning: string | null = null;
    if (spec.attachments && spec.attachments.length > 0) {
      if (!this.attachmentService) {
        attachmentWarning = 'Attachment staging is not wired on this worker — continuing without the images.';
        this.log.warn(
          { projectId, generationId, containerId },
          'attachment_stage_skipped_service_missing',
        );
      } else {
        try {
          attachmentPaths = await withDeadline(
            this.attachmentService.stageIntoContainer(
              containerId,
              projectId,
              generationId,
              spec.attachments,
            ),
            ATTACHMENT_STAGE_DEADLINE_MS,
            `attachment staging exceeded ${ATTACHMENT_STAGE_DEADLINE_MS}ms deadline`,
          );
        } catch (err) {
          attachmentWarning =
            'Attached images could not be loaded right now — continuing the generation without them.';
          this.log.warn(
            { err, projectId, generationId, containerId, count: spec.attachments.length },
            'attachment_stage_failed_continuing_without_images',
          );
        }
      }
    }

    // Neon is provisioned LAZILY in provisionAppDatabase (only once the generated
    // app actually has a Drizzle schema), so a static site never creates an
    // orphan Neon project. Nothing downstream consumes this prep-time field.
    const neonUrl: string | null = null;

    return {
      containerId,
      previewPort,
      bridgeIp,
      enginePorts,
      backendPort: claimed.backendPort,
      neonUrl,
      figmaStaged,
      figmaWarning,
      figmaPromptBlock,
      attachmentPaths,
      attachmentWarning,
      partialAnalysis,
    };
  }

  /**
   * B-M2-05 — runtime-augment a cloned repo's static analysis by RUNNING it in
   * the still-warm analyze container. Detects the runner over /app, installs +
   * boots it under the M2 security/detection primitives, probes health + the
   * statically-found routes, and returns a populated RuntimeInfo. Best-effort and
   * non-throwing: on any failure the caller keeps the static-only runtime. The
   * `analysis` is mutated in place to adopt a runtime-discovered db_schema when
   * static analysis found none. `onPhase` streams installing → booting → probing.
   */
  async introspectClonedRuntime(
    containerId: string,
    analysis: AnalysisResult,
    opts: { onPhase?: (phase: IntrospectPhase) => void } = {},
  ): Promise<RuntimeInfo> {
    try {
      const exec = (cmd: string): Promise<{ stdout: string; stderr: string; exitCode: number }> =>
        this.container.execCapture(containerId, cmd);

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
            this.container.execDetached(containerId, buildCleanEnvDetachedCommand(cmd, { cwd: '/app' })),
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

      this.log.info(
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
      this.log.warn({ err, containerId }, 'partial_gen_runtime_introspect_failed');
      return { ran: false, reason: 'runtime introspection unavailable', services_started: [], health: [] };
    }
  }

  /**
   * Probe opencode's `GET /config` over the bridge IP — the same "is it up"
   * check `OpencodeClient.ping()` uses (Controller). Never throws. opencode
   * has no `/health` route (that was Anton/Dax/IC's convention).
   */
  private async probeAstraHealth(bridgeIp: string, port: number, timeoutMs = 2_000): Promise<boolean> {
    try {
      const res = await fetch(`http://${bridgeIp}:${port}/config`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.ok;
    } catch {
      return false;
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
  async waitForEngineServices(
    host: string,
    ports: { agent: number },
    opts: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const intervalMs = opts.intervalMs ?? 500;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await this.probeAstraHealth(host, ports.agent)) break;
      if (Date.now() >= deadline) {
        throw new Error(`astra (opencode) not ready within ${timeoutMs}ms on ${host}:${ports.agent}`);
      }
      await new Promise((res) => setTimeout(res, intervalMs));
    }
    this.log.info({ host, port: ports.agent }, 'engine_services_ready');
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
    spec.onChunk?.('[plan] working out what to build\n');
    const res = await runAstraOverHttp({
      host: bridgeIp,
      port: spec.port,
      platform: spec.platform,
      projectId: spec.projectId,
      generationId: spec.generationId,
      userId: spec.userId,
      prompt: renderPlanPrompt(spec.prompt),
      directory: spec.outputDir,
      agent: PLAN_AGENT,
      maxSpendUsd: this.config.agent.maxSpendUsd,
      spendWinddownRatio: this.config.agent.spendWinddownRatio,
      noProgressMs: budgets.noProgressMs,
      maxWallclockMs: budgets.maxWallclockMs,
      // The plan's own tool calls and thinking stream to the client like any
      // other turn — watching it decide is most of the value of showing a plan
      // at all. Only the RESPONSE is filtered down to its short half.
      onEvent: (name, data) => spec.onEvent?.(name, data),
      log: this.log,
      ...(spec.abortSignal ? { abortSignal: spec.abortSignal } : {}),
    });

    // The plan turn's own spend, to the ledger.
    //
    // It runs through runAstraOverHttp DIRECTLY rather than through
    // runOneEngineAstra, which is where per-call rows are normally persisted —
    // so without this the planning turn would be the one part of a generation
    // that costs real money and appears nowhere in the cost breakdown. Tagged
    // astra_plan so the panel can show what planning is actually worth.
    if (this.llmUsage && res.calls.length > 0) {
      // Same generation-wide tag the build turn writes — a hardcoded `false`
      // here would mis-label the plan turn of a genuine refinement and put a
      // disagreeing row in a generation that must speak with one voice.
      const isRefinement = this.resolveRefinementTag(spec.generationId, spec.isRefinement, null);
      const planRows = res.calls.map((c) => {
        const promptTokens = c.tokens.input + c.tokens.cache.read;
        const completionTokens = c.tokens.output + c.tokens.reasoning;
        return {
          generation_id: spec.generationId,
          project_id: spec.projectId,
          user_id: spec.userId,
          is_refinement: isRefinement,
          // OFFSET. The plan turn numbers its calls from 0, and so does the
          // build turn that follows it in the same generation — and the ledger
          // is uniquely indexed on (generation_id, call_index), so writing them
          // raw would make the idempotent ingest silently drop one set of rows.
          // Lane build turns own 0..N, side calls own the negatives, and the
          // plan turn owns this band.
          call_index: PLAN_CALL_INDEX_BASE + c.callIndex,
          agent: 'astra',
          stage: 'astra_plan',
          units: null,
          provider: c.provider,
          model: c.model,
          input_tokens: c.tokens.input,
          cached_input_tokens: c.tokens.cache.read,
          cache_creation_tokens: c.tokens.cache.write,
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          cost_usd: c.costUsd.toFixed(6),
          latency_ms: null,
          finish_reason: c.finishReason,
          is_fallback: false,
          call_ts: c.callTs,
          // PROVIDER TRUTH — declared absent rather than left implicit.
          // opencode's `step-finish` part carries no provider request id, no
          // upstream provider and no served model (its schema is
          // {id, sessionID, messageID, type, reason, snapshot?, cost, tokens},
          // and publish-llm-event.ts drops providerMetadata on that branch), so
          // an engine row cannot observe any of them. `cost_usd` above is
          // spend-watchdog rate-table arithmetic, which is exactly what
          // 'table' means: right only while the model attribution is right.
          // See migration 059 for the remaining-gap note.
          provider_gen_id: null,
          provider_name: null,
          served_model: null,
          cost_source: 'table' as const,
        };
      });
      await this.llmUsage
        .insertCallEvents(planRows)
        .catch((err: unknown) =>
          this.log.warn(
            { err, projectId: spec.projectId, generationId: spec.generationId },
            'plan_turn_ledger_write_failed',
          ),
        );
    }

    if (!res.sessionId) return null;
    const parsed = parsePlanResponse(res.text ?? '');
    if (parsed.summary) {
      spec.onChunk?.(`\n${parsed.summary}\n\n`);
      spec.onEvent?.(
        'plan_ready',
        JSON.stringify({ engine: 'web', data: { summary: parsed.summary } }),
      );
    }
    this.log.info(
      {
        projectId: spec.projectId,
        generationId: spec.generationId,
        sessionId: res.sessionId,
        planChars: parsed.plan.length,
        hadSummary: parsed.summary !== null,
        spentUsd: res.spentUsd,
      },
      'astra_plan_turn',
    );
    return { sessionId: res.sessionId, summary: parsed.summary };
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
    const failClean = (reason: string): AstraEngineRun => {
      this.log.warn(
        { engine: spec.engine, platform: spec.platform, bridgeIp: spec.bridgeIp, port: spec.port, reason },
        'astra_drive_failed_no_fallback',
      );
      spec.onChunk?.(`[astra] ${reason}\n`);
      return {
        engine: spec.engine,
        exitCode: -1,
        outputDir: spec.outputDir,
        // A turn that never drove opencode emitted no response at all, so it
        // cannot have been cut off by the output cap.
        truncated: false,
        // A turn that never drove opencode spent nothing and moved no tokens —
        // so it cannot have breached, or approached, the budget either.
        llmUsd: 0,
        tokens: { ...EMPTY_RUN_TOKENS, cache: { ...EMPTY_RUN_TOKENS.cache } },
        killed: false,
        timedOut: false,
        spendCapped: false,
        spendWinddown: false,
        sessionId: null,
        contextTokens: 0,
      };
    };

    if (!spec.bridgeIp) {
      // No bridge IP at all (rare — IPAM lag / reaped container). The old
      // Anton/Dax path fell back to docker-exec here; that recovery mechanism
      // is removed with the Anton/Dax containers in P4, so this is now a
      // clean failure rather than a docker-exec retry.
      return failClean('no reachable container address — cannot drive opencode');
    }

    // PER-ENGINE read. A dual project holds one session per platform, so "is this
    // a refinement?" must be answered for THIS engine's half — the web half being
    // a refinement says nothing about the mobile half that is being added.
    //
    // NOT a billing tag on its own — see `resolveRefinementTag`. This lookup is
    // SELF-POLLUTING within a generation (the build turn persists the session id
    // that a later repair turn then reads back), so it is only ever the SEED for
    // the generation-wide answer, never the per-turn answer.
    const resumeSessionId = this.projectsRepo
      ? await this.projectsRepo
          .getAstraSessionFor(spec.projectId, spec.platform)
          .catch((err: unknown) => {
            this.log.warn({ err, projectId: spec.projectId }, 'astra_session_lookup_failed');
            return null;
          })
      : null;

    // No-progress + wall-clock ceilings for this turn — raised for a motion
    // (animated/3D) build, unchanged for everything else.
    const budgets = astraWatchdogBudgets(spec.motionLevel, this.config.agent);

    // Session handling. `resumeSessionId` above is read for the is_refinement
    // billing tag only — whether this turn actually CONTINUES a session is
    // `spec.resumeSessionId`, decided by the caller.
    //
    // A resume is never assumed. A warm container boots opencode against an EMPTY
    // /app and keeps that empty session DB open after hydrate, so a persisted
    // `astra_session_id` is frequently NOT live in the running process; prompting
    // a dead id 404s and the turn silently does nothing. Rather than restart
    // opencode to make it re-read the hydrated DB (tried, and unreliable in prod
    // — `restart_opencode_health_timeout` left containers with a dead engine),
    // the caller PROBES `GET /session/:id` and only passes an id that answered.
    // When the probe says no, the turn opens a fresh session against the hydrated
    // /app — correct, because opencode reads the project files per-request via
    // ?directory= — and the caller hands it a workspace index instead
    // (project-context.ts) so it still does not have to go exploring.
    // PLAN BEFORE BUILD.
    //
    // Runs against the read-only `plan` agent and returns a session id, which is
    // then handed to the build turn below as `resumeSessionId` — so the builder
    // continues the SAME conversation and already has the plan as its own last
    // message. That is why the plan text is not re-injected into the build
    // prompt: doing so would pay for the same tokens twice and demote a decision
    // the model made into reference material it may ignore.
    //
    // Entirely best-effort. Any failure — the agent is unavailable, the response
    // is unparseable, the budget is gone — falls through to the unchanged
    // one-shot build. A planning step must never be the reason a build does not
    // happen.
    let planSessionId: string | undefined;
    let buildPrompt = spec.prompt;
    const planBridgeIp = spec.bridgeIp;
    if (
      spec.planFirst &&
      this.config.agent.planPhaseEnabled &&
      planBridgeIp &&
      !spec.abortSignal?.aborted
    ) {
      const planned = await this.runPlanTurn(planBridgeIp, spec, budgets).catch((err: unknown) => {
        this.log.warn(
          { err, projectId: spec.projectId, generationId: spec.generationId },
          'astra_plan_turn_failed_continuing',
        );
        return null;
      });
      if (planned?.sessionId) {
        planSessionId = planned.sessionId;
        buildPrompt = renderBuildAfterPlanPreamble() + spec.prompt;
      }
    }

    const res = await runAstraOverHttp({
      host: spec.bridgeIp,
      port: spec.port,
      platform: spec.platform,
      projectId: spec.projectId,
      generationId: spec.generationId,
      userId: spec.userId,
      prompt: buildPrompt,
      directory: spec.outputDir,
      // The plan turn's session wins when there is one: continuing it is what
      // puts the plan in the builder's context.
      resumeSessionId: planSessionId ?? spec.resumeSessionId,
      // When the caller built a prompt that ASSUMES a warm session, a silent
      // substitution would run "you already know this project" against a blank
      // one. Report instead, so the caller can rebuild and retry cold.
      ...(spec.requireResume ? { requireResume: true } : {}),
      onSessionId: (sid) => {
        if (!this.projectsRepo) return;
        void this.projectsRepo
          .setAstraSession(spec.projectId, sid, spec.platform, {
            primary: spec.primarySession !== false,
          })
          .catch((err: unknown) => {
            this.log.warn({ err, projectId: spec.projectId }, 'astra_session_persist_failed');
          });
      },
      onChunk: spec.onChunk,
      onEvent: spec.onEvent,
      abortSignal: spec.abortSignal,
      maxSpendUsd: this.config.agent.maxSpendUsd,
      spendWinddownRatio: this.config.agent.spendWinddownRatio,
      noProgressMs: budgets.noProgressMs,
      maxWallclockMs: budgets.maxWallclockMs,
      // Liveness ceiling, not a budget — deliberately outside astraWatchdogBudgets
      // (which sizes the STALL window per motion level). Every turn gets the same
      // per-tool ceiling regardless of motion.
      toolExecutionMs: this.config.agent.toolExecutionMs,
      // RUNAWAY CAP — the arm that would have ended web run-4 at 10 minutes
      // instead of 34. Every turn this method drives (build, and each gate's
      // repair) exists to CHANGE files, so "no write in N minutes" is a
      // well-defined failure for all of them. The plan turn does not come
      // through here (runPlanTurn), which is what keeps a turn that writes
      // nothing by design out of the arm's way.
      //
      // Scaled for `3d`, which carries several thousand more tokens of contract
      // (THREE_D_RULE + the scroll-video block) before its first responsible
      // write — see astraNoWriteBudgetMs for why only that level moves.
      noWriteProgressMs: astraNoWriteBudgetMs(
        spec.motionLevel,
        this.config.agent.noWriteProgressMs,
      ),
      log: this.log,
    });

    // THE SPEED MEASUREMENT. One line per turn, so the next slow generation is
    // diagnosable from the log instead of re-derived by hand from timestamps.
    // See summariseTurnThroughput for why a LOW rate is ambiguous and a HIGH one
    // is not.
    const throughput = summariseTurnThroughput(res.calls);
    if (throughput) {
      this.log.info(
        {
          projectId: spec.projectId,
          generationId: spec.generationId,
          engine: spec.engine,
          motionLevel: spec.motionLevel,
          model: res.calls[0]?.model ?? null,
          provider: res.calls[0]?.provider ?? null,
          ...throughput,
        },
        'astra_turn_throughput',
      );
    }

    // Persist the per-call token/cost ledger to llm_call_events (the Tokens
    // tab). Best-effort — a failure here must never fail the generation.
    // Idempotent on (generation_id, call_index) so a replay is safe.
    if (this.llmUsage && res.calls.length > 0) {
      const isRefinement = this.resolveRefinementTag(
        spec.generationId,
        spec.isRefinement,
        resumeSessionId,
      );
      const rows: LlmCallRow[] = res.calls.map((c) => {
        const promptTokens = c.tokens.input + c.tokens.cache.read;
        const completionTokens = c.tokens.output + c.tokens.reasoning;
        return {
          generation_id: spec.generationId,
          project_id: spec.projectId,
          user_id: spec.userId,
          is_refinement: isRefinement,
          call_index: c.callIndex,
          agent: 'astra',
          // Which KIND of engine turn this was, so the cost breakdown can
          // separate the build from the repair rounds and the plan. Without it
          // every engine call reads as one undifferentiated blob and the most
          // useful question — how much went on fixing what the build got wrong —
          // has no answer.
          stage: spec.stage ?? 'astra_build',
          units: null,
          provider: c.provider,
          model: c.model,
          input_tokens: c.tokens.input,
          cached_input_tokens: c.tokens.cache.read,
          cache_creation_tokens: c.tokens.cache.write,
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          cost_usd: c.costUsd.toFixed(6),
          latency_ms: null,
          finish_reason: c.finishReason,
          is_fallback: false,
          call_ts: c.callTs,
          // See the identical block on the plan-turn rows above: the engine
          // stream cannot observe provider identity, and `cost_usd` here is
          // rate-table math.
          provider_gen_id: null,
          provider_name: null,
          served_model: null,
          cost_source: 'table' as const,
        };
      });
      await this.llmUsage.insertCallEvents(rows).catch((err: unknown) => {
        this.log.warn(
          { err, projectId: spec.projectId, generationId: spec.generationId },
          'llm_call_events_persist_failed',
        );
      });
    } else if (this.llmUsage && res.outcome === 'completed') {
      // AN UNMETERED TURN IS NOW LOUD.
      //
      // This branch did not exist. A turn that completed with an empty ledger
      // took the `if` and fell out the bottom in perfect silence, so the only
      // symptom was a generation_terminal whose llm_usd was implausibly small —
      // which is exactly how refine 857a7925 was billed 2 credits for a turn
      // with no trace of it anywhere. `llm_call_events_persist_failed` below
      // fires only on a DB error and could never have covered this: nothing was
      // ever handed to the DB.
      //
      // Not an error: the run itself succeeded and must not be failed for a
      // telemetry hole. But it is a defect every time, so it says so.
      this.log.warn(
        {
          projectId: spec.projectId,
          generationId: spec.generationId,
          engine: spec.engine,
          stage: spec.stage ?? 'astra_build',
          isRefinement: spec.isRefinement === true,
          resumedSession: Boolean(resumeSessionId),
          sessionId: res.sessionId,
        },
        'llm_call_events_missing_for_completed_turn',
      );
    }

    // Record how full this session now is, so the NEXT turn (a refinement, in a
    // later request and often a later process) can decide whether continuing it
    // beats starting cold. Without this the decision has no input and every
    // refinement is forced to start blind. Best-effort: a failure here only costs
    // the next turn its warm start.
    if (this.projectsRepo && res.sessionId) {
      const contextTokens = contextTokensFromCalls(res.calls);
      if (contextTokens > 0) {
        await this.projectsRepo
          .setAstraSessionMeta(spec.projectId, spec.platform, {
            contextTokens,
            containerId: spec.containerId,
          })
          .catch((err: unknown) => {
            this.log.warn({ err, projectId: spec.projectId }, 'astra_session_meta_persist_failed');
          });
      }
    }

    if (res.connectFailed) {
      return failClean(`opencode endpoint unreachable at ${spec.bridgeIp}:${spec.port}`);
    }

    // A permission the sandbox refused on the model's behalf. Never expected on
    // a healthy turn: the sealed config allows everything a generation legitimately
    // needs, so a denial means the engine reached for something outside it — and
    // the alternative to refusing is waiting forever, which is what cost
    // generation 70db5940 twelve silent minutes. Logged against the GENERATION id
    // (the Controller only knows the session id) so the two halves join up.
    if (res.permissionDenials.length > 0) {
      this.log.warn(
        {
          projectId: spec.projectId,
          generationId: spec.generationId,
          sessionId: res.sessionId,
          denials: res.permissionDenials,
        },
        'astra_permission_denied',
      );
    }

    // Map the Astra outcome onto the existing perEngine shape: exitCode 0 =
    // success, non-zero = failed; killed = client-cancelled (skips finalize);
    // timedOut = the Controller's spend/no-progress/wall-clock watchdog killed
    // it (also skips finalize, but must never be read as a user cancel — see
    // `cancelled` above in runGenerationInWarmContainer). The Controller only
    // ever reports outcome:'completed' when sawTerminal is true (see
    // session.ts) — a run that ended without a clean terminal is already
    // 'failed', so no extra check is needed here.
    return {
      engine: spec.engine,
      exitCode: res.outcome === 'completed' ? 0 : -1,
      outputDir: spec.outputDir,
      killed: res.cancelled,
      timedOut: res.timedOut,
      // Budget signals, surfaced so the verification/repair loops can stop
      // opening new fronts. `spendCapped` used to be set by the Controller and
      // read by nobody: a run killed at the cap simply ended, and whatever
      // half-written state was on disk shipped as the finished app.
      spendCapped: res.spendCapped,
      spendWinddown: res.spendWinddown,
      // Cut off by the per-response output cap with its continuations spent. The
      // exitCode below is still 0 — the HTTP call returned 200 and the session
      // went idle — so without this the turn is indistinguishable from one that
      // finished, which is exactly how feb1c2c2 shipped a starter template.
      truncated: res.truncated,
      // Session seam for a follow-up turn in the SAME opencode process (the
      // functionality audit). `contextTokens` is the LAST metered step's prompt
      // size — the cheapest true measure of how full the session is (a token SUM
      // would over-count wildly, since every step re-sends the conversation).
      sessionId: res.sessionId,
      contextTokens: contextTokensFromCalls(res.calls),
      ...(res.resumeUnavailable ? { resumeUnavailable: true } : {}),
      // The metered truth for this turn. `spentUsd` is what the spend cap
      // enforced against, so it wins over re-summing the per-call costs.
      llmUsd: buildRunCost({
        calls: res.calls,
        spentUsd: res.spentUsd,
        prices: MEDIA_PRICES_NONE,
      }).llmUsd,
      tokens: sumTokens(res.calls),
    };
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
  private async enforceCleanBuild(spec: {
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
  }): Promise<(CleanBuildResult & { containerLost: boolean }) | null> {
    if (!this.config.agent.cleanBuildGate) return null;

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
    const exec = this.makeExec(spec.containerId, await this.detectWorkspaceUser(spec.containerId));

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
    const detection = await this.detectWorkspaceStack(exec, spec.workDir);
    const recipe = detection && detection.stack !== 'unknown' ? detection.verification : null;
    this.log.info(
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
          const res = await fetch(`http://${await this.reachableHost(spec.containerId)}:${spec.previewPort}${path}`, {
            signal: AbortSignal.timeout(15_000),
          });
          // Bounded read: an error page is small, and a huge HTML page has
          // nothing useful past the first chunk for our purposes.
          const body = (await res.text()).slice(0, 20_000);
          return { status: res.status, body };
        }
      : undefined;

    const maxRepairs = this.config.agent.cleanBuildMaxRepairs;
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
      await this.restorePreviewAfterModelBuild({
        containerId: spec.containerId,
        projectId: spec.projectId,
        previewPort: spec.previewPort,
        workDir: spec.workDir,
      }).catch((err: unknown) =>
        this.log.warn(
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
        routes: await this.discoverProbeRoutes(exec, spec.workDir),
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
        if ((await this.container.containerLiveness(spec.containerId)) === 'gone') {
          containerLost = true;
          this.log.error(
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
        this.log.warn(
          { projectId: spec.projectId, generationId: spec.generationId, revivals },
          'clean_build_gate_route_unreachable_reviving',
        );
        spec.onChunk?.('[verify] the dev server was not answering — restarting it and re-checking\n');
        await this.restorePreviewAfterModelBuild({
          containerId: spec.containerId,
          projectId: spec.projectId,
          previewPort: spec.previewPort,
          workDir: spec.workDir,
        }).catch((err: unknown) =>
          this.log.warn({ err, projectId: spec.projectId }, 'clean_build_gate_revive_failed'),
        );
        r = await runCleanBuildGate({
          workDir: spec.workDir,
          exec,
          ...(probe ? { probe } : {}),
          routes: await this.discoverProbeRoutes(exec, spec.workDir),
          ...(recipe ? { recipe } : {}),
          ...(spec.abortSignal ? { abortSignal: spec.abortSignal } : {}),
        });
      }

      // Revivals exhausted and the route is STILL unreachable — the other way
      // into the same question. The loop above catches a container that was
      // already gone; this catches one that died during the restarts. Skipped
      // entirely when the route came back, so a healthy build never pays for it.
      if (r.routeUnreachable && !containerLost && !spec.abortSignal?.aborted) {
        if ((await this.container.containerLiveness(spec.containerId)) === 'gone') {
          containerLost = true;
          this.log.error(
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
            this.log.warn(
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
      this.log.info(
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
          this.log.error(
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
          this.log.warn(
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
        this.log.warn(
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
      const repair = await this.runOneEngineAstra({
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
      await this.restorePreviewAfterModelBuild({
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
        this.log.warn(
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
  private async waitForSupervisedBackendHealthy(spec: {
    exec: (cmd: string) => Promise<string>;
    containerId: string;
    projectId: string;
    generationId: string;
    workDir: string;
    backendPort: number;
    abortSignal?: AbortSignal | undefined;
  }): Promise<boolean> {
    const readTail = async (): Promise<string> =>
      spec.exec(backendLogTailScript(spec.workDir)).catch(() => '');

    const healthy = await this.waitForBackendHealthy(
      await this.reachableHost(spec.containerId),
      spec.backendPort,
      BACKEND_READY_TIMEOUT_MS,
      spec.abortSignal,
    );
    if (!backendPortInUse(await readTail())) return healthy;
    if (spec.abortSignal?.aborted) return false;

    this.log.warn(
      {
        projectId: spec.projectId,
        generationId: spec.generationId,
        backendPort: spec.backendPort,
        healthy,
      },
      'backend_port_squatted_reclaiming',
    );
    await this.bootMobileBackendBestEffort(
      spec.exec,
      spec.containerId,
      spec.projectId,
      spec.workDir,
      spec.backendPort,
      true,
    ).catch((err: unknown) =>
      this.log.warn({ err, projectId: spec.projectId }, 'backend_port_reclaim_relaunch_failed'),
    );

    const reHealthy = await this.waitForBackendHealthy(
      await this.reachableHost(spec.containerId),
      spec.backendPort,
      BACKEND_READY_TIMEOUT_MS,
      spec.abortSignal,
    );
    if (backendPortInUse(await readTail())) {
      // Still cannot bind. Report NOT ready — a `backend_ready` here would be the
      // precise lie this whole method exists to stop.
      this.log.error(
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

  private async waitForBackendHealthy(
    host: string,
    backendPort: number,
    timeoutMs: number,
    abortSignal?: AbortSignal | undefined,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (abortSignal?.aborted) return false;
      if (await this.probeBackendHealthy(host, backendPort)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, BACKEND_POLL_INTERVAL_MS));
    }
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
  private async enforceBackendReady(spec: {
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
  }): Promise<void> {
    const backendPort = spec.backendPort;
    if (backendPort == null) return;

    // As the workspace owner, never root. This exec is handed to
    // `bootMobileBackendBestEffort`, whose first act is to KILL whatever holds
    // :5000 — and the sandbox drops CAP_KILL (CapDrop: ALL), so a root exec
    // cannot signal an astra-owned process and cannot even read its
    // `/proc/<pid>/fd` to find it. The relaunch would have been a silent no-op.
    // Same rule as `bootPreviewBestEffort` and the clean-build gate.
    const exec = this.makeExec(spec.containerId, await this.detectWorkspaceUser(spec.containerId));
    const present = parseBackendPresence(
      await exec(backendPresenceScript(spec.workDir)).catch(() => ''),
    );
    // No `server/` workspace ⇒ nothing to enforce. Silence is correct here.
    if (!present) return;

    const markReady = async (): Promise<void> => {
      await this.container
        .setState(spec.projectId, { backendLane: 'ready', backendPort })
        .catch((err: unknown) =>
          this.log.warn({ err, projectId: spec.projectId }, 'backend_lane_state_write_failed'),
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

    if (await this.waitForSupervisedBackendHealthy(readyCheck)) {
      this.log.info(
        { projectId: spec.projectId, generationId: spec.generationId, backendPort },
        'backend_ready',
      );
      await markReady();
      return;
    }
    if (spec.abortSignal?.aborted) return;

    const maxRepairs = this.config.agent.cleanBuildMaxRepairs;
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
      this.log.warn(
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

      const repair = await this.runOneEngineAstra({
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
        this.log.warn(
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
      await this.bootMobileBackendBestEffort(
        exec,
        spec.containerId,
        spec.projectId,
        spec.workDir,
        backendPort,
        true,
      ).catch((err: unknown) =>
        this.log.warn({ err, projectId: spec.projectId }, 'backend_relaunch_after_repair_failed'),
      );

      if (await this.waitForSupervisedBackendHealthy(readyCheck)) {
        this.log.info(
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
    this.log.warn(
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
    await this.container
      .setState(spec.projectId, { backendLane: 'failed' })
      .catch((err: unknown) =>
        this.log.warn({ err, projectId: spec.projectId }, 'backend_lane_state_write_failed'),
      );
  }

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
  private async runVisionCritique(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    screenshots: readonly { path: string | null }[],
    onUsage?: ((u: RecordedUsage) => void) | undefined,
  ): Promise<VisionVerdict | null> {
    const apiKey = this.config.openrouter.apiKey;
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
        model: this.config.openrouter.visionModel,
        timeoutMs: this.config.openrouter.visionTimeoutMs,
        appUrl: this.config.github.frontendUrl,
        log: this.log,
        ...(onUsage ? { onUsage } : {}),
      });
      const parsed = parseVisionVerdict(res.text);
      if (!parsed.ok) {
        this.log.warn({ projectId, reason: parsed.reason }, 'visual_verify_vision_unparseable');
        return null;
      }
      return parsed.verdict;
    } catch (err) {
      this.log.warn({ err, projectId }, 'visual_verify_vision_failed');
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
  private async enforceSceneBaseline(spec: {
    containerId: string;
    projectId: string;
    generationId: string;
    workDir: string;
    motionLevel?: MotionLevel | undefined;
    onChunk?: ((text: string) => void) | undefined;
    onEvent?: ((eventName: string, data: string) => void) | undefined;
  }): Promise<void> {
    if (spec.motionLevel !== '3d' && spec.motionLevel !== 'animated') return;

    // WORKSPACE_USER, like every other gate exec: /app is mode 1777 and the
    // exec-identity invariant lives in one place rather than one per caller.
    const exec = this.makeExec(spec.containerId, WORKSPACE_USER);
    const raw = await exec(buildSceneBaselineCommand({ workDir: spec.workDir })).catch(
      (err: unknown) => {
        this.log.warn({ err, projectId: spec.projectId }, 'scene_baseline_exec_failed');
        return '';
      },
    );
    const result = evaluateSceneBaseline(parseSceneBaselineOutput(raw));

    this.log.info(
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
    // See `visualVerifyRequired` for why `3d` is not subject to the flag.
    if (
      !visualVerifyRequired({
        motionLevel: spec.motionLevel,
        flagEnabled: this.config.agent.visualVerifyEnabled,
      })
    ) {
      return;
    }
    if (!spec.previewPort) return;

    const exec = this.makeExec(spec.containerId);
    const maxRepairs = this.config.agent.visualVerifyMaxRepairs;
    let resumeSessionId = spec.resumeSessionId;

    for (let attempt = 0; attempt <= maxRepairs; attempt++) {
      if (spec.abortSignal?.aborted) return;

      // The probe loads the page from INSIDE the container, so it targets the
      // dev server's own port, not the host-published one. Make sure something
      // is serving there first — the same reason the build gate boots it.
      await this.restorePreviewAfterModelBuild({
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
        this.log.warn({ err, projectId: spec.projectId }, 'visual_verify_exec_failed');
        return '';
      });
      const result = evaluateVisualVerify(parseProbeReport(raw));

      this.log.info(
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
      const verdict = await this.runVisionCritique(
        exec,
        spec.projectId,
        result.screenshots,
        spec.onUsage,
      );
      if (verdict) {
        this.log.info(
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
        this.log.warn(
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
      const repair = await this.runOneEngineAstra({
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
        this.log.warn(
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
  private async collectPageWiringFinding(
    containerId: string,
    workDir: string,
    template: string,
    ctx: { projectId: string; generationId: string },
  ): Promise<CleanBuildFinding | null> {
    try {
      const exec = this.makeExec(containerId, await this.detectWorkspaceUser(containerId));
      const out = await exec(buildPageWiringProbe(workDir, `${TEMPLATES_ROOT}/${template}`));
      const probe = parsePageWiringProbe(out);
      const finding = pageWiringFinding(probe);
      this.log.info(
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
      this.log.warn({ ...ctx, err, workDir, template }, 'page_wiring_check_failed');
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
  private async collectImageUsageFinding(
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
      const exec = this.makeExec(containerId, await this.detectWorkspaceUser(containerId));
      const out = await exec(
        buildImageUsageProbe(workDir, `${TEMPLATES_ROOT}/${template}`, host),
      );
      const probe = parseImageUsageProbe(out);
      const finding = imageUsageFinding(probe, assets.length);
      this.log.info(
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
      this.log.warn({ ...ctx, err, workDir, template }, 'image_usage_check_failed');
      return null;
    }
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
    this.log.info(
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
      await this.enforceTsOnlyServer({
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
        this.log.warn(
          { err, projectId: spec.projectId, generationId: spec.generationId, workDir: ws.workDir },
          'ts_only_gate_failed_continuing',
        );
        return undefined;
      });
    }
  }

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
  private async enforceTsOnlyServer(spec: {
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
  }): Promise<void> {
    if (!shouldCheckTsOnly({ partial: spec.partial, companionBackend: spec.companionBackend })) {
      return;
    }
    const exec = this.makeExec(spec.containerId, await this.detectWorkspaceUser(spec.containerId));
    const probeOnce = async (): Promise<CleanBuildFinding | null> => {
      try {
        const out = await exec(buildTsOnlyProbe(spec.workDir, spec.baseSha));
        const probe = parseTsOnlyProbe(out);
        const finding = tsOnlyFinding(probe);
        this.log.info(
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
        this.log.warn(
          { err, projectId: spec.projectId, generationId: spec.generationId, workDir: spec.workDir },
          'ts_only_check_failed',
        );
        return null;
      }
    };

    let finding = await probeOnce();
    if (!finding) return;

    const maxRepairs = this.config.agent.cleanBuildMaxRepairs;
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
      const repair = await this.runOneEngineAstra({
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
        this.log.warn(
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
        this.log.info(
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
    this.log.warn(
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
   * Which paths the route gate should request.
   *
   * The home page alone misses the common case where a sub-page throws, so we
   * read the App Router's own page files. Bounded by the gate itself; a failure
   * degrades to probing `/`, which is what a single-route check would have done.
   */
  private async discoverProbeRoutes(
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
  private async decideRefineSessionReuse(input: {
    projectId: string;
    platform: AstraPlatform;
    containerId: string;
    bridgeIp: string | null;
    port: number;
  }): Promise<SessionReuseDecision> {
    if (!this.projectsRepo || !input.bridgeIp) {
      return { resumeSessionId: null, reason: 'no_session' };
    }
    const [sessionId, meta] = await Promise.all([
      this.projectsRepo.getAstraSessionFor(input.projectId, input.platform).catch(() => null),
      this.projectsRepo.getAstraSessionMeta(input.projectId, input.platform).catch(() => null),
    ]);
    const client = new OpencodeClient({
      baseUrl: `http://${input.bridgeIp}:${input.port}`,
      directory: '/app',
    });
    return decideRefineSessionReuse({
      sessionId,
      meta,
      containerId: input.containerId,
      probeLive: (id) => client.sessionExists(id),
    });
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
    if (this.attachmentService && spec.attachments && spec.attachments.length > 0) {
      try {
        attachmentPaths = await this.attachmentService.stageIntoContainer(
          spec.containerId,
          spec.projectId,
          spec.generationId,
          spec.attachments,
        );
      } catch (err) {
        this.log.warn(
          { err, projectId: spec.projectId, generationId: spec.generationId },
          'refine_attachment_stage_failed_continuing',
        );
      }
      spec.onChunk?.('[attachments] analyzing reference image(s)…\n');
      try {
        imageSpec = await this.attachmentService.describeForGeneration(spec.attachments, {
          apiKey: this.config.openrouter.apiKey,
          model: this.config.openrouter.visionModel,
          timeoutMs: this.config.openrouter.visionTimeoutMs,
          appUrl: this.config.github.frontendUrl,
        });
      } catch (err) {
        this.log.warn(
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
    if (this.attachmentService && spec.attachments && spec.attachments.length > 0) {
      try {
        const layout = await this.detectResumeLayout(spec.containerId, spec.projectId);
        const targetDirs = layout.isDual
          ? ['/app/website/public/attachments', '/app/mobile-app/assets/attachments']
          : [spec.platform === 'mobile' ? '/app/assets/attachments' : '/app/public/attachments'];
        verbatimAssetPaths = await this.attachmentService.stageAttachmentsIntoAssets(
          spec.containerId,
          spec.attachments,
          targetDirs,
        );
      } catch (err) {
        this.log.warn(
          { err, projectId: spec.projectId, generationId: spec.generationId },
          'refine_attachment_verbatim_stage_failed_continuing',
        );
      }
    }

    // Real-image sourcing (Unsplash) — same best-effort, key-gated path as main gen.
    let imageAssets: ImageAsset[] = [];
    if (this.config.unsplash.enabled) {
      try {
        imageAssets = await resolveImageAssets(spec.prompt, {
          ...(((): { onUsage?: (u: RecordedUsage) => void } => {
            const sink = this.sideCallSink(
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
      } catch (err) {
        this.log.warn(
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
        const raw = await this.makeExec(spec.containerId)(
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
          this.log.info(
            { projectId: spec.projectId, generationId: spec.generationId, match: promoted.match },
            'refine_three_d_intent_promoted_from_prompt',
          );
        }
      } catch (err) {
        this.log.warn(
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
        this.log.info(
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
    const refineLayout = await this.detectResumeLayout(spec.containerId, spec.projectId).catch(
      (err: unknown) => {
        this.log.warn(
          { err, projectId: spec.projectId, generationId: spec.generationId },
          'refine_layout_probe_failed_assuming_single',
        );
        return null;
      },
    );
    const refineWebDir = refineLayout?.webDir ?? '/app';

    const reuse = await this.decideRefineSessionReuse({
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
        exec: this.makeExec(spec.containerId),
        log: this.log,
      });
    }
    this.log.info(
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
      this.runOneEngineAstra({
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
      this.log.warn(
        { projectId: spec.projectId, generationId: spec.generationId },
        'refine_warm_session_vanished_retrying_cold',
      );
      const coldContext = await buildProjectContextPrimer({
        workDir: refineWebDir,
        exec: this.makeExec(spec.containerId),
        log: this.log,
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
    await this.restorePreviewAfterModelBuild({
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
        this.log.warn(
          { projectId: spec.projectId, generationId: spec.generationId },
          'refine_restart_decision_on_truncated_change_set',
        );
      }

      if (decision.restart) {
        this.log.info(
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
        const row = await this.container
          .getProjectContainerRow(spec.projectId)
          .catch(() => null);
        const backendPort = row?.backend_port ?? undefined;
        spec.onChunk?.(`[api] ${decision.reason} — restarting the backend\n`);
        await this.bootMobileBackendBestEffort(
          this.makeExec(spec.containerId),
          spec.containerId,
          spec.projectId,
          refineWebDir,
          backendPort,
          true,
        ).catch((err: unknown) =>
          this.log.warn(
            { err, projectId: spec.projectId, generationId: spec.generationId },
            'refine_backend_restart_failed',
          ),
        );
        if (backendPort !== undefined) {
          const healthy = await this.probeBackendHealthy(
            await this.reachableHost(spec.containerId),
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
            const tail = await this.makeExec(spec.containerId)(
              `tail -30 ${refineWebDir}/server/.backend.log 2>/dev/null || true`,
            ).catch(() => '');
            this.log.warn(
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
        const restarted = await this.bootPreviewBestEffort(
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
          this.log.warn({ err, projectId: spec.projectId }, 'refine_dev_server_restart_failed');
          return null;
        });
        // Only tell the browser to reload if the server actually came back.
        // Announcing a restart that threw sends the iframe at a dead port and
        // replaces a stale-but-working preview with a broken one.
        if (
          restarted &&
          (await this.probePreviewPortHealthy(
            await this.reachableHost(spec.containerId),
            spec.previewPort,
          ))
        ) {
          spec.onEvent?.(
            'preview_restarted',
            JSON.stringify({ engine: 'web', data: { reason: decision.reason } }),
          );
        } else {
          this.log.warn(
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
      this.log.warn(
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
      await this.enforceCleanBuild({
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
        this.log.warn(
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
      const layout = await this.detectResumeLayout(spec.containerId, spec.projectId);
      await this.reapplySchemaAfterModelEdit(spec.containerId, spec.projectId, layout.webDir);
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
    await this.flushPipelineSideCalls(spec.generationId, spec.projectId);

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
    if (this.llmUsage) {
      try {
        const totals = await this.llmUsage.getGenerationTotals(spec.generationId);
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
        this.log.warn(
          { err, projectId: spec.projectId, generationId: spec.generationId },
          'refine_cost_total_failed',
        );
      }
    }

    this.logGenerationTerminal({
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
      process.env.FIGMA_FAITHFUL_HOME === '1' &&
      ok && hasWeb && spec.figmaFileKey && spec.figmaNodeId && this.figma
    ) {
      try {
        await this.figma.injectFaithfulPage(containerId, spec.figmaFileKey, spec.figmaNodeId, webDir);
      } catch (err) {
        this.log.warn({ err, ...logPrefix }, 'figma_faithful_inject_threw');
      }
    }

    // Extract /app → upload (best-effort; never fails the generation).
    let zipKey: string | null = null;
    try {
      const buf = await this.container.extractWorkspace(containerId);
      const ref = await this.storage.uploadZipBufferToSupabase(
        projectId,
        userId,
        generationId,
        buf,
      );
      zipKey = ref.zipKey;
      await this.container.setState(projectId, { zipKey });
    } catch (err) {
      this.log.warn({ err, ...logPrefix }, 'extract_upload_failed');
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
    const alreadyTerminal = this.terminalEmitted.has(spec.generationId);
    if (alreadyTerminal) {
      this.log.warn(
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
        previewUrl = await this.bootPreviewBestEffort(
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
        this.log.warn({ err, ...logPrefix, webDir, ok }, 'preview_boot_failed');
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
        const mobileUrl = await this.bootPreviewBestEffort(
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
        const expoLog = await this.makeExec(containerId)(
          'tail -30 /app/.expo-web.log 2>/dev/null || true',
        ).catch(() => '');
        this.log.warn(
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
      const mobilePort = await this.container.inspectMobileHostPort(containerId).catch(() => null);
      if (!mobilePort) {
        this.log.warn({ ...logPrefix, containerId }, 'dual_mobile_preview_no_published_port');
      } else {
        try {
          mobilePreviewUrl = await this.bootPreviewBestEffort(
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
          this.log.info(
            { ...logPrefix, mobilePort, mobilePreviewUrl },
            'dual_mobile_preview_registered',
          );
        } catch (err) {
          const expoLog = await this.makeExec(containerId)(
            'tail -30 /app/mobile-app/.expo-web.log 2>/dev/null || true',
          ).catch(() => '');
          // Never fatal: the website preview is already live and is what the
          // default tab shows. The user just doesn't get the Mobile tab.
          this.log.warn(
            { err, ...logPrefix, mobilePort, expoWebLog: expoLog.slice(-2000) },
            'dual_mobile_preview_boot_failed',
          );
          // FIX-1c — a fresh generation's mobile lane gets ONE 180s attempt (no
          // late watcher here; that's a resume-only concern — see
          // armMobileLaneWatcher on hydrateAndBootPreview). Record the terminal
          // state so the frontend's Phone tab can render "failed" instead of
          // reading an eternal null the same way it would read "still starting".
          await this.container
            .setState(projectId, { mobileLane: 'failed' })
            .catch((e: unknown) => this.log.warn({ err: e, ...logPrefix }, 'dual_mobile_lane_state_write_failed'));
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
    await this.container.setState(projectId, {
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
      const deferred = await this.deferUnbootableLatch({
        projectId,
        containerId,
        previewPort,
        cause: webBootError ?? mobileBootError,
      });
      if (!deferred) {
        await this.failUnbootableWorkspace(projectId, containerId, webDir, webBootError);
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
    await this.container.recordRunningProjectContainer({
      projectId,
      containerId,
      userId,
      previewPort,
    });

    // Drop the staged .figma design context and the staged .source conversion
    // data BEFORE dehydrating — both are generation-scoped reference material
    // (re-staged fresh each run) and must not persist into the project volume or
    // leak into future runs. .source is chmod a-w, so remove it as its OWNER.
    await this.makeExec(containerId)('rm -rf /app/.figma').catch((err: unknown) => {
      this.log.warn({ err, ...logPrefix }, 'figma_cleanup_before_dehydrate_failed');
    });
    await this.makeExec(containerId, WORKSPACE_USER)(`rm -rf /app/${SOURCE_DATA_STAGE_DIR}`).catch(
      (err: unknown) => {
        this.log.warn({ err, ...logPrefix }, 'source_data_cleanup_before_dehydrate_failed');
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
    this.log.info({ ...logPrefix, ok }, 'generation_work_already_on_volume');

    this.log.info(
      { ...logPrefix, ok, zipKey, previewUrl, mobilePreviewUrl, adminDbProvisioned },
      'warm_generation_complete',
    );
    return { ok, zipKey, previewUrl, mobilePreviewUrl, adminDbProvisioned };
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
  private async restorePreviewAfterModelBuild(spec: {
    containerId: string;
    projectId: string;
    /** Undefined ⇒ no dev server to protect; the cleanup still runs. */
    previewPort?: number | undefined;
    workDir?: string | undefined;
    /** Every app dir to sweep — dual workspaces have two. */
    cleanupDirs?: string[] | undefined;
  }): Promise<void> {
    const workDir = spec.workDir ?? '/app';
    // As the workspace owner, not root: `.next-verify` is written by that user
    // and lives under a 1777 /app, so a root `rm -rf` cannot unlink its contents
    // (CapDrop:ALL leaves root without CAP_DAC_OVERRIDE) and silently no-ops.
    // The constant rather than `detectWorkspaceUser` — this runs on every refine
    // turn and its only exec is one cheap `rm`, so an extra probe round-trip to
    // re-derive an answer that is always `astra` in the Astra image is not worth
    // paying for.
    const exec = this.makeExec(spec.containerId, WORKSPACE_USER);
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
      this.log.warn(
        { projectId: spec.projectId, previewPort: spec.previewPort, workDir },
        'preview_live_dist_clobbered_by_prod_build_resetting',
      );
      await exec(buildLiveDistResetCommand(workDir)).catch(() => undefined);
      // forceRestart: the double-start guard's test is `GET / < 500`, which a
      // clobbered-but-live server passes. Without it this relaunch is a no-op.
      await this.bootPreviewBestEffort(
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
        this.log.warn({ err, projectId: spec.projectId }, 'preview_live_dist_reset_restart_failed'),
      );
      return;
    }

    if (
      await this.probePreviewPortHealthy(
        await this.reachableHost(spec.containerId),
        spec.previewPort,
      )
    )
      return;
    this.log.warn(
      { projectId: spec.projectId, previewPort: spec.previewPort, distDir: VERIFY_DIST_DIR },
      'preview_unhealthy_after_model_build_restarting',
    );
    await this.bootPreviewBestEffort(
      spec.containerId,
      spec.previewPort,
      spec.projectId,
      workDir,
      true,
    ).catch((err: unknown) =>
      this.log.warn({ err, projectId: spec.projectId }, 'preview_restart_after_build_failed'),
    );
  }

  private makeExec(containerId: string, user?: string): (cmd: string) => Promise<string> {
    return async (cmd: string): Promise<string> => {
      const dockerContainer = await resolveSandboxContainer(this.container.getDockerRef(), containerId);
      const e = await dockerContainer.exec({
        Cmd: ['sh', '-c', cmd],
        AttachStdout: true,
        AttachStderr: true,
        ...(user ? { User: user } : {}),
      });
      const stream = await e.start({ hijack: false, stdin: false });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const sink = (arr: Buffer[]): NodeJS.WritableStream =>
        ({ write: (c: Buffer) => { arr.push(c); return true; } }) as unknown as NodeJS.WritableStream;
      const modem = dockerContainer.modem as {
        demuxStream: (s: NodeJS.ReadableStream, o: NodeJS.WritableStream, e: NodeJS.WritableStream) => void;
      };
      modem.demuxStream(stream, sink(out), sink(err));
      // Resolve on 'end' OR 'error': when a container dies mid-exec (e.g. it was
      // reaped or the workflow timed out) the hijacked stream emits an EPIPE
      // 'error'. Without this handler that error is unhandled and crashes the
      // whole process. Treat
      // it as end-of-stream and return whatever output was captured.
      await new Promise<void>((resolve) => {
        stream.on('end', () => resolve());
        stream.on('error', () => resolve());
      });
      return Buffer.concat(out).toString('utf8') + Buffer.concat(err).toString('utf8');
    };
  }

  /**
   * Owner of the generated workspace — the in-container user that wrote the
   * files, which preview-boot execs must run as (see makeExec). In the Astra
   * image this is always `astra` (uid 1100); the legacy `anton`/`dax` engine
   * users no longer exist, so running a preview exec as them fails with
   * "unable to find user anton: no matching entries in passwd file".
   *
   * NOTE: /app itself is root-owned + sticky world-writable (mode 1777), so we
   * stat a file the engine wrote (package.json, else index.html) rather than the
   * /app dir; falling back to the astra default when the workspace is empty.
   */
  private async detectWorkspaceUser(containerId: string): Promise<string> {
    try {
      const root = this.makeExec(containerId);
      const owner = (
        await root(
          "stat -c '%U' /app/package.json 2>/dev/null; stat -c '%u' /app/package.json 2>/dev/null; " +
            "stat -c '%U' /app 2>/dev/null; stat -c '%u' /app 2>/dev/null",
        )
      )
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const o of owner) {
        if (o === WORKSPACE_USER) return WORKSPACE_USER;
        // Legacy images, by name and by uid. The workspace user has been `anton`,
        // then `dax`, then `astra`, now `vessel` — all uid 1100 since `astra`.
        // A container built from an older image still reports its own name here,
        // and `docker exec --user` needs a name that exists in ITS passwd file,
        // so these cannot be collapsed into the current one.
        if (o === 'astra' || o === 'anton' || o === 'dax') return o;
        if (o === '1100') return WORKSPACE_USER;
        if (o === '1000') return 'dax';
      }
    } catch {
      /* fall through to default */
    }
    return 'astra';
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
  private async collectMotionGateFindings(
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
      const raw = await this.makeExec(containerId)(cmd);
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
      this.log.info(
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
      this.log.warn({ err, ...ctx }, 'motion_gates_scan_failed_continuing');
      return '';
    }
  }

  // ─── AI scroll-video hero (host-side media production) ────────────────────

  /**
   * Everything the SYNCHRONOUS half of the scroll-video feature does: decide
   * whether this build wants a cinematic hero, secure a source image (asking the
   * user which photo when we can), stage that image as `poster.webp` so the
   * component has something to paint immediately, and hand back the prompt block
   * plus a FIRE-AND-FORGET promise for the expensive half.
   *
   * NEVER THROWS and never blocks the build on a media failure: every exit
   * returns `{ promptBlock: '', job: null }`, which leaves the generation
   * byte-identical to one where the feature does not exist. The one deliberately
   * blocking step is `askImageChoice` (≤5 min, fail-open) — it is a user question,
   * exactly like the pre-build ambiguity gate, and the container sits idle for its
   * duration by design.
   *
   * Called ONCE per generation, by the web engine's owner — see the call site.
   */
  private async prepareScrollVideoHero(spec: {
    projectId: string;
    generationId: string;
    containerId: string;
    prompt: string;
    /** `/app` (single) or `/app/website` (dual) — the Next.js app root. */
    webOutputDir: string;
    attachments?: AttachmentRecord[] | undefined;
    questionEmitter?: QuestionEmitter | undefined;
    abortSignal?: AbortSignal | undefined;
    /**
     * The film was authorised by an act OUTSIDE the brief (the composer switch
     * or an answer). Passed to the classifier so it describes the shot instead
     * of re-deciding whether there should be one — see `filmAlreadyRequested`.
     */
    filmRequestedOutsideBrief?: boolean | undefined;
    /**
     * Tally of what fal was paid for, MUTATED here at the real spend points.
     * Read by the caller when it assembles the run's reported cost.
     */
    mediaSpend?: MediaSpendCounts | undefined;
    /** Billing hook — see runGenerationInWarmContainer's spec. */
    onMediaClipGenerated?: (() => void) | undefined;
    onChunk?: ((text: string) => void) | undefined;
  }): Promise<{ promptBlock: string; job: Promise<void> | null }> {
    const NONE: { promptBlock: string; job: Promise<void> | null } = { promptBlock: '', job: null };
    const ctx = { projectId: spec.projectId, generationId: spec.generationId };

    // The cap is enforced HERE, before anything is spent. One call site, one
    // retained promise ⇒ structurally impossible to fire fal twice for one run.
    if (scrollVideoClipBudget(this.config.media.maxPerGeneration) < 1) {
      this.log.info(
        { ...ctx, maxPerGeneration: this.config.media.maxPerGeneration },
        'scroll_video_disabled_by_cap',
      );
      return NONE;
    }

    // FFMPEG PREFLIGHT, before the classifier and long before fal.
    //
    // resolveScrollVideo checks this too (it is the module that needs the
    // binary), but by the time it runs we have already paid for a clip. Checking
    // here as well costs one stat() and turns the most confusing failure this
    // feature has into a sentence: the user sees a poster that never scrubs and
    // has no way to know the cause is a missing binary on the host rather than a
    // broken component.
    //
    // `.npmrc` sets ignore-scripts=true, so ffmpeg-static's postinstall never
    // downloads its payload — `require('ffmpeg-static')` returns a path that does
    // not exist. A resolved path is therefore not proof; the file has to be there.
    const ffmpegBin = resolveFfmpegPath(this.config.media.ffmpegPath || undefined);
    if (ffmpegBin === null || !existsSync(ffmpegBin)) {
      this.log.warn(
        { ...ctx, ffmpeg_path: ffmpegBin ?? '(none resolved)' },
        'scroll_video_no_ffmpeg_binary',
      );
      spec.onChunk?.(
        '\n' +
          '════════════════════════════════════════════════════════════\n' +
          '  NO SCROLL FILM — ffmpeg is not available on this server\n' +
          '  A clip cannot be decoded into scroll frames without it, so\n' +
          '  no film was generated and you have NOT been charged for one.\n' +
          '  Fix: install ffmpeg and set FFMPEG_PATH to its absolute path.\n' +
          '  (ffmpeg-static ships no binary here — .npmrc sets ignore-scripts.)\n' +
          '════════════════════════════════════════════════════════════\n',
      );
      return NONE;
    }

    // Owns the temp dir until the background job takes it over (see below).
    let workDir: string | null = null;
    try {
      const intent = await planMediaIntent(spec.prompt, {
        apiKey: this.config.openrouter.apiKey,
        model: this.config.openrouter.classifierModel,
        timeoutMs: this.config.openrouter.timeoutMs,
        appUrl: this.config.github.frontendUrl,
        log: this.log,
        filmAlreadyRequested: spec.filmRequestedOutsideBrief === true,
        ...(((): { onUsage?: (u: RecordedUsage) => void } => {
          const sink = this.sideCallSink(
            // No userId on this spec. The ledger's user_id is a convenience for
            // per-user roll-ups; generation_id + project_id are what the cost
            // panel actually joins on, so an empty string here loses nothing that
            // is read, and inventing a wrong id would be worse than omitting one.
            { generationId: spec.generationId, projectId: spec.projectId, userId: '' },
            'media_plan',
          );
          return sink ? { onUsage: sink } : {};
        })()),
      });
      if (!intent.wantsScrollVideo) {
        // Reaching here means the classifier could not describe a shot for a
        // film the user already asked for (eligibility gates on an explicit
        // request now — see scrollVideoEligible). Usually an unusable response:
        // no subject to film, or an empty motion brief. Ship the site without a
        // film rather than firing fal on empty strings. ZERO user-visible
        // noise: no chunk, no question, no staged files, no prompt block.
        this.log.info({ ...ctx }, 'scroll_video_not_wanted');
        return NONE;
      }

      // Re-checked after the (network-bound) intent call and again before the
      // fal call: the user may have pressed Stop while it was in flight, and
      // every step past here either asks them something or costs money.
      if (spec.abortSignal?.aborted) {
        this.log.info({ ...ctx }, 'scroll_video_abandoned_cancelled_pre_source');
        return NONE;
      }

      const dir = await mkdtemp(nodePath.join(tmpdir(), `astra-scrollvideo-${spec.generationId}-`));
      workDir = dir;

      const sourced = await this.sourceScrollVideoImage(intent, dir, spec);
      if (!sourced) {
        // No attachment, no candidates, or the download failed. Silent
        // feature-off — the build proceeds exactly as it would have.
        this.log.info({ ...ctx, query: intent.imageQuery }, 'scroll_video_no_source_image');
        return NONE;
      }

      // POSTER FIRST, synchronously. This is what guarantees the component has
      // something real to paint even if fal is slow, fails, or the whole clip
      // never arrives — the difference between a poster-only hero and the
      // code-drawn placeholder gradient.
      const targetDir = scrollVideoTargetDir(spec.webOutputDir);
      await this.stageMediaFiles(spec.containerId, [
        {
          containerPath: `${targetDir}/${SCROLL_VIDEO_POSTER_FILE}`,
          content: sourced.posterBytes,
        },
      ]);
      this.log.info(
        {
          ...ctx,
          source: sourced.source,
          targetDir,
          bytes: sourced.posterBytes.length,
          // KNOWN GAP, recorded rather than swallowed: the Unsplash download
          // trigger is fired (the API requirement), but the hero prompt block is
          // owned by services/media/renderScrollVideoPrompt and carries no
          // attribution line, so a stock-photo hero currently ships uncredited.
          // Logged here so any given build's credit is recoverable. See report.
          ...(sourced.attribution ? { unsplash_attribution: sourced.attribution } : {}),
        },
        'scroll_video_poster_staged',
      );
      // Last gate before the paid call — askImageChoice can have blocked for up
      // to five minutes, and a Stop pressed during it must not still buy a clip.
      if (spec.abortSignal?.aborted) {
        this.log.info({ ...ctx }, 'scroll_video_abandoned_cancelled_pre_fal');
        return NONE;
      }
      spec.onChunk?.('[media] generating scroll video…\n');

      // A2 — the camera move is a DETERMINISTIC choice from a closed vocabulary
      // (camera-moves.ts), not freeform text re-invented by the classifier on
      // every run. The LLM still owns the subject and the photographic brief;
      // it no longer owns the camera.
      const camera = pickCameraMove(spec.prompt, intent.subject);
      // …and the move is now only the STYLE of the journey, not the whole of it.
      // A single move stretched across a whole page of scrolling is one verb —
      // measured as "just a car moving ahead". The journey opens somewhere wide,
      // crosses the space, and lands on a composed frame, all inside the same
      // unbroken take: the planner proposes the sequence (so two briefs give two
      // different films) and the host validates it against the closed vocabulary
      // and falls back to the deterministic per-move default. See
      // services/media/camera-choreography.ts.
      const { beats, fromPlanner } = resolveChoreography(camera.move, intent.shot);
      const journey = renderChoreography({
        beats,
        subject: intent.subject,
        environment: intent.environment,
        durationSeconds: this.config.media.durationSeconds,
        move: camera.move,
      });
      // …EXCEPT when the author described the shot themselves. A composed journey
      // is a good generic film and a poor transcription: "starts outside the car
      // and moves into the cabin" selects `fly-through`, whose beats are written
      // for architecture, and the model rendered a sweep PAST the car. The
      // planner's own motionPrompt is the brief's shot in the model's language,
      // so prefer it and only guarantee the no-cuts property.
      const explicitMotion = camera.explicit ? withNoCuts(intent.motionPrompt) : '';
      // `journey` is empty only when the beats resolved to nothing, which
      // resolveChoreography cannot currently produce — the per-move default is
      // never empty. Falling back to the single-move fragment rather than
      // shipping an empty motion prompt keeps that a style regression instead of
      // a fal call on an empty string.
      const composed = journey !== '' ? journey : camera.motionPrompt;
      const motionPrompt = explicitMotion !== '' ? explicitMotion : composed;
      this.log.info(
        {
          ...ctx,
          move: camera.move,
          rationale: camera.rationale,
          beats,
          beatSource: fromPlanner ? 'planner' : 'default',
          environment: intent.environment,
          motionSource: explicitMotion !== '' ? 'brief' : 'choreography',
        },
        'scroll_video_camera_move',
      );

      // Hand the temp dir to the background job and stop owning it here, so the
      // `finally` below cannot delete a directory the job is still writing into.
      const job = this.runScrollVideoJob({
        ...ctx,
        containerId: spec.containerId,
        webOutputDir: spec.webOutputDir,
        workDir: dir,
        imageUrl: sourced.imageUrl,
        motionPrompt,
        ...(spec.abortSignal ? { abortSignal: spec.abortSignal } : {}),
        ...(spec.mediaSpend ? { mediaSpend: spec.mediaSpend } : {}),
        ...(spec.onMediaClipGenerated
          ? { onMediaClipGenerated: spec.onMediaClipGenerated }
          : {}),
        ...(spec.onChunk ? { onChunk: spec.onChunk } : {}),
      }).catch((err: unknown) => {
        // Belt AND braces: runScrollVideoJob already has a total error boundary,
        // so reaching here would be a bug — but an unhandled rejection on a
        // fire-and-forget promise takes the whole worker down, and no media
        // feature is worth that.
        this.log.error({ err, ...ctx }, 'scroll_video_job_unhandled');
      });
      workDir = null;

      return {
        // hasVideo:false — the frames are still being produced. The block's
        // poster-only wording tells the model exactly that, and the component
        // already handles the arriving-late case.
        promptBlock: renderScrollVideoPrompt(SCROLL_VIDEO_PUBLIC_PATH, {
          frameCount: this.config.media.frameCount,
          hasVideo: false,
        }),
        job,
      };
    } catch (err) {
      this.log.warn({ err, ...ctx }, 'scroll_video_prepare_failed_continuing');
      return NONE;
    } finally {
      if (workDir) {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * Pick the still image the clip is generated FROM, and return its bytes for
   * the immediate poster.
   *
   * THREE sources, in the priority order encoded by `planHeroImageSource`
   * (services/media/hero-image-source.ts — pure, and tested there):
   *   1. The user's OWN attached image — they already told us what to show, so
   *      asking them to choose a stock photo instead would be absurd. Inlined as
   *      a `data:` URI (fal accepts one for `image_url`) and capped, because a
   *      very large attachment makes the fal request itself the failure mode.
   *   2. A GENERATED KEYFRAME (A1) from the planner's photographic brief, when
   *      image generation is enabled. NO image-choice question on this path:
   *      generation returns ONE image made to the brief, so there is nothing to
   *      choose between and fabricating four candidates would be a lie.
   *   3. Unsplash candidates for the planner's query, with a BLOCKING pick when
   *      there is a real choice to make and an emitter to ask through.
   *
   * Every failure in (1) or (2) falls through to (3) WITH its question intact —
   * a degraded hero must be the full stock experience, not a silently worse one.
   *
   * Returns null when nothing usable was found. Never throws.
   */
  private async sourceScrollVideoImage(
    intent: { subject: string; imageQuery: string; imagePrompt: string },
    workDir: string,
    spec: {
      projectId: string;
      generationId: string;
      attachments?: AttachmentRecord[] | undefined;
      questionEmitter?: QuestionEmitter | undefined;
      abortSignal?: AbortSignal | undefined;
      /** Tally of fal purchases — incremented when an image is generated. */
      mediaSpend?: MediaSpendCounts | undefined;
      onChunk?: ((text: string) => void) | undefined;
    },
  ): Promise<{
    imageUrl: string;
    posterBytes: Buffer;
    source: 'attachment' | 'generated' | 'unsplash';
    /** Unsplash credit line for the chosen photo; absent for the other sources. */
    attribution?: string;
  } | null> {
    const ctx = { projectId: spec.projectId, generationId: spec.generationId };

    // ── 1. The user's own image ──────────────────────────────────────────────
    // Explicitly image-typed: today every allowed attachment content type is an
    // image, but fal's `image_url` would simply fail on anything else, and this
    // is the one place that assumption would be expensive to have wrong.
    const attachment = spec.attachments?.find((a) => a.contentType.startsWith('image/'));
    if (attachment) {
      if (attachment.bytes > SCROLL_VIDEO_MAX_ATTACHMENT_BYTES) {
        this.log.info(
          { ...ctx, bytes: attachment.bytes, cap: SCROLL_VIDEO_MAX_ATTACHMENT_BYTES },
          'scroll_video_attachment_too_large_falling_back_to_search',
        );
      } else {
        try {
          const buffer = await this.storage.downloadAssetBuffer(attachment.storageKey);
          if (buffer.length > 0 && buffer.length <= SCROLL_VIDEO_MAX_ATTACHMENT_BYTES) {
            spec.onChunk?.('[media] using your attached image for the scroll-video hero\n');
            return {
              imageUrl: `data:${attachment.contentType};base64,${buffer.toString('base64')}`,
              // Staged as `poster.webp` even though these are PNG/JPEG bytes:
              // the component hard-codes that filename, and `<img>` decoding is
              // content-sniffed, not MIME-driven. It is also transient — the real
              // WebP poster overwrites it the moment the clip lands.
              posterBytes: buffer,
              source: 'attachment',
            };
          }
        } catch (err) {
          this.log.warn({ err, ...ctx }, 'scroll_video_attachment_read_failed_falling_back');
        }
      }
    }

    // Reaching here means (1) produced nothing — no attachment, one over the
    // size cap, or an unreadable download — so the remaining order is decided by
    // the pure helper rather than by the shape of this function.
    let plan = planHeroImageSource({
      hasUsableAttachment: false,
      imageGenEnabled: this.config.media.imageEnabled,
      imagePrompt: intent.imagePrompt,
    });

    // ── 2. Generated hero keyframe (A1) ──────────────────────────────────────
    if (plan.source === 'generated') {
      // A SECOND paid fal call. The abort gates on either side of this function
      // bracket the clip, not this — so re-check here, or a Stop pressed during
      // the (network-bound) intent call still buys an image.
      if (spec.abortSignal?.aborted) {
        this.log.info({ ...ctx }, 'scroll_video_abandoned_cancelled_pre_image_gen');
        return null;
      }
      const generated = await generateHeroImage(
        // Both sizing dialects are sent: `image_size` suits the flux-pro enum
        // models, `aspect_ratio` the ultra/Seedream/Imagen family (which is
        // where the high-resolution stills come from). fal ignores whichever
        // field a given model does not declare, so this stays swap-safe.
        { prompt: intent.imagePrompt, aspectRatio: '16:9' },
        {
          apiKey: this.config.media.falApiKey,
          model: this.config.media.imageModel,
          timeoutMs: this.config.media.timeoutMs,
          pollIntervalMs: this.config.media.pollIntervalMs,
          imageSize: this.config.media.imageSize,
          log: this.log,
        },
      );
      // Counted on PRODUCTION, not on use: fal has already charged for the
      // image by the time it hands back a URL, so a download that later fails
      // must still show up in what this generation cost.
      if (generated && spec.mediaSpend) spec.mediaSpend.generatedImages += 1;
      const heroFile = generated ? nodePath.join(workDir, 'generated-hero') : '';
      if (
        generated &&
        (await downloadToFile(generated.imageUrl, heroFile, {
          timeoutMs: HERO_IMAGE_DOWNLOAD_TIMEOUT_MS,
          log: this.log,
        }))
      ) {
        spec.onChunk?.('[media] generated hero keyframe\n');
        return {
          imageUrl: generated.imageUrl,
          posterBytes: await readFile(heroFile),
          source: 'generated',
        };
      }
      // DEGRADED, never dead: re-plan with generation off, which restores the
      // full stock path INCLUDING its image-choice question.
      this.log.warn(
        // `generated` separates the two failure modes: fal never produced an
        // image (false) vs it did and the CDN download failed (true).
        { ...ctx, model: this.config.media.imageModel, generated: generated !== null },
        'scroll_video_hero_image_gen_failed_falling_back_to_search',
      );
      plan = planHeroImageSource({
        hasUsableAttachment: false,
        imageGenEnabled: false,
        imagePrompt: '',
      });
    }

    // ── 3. Unsplash candidates (+ the user's pick) ───────────────────────────
    const unsplashCfg = {
      accessKey: this.config.unsplash.accessKey,
      timeoutMs: this.config.unsplash.timeoutMs,
      log: this.log,
    };
    const candidates = await searchImageCandidates(intent.imageQuery, 4, unsplashCfg);
    if (candidates.length === 0) return null;

    let chosen: UnsplashPhoto = candidates[0]!;
    if (plan.askImageChoice && candidates.length >= 2 && spec.questionEmitter) {
      // BLOCKS for up to 5 minutes by contract, and fails open: a timeout,
      // a cancel, or an unpersistable set all resolve to the recommended
      // (top-relevance) candidate rather than dropping the feature.
      const picked = await askImageChoice({
        projectId: spec.projectId,
        generationId: spec.generationId,
        candidates,
        subject: intent.subject,
        redis: this.redis,
        log: this.log,
        emitter: spec.questionEmitter,
        isCancelled: () => spec.abortSignal?.aborted === true,
      });
      if (picked) chosen = picked.chosen;
    }

    // Unsplash ToS: trigger the download endpoint for the ONE photo actually
    // used, never for the rejected candidates. Fire-and-forget — it must not
    // gate the build, and it already swallows its own errors.
    void triggerChosenDownload(chosen, unsplashCfg).catch(() => undefined);

    const posterFile = nodePath.join(workDir, 'source-image');
    const ok = await downloadToFile(chosen.url, posterFile, {
      timeoutMs: this.config.unsplash.timeoutMs,
      log: this.log,
    });
    if (!ok) {
      this.log.warn({ ...ctx, photoId: chosen.id }, 'scroll_video_source_download_failed');
      return null;
    }
    const posterBytes = await readFile(posterFile);
    return {
      // The SHARPEST variant, not the display one. fal's clip can only be as
      // detailed as the still it animates, and the result is now scrubbed across
      // a full-page background where a 1080px source is visibly soft. `fullUrl`
      // is urls.full/raw capped at 1920 (unsplash.client.MAX_FULL_WIDTH) and
      // degrades to `url`, so the `??` is belt-and-braces for a photo built by
      // an older code path or a hand-made test double.
      imageUrl: chosen.fullUrl ?? chosen.url,
      // …the poster staged for the page stays the 1080px display URL that was
      // just downloaded above: it is a transient placeholder the real WebP
      // poster overwrites, and shipping a 1920px still for it would cost the
      // visitor bytes for nothing.
      posterBytes,
      source: 'unsplash',
      ...(chosen.attribution ? { attribution: chosen.attribution } : {}),
    };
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
    const ctx = { projectId: spec.projectId, generationId: spec.generationId };
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<'deadline'>((resolve) => {
        timer = setTimeout(() => resolve('deadline'), SCROLL_VIDEO_JOB_DEADLINE_MS);
        // Never hold the process open for a media job.
        timer.unref?.();
      });
      const outcome = await Promise.race([this.produceAndStageScrollVideo(spec, ctx), deadline]);
      this.log.info(
        { ...ctx, outcome, latency_ms: Date.now() - startedAt },
        'scroll_video_job_finished',
      );
      if (outcome === 'failed' || outcome === 'deadline') {
        spec.onChunk?.(posterOnlyBanner(outcome, Date.now() - startedAt));
      }
    } catch (err) {
      this.log.warn({ err, ...ctx }, 'scroll_video_job_failed');
      spec.onChunk?.(posterOnlyBanner('threw', Date.now() - startedAt, (err as Error).message));
    } finally {
      if (timer) clearTimeout(timer);
      // Unconditional: staged, skipped, failed or abandoned past the deadline,
      // the clip + frames are tens of MB of host temp files.
      await rm(spec.workDir, { recursive: true, force: true }).catch(() => undefined);
    }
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
    this.log.info(
      { ...ctx, kind: 'scroll_video', count: 1, provider: 'fal', model: this.config.media.falModel },
      'scroll_video_fal_call_started',
    );
    const asset = await resolveScrollVideo(
      {
        imageUrl: spec.imageUrl,
        motionPrompt: spec.motionPrompt,
        workDir: spec.workDir,
      },
      {
        enabled: this.config.media.enabled,
        apiKey: this.config.media.falApiKey,
        model: this.config.media.falModel,
        timeoutMs: this.config.media.timeoutMs,
        pollIntervalMs: this.config.media.pollIntervalMs,
        durationSeconds: this.config.media.durationSeconds,
        frameCount: this.config.media.frameCount,
        frameWidth: this.config.media.frameWidth,
        mobileFrameWidth: this.config.media.mobileFrameWidth,
        ffmpegPath: this.config.media.ffmpegPath || undefined,
        log: this.log,
      },
    );
    if (!asset) return 'failed';

    // THE METERING POINT, and the only one: past this line fal has been paid,
    // and every earlier return (not wanted, no source image, cancelled, fal
    // failed) must leave the user's wallet untouched. Billing itself belongs to
    // the route — this service knows the clip exists, not what it costs.
    const metered = meterScrollVideoClip(spec.onMediaClipGenerated);
    // Same line, the other ledger: the wallet is charged in credits above, and
    // this is the USD tally that makes the reported generation cost the whole
    // bill instead of just its OpenRouter half.
    if (spec.mediaSpend) spec.mediaSpend.videoClips += 1;
    const clipLog = {
      ...ctx,
      kind: 'scroll_video',
      count: 1,
      frames: asset.frameCount,
      provider: 'fal',
      model: this.config.media.falModel,
      credit_cost: this.config.media.creditCost,
    };
    if (metered) {
      this.log.info({ ...clipLog, metered: true }, '[media] clip generated (metered)');
    } else {
      // No hook wired (or it threw): the clip was produced and nothing was
      // billed. Keep this a WARN — it is real spend leaving no ledger row.
      this.log.warn(
        { ...clipLog, unmetered: true },
        '[media] clip generated (unmetered — no billing hook)',
      );
    }

    if (spec.abortSignal?.aborted) {
      this.log.info({ ...ctx }, 'scroll_video_staging_abandoned_cancelled');
      return 'skipped';
    }
    if (!(await this.mediaContainerIsLive(spec.projectId, spec.containerId))) {
      this.log.info({ ...ctx, containerId: spec.containerId }, 'scroll_video_staging_abandoned_container_gone');
      return 'skipped';
    }

    // EXPLICIT per-file patterns, never a blanket directory copy: the workDir
    // also holds `video.mp4`, the tens-of-MB intermediate the frames were decoded
    // from, which nothing in the generated site ever loads.
    const plan = planScrollVideoStaging(asset, spec.webOutputDir);
    const manifest = plan[plan.length - 1];
    if (!manifest) return 'failed';
    const body = plan.slice(0, -1);

    const payload: Array<{ containerPath: string; content: Buffer }> = [];
    let framesStaged = 0;
    for (const file of body) {
      try {
        payload.push({ containerPath: file.containerPath, content: await readFile(file.hostPath) });
        if (file.containerPath.includes('/frame-')) framesStaged += 1;
      } catch {
        // A missing frame is survivable — the component paints whatever decoded
        // and treats a 404 as a partial drop. A missing poster is too (the
        // pre-staged source image is already sitting at that path).
      }
    }
    if (framesStaged === 0) {
      // No frames means no scrubbing, and publishing a manifest for a sequence
      // that isn't there would put the component into a 404 loop.
      this.log.warn({ ...ctx, planned: body.length }, 'scroll_video_no_frames_readable');
      return 'failed';
    }
    await this.stageMediaFiles(spec.containerId, payload);

    // Re-check immediately before the READY-SIGNAL: the frame copy above can take
    // seconds, and publishing a manifest into a container that just died (or was
    // reclaimed by another project) is the one write that actively misleads.
    if (spec.abortSignal?.aborted) return 'skipped';
    if (!(await this.mediaContainerIsLive(spec.projectId, spec.containerId))) return 'skipped';

    // manifest.json LAST — its presence is what tells the component the sequence
    // is complete and it may start requesting frames.
    await this.stageMediaFiles(spec.containerId, [
      { containerPath: manifest.containerPath, content: await readFile(manifest.hostPath) },
    ]);
    spec.onChunk?.(`[media] scroll video ready — ${framesStaged} frames staged\n`);
    return 'staged';
  }

  /**
   * Is `containerId` still THIS project's live sandbox?
   *
   * Two independent checks, because either alone is insufficient: the docker
   * inspect catches a stopped/removed container, and the project_containers row
   * catches a warm container that was released and re-claimed by a DIFFERENT
   * project (staging media into that one would drop stray files into a stranger's
   * workspace). A missing row is treated as "no contradicting evidence" — the row
   * is written at claim time, but a DB hiccup must not disable staging on its own.
   */
  private async mediaContainerIsLive(projectId: string, containerId: string): Promise<boolean> {
    try {
      const row = await this.container.getProjectContainerRow(projectId);
      if (row && row.container_id !== containerId) return false;
      const sandbox = await resolveSandboxContainer(this.container.getDockerRef(), containerId);
      const info = await sandbox.inspect();
      return info.State.Running === true;
    } catch (err) {
      this.log.warn({ err, projectId, containerId }, 'media_container_liveness_probe_failed');
      return false;
    }
  }

  /**
   * Push media bytes into the container at container-absolute paths.
   *
   * Same mechanism the attachment staging uses (AttachmentService.
   * stageAttachmentsIntoAssets): a tar of buffers pushed through dockerode
   * `putArchive` at `/app`, with an EXPLICIT directory entry for every path
   * segment — `public/media/hero` does not exist yet on a fresh workspace and
   * this module never relies on the extractor auto-vivifying parents.
   *
   * Inherits that path's ownership trade-off too: the tar builder bakes uid/gid 0,
   * so files land root-owned and mode 644. That is correct here — Next.js only
   * needs to READ them out of `public/`, and the model never edits them.
   */
  private async stageMediaFiles(
    containerId: string,
    files: Array<{ containerPath: string; content: Buffer }>,
  ): Promise<void> {
    if (files.length === 0) return;
    const entries: TarEntry[] = [];
    const seenDirs = new Set<string>();
    for (const file of files) {
      // putArchive extracts relative to /app, so every entry path is /app-relative.
      const rel = file.containerPath.replace(/^\/app\/?/, '').replace(/^\/+/, '');
      if (!rel || rel === file.containerPath) continue;
      const lastSlash = rel.lastIndexOf('/');
      if (lastSlash > 0) {
        let cur = '';
        for (const segment of rel.slice(0, lastSlash).split('/')) {
          cur = cur ? `${cur}/${segment}` : segment;
          if (!seenDirs.has(cur)) {
            seenDirs.add(cur);
            entries.push({ path: cur });
          }
        }
      }
      entries.push({ path: rel, content: file.content });
    }
    if (entries.length === 0) return;
    const archive = buildTarArchive(entries);
    const sandbox = await resolveSandboxContainer(this.container.getDockerRef(), containerId);
    await sandbox.putArchive(archive, { path: '/app' });
  }

  /**
   * Write the interpreted brief to `.vessel/brief.md` in the workspace.
   *
   * Under the workspace root on purpose, so the dehydrate/hydrate cycle carries
   * it for free — the same reason the opencode session DB lives there. Written
   * through a heredoc rather than an echo so quotes and newlines in the prose
   * survive intact. Best-effort: losing it costs a later refinement some context,
   * never the build.
   */
  private async persistProjectBrief(containerId: string, outputDir: string, brief: string): Promise<void> {
    // A single-quoted heredoc delimiter means the shell performs NO expansion on
    // the body, so `$`, backticks and quotes in the prose are written verbatim.
    const marker = 'VESSEL_AGENT_BRIEF_EOF';
    const body = brief.replace(new RegExp(`^${marker}$`, 'gm'), `${marker}_`);
    await this.makeExec(containerId, WORKSPACE_USER)(
      `mkdir -p ${JSON.stringify(`${outputDir}/.agent`)} && ` +
        `cat > ${JSON.stringify(`${outputDir}/.vessel/brief.md`)} <<'${marker}'\n${body}\n${marker}\n`,
    ).catch((err: unknown) => {
      this.log.warn({ err, outputDir }, 'project_brief_persist_failed');
    });
  }

  private async stageStarterTemplate(
    containerId: string,
    engine: Lane,
    outputDir: string,
    ctx: { projectId: string; generationId: string; onChunk?: (t: string) => void },
    needsDatabase = false,
    motionLevel: MotionLevel = 'standard',
    /**
     * This build gets a hosted admin panel, so the workspace MUST end up with the
     * read side of the content contract (`lib/content.ts` + a `content/site.json`
     * to bake defaults from) whatever template the motion/database rules picked.
     * See CONTENT_LAYER_TEMPLATE below for why this is a separate concern.
     */
    adminPanel = false,
  ): Promise<{
    /** The motion level actually ON DISK after this call. */
    effective: MotionLevel;
    /**
     * This call CREATED the workspace from a template — i.e. the run is
     * genuinely greenfield for this engine. False for an iterative/resume run
     * (the dir already had a package.json), for an extend root, and for any
     * staging failure. The scroll-video orchestration gates on it: a resume must
     * not silently spend a fal clip on a page that already exists.
     */
    stagedSource: boolean;
    /**
     * Which template directory under `/opt/resources/templates` this workspace
     * came from. Returned because the page-wiring check compares the delivered
     * `app/page.tsx` against the template's own — and it can only do that if it
     * knows which one was staged. Derived here from motion level + database need,
     * so recomputing it at the call site would be a second copy of that rule.
     */
    template: string;
  }> {
    // ADMIN-PANEL DB PRECEDENCE (see the doc comment above): a hosted admin panel
    // needs `web-crud-db`'s real Drizzle/Neon layer, so it wins over motion here —
    // matching `webScaffoldFor`'s already-correct precedence for the prompt text.
    // Every other combination is UNCHANGED: a plain `needsDatabase` (prompt
    // keyword / dataIntent, no admin panel) still loses to motion, exactly as
    // before — that ordering is deliberate (see webScaffoldFor's doc comment on
    // companionBackend/dual builds) and is not part of this fix.
    // `web-crud-db` has gsap but not three.js, so a '3d' request is downgraded to
    // 'animated' when the admin panel forces this template — logged below so the
    // tradeoff is observable rather than a silent behavior change.
    const motionDowngradedForDatabase = adminPanel && motionLevel === '3d';
    const stagingMotionLevel: MotionLevel = motionDowngradedForDatabase ? 'animated' : motionLevel;
    const template =
      engine === 'mobile'
        ? 'mobile-expo'
        : adminPanel
          ? 'web-crud-db'
          : stagingMotionLevel === 'animated' || stagingMotionLevel === '3d'
            ? 'web-experience'
            : needsDatabase
              ? 'web-crud-db'
              : 'web-blank';
    const src = `/opt/resources/templates/${template}`;
    // Two independent steps:
    //  1. Copy the template SOURCE only when the dir is greenfield (no
    //     package.json) — resume/iterative/partial runs keep their edited code.
    //  2. Ensure the node_modules SYMLINK exists in EITHER case — dehydrate
    //     excludes node_modules from the volume, so a resumed workspace restores
    //     without it and the model's `npm run build` would otherwise fail.
    // We also write a durable `.vessel-motion` marker next to the code. The
    // composer's selector is a request-time input, but the motion level has to
    // survive into later turns (refine) and later runs (resume) — and it CANNOT
    // be re-derived from package.json, because 'animated' and '3d' stage the very
    // same template. On the KEPT_EXISTING_SOURCE path we read the marker back
    // instead of trusting the request, so the prompt can never describe a
    // workspace that was not actually staged.
    const marker = `${outputDir}/.vessel-motion`;
    const cmd =
      `if [ ! -f "${src}/package.json" ]; then echo STAGE_NO_TEMPLATE; exit 0; fi; ` +
      `if [ ! -f "${outputDir}/package.json" ]; then ` +
      `mkdir -p "${outputDir}" && cd "${src}" && ` +
      `for e in $(ls -A | grep -v '^node_modules$' | grep -v '^\\.next$'); do cp -a "$e" "${outputDir}/"; done && ` +
      `printf '%s' '${stagingMotionLevel}' > "${marker}" && ` +
      `echo STAGED_SOURCE; ` +
      `else echo KEPT_EXISTING_SOURCE; fi; ` +
      `if [ ! -e "${outputDir}/node_modules" ]; then ln -sfn "${src}/node_modules" "${outputDir}/node_modules" && echo LINKED_NODE_MODULES; fi; ` +
      (adminPanel ? buildContentLayerStageCmd(outputDir) : '') +
      `printf 'MOTION_MARKER=%s\\n' "$(cat "${marker}" 2>/dev/null || echo standard)"; ` +
      `echo STAGE_DONE`;
    try {
      const res = await this.makeExec(containerId, WORKSPACE_USER)(cmd);
      const stagedSource = res.includes('STAGED_SOURCE');
      const linkedModules = res.includes('LINKED_NODE_MODULES');
      // The level actually ON DISK. On a greenfield stage this echoes what we
      // just wrote; on an iterative/resume run it reflects what is really there,
      // so a `style` flag on an already-built standard app cannot make us claim a
      // motion library that was never staged.
      const onDisk = /MOTION_MARKER=(standard|animated|3d)/.exec(res)?.[1] as MotionLevel | undefined;
      const effective: MotionLevel = engine === 'mobile' ? 'standard' : (onDisk ?? 'standard');
      // Logged because "did this workspace get a read side at all" is the first
      // question to ask when a published edit does not appear on the site.
      const stagedContentHelper = res.includes('STAGED_CONTENT_HELPER');
      const stagedContentSeed = res.includes('STAGED_CONTENT_SEED');
      this.log.info(
        {
          ...ctx,
          engine,
          template,
          outputDir,
          stagedSource,
          linkedModules,
          motionLevel,
          effective,
          adminPanel,
          motionDowngradedForDatabase,
          stagedContentHelper,
          stagedContentSeed,
        },
        stagedSource ? 'starter_template_staged' : 'starter_template_skipped',
      );
      if (stagedSource) {
        ctx.onChunk?.(`[scaffold] staged ${template} starter into ${outputDir} — customizing it now\n`);
        if (motionDowngradedForDatabase) {
          ctx.onChunk?.(
            '[scaffold] admin panel requires a database — downgraded the requested 3D motion to ' +
              'animated (web-crud-db has no three.js) so the DB scaffold could still be staged\n',
          );
        }
      }
      return { effective, stagedSource, template };
    } catch (err) {
      this.log.warn({ ...ctx, err, engine, template, outputDir }, 'starter_template_stage_failed');
      // Fail SAFE: claim no motion library rather than describe one that may not
      // be on disk. A missing directive costs polish; a false one costs the run.
      // stagedSource:false for the same reason — never spend money on a media
      // asset for a workspace we are not sure we created.
      return { effective: 'standard', stagedSource: false, template };
    }
  }

  /**
   * FIX-H2 — stage the SOURCE app's own data files into `/app/.source/<path>` as
   * read-only reference material for a conversion.
   *
   * Why this exists: a conversion is a greenfield rebuild driven by the prompt
   * ALONE, and the prompt's source-data digest is bounded (≈60 rows × a few
   * fields), so it can carry which items exist but never their bodies. Run-003
   * reproduced all 10 source meal titles character-for-character and then
   * invented every body — wrong durations, no matching ingredients or steps — and
   * shipped `imageUrl: ''` on all 10. Full bodies don't fit a prompt; files do.
   *
   * Why `.source` specifically: it mirrors `.figma`, the existing staged-context
   * dir, and inherits its whole disposal story — excluded from the artifact zip
   * and from the volume dehydrate, and removed before dehydrate — so it never
   * reaches the user's download, their repo, or a resumed workspace. A leading
   * dot also keeps it out of the build: TypeScript's `include` globs do not match
   * dot-prefixed directories, and Next/Metro only compile what is imported, so a
   * tree of foreign (possibly React-Native) source files sitting at the workspace
   * root cannot break `tsc` or the dev server.
   *
   * Best-effort: staging failure degrades to the digest-only behaviour that
   * shipped run-003 rather than failing the generation.
   */
  private async stageConversionSourceData(
    containerId: string,
    files: Array<{ path: string; content: string }>,
    ctx: { projectId: string; generationId: string; onChunk?: (t: string) => void },
  ): Promise<void> {
    if (files.length === 0) return;
    const root = `/app/${SOURCE_DATA_STAGE_DIR}`;
    let staged = 0;
    try {
      // Start clean: a warm container can carry a previous run's .source, and a
      // stale file would read as source truth. Same reset .figma gets.
      await this.makeExec(containerId, WORKSPACE_USER)(`rm -rf ${root}; mkdir -p ${root}`);
      for (const file of files) {
        // Defence in depth — boundSourceDataFiles already rejects these, but this
        // path is interpolated into a shell command inside the sandbox.
        const rel = file.path.replace(/^\/+/, '');
        if (!rel || rel.split('/').includes('..')) continue;
        const dest = `${root}/${rel}`;
        const dir = dest.slice(0, dest.lastIndexOf('/'));
        // Heredoc with a QUOTED delimiter: no expansion, so backticks, `$`, and
        // quotes in the file body are written literally.
        const write =
          `mkdir -p '${dir.replace(/'/g, "'\\''")}' && ` +
          `cat > '${dest.replace(/'/g, "'\\''")}' <<'__ASTRA_SOURCE_EOF__'\n` +
          `${file.content}\n__ASTRA_SOURCE_EOF__\n`;
        await this.makeExec(containerId, WORKSPACE_USER)(write);
        staged += 1;
      }
      // Read-only reference: the agent must copy OUT of it, never edit it.
      await this.makeExec(containerId, WORKSPACE_USER)(`chmod -R a-w ${root} 2>/dev/null; true`);
      this.log.info({ ...ctx, root, staged, requested: files.length }, 'conversion_source_data_staged');
      if (staged > 0) {
        ctx.onChunk?.(
          `[scaffold] staged ${staged} source data file(s) into ${SOURCE_DATA_STAGE_DIR}/ — ` +
            `reproduce their contents verbatim\n`,
        );
      }
    } catch (err) {
      this.log.warn({ ...ctx, err, root, staged }, 'conversion_source_data_stage_failed');
    }
  }

  /**
   * Stage the companion Node backend template into `<appDir>/server` for a
   * data-driven mobile app. Mirrors stageStarterTemplate: copies the source
   * (except node_modules) only when greenfield, and symlinks node_modules to the
   * read-only baked template in either case (so a resumed workspace — which
   * excludes node_modules from its volume — still resolves the backend's deps).
   */
  private async stageMobileBackendTemplate(
    containerId: string,
    appDir: string,
    ctx: { projectId: string; generationId: string; onChunk?: (t: string) => void },
  ): Promise<void> {
    const src = '/opt/resources/templates/mobile-backend';
    const outputDir = `${appDir}/server`;
    const cmd =
      `if [ ! -f "${src}/package.json" ]; then echo STAGE_NO_TEMPLATE; exit 0; fi; ` +
      `if [ ! -f "${outputDir}/package.json" ]; then ` +
      `mkdir -p "${outputDir}" && cd "${src}" && ` +
      `for e in $(ls -A | grep -v '^node_modules$'); do cp -a "$e" "${outputDir}/"; done && ` +
      `echo STAGED_SOURCE; ` +
      `else echo KEPT_EXISTING_SOURCE; fi; ` +
      `if [ ! -e "${outputDir}/node_modules" ]; then ln -sfn "${src}/node_modules" "${outputDir}/node_modules" && echo LINKED_NODE_MODULES; fi; ` +
      `echo STAGE_DONE`;
    try {
      const res = await this.makeExec(containerId, WORKSPACE_USER)(cmd);
      const stagedSource = res.includes('STAGED_SOURCE');
      this.log.info(
        { ...ctx, template: 'mobile-backend', outputDir, stagedSource, linkedModules: res.includes('LINKED_NODE_MODULES') },
        stagedSource ? 'mobile_backend_staged' : 'mobile_backend_skipped',
      );
      if (stagedSource) {
        ctx.onChunk?.(`[scaffold] staged companion API backend into ${outputDir} — build its routes to match the app\n`);
      }
    } catch (err) {
      this.log.warn({ ...ctx, err, outputDir }, 'mobile_backend_stage_failed');
    }
  }

  /**
   * D4 — inject a COMMITTED API client into a cloned repo so the delivered PR is
   * actually wired to the generated backend.
   *
   * Why a source file and not just `.env`: `collectChangeSet` builds the PR from
   * `git ls-files --others --exclude-standard`, and practically every JS/Expo/Next
   * repo gitignores `.env*` — so the base URL we write at preview boot is filtered
   * straight out of the PR and the user receives a `server/` folder their app never
   * calls. A `.ts` module is never gitignored, so the URL survives as a baked
   * DEFAULT (still overridable by NEXT_PUBLIC_API_URL / EXPO_PUBLIC_API_URL when
   * they deploy the server themselves). `.env.example` is written alongside as
   * documentation, and change-set.ts force-includes that one path.
   *
   * Runs at STAGING time, before the agent starts, for two reasons: the URL is
   * already known (`api-<projectId>` is port-independent behind the proxy), and the
   * agent must be able to import a file that exists while it typechecks.
   *
   * Never clobbers the user's own `lib/api.ts` — falls back to
   * `lib/backend-api.ts`. Returns the repo-relative path written (null on failure,
   * which degrades to a generic prompt rather than failing the run).
   */
  private async stagePartialApiClient(
    containerId: string,
    appDir: string,
    projectId: string,
    backendPort: number | null,
  ): Promise<string | null> {
    const apiUrl = buildBackendUrl(projectId, backendPort ?? 5000, {
      hostSuffix: this.config.preview.hostSuffix,
      publicScheme: this.config.preview.publicScheme,
      previewBaseUrl: this.config.docker.previewBaseUrl,
      previewHost: this.config.docker.previewHost,
    });
    // Quoted heredoc: the body is written verbatim, so its `${...}` and quotes need
    // no shell escaping. apiUrl comes from our own config (never user input).
    const source = PARTIAL_API_CLIENT_SOURCE.replace('__API_BASE_URL__', apiUrl);
    const cmd =
      `set -e; cd "${appDir}"; mkdir -p lib; ` +
      `REL=lib/api.ts; ` +
      // A pre-existing lib/api.ts belongs to the user — don't overwrite it.
      `if [ -e "$REL" ] && ! grep -q '__MD_GENERATED_API_CLIENT__' "$REL"; then REL=lib/backend-api.ts; fi; ` +
      `cat > "$REL" <<'MD_API_CLIENT_EOF'\n${source}\nMD_API_CLIENT_EOF\n` +
      // .env.example: drop any stale API URL lines, then append ours.
      `{ grep -vE '^(NEXT|EXPO)_PUBLIC_API_URL=' .env.example 2>/dev/null || true; } > .env.example.md && ` +
      `printf 'NEXT_PUBLIC_API_URL=%s\\nEXPO_PUBLIC_API_URL=%s\\n' '${apiUrl}' '${apiUrl}' >> .env.example.md && ` +
      `mv .env.example.md .env.example; ` +
      `echo "MD_API_CLIENT=$REL"`;
    try {
      const out = await this.makeExec(containerId, WORKSPACE_USER)(cmd);
      const rel = /MD_API_CLIENT=(\S+)/.exec(out)?.[1] ?? null;
      this.log.info({ projectId, appDir, apiUrl, apiClientPath: rel }, 'partial_api_client_staged');
      return rel;
    } catch (err) {
      this.log.warn({ err, projectId, appDir }, 'partial_api_client_stage_failed');
      return null;
    }
  }

  /** True when the workspace is an Expo (React Native) project — package.json lists `expo`. */
  private async isExpoApp(
    exec: (cmd: string) => Promise<string>,
    workDir = '/app',
  ): Promise<boolean> {
    try {
      const out = await exec(`cat ${workDir}/package.json 2>/dev/null || true`);
      const pkg = JSON.parse(out) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      return Boolean(pkg.dependencies?.expo || pkg.devDependencies?.expo);
    } catch {
      return false;
    }
  }

  /**
   * Re-point a dev-server strategy from the default `/app` workspace to `workDir`
   * (e.g. `/app/website` for the web app of a dual web+mobile run). chooseDevServer
   * / commandFromTechStack hardcode `/app` in both `cwd` and the shell command
   * (`/app/frontend`, `/app/.dev.log`, …); this rewrites those literal `/app`
   * references so the same strategy boots from the named subfolder. A no-op when
   * workDir is `/app`.
   */
  private retargetStrategyCwd(strategy: DevServerStrategy, workDir: string): DevServerStrategy {
    if (workDir === '/app' || !strategy.command) return strategy;
    return {
      ...strategy,
      cwd: strategy.cwd === '/app' ? workDir : strategy.cwd.replace(/^\/app(\/|$)/, `${workDir}$1`),
      command: strategy.command.replace(/\/app(?=\/|\s|$)/g, workDir),
    };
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
  private async timedStep<T>(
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
    const startedAt = Date.now();
    let ok = true;
    try {
      const result = await fn();
      ok = okOf ? okOf(result) : true;
      return result;
    } catch (err) {
      ok = false;
      throw err;
    } finally {
      const durationMs = Date.now() - startedAt;
      this.log.info(
        { op: 'preview.step', projectId, step, resume, ok, durationMs },
        'preview_step',
      );
      // Feed the resume timeline when one is open for this project. These same
      // per-step lines have always been logged; what was missing was anything
      // that put them side by side with a total, so "which step is the slow
      // one?" could actually be answered. See resume-timeline.ts.
      this.resumeTimelines.get(projectId)?.push({ step, durationMs, ok });
    }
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
  private readonly resumeTimelines = new Map<string, TimelineEntry[]>();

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
  private readonly pipelineSideCalls = new Map<string, SideCallRecorder>();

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
  private readonly generationRefinementTag = new Map<string, boolean>();

  /**
   * generationIds that have already emitted their `generation_terminal` line.
   *
   * The pipeline's own emit sites and the route-level `ensureGenerationTerminal`
   * net both call `logGenerationTerminal`; this is what keeps the "one line per
   * generation" contract (and the once-per-generation cost reconciliation the
   * same method kicks off) true when both fire.
   */
  private readonly terminalEmitted = new Set<string>();

  /**
   * The `is_refinement` value every ledger row of one generation must share.
   *
   * Precedence: what the caller stated > what the first turn of this generation
   * already latched > the persisted-session heuristic. The heuristic is last
   * because it is only trustworthy BEFORE this generation has written a session
   * id of its own — see the note on `resumeSessionId` in `runOneEngineAstra`.
   */
  private resolveRefinementTag(
    generationId: string,
    explicit: boolean | undefined,
    resumeSessionId: string | null | undefined,
  ): boolean {
    if (typeof explicit === 'boolean') {
      this.generationRefinementTag.set(generationId, explicit);
      return explicit;
    }
    const latched = this.generationRefinementTag.get(generationId);
    if (typeof latched === 'boolean') return latched;
    const seeded = !!resumeSessionId;
    this.generationRefinementTag.set(generationId, seeded);
    return seeded;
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
  private logGenerationTerminal(input: {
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
  }): void {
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
    if (this.terminalEmitted.has(input.generationId)) return;
    this.terminalEmitted.add(input.generationId);
    // Bounded: the latch only has to outlive the run that set it, and the
    // route's `finally` fires seconds after the pipeline returns. Insertion
    // order is Set iteration order, so this evicts oldest-first.
    if (this.terminalEmitted.size > TERMINAL_LATCH_MAX) {
      for (const oldest of this.terminalEmitted) {
        this.terminalEmitted.delete(oldest);
        if (this.terminalEmitted.size <= TERMINAL_LATCH_MAX) break;
      }
    }
    try {
      const tokens =
        input.total?.tokens ?? sumTokens(input.perEngine.map((e) => ({ tokens: e.tokens })));
      const llmUsd =
        input.total?.llmUsd ?? input.perEngine.reduce((sum, e) => sum + (e.llmUsd ?? 0), 0);
      const mediaUsd = input.mediaUsd ?? 0;
      this.log.info(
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
      if (this.llmUsage && this.config.openrouter.apiKey) {
        reconcileProviderCostsInBackground({
          generationId: input.generationId,
          apiKey: this.config.openrouter.apiKey,
          repo: this.llmUsage,
          log: this.log,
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
  private async terminalTotals(
    generationId: string,
    userId?: string | null,
  ): Promise<{ llmUsd: number; tokens: RunTokenTotals } | undefined> {
    if (!this.llmUsage) return undefined;
    try {
      const ledger = await this.llmUsage.getGenerationTotals(generationId, userId ?? undefined);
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
      this.log.warn({ err, generationId }, 'terminal_ledger_totals_read_failed');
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
  async ensureGenerationTerminal(input: {
    projectId: string;
    generationId: string;
    userId?: string | null;
    /** What the route believes happened. Only used if nothing was emitted yet. */
    reason: 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'container_lost';
    startedAt: number;
  }): Promise<void> {
    if (this.terminalEmitted.has(input.generationId)) return;
    try {
      await this.flushPipelineSideCalls(input.generationId, input.projectId);
      const total = await this.terminalTotals(input.generationId, input.userId);
      this.logGenerationTerminal({
        projectId: input.projectId,
        generationId: input.generationId,
        userId: input.userId ?? null,
        reason: input.reason,
        startedAt: input.startedAt,
        perEngine: [],
        ...(total ? { total } : {}),
      });
    } catch (err) {
      this.log.warn(
        { err, projectId: input.projectId, generationId: input.generationId },
        'ensure_generation_terminal_failed',
      );
    }
  }

  /**
   * A usage sink for a non-engine model call made inside the pipeline (the
   * image-to-app vision pre-pass, the scroll-video media planner).
   *
   * Returns undefined when there is no ledger wired, which makes every call site
   * a plain optional-spread and keeps this from being a reason a generation
   * fails. Rows are flushed once, by `flushPipelineSideCalls`.
   */
  private sideCallSink(
    ctx: { generationId: string; projectId: string; userId: string; isRefinement?: boolean },
    stage: SpendStage,
  ): ((u: RecordedUsage) => void) | undefined {
    if (!this.llmUsage) return undefined;
    let rec = this.pipelineSideCalls.get(ctx.generationId);
    if (!rec) {
      rec = new SideCallRecorder({
        generationId: ctx.generationId,
        projectId: ctx.projectId,
        userId: ctx.userId,
        isRefinement: ctx.isRefinement === true,
      });
      this.pipelineSideCalls.set(ctx.generationId, rec);
    }
    const target = rec;
    return (u: RecordedUsage) => target.record(stage, u);
  }

  /**
   * Write this generation's pipeline-side calls to the ledger and drop the
   * recorder. Best-effort and idempotent — a second call finds nothing to do.
   */
  private async flushPipelineSideCalls(generationId: string, projectId: string): Promise<void> {
    // Dropped here rather than in a `finally` somewhere: this method already
    // runs on every exit path (success, cancelled, timed out), which is exactly
    // the lifetime the latch needs.
    this.generationRefinementTag.delete(generationId);
    const rec = this.pipelineSideCalls.get(generationId);
    if (!rec) return;
    this.pipelineSideCalls.delete(generationId);
    const rows = rec.drain();
    if (rows.length === 0 || !this.llmUsage) return;
    await this.llmUsage
      .insertCallEvents(rows)
      .catch((err: unknown) =>
        this.log.warn({ err, projectId, generationId }, 'pipeline_side_call_ledger_write_failed'),
      );
  }

  /**
   * Which layout a RESUMED workspace actually has, decided AFTER hydrate.
   *
   * A DUAL (web+mobile) project lays its two apps out as `/app/website` +
   * `/app/mobile-app`, so a resume that boots from `/app` finds no package.json
   * there — `chooseDevServer` returns the 'none' strategy and the resume yields
   * no preview at all. The `projects.engine` row is the DECLARED source of truth
   * ('both'), but it can be null or stale for a project whose engine was never
   * written back, so the hydrated filesystem gets the final say: the app dirs
   * that are actually on disk are the ones we can boot.
   *
   * Degraded-safe — any probe failure reports the single `/app` layout, which is
   * exactly the pre-existing behaviour.
   */
  private async detectResumeLayout(
    containerId: string,
    projectId: string,
  ): Promise<{
    isDual: boolean;
    webDir: string;
    mobileDir: string | null;
    /**
     * The cloned repo's OWN backend workspace, hoisted to a sibling by the
     * restructure. Reported (and persisted by the dehydrate, which now enumerates
     * `backend` as an app root) but NOT booted: the platform boots the companion
     * `<appDir>/server` it generated itself, and starting a user's arbitrary
     * backend is a separate concern from getting the layout right.
     */
    backendDir: string | null;
  }> {
    let hasWebsiteDir = false;
    let hasMobileDir = false;
    let hasBackendDir = false;
    try {
      const out = await this.makeExec(containerId)(
        'if [ -f /app/website/package.json ]; then echo HAS_WEBSITE; fi; ' +
          'if [ -f /app/mobile-app/package.json ]; then echo HAS_MOBILE_APP; fi; ' +
          'if [ -d /app/backend ]; then echo HAS_BACKEND; fi; ' +
          'echo LAYOUT_PROBE_DONE',
      );
      hasWebsiteDir = out.includes('HAS_WEBSITE');
      hasMobileDir = out.includes('HAS_MOBILE_APP');
      hasBackendDir = out.includes('HAS_BACKEND');
    } catch (err) {
      this.log.warn({ err, projectId, containerId }, 'resume_layout_probe_failed');
    }
    let declaredDual = false;
    if (this.projectsRepo) {
      const engine = await this.projectsRepo.getEngine(projectId).catch((err: unknown) => {
        this.log.warn({ err, projectId }, 'resume_get_engine_failed');
        return null;
      });
      declaredDual = engine === 'both';
    }
    // Both dirs present IS the dual layout. The declared engine can't override
    // the probe in either direction: claiming 'both' for a volume that restored
    // only one app dir would point the boot at a directory that isn't there, and
    // a stale non-'both' row must not cost a real dual project its previews.
    const isDual = hasWebsiteDir && hasMobileDir;
    if (declaredDual !== isDual) {
      this.log.warn(
        { projectId, containerId, declaredDual, hasWebsiteDir, hasMobileDir, hasBackendDir },
        'resume_layout_disagrees_with_project_engine',
      );
    }
    return {
      isDual,
      // Independent of `isDual` on purpose: a project whose website restored but
      // whose mobile half did not still boots its web preview from /app/website.
      webDir: hasWebsiteDir ? '/app/website' : '/app',
      mobileDir: hasMobileDir ? '/app/mobile-app' : null,
      backendDir: hasBackendDir ? '/app/backend' : null,
    };
  }

  async hydrateAndBootPreview(
    containerId: string,
    projectId: string,
    userId: string,
    previewPort: number,
    /** Host-published backend port (container :5000) — re-boots a mobile app's companion backend on resume. */
    backendPort?: number,
  ): Promise<string | null> {
    // Open the step collector for this resume. Everything `timedStep` records
    // between here and the summary at the end lands in it — see the `finally`
    // that closes it, which must run on every exit path including the throws
    // below, or the Map would leak an entry per failed resume.
    const timelineStartedAt = Date.now();
    this.resumeTimelines.set(projectId, []);
    try {
      return await this.hydrateAndBootPreviewInner(
        containerId,
        projectId,
        userId,
        previewPort,
        backendPort,
      );
    } finally {
      const entries = this.resumeTimelines.get(projectId) ?? [];
      this.resumeTimelines.delete(projectId);
      const summary = summarizeTimeline(entries, Date.now() - timelineStartedAt);
      this.log.info(
        {
          op: 'resume.timeline',
          projectId,
          containerId,
          totalMs: summary.totalMs,
          measuredMs: summary.measuredMs,
          unaccountedMs: summary.unaccountedMs,
          slowest: summary.slowest?.step ?? null,
          slowestMs: summary.slowest?.ms ?? 0,
          steps: summary.slices,
        },
        renderTimeline(summary),
      );
    }
  }

  /** The real body of {@link hydrateAndBootPreview}; wrapped there for timing. */
  private async hydrateAndBootPreviewInner(
    containerId: string,
    projectId: string,
    userId: string,
    previewPort: number,
    backendPort?: number,
  ): Promise<string | null> {
    // hydrateWorkspace THROWS on a real restore failure (helper crash, broken
    // pipe, missing helper image) — let it propagate so resume rolls back rather
    // than booting a preview over a garbage /app. An EMPTY restore (fileCount 0:
    // nothing was ever persisted to the volume) is equally unbootable here, so
    // we turn it into an explicit error too — a resume must never report success
    // with a blank preview.
    // NO RESTORE ON RESUME (ADR-0002) — ONLY THE CHECK THAT MADE IT SAFE.
    //
    // `/app` IS the workspace volume, bound at container creation, so the code
    // is already there the moment the container starts. Restoring it copied the
    // volume ON TOP OF ITSELF: tar it out through a helper, chown the copy to
    // 1100, stream it back into the directory it came from. **17.4 s** of a 30 s
    // wake budget, measured on the T046 resume, to arrive at the bytes that were
    // already in place.
    //
    // Its two side effects are also obsolete. The ownership remap existed
    // because the volume stored /app as root and the sandbox could not chown
    // (T042: one owner, and CAP_CHOWN is granted). The exec-bit restore existed
    // because tar dropped the modes on the way through — there is no tar now.
    //
    // The one thing worth keeping is the guard it carried: a volume with nothing
    // in it is unbootable, and a resume must never report success over a blank
    // preview. That was never the copy's doing — it was the entry count taken
    // afterwards, which is a single `ls -A | wc -l`.
    const fileCount = await this.timedStep(projectId, 'verify_workspace', true, () =>
      this.volumes.countAppEntries(containerId),
    );
    if (fileCount === 0) {
      throw new Error(
        `resume: project ${projectId} has an empty /app — ` +
          `no persisted code to preview (was anything ever successfully generated?)`,
      );
    }

    // REOPEN THE SESSION DB — the single biggest lever on refinement cost.
    //
    // The warm container booted `opencode serve` against an EMPTY /app, so it is
    // holding a fresh, empty session DB open. The hydrate above just dropped the
    // project's REAL /app/.opencode/opencode.db in underneath that running
    // process, which never re-reads it. So `GET /session/:id` 404s for every
    // session this project ever had, `decideRefineSessionReuse` correctly
    // fails cold, and EVERY refinement opens a fresh session that re-reads
    // AGENTS.md and re-walks the tree before it can do anything.
    //
    // Measured on the audit seam (see session-reuse.ts): a cold session runs
    // ~54% prompt-cache hit rate against ~89% warm, and ~3.8x the uncached input
    // tokens. Paying a few seconds here buys that back on every refine for the
    // life of the project.
    //
    // `restartOpencode` has existed and been correct for a while but was called
    // from nowhere — it was wired once, its health poll timed out under load, and
    // it was removed rather than given a longer fuse. It is safe to call now
    // because it is BEST-EFFORT here: entrypoint.sh supervises the server
    // and relaunches it unconditionally, so a poll that gives up early means "not
    // back YET", not "dead". A miss costs this project's next refine a cold
    // session, which is exactly today's behaviour — never a failed resume.
    //
    // Started here and NEVER awaited on the wake path — see the note where it
    // used to be collected. It is a container process restart worth ~50 s, and
    // the only thing that needs it is the next refine, which gates itself.
    // Called through a typeof guard, not a bare `.catch()`: a container service
    // without this method (older wiring, and every test double) would throw
    // SYNCHRONOUSLY on the call itself, before there is a promise to attach a
    // catch to — so the resume would die on a best-effort optimisation.
    const opencodeRestart: Promise<boolean> =
      typeof this.container.restartOpencode === 'function'
        ? this.container.restartOpencode(containerId).catch((err: unknown) => {
            this.log.warn({ err, projectId, containerId }, 'resume_opencode_restart_threw');
            return false;
          })
        : Promise.resolve(false);
    // Boot the preview BEST-EFFORT *per lane*: one slow / unhealthy dev server must
    // not ROLL BACK the resume. bootPreviewBestEffort THROWS on the 180s readiness
    // timeout, and resume once let that propagate → rollback → 'failed', so a
    // project whose preview was slow could never be resumed even though its code
    // restored fine. So each lane's failure is caught and the resume continues.
    //
    // That is per-lane tolerance, NOT unconditional success. If EVERY lane ends up
    // with no preview the workspace is not runnable at all, and the terminal check
    // after the mobile lane fails the project row instead of recording the
    // container as running — see failUnbootableWorkspace.
    // LAYOUT-AWARE from here on (FIX-DR). This used to hardcode '/app', which is
    // right for a single-engine project and WRONG for a dual one: a dual project's
    // website lives at /app/website, so chooseDevServer found no package.json at
    // /app, returned the 'none' strategy, and the resume completed with no preview
    // at all. Probe the hydrated tree and boot each half from where it actually is.
    const layout = await this.detectResumeLayout(containerId, projectId);
    this.log.info(
      {
        projectId,
        containerId,
        isDual: layout.isDual,
        webDir: layout.webDir,
        mobileDir: layout.mobileDir,
        backendDir: layout.backendDir,
      },
      'resume_layout_detected',
    );
    // INVALIDATE the dual mobile lane before this container is marked running. A
    // resume lands in a BRAND NEW container and Docker assigns :3001 a fresh host
    // port on every create, so any `mobilePort` carried over in the Redis state now
    // points at a dead — or worse, recycled — port. 0 is falsy, so resolveTarget
    // 503s and the client simply shows no Mobile tab. A DUAL resume re-arms it
    // below with the new container's port; a single-engine resume never does, and
    // the lane correctly stays dark until the next generation registers it.
    await this.container
      .setState(projectId, { mobilePort: 0, mobilePreviewUrl: '' })
      .catch((err: unknown) =>
        this.log.warn({ err, projectId }, 'resume_mobile_lane_clear_failed'),
      );
    // FIX-1a — a NEW resume supersedes whatever mobile-lane watcher a PREVIOUS
    // resume of this same project may still have running (armed below on a
    // deadline miss). Cancel it up front rather than relying solely on the
    // watcher's own staleness check (which would notice the containerId
    // mismatch on its next poll anyway) — this closes the small window where a
    // stale watcher could still overwrite this resume's freshly-cleared state.
    this.cancelMobileLaneWatcher(projectId);
    let previewUrl: string | null = null;
    // WHY the failure is remembered rather than just logged: the catch below is
    // deliberately non-fatal (a slow preview must not roll the resume back), but
    // "non-fatal" used to mean "invisible" — the container was recorded running
    // and no row ever became terminal, so a workspace that can never boot looked
    // exactly like one that is still warming up. Keep the cause so the terminal
    // decision at the end of this method can be made once, with the mobile lane's
    // outcome also in hand.
    let webBootError: unknown = null;
    try {
      previewUrl = await this.timedStep(projectId, 'boot_preview', true, () =>
        this.bootPreviewBestEffort(
          containerId,
          previewPort,
          projectId,
          layout.webDir,
          true,
          backendPort,
          false,
          'web',
          false,
          undefined,
          // A WAKE RETURNS ONCE THE DEV SERVER IS LAUNCHED, not once it serves.
          // ADR-0003: 94 s of a 96.7 s wake was this wait, against 931 ms for
          // everything else the platform does. The proxy covers the compile with
          // its self-refreshing interstitial.
          false,
        ),
      );
    } catch (err) {
      webBootError = err;
      this.log.warn(
        { err, projectId, containerId, webDir: layout.webDir },
        'resume_preview_boot_failed_continuing',
      );
    }

    // DUAL resume — re-arm the `mobile-<projectId>` lane, mirroring finalizeGeneration.
    //
    // SERIALIZED ON PURPOSE, exactly as in the generation path: this runs strictly
    // AFTER the web boot above has resolved. Both boots do a deps reconcile and a
    // first bundle inside one DOCKER_MEMORY_LIMIT-capped sandbox, and running them
    // concurrently is the documented way to get the container OOM-killed and lose
    // BOTH previews. Do not "optimize" this into a Promise.all.
    //
    // The :3001 host port is Docker-assigned at container create, so inspect is the
    // only source of truth for it. Never fatal — the website preview is already
    // live and is what the default tab shows; a miss just costs the Mobile tab.
    let mobilePreviewUrl: string | null = null;
    if (layout.isDual && layout.mobileDir) {
      const mobilePort = await this.container.inspectMobileHostPort(containerId).catch(() => null);
      if (!mobilePort) {
        this.log.warn({ projectId, containerId }, 'resume_dual_mobile_no_published_port');
        // No :3001 published on THIS container — terminal until the next resume
        // (a fresh container may publish it). No watcher: there is no port to poll.
        await this.container
          .setState(projectId, { mobileLane: 'failed' })
          .catch((err: unknown) =>
            this.log.warn({ err, projectId }, 'resume_dual_mobile_lane_state_write_failed'),
          );
      } else {
        try {
          mobilePreviewUrl = await this.timedStep(projectId, 'boot_mobile_preview', true, () =>
            this.bootPreviewBestEffort(
              containerId,
              mobilePort,
              projectId,
              layout.mobileDir as string,
              true,
              // No companion backend on this lane — the container has one :5000 and
              // the web lane above already owns it. Same guard as the dual generation boot.
              undefined,
              false,
              'mobile',
            ),
          );
          this.log.info(
            { projectId, containerId, mobilePort, mobilePreviewUrl },
            'resume_dual_mobile_preview_registered',
          );
        } catch (err) {
          const expoLog = await this.makeExec(containerId)(
            `tail -30 ${layout.mobileDir}/.expo-web.log 2>/dev/null || true`,
          ).catch(() => '');
          this.log.warn(
            { err, projectId, containerId, mobilePort, expoWebLog: expoLog.slice(-2000) },
            'resume_dual_mobile_preview_boot_failed',
          );
          // FIX-1a — a deadline miss here is NOT necessarily a dead lane. Metro's
          // cold re-bundle on a fresh resume container has been observed taking
          // 42-161s PER ATTEMPT (well past readyOpts' 180s budget once deps +
          // hydrate + a couple of heal cycles are accounted for), yet the
          // supervised `expo start --web` process is still very much alive and
          // bundling in the background after bootPreviewBestEffort's caller gives
          // up on it. Resume itself must not block on that (the web lane's UX is
          // unchanged), so hand the lane to a bounded background watcher instead
          // of abandoning it — see armMobileLaneWatcher.
          //
          // EXCEPT when there is provably no dev-server strategy at all
          // (WorkspaceNotBootableError — /app/mobile-app isn't an Expo app, or
          // has none): no amount of waiting produces a strategy that doesn't
          // exist, so that case is terminal immediately instead of burning a
          // 10-minute watcher on it.
          if (isWorkspaceNotBootableError(err)) {
            await this.container
              .setState(projectId, { mobileLane: 'failed' })
              .catch((e: unknown) =>
                this.log.warn({ err: e, projectId }, 'resume_dual_mobile_lane_state_write_failed'),
              );
          } else {
            this.armMobileLaneWatcher(projectId, containerId, mobilePort);
          }
        }
      }
    }

    // The session-DB reopen is NOT collected here — it is left to finish on its
    // own.
    //
    // It was awaited at this point on the reasoning above: "it is a container
    // process restart and they are npm/next work, so overlapping them costs
    // nothing". That was true while the preview boot took ~95 s and this hid
    // entirely inside it — the step measured 0 ms. Once the wake stopped waiting
    // for the dev server, the overlap vanished and this became **50.3 s of a
    // 53.4 s wake**: the single thing standing between the user and their
    // workspace, and it has nothing to do with either.
    //
    // What it buys is a WARM session for the next refine (~54% prompt-cache hit
    // cold vs ~89% warm, ~3.8x the uncached input tokens — see the note at the
    // reopen itself), and that consumer already has its own gate:
    // `project.routes.ts` awaits `waitForEngineServices` before driving a refine.
    // So nothing reads this any sooner for having been waited on here.
    void opencodeRestart
      .then((reopened) =>
        this.log.info(
          { projectId, containerId, reopened },
          reopened
            ? 'resume_opencode_session_db_reopened'
            : 'resume_opencode_session_db_reopen_missed_next_refine_runs_cold',
        ),
      )
      .catch((err: unknown) =>
        this.log.warn({ err, projectId, containerId }, 'resume_opencode_session_db_reopen_failed'),
      );

    // TERMINAL CHECK — the resume produced NO preview on ANY lane.
    //
    // Everything above is best-effort by design, and that is right for a preview
    // that is merely slow or for one half of a dual project. It is WRONG as the
    // final word: with no preview at all there is nothing for the client to poll
    // into, so recording the container as "running" and returning success left the
    // project row permanently non-terminal and the UI looping on "Starting your
    // preview… / Your sandbox is booting" (project ee4c2a0a — an import run killed
    // mid-generation whose /app/website is a monorepo root with no dev/start
    // script, so chooseDevServer matched nothing). Fail the row instead, so the
    // client has a terminal state to render.
    //
    // Scoped tightly on purpose: a web preview that booted, or a dual project whose
    // mobile lane came up, still takes the unchanged success path below.
    //
    // FIX-A3/A4 — same deferral as the generation path: a readiness budget that
    // expired while the dev server is alive and bundling is "preview pending",
    // not a dead workspace. When the latch is deferred the container is still
    // recorded running below (the watcher needs it live to poll, and the Code
    // panel needs it resolvable) — only the terminal project write waits.
    if (previewUrl === null && mobilePreviewUrl === null) {
      const deferred = await this.deferUnbootableLatch({
        projectId,
        containerId,
        previewPort,
        cause: webBootError,
      });
      if (!deferred) {
        await this.failUnbootableWorkspace(projectId, containerId, layout.webDir, webBootError);
        return null;
      }
    }

    await this.container.recordRunningProjectContainer({
      projectId,
      containerId,
      userId,
      previewPort,
    });
    return previewUrl;
  }

  /**
   * FIX-1a — bounded late-registration watcher for a dual project's mobile lane.
   *
   * `waitForDevServerReady`'s 180s budget is right for the common case, but a
   * cold Metro re-bundle on a fresh resume container has been observed taking
   * 42-161s PER ATTEMPT — comfortably able to blow the budget without the lane
   * being dead, because `bootPreviewBestEffort`'s launch is SUPERVISED
   * (launchSupervisedDevServer / dev-server.sh): the `expo start --web` process
   * keeps running (and restarting on crash) after the caller here gives up
   * waiting on it. Resume must not block on that — the web lane's UX is
   * unchanged — so instead of leaving `mobilePreviewUrl` null forever, keep
   * polling the host-published port in the background and register the lane
   * the INSTANT it answers. This mirrors the P1 web early-register pattern
   * (earlyRegisterPreviewWhenHealthy), just triggered from the LATE side of a
   * failed readiness wait instead of the early side of a fresh boot.
   *
   * At most one watcher runs per project (`mobileLaneWatchers`, keyed by
   * projectId): arming a new one cancels whatever was still running — see
   * cancelMobileLaneWatcher, called both here and up front in
   * hydrateAndBootPreview. There is no separate hook into the container
   * stop/reap paths (stopContainerForInactivity / stopProjectContainer /
   * deleteProjectContainer, all in container.service.ts, none of which this
   * service reaches into): every tick re-reads the live ContainerState FIRST
   * and self-cancels the moment it no longer matches the container this
   * watcher was armed for — a stop/reap (status flips off 'running') or a
   * fresh resume (a new containerId) both make that true within one poll
   * interval. That bounds the leak to MOBILE_LANE_WATCHER_POLL_MS, not to the
   * container's lifetime, and the outer MOBILE_LANE_WATCHER_MAX_MS deadline
   * bounds it further even if nothing ever stops the container at all.
   */
  private armMobileLaneWatcher(
    projectId: string,
    containerId: string,
    mobilePort: number,
    opts: { maxWaitMs?: number; pollIntervalMs?: number } = {},
  ): void {
    this.cancelMobileLaneWatcher(projectId);
    const ac = new AbortController();
    this.mobileLaneWatchers.set(projectId, ac);
    const maxWaitMs = opts.maxWaitMs ?? MOBILE_LANE_WATCHER_MAX_MS;
    const pollIntervalMs = opts.pollIntervalMs ?? MOBILE_LANE_WATCHER_POLL_MS;
    const deadline = Date.now() + maxWaitMs;
    const laneUrl = buildMobilePreviewUrl(projectId, mobilePort, {
      hostSuffix: this.config.preview.hostSuffix,
      publicScheme: this.config.preview.publicScheme,
      previewBaseUrl: this.config.docker.previewBaseUrl,
      previewHost: this.config.docker.previewHost,
    });

    this.container
      .setState(projectId, { mobileLane: 'starting' })
      .catch((err: unknown) =>
        this.log.warn({ err, projectId }, 'resume_dual_mobile_watcher_state_write_failed'),
      );

    void (async (): Promise<void> => {
      try {
        while (Date.now() < deadline && !ac.signal.aborted) {
          // Staleness guard FIRST, every tick: a new resume (fresh containerId)
          // or a stop/reap (status off 'running') supersedes this watcher — the
          // newer owner (a fresh watcher, or nothing at all) is authoritative
          // now, so stop quietly without writing 'failed' over its state.
          const state = await this.container.getState(projectId).catch(() => null);
          if (!state || state.containerId !== containerId || state.status !== 'running') {
            this.log.info({ projectId, containerId }, 'resume_dual_mobile_watcher_stale_stop');
            return;
          }
          if (await this.probePreviewPortHealthy(await this.reachableHost(containerId), mobilePort)) {
            if (ac.signal.aborted) return;
            await this.container.setState(projectId, {
              mobilePort,
              mobilePreviewUrl: laneUrl,
              mobileLane: 'ready',
            });
            this.log.info(
              { projectId, containerId, mobilePort, mobilePreviewUrl: laneUrl },
              'resume_dual_mobile_watcher_registered',
            );
            return;
          }
          await new Promise((r) => setTimeout(r, pollIntervalMs));
        }
        if (!ac.signal.aborted) {
          this.log.warn(
            { projectId, containerId, mobilePort, maxWaitMs },
            'resume_dual_mobile_watcher_deadline_exceeded',
          );
          await this.container
            .setState(projectId, { mobileLane: 'failed' })
            .catch((err: unknown) =>
              this.log.warn({ err, projectId }, 'resume_dual_mobile_watcher_state_write_failed'),
            );
        }
      } catch (err) {
        this.log.warn({ err, projectId, containerId }, 'resume_dual_mobile_watcher_probe_failed');
      } finally {
        // Only clear the registry entry if we're still the current owner —
        // cancelMobileLaneWatcher already deleted a superseded entry itself.
        if (this.mobileLaneWatchers.get(projectId) === ac) {
          this.mobileLaneWatchers.delete(projectId);
        }
      }
    })();
  }

  /** Idempotent — a no-op when no watcher is running for this project. */
  private cancelMobileLaneWatcher(projectId: string): void {
    const ac = this.mobileLaneWatchers.get(projectId);
    if (ac) {
      ac.abort();
      this.mobileLaneWatchers.delete(projectId);
    }
  }

  /**
   * Mark a project FAILED because its workspace produced no preview on ANY lane —
   * either nothing was bootable (`WorkspaceNotBootableError`) or the dev server
   * never became ready inside its readiness budget.
   *
   * Called from BOTH terminal checks: the resume path's (after hydrate) and the
   * GENERATION path's in finalizeGeneration. Both need the same outcome — with
   * nothing serving there is nothing for the client to poll into, so the row must
   * be terminal or the UI spins on "Starting your preview…" forever.
   *
   * Best-effort exactly like the cancel path's terminal write: `projectsRepo` is
   * optional on this service, and a repository failure must never turn a
   * degraded-but-live run into a thrown one. The log line is the backstop when
   * the write itself is what failed.
   */
  private async failUnbootableWorkspace(
    projectId: string,
    containerId: string,
    webDir: string,
    cause: unknown,
  ): Promise<void> {
    this.log.error(
      { err: cause, projectId, containerId, webDir },
      'workspace_not_bootable_failing_project',
    );
    if (!this.projectsRepo) return;
    await this.projectsRepo
      .updateOnTermination(projectId, {
        status: 'failed',
        termination_reason: 'workspace_not_bootable_generation_failed',
      })
      .catch((err: unknown) => {
        this.log.warn({ err, projectId, containerId }, 'unbootable_status_update_failed');
      });
  }

  /**
   * FIX-A4 — is a dev server / bundler still RUNNING inside this container?
   *
   * Only lines carrying DEV_PROC_SENTINEL count, so an `exec` that returns
   * something unrelated can never be mistaken for a live process. "No" is the
   * conservative answer and preserves the pre-fix behaviour (latch immediately),
   * so every failure mode here degrades toward the old semantics rather than
   * toward a project that never reaches a terminal state.
   */
  private async devServerProcessAlive(containerId: string): Promise<boolean> {
    try {
      const out = await this.makeExec(containerId)(buildDevServerAliveProbe());
      return out
        .split('\n')
        .some((line) => line.startsWith(DEV_PROC_SENTINEL) && line.length > DEV_PROC_SENTINEL.length);
    } catch {
      return false;
    }
  }

  /**
   * FIX-A3/A4 — the gate in front of `failUnbootableWorkspace`.
   *
   * A readiness budget expiring is a statement about a DEADLINE, not about the
   * app. Production run 2d464e3b latched
   * `workspace_not_bootable_failing_project` on a mobile generation whose Expo
   * server answered 200 seconds later and is answering still — the readiness
   * wait had killed a Metro cold-bundle at 37.3%. Two cheap checks separate that
   * case from a genuinely dead workspace:
   *
   *   1. Probe the port once more. The app very often came up in the gap between
   *      the throw and this line.
   *   2. Ask whether a dev server is still RUNNING. If it is, the honest state is
   *      "preview pending", not "failed" — the supervised launch keeps bundling
   *      after the caller stops waiting on it — so hand the lane to a bounded
   *      background watcher (the same shape `armMobileLaneWatcher` already uses
   *      for the dual mobile lane on resume) that registers it the instant it
   *      answers and only latches if its own deadline passes.
   *
   * `WorkspaceNotBootableError` is exempt and latches immediately: no strategy
   * matched, so no amount of waiting invents one.
   *
   * @returns true when the caller must NOT fail the project row.
   */
  private async deferUnbootableLatch(spec: {
    projectId: string;
    containerId: string;
    previewPort: number;
    cause: unknown;
  }): Promise<boolean> {
    if (isWorkspaceNotBootableError(spec.cause)) return false;
    const healthyNow = await this.probePreviewPortHealthy(
      await this.reachableHost(spec.containerId),
      spec.previewPort,
    );
    const alive = healthyNow || (await this.devServerProcessAlive(spec.containerId));
    if (!alive) return false;
    this.log.warn(
      { projectId: spec.projectId, containerId: spec.containerId, previewPort: spec.previewPort, healthyNow },
      'preview_late_pending_not_latching_failure',
    );
    this.armLatePreviewWatcher(spec.projectId, spec.containerId, spec.previewPort);
    return true;
  }

  /**
   * FIX-A4 — bounded late-registration watcher for the PRIMARY preview port,
   * the web/mobile-only counterpart to `armMobileLaneWatcher`'s dual-lane one.
   *
   * Registers the preview the instant the port answers (and reverses any
   * previously-written unbootable latch on the project row, so the failure is
   * not permanent), or writes the terminal failure itself when its own deadline
   * passes — the latch is DEFERRED, never dropped. Kept in its own registry so
   * arming it can never cancel a dual project's mobile-lane watcher, which polls
   * a different port for a different lane.
   *
   * Every tick re-reads the live ContainerState first and self-cancels when it
   * no longer owns the container (a stop/reap, or a fresh resume with a new
   * containerId), exactly as the mobile-lane watcher does.
   */
  private armLatePreviewWatcher(
    projectId: string,
    containerId: string,
    previewPort: number,
    opts: { maxWaitMs?: number; pollIntervalMs?: number } = {},
  ): void {
    this.latePreviewWatchers.get(projectId)?.abort();
    const ac = new AbortController();
    this.latePreviewWatchers.set(projectId, ac);
    const maxWaitMs = opts.maxWaitMs ?? MOBILE_LANE_WATCHER_MAX_MS;
    const pollIntervalMs = opts.pollIntervalMs ?? MOBILE_LANE_WATCHER_POLL_MS;
    const deadline = Date.now() + maxWaitMs;

    void (async (): Promise<void> => {
      try {
        while (Date.now() < deadline && !ac.signal.aborted) {
          const state = await this.container.getState(projectId).catch(() => null);
          if (!state || state.containerId !== containerId) {
            this.log.info({ projectId, containerId }, 'preview_late_watcher_stale_stop');
            return;
          }
          if (await this.probePreviewPortHealthy(await this.reachableHost(containerId), previewPort)) {
            if (ac.signal.aborted) return;
            const previewUrl = buildPreviewUrl(projectId, previewPort, {
              hostSuffix: this.config.preview.hostSuffix,
              publicScheme: this.config.preview.publicScheme,
              previewBaseUrl: this.config.docker.previewBaseUrl,
              previewHost: this.config.docker.previewHost,
            });
            await this.container
              .setState(projectId, {
                status: 'running',
                containerId,
                port: previewPort,
                startedAt: Date.now(),
                previewUrl,
              })
              .catch((err: unknown) =>
                this.log.warn({ err, projectId }, 'preview_late_watcher_state_write_failed'),
              );
            // Reversible latch: only a row still carrying the unbootable reason
            // is corrected, so a run that failed for any OTHER reason keeps its
            // own verdict.
            const corrected = this.projectsRepo
              ? await this.projectsRepo
                  .clearUnbootableTermination(projectId)
                  .catch((err: unknown) => {
                    this.log.warn({ err, projectId }, 'preview_late_watcher_latch_clear_failed');
                    return false;
                  })
              : false;
            this.log.info(
              { projectId, containerId, previewPort, previewUrl, corrected },
              'preview_late_watcher_registered',
            );
            return;
          }
          await new Promise((r) => setTimeout(r, pollIntervalMs));
        }
        if (!ac.signal.aborted) {
          // Deadline passed with nothing serving — NOW the workspace really is
          // unbootable, so write the terminal state that was deferred earlier.
          this.log.warn(
            { projectId, containerId, previewPort, maxWaitMs },
            'preview_late_watcher_deadline_exceeded',
          );
          await this.failUnbootableWorkspace(
            projectId,
            containerId,
            '/app',
            new Error(`preview never answered on port ${previewPort} within ${maxWaitMs}ms`),
          );
        }
      } catch (err) {
        this.log.warn({ err, projectId, containerId }, 'preview_late_watcher_probe_failed');
      } finally {
        if (this.latePreviewWatchers.get(projectId) === ac) {
          this.latePreviewWatchers.delete(projectId);
        }
      }
    })();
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
  private async provisionAppDatabase(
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
    // Only a DB-backed app has a real Drizzle schema. The web-crud-db template
    // puts it at lib/db/schema.ts; tolerate the src/db/schema.ts convention too.
    // A static site has neither (or no pgTable), so skip the Neon round-trip.
    const hasSchema =
      (
        await exec(
          `if grep -qs 'pgTable' ${workDir}/lib/db/schema.ts ${workDir}/src/db/schema.ts; then echo y; else echo n; fi`,
        )
      ).trim() === 'y';
    if (!hasSchema) return { seedPending: false, dbProvisioned: false, envInjected: null };

    // RESUME: skip the whole Neon round-trip when the schema is unchanged since the
    // last VERIFIED apply AND the branch DSN is already in .env.local (both persist
    // in the project volume). `drizzle-kit push` over Postgres/TLS is a 10-40s
    // network round-trip even when it is a no-op "No changes" diff; a schema hash
    // makes a pure resume free, while a refine that edited the schema (different
    // hash) still re-pushes.
    //
    // The marker is `.vessel-schema-applied`, NOT the old `.vessel-schema-hash`. Every
    // existing `.vessel-schema-hash` was written under the "push exited 0, therefore
    // it applied" rule that this fix exists to kill — production has at least one
    // app whose hash matches its schema while its database has no tables at all, and
    // that file is exactly what makes the condition permanent. Switching the
    // filename makes every already-affected app re-push and re-verify ONCE, then
    // resume free again. See schema-apply.ts.
    //
    // THIS GUARD IS ALSO THE HEAL PATH for every app the sticky-`mv` bug shipped
    // broken (see the env-write block below). Its second condition is
    // `grep -qs '^DATABASE_URL=' .env.local` — so an app whose `.env.local` never
    // received the DSN cannot take the SKIP branch however fresh its schema
    // marker is: the guard says RUN, and the full injection below rewrites the
    // file, now as root and now verified. Nothing needs to be done to those
    // projects by hand; the next resume of each one repairs it. Do not "optimise"
    // this condition away — a marker-only guard would make the damage permanent
    // for exactly the projects that need the repair.
    if (resume) {
      const guard = (
        await exec(
          buildAppliedGuardCmd(
            workDir,
            ['lib/db/schema.ts', 'src/db/schema.ts'],
            `grep -qs '^DATABASE_URL=' .env.local`,
          ),
        )
      ).trim();
      if (guard.endsWith('SKIP')) {
        // TRAIN #22 — Kilnhouse (71466fbe): a marker-hash match proves schema.ts
        // is unchanged; it does NOT prove the live DB ever caught up to it (some
        // historical run stamped the marker without a push that actually landed —
        // see schema-apply.ts's verifyMarkerAgainstLiveDb header). Probe the live
        // DB for the tables/columns schema.ts declares before trusting the skip.
        // Once per resume, only on this fast path, and read-only.
        const dsn = await this.readDsnFromEnvFile(exec, workDir);
        let freshness: Awaited<ReturnType<typeof verifyMarkerAgainstLiveDb>> | null = null;
        if (dsn) {
          try {
            const source = await exec(
              buildSchemaReadCmd(workDir, ['lib/db/schema.ts', 'src/db/schema.ts']),
            ).catch(() => '');
            freshness = await verifyMarkerAgainstLiveDb(dsn, source, this.schemaDb);
          } catch (err) {
            this.log.warn({ err, projectId }, 'schema_marker_freshness_probe_failed');
          }
        }

        if (freshness?.fresh) {
          this.log.info({ projectId }, 'resume_db_provision_skipped_unchanged_schema');
          // The schema is unchanged, but a refine that only rewrote content/site.json
          // still changed the app's editable SHAPE — so the admin manifest must be
          // reconciled even on this fast path, or new sections would never appear in
          // the panel. The DSN is already on disk (the guard just proved it), so this
          // costs no Neon API round-trip.
          await this.provisionAdminContentFromEnvFile(exec, projectId, workDir);
          // Already-applied schemas can still have an unseeded database (the seed
          // marker is separate), so let the post-ready seed probe decide.
          // envInjected: true — not a no-op claim. The resume guard above only
          // reaches this branch when `grep -qs '^DATABASE_URL=' .env.local`
          // passed, so the DSN is provably on disk and re-writing it would be
          // pure cost. That grep is also the HEAL for every app broken by the
          // sticky-`mv` bug: without a DATABASE_URL the guard says RUN, and the
          // full (now root-run, now verified) injection below repairs the file.
          return { seedPending: true, dbProvisioned: true, envInjected: true };
        }

        // The marker lied — either the probe found tables/columns genuinely
        // missing, or the probe itself could not run (no DSN on disk, a query
        // that threw). Both fail toward a re-apply, the same "assume changed"
        // convention reapplySchemaIfChanged already uses for its own guard-probe
        // failures: a redundant re-apply is idempotent and cheap; a silent skip
        // of a stale marker is the exact bug this fixes. Falls through below.
        if (freshness && !freshness.fresh) {
          this.log.warn(
            { projectId, missingTables: freshness.missingTables, missingColumns: freshness.missingColumns },
            'schema_marker_stale_reapplied',
          );
        }
      }
    }

    // Reuse the app's existing Neon branch (branchCreateForApp is idempotent —
    // it lists and returns the matching `app-<projectId>` branch's DSN).
    let neonUrl: string | null = null;
    try {
      neonUrl = await this.neon.provisionForApp(projectId);
    } catch (err) {
      this.log.warn({ err, projectId }, 'db_provision_branch_lookup_failed');
      return { seedPending: false, dbProvisioned: false, envInjected: null };
    }
    if (!neonUrl || neonUrl.includes('neon-stub')) {
      // Neon unconfigured (dev/test): the app can't reach a real DB, so there's
      // nothing to push and no DSN worth writing. The scaffold's empty
      // DATABASE_URL stands.
      this.log.info({ projectId }, 'db_provision_skipped_no_real_branch');
      return { seedPending: false, dbProvisioned: false, envInjected: null };
    }

    // Make the branch DSN available to the running dev server. next dev auto-loads
    // .env.local from its cwd; merge (drop any stale DATABASE_URL/NEON_URL first)
    // so a resume with a rotated DSN refreshes cleanly rather than duplicating.
    // Also inject a stable per-app AUTH_SECRET so the template's lib/auth.ts
    // (HMAC-signed session cookie) works at runtime — it throws without it.
    //
    // ONE OWNER, AND PROVE IT LANDED. Both halves are load bearing, and neither
    // used to be true.
    //
    // The incident: `/app` was mode 1777 — STICKY — and the app-credentials swap
    // (root, at the start of every web build) created `.env.local` root-owned.
    // In a sticky directory `rename(2)` over a file you do not own, in a
    // directory you do not own, is EPERM without CAP_FOWNER, and the sandbox was
    // CapDrop:ALL. This `mv` failed on EVERY DB-backed web generation for three
    // days, silently, leaving `.env.local.next` beside an unchanged
    // `.env.local`: the app rendered, and every database read 500'd.
    //
    // The first fix escalated this one write to root — the only identity that
    // could satisfy the sticky check. T042 removed the condition instead: the
    // agent and the dev server are the SAME uid, `/app` is theirs and is 0755,
    // and no root writer creates files here. There is nothing to rename over and
    // nothing to escalate. Do not reintroduce a root exec in this path.
    //
    // And it is now VERIFIED. `makeExec` discards exit codes, so the old
    // `.catch()` could not fire for a shell failure: `db_provision_envwrite_failed`
    // was unloggable by construction and the step went on to report ok:true.
    // The command re-reads the live file and echoes a marker; no marker means the
    // DSN is not in the app's environment, which is a provisioning FAILURE.
    const authSecret = randomBytes(32).toString('hex');
    const envWrite = buildEnvMergeCommand({
      workDir,
      tempTag: 'dsn',
      set: [
        ['DATABASE_URL', neonUrl],
        ['NEON_URL', neonUrl],
      ],
      // PRESERVE, never rotate: AUTH_SECRET signs the template's session cookie,
      // so a fresh one on each resume logs every user out of their own app.
      preserve: [['AUTH_SECRET', authSecret]],
    });
    const envOut = await exec(envWrite).catch((err: unknown) => {
      this.log.warn({ err, projectId }, 'db_provision_envwrite_failed');
      return '';
    });
    const envInjected = envWriteVerified(envOut);
    if (!envInjected) {
      // ERROR, not warn: the app has a database it cannot reach. Carrying the
      // command's stderr means the next occurrence names its own errno rather
      // than needing a container to be caught alive.
      this.log.error(
        { projectId, workDir, out: envOut.slice(-400) },
        'db_provision_envwrite_unverified',
      );
    }

    // Apply the schema to the branch, then PROVE it landed before recording
    // anything. drizzle-kit reads DATABASE_URL from the process env
    // (drizzle.config.ts → process.env.DATABASE_URL), so it is passed inline
    // (drizzle-kit does not load .env.local); --force skips the confirmation the
    // TTY-less exec cannot answer; --no-install keeps npx offline (drizzle-kit
    // ships in the baked template devDeps).
    //
    // Everything past the push — host-side verification against information_schema
    // and, when the push did not actually apply, offline DDL generation + a
    // host-side apply — lives in schema-apply.ts. Read its header for why exit 0
    // was never proof and why the fallback does NOT re-use the in-container path.
    const applied = await applySchemaWithVerification(
      {
        projectId,
        dsn: neonUrl,
        workDir,
        schemaFiles: ['lib/db/schema.ts', 'src/db/schema.ts'],
        migrationsOut: 'lib/db/migrations',
        pushLogPath: '/tmp/db-push.log',
      },
      { exec, db: this.schemaDb, log: this.log },
    );

    // ADMIN PANEL (P5 slice 1) — create `md_admin` and seed the app's editable
    // copy into it. Independent of the public-schema outcome above (content lives
    // in its own schema and needs none of the app's tables), gated on the feature
    // flag, and best-effort: a failure means "no admin panel for this app", never a
    // failed generation. The seed is once-only — see admin-content-provision.ts for
    // why re-seeding on a refine would be the worst bug in the feature.
    await provisionAdminContent(
      {
        enabled: this.config.adminScaffold.enabled,
        projectId,
        dsn: neonUrl,
        workDir,
      },
      { exec, db: this.adminContentDb, log: this.log },
    ).catch((err: unknown) => {
      this.log.warn({ err, projectId }, 'admin_content_provision_threw');
      return undefined;
    });

    // A verified apply is the precondition for seeding: seeding an app whose tables
    // do not exist just produces a confusing 500 in the seed route.
    // BOTH conditions, not just the apply. A verified schema whose DSN never
    // reached `.env.local` is a database the app cannot open: seeding it would
    // 500 in the seed route, and reporting it as provisioned is what let the
    // post-generation summary congratulate a build whose every data page was
    // broken. See the env-write block above.
    const provisioned = applied.status === 'verified' && envInjected;
    return { seedPending: provisioned, dbProvisioned: provisioned, envInjected };
  }

  /**
   * REFINE GAP (train #17 — Kilnhouse d866ed96). `provisionAppDatabase` above only
   * ever runs BEFORE a refine's model turn — it is the resume boot's job, called
   * from `hydrateAndBootPreview` while the container is still starting up, well
   * before `runRefinementAstra` drives the model against it. A refine that itself
   * edits the schema (e.g. "add a date and time to bookings") therefore has its
   * verified push land against the PRE-edit `schema.ts`; the model's own edit lands
   * on disk afterwards with nothing watching it. Production evidence:
   * `db_provision_push_verified` logged at 16:58:36, the model's last `schema.ts`
   * write at 16:59:18 — the app shipped querying `bookings.booking_date` against a
   * table that was verified before that column existed.
   *
   * Call this ONCE, right after the model's turn completes (and BEFORE the caller
   * reports the refine done), to close the window: it re-hashes the schema file(s)
   * against the `.vessel-schema-applied` marker and only re-pushes when they moved
   * (see `reapplySchemaIfChanged` in schema-apply.ts for the mechanism and why an
   * old/back-compat marker also triggers exactly one re-apply). The DSN is read
   * from the workspace's own `.env.local` rather than re-provisioned from Neon —
   * the resume boot already wrote it and the model has no reason to touch that
   * file.
   *
   * Fail-open: every step is best-effort and every error is logged loudly
   * (`schema_reapply_*`) rather than thrown — a re-apply hiccup must never turn an
   * otherwise-good refine into a failed one.
   */
  private async reapplySchemaAfterModelEdit(
    containerId: string,
    projectId: string,
    workDir: string,
  ): Promise<void> {
    try {
      const user = await this.detectWorkspaceUser(containerId);
      const exec = this.makeExec(containerId, user);
      const hasSchema =
        (
          await exec(
            `if grep -qs 'pgTable' ${workDir}/lib/db/schema.ts ${workDir}/src/db/schema.ts; then echo y; else echo n; fi`,
          )
        ).trim() === 'y';
      if (!hasSchema) return;

      const dsn = (
        await exec(
          `grep -m1 '^DATABASE_URL=' ${workDir}/.env.local 2>/dev/null | ` +
            `sed "s/^DATABASE_URL=//; s/^'//; s/'$//" || true`,
        )
      ).trim();
      if (!dsn.startsWith('postgres')) {
        this.log.warn({ projectId, containerId, workDir }, 'schema_reapply_skipped_no_dsn');
        return;
      }

      await reapplySchemaIfChanged(
        {
          projectId,
          dsn,
          workDir,
          schemaFiles: ['lib/db/schema.ts', 'src/db/schema.ts'],
          migrationsOut: 'lib/db/migrations',
          pushLogPath: '/tmp/db-push-refine.log',
        },
        { exec, db: this.schemaDb, log: this.log },
      );
    } catch (err) {
      // Belt-and-braces: reapplySchemaIfChanged already fails open internally, but
      // this wraps the DSN/hasSchema probes too, which can throw on a broken exec.
      this.log.error({ err, projectId, containerId, workDir }, 'schema_reapply_post_refine_failed_open');
    }
  }

  /**
   * The branch DSN already persisted in the workspace's `.env.local`, without a
   * Neon API round-trip. Shared by the admin-content resume fast path and the
   * schema-marker freshness probe (both need "the DSN that's already on disk",
   * never "go ask Neon again"). Returns null when the file has no DSN.
   */
  private async readDsnFromEnvFile(
    exec: (cmd: string) => Promise<string>,
    workDir: string,
  ): Promise<string | null> {
    const dsn = (
      await exec(
        `grep -m1 '^DATABASE_URL=' ${workDir}/.env.local 2>/dev/null | ` +
          `sed "s/^DATABASE_URL=//; s/^'//; s/'$//" || true`,
      ).catch(() => '')
    ).trim();
    return dsn.startsWith('postgres') ? dsn : null;
  }

  /**
   * Admin-content provisioning for the resume fast path, using the DSN already
   * persisted in the workspace's `.env.local` instead of asking Neon again.
   * Silent no-op when the panel is off or the file carries no DSN.
   */
  private async provisionAdminContentFromEnvFile(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    workDir: string,
  ): Promise<void> {
    if (!this.config.adminScaffold.enabled) return;
    const dsn = await this.readDsnFromEnvFile(exec, workDir);
    if (!dsn) return;
    await provisionAdminContent(
      { enabled: true, projectId, dsn, workDir },
      { exec, db: this.adminContentDb, log: this.log },
    ).catch((err: unknown) => {
      this.log.warn({ err, projectId }, 'admin_content_provision_threw');
      return undefined;
    });
  }

  /**
   * npm install + start the generated app's dev server, then wait for it to
   * respond. Returns the preview URL, or null if no dev-server strategy matched.
   * Best-effort — callers wrap in try/catch.
   *
   * `workDir` is the app workspace to boot from: `/app` for a single-engine run,
   * `/app/website` for the web app of a dual web+mobile run. Defaults to `/app`.
   */
  private async bootPreviewBestEffort(
    containerId: string,
    previewPort: number,
    projectId: string,
    workDir = '/app',
    // RESUME fast paths. When true (only the hydrateAndBootPreview resume caller
    // passes it), the boot skips work that generation already did on this exact,
    // unchanged code — node_modules materialize/chmod (run off the read-only
    // template symlink), the idempotent import/tailwind heals, and the Neon schema
    // push when the schema hash is unchanged — cutting the 4-5 min resume stall.
    resume = false,
    // Host-published backend port (container :5000). Present for ANY run that may
    // carry a companion backend (<workDir>/server) — a greenfield full-stack mobile
    // app, or a partial/extend run for either backend pairing: when that folder
    // exists we provision its DB, write the app's API base URL, and boot it on :5000.
    backendPort?: number,
    // D6: promote that backend to the longer-lived tier (partial/extend runs only).
    liveBackendTier = false,
    // Which preview LANE this boot owns. Everything else about the boot — deps,
    // heals, supervisor, readiness — is identical; the lane only decides which
    // container port the dev server binds, which ContainerState fields the live
    // registration writes, and which public host the returned URL points at.
    //   'web'    — container :3000 → `port` / `previewUrl` → `<projectId>` host.
    //   'mobile' — container :3001 → `mobilePort` / `mobilePreviewUrl`
    //              → `mobile-<projectId>` host. DUAL web+mobile projects only.
    lane: PreviewLane = 'web',
    /**
     * Bypass the double-start guard below and relaunch even though the port is
     * answering.
     *
     * The guard exists to stop us restarting a HEALTHY server. Its test is
     * `GET / < 500`, which is exactly what a LIVE-BUT-STALE server returns: a
     * refinement changed `next.config.mjs` or a dependency, Next read that file
     * once at startup and will never read it again, and the process keeps
     * cheerfully serving the old behaviour. Without this flag the one caller
     * that has positive evidence a restart is required — the changed-path
     * classifier in `dev-server-restart.ts` — is silently turned into a no-op
     * by a guard designed for the opposite situation.
     */
    forceRestart = false,
    /**
     * Fires once, right after `provisionAppDatabase` resolves, with whatever it
     * decided about THIS boot's database — additive and purely observational
     * (never gates anything in this function). Added (night3/admin-db-precedence,
     * 2026-08-05) so `finalizeGeneration`'s web-lane boot can carry the outcome
     * out to `runGenerationInWarmContainer`'s return value and, from there, to
     * the route's post-generation summary — which otherwise has no way to know
     * whether an admin-panel build actually got a real database. Every other
     * caller of this function simply never passes it.
     */
    onDbProvisionOutcome?: (outcome: {
      /** `null` = not known, because a concurrent worker held the provisioning lock. */
      dbProvisioned: boolean | null;
      seedPending: boolean;
    }) => void,
    /**
     * Whether to BLOCK until the dev server actually answers, or return as soon
     * as it has been launched.
     *
     * True everywhere except a wake. A generation must not report a finished
     * preview over a server that is still compiling — the user is watching that
     * build happen, and the URL is the result.
     *
     * A WAKE is the opposite case, and ADR-0003 has the measurement: the whole
     * platform side of a resume is 931 ms, and `devserver_ready` is 94 s of a
     * 96.7 s wake. Blocking on it means "your workspace is awake" takes a minute
     * and a half to say. The proxy already serves a self-refreshing interstitial
     * for an unreachable upstream and kicks a heal, which is exactly the state a
     * just-launched dev server is in — so the wake returns in about a second and
     * the interstitial covers the compile.
     */
    awaitDevServer = true,
  ): Promise<string | null> {
    const internalPort = lane === 'mobile' ? MOBILE_DEV_SERVER_PORT : 3000;
    // Build the lane's public URL from its own host + host-published port.
    const laneUrl = (port: number): string =>
      (lane === 'mobile' ? buildMobilePreviewUrl : buildPreviewUrl)(projectId, port, {
        hostSuffix: this.config.preview.hostSuffix,
        publicScheme: this.config.preview.publicScheme,
        previewBaseUrl: this.config.docker.previewBaseUrl,
        previewHost: this.config.docker.previewHost,
      });
    // THE ADDRESS THE PROXY DIALS.
    //
    // When nothing has registered an explicit preview target, the proxy
    // SYNTHESIZES one from this ContainerState — and the host it dials is
    // `containerIp`, defaulting to `127.0.0.1` when the field is absent
    // (preview-proxy.server.ts). Inside the API container 127.0.0.1:3000 is the
    // API ITSELF, so an absent field does not fail loudly: the proxy dials
    // core-services, core-services has no `GET /`, and the user is shown
    // `{"message":"Route GET:/ not found"}` over a dev server that was healthy
    // the whole time.
    //
    // `provisionDevWorkspace` has always written this field — T046 added it
    // there and its own log entry says "the one thing it does that generation
    // does not" — so the dev route's previews worked and NO generation's ever
    // did. Every ContainerState write in this function goes through `laneState`,
    // so resolving the host once here and merging it in fixes all three: the
    // skip-reboot fast path, the launch-and-return wake, and the ready-blocking
    // generation path.
    //
    // Resolved per boot rather than stored anywhere longer-lived, because a
    // container's bridge IP is only true while that container is up — the same
    // reason the proxy's own comment says the synthesized target must always
    // describe the container that exists right now.
    const containerIp = await this.reachableHost(containerId);
    // The lane's slice of ContainerState. Written through setState, which MERGES —
    // so registering the mobile lane never clobbers the web lane's `port`, and the
    // proxy can resolve both hosts for the same project at the same time.
    const laneState = (port: number): Partial<ContainerState> => ({
      containerIp,
      ...(lane === 'mobile'
        ? { mobilePort: port, mobilePreviewUrl: laneUrl(port), mobileLane: 'ready' }
        : { port }),
    });
    // P2 — DOUBLE-START GUARD. The engine boots its own dev server on the preview
    // port during codegen self-verify, and the P1 probe may already have
    // published it. If that server is ALREADY serving (<500), the whole kill +
    // reinstall + heal + relaunch + 180s readiness cycle below would needlessly
    // restart a healthy server (the user-observed "dev server started again") —
    // and if GET / already answers <500 then the exact failures those heals
    // target aren't present. So just (re)confirm the registration and return.
    // Best-effort: any probe error falls through to the normal full boot. (On
    // RESUME nothing is listening yet, so the probe fails fast and the full boot
    // runs as before.)
    if (!forceRestart && (await this.probePreviewPortHealthy(containerIp, previewPort))) {
      // A DB-backed app must NOT take this fast skip-reboot path on first boot:
      // the server answering may be the engine's own codegen self-verify dev
      // server, which booted WITHOUT DATABASE_URL (a scrubbed platform secret)
      // and BEFORE the schema was pushed to the Neon branch — so GET / is <500
      // yet every DB route 500s. Fall through to provision the branch (+ write
      // .env.local) and reboot cleanly so the server that ends up serving has the
      // DSN and the tables exist. Static apps keep the cheap skip-reboot path.
      // A web DB app keeps its schema at (lib|src)/db/schema.ts; a full-stack
      // MOBILE app keeps the companion backend's schema at server/src/db/schema.ts.
      // Detect ANY so a mobile+backend app (and a web-db app whose schema lives at
      // lib/db/) also falls through to the full boot — otherwise a healthy Expo app
      // (its own dev server already answering) skips bootMobileBackendBestEffort
      // entirely: no EXPO_PUBLIC_API_URL, no DB push, no backend on :5000, so every
      // data screen 500s ("backend will be up when the project is there").
      //
      // An EXPO app must not take it either, for a sharper reason: `GET / <500` is
      // NOT evidence that an Expo web preview works. Expo server-renders the HTML,
      // so the page answers 200 even when its JS bundle 404s — which is exactly what
      // happens while `main` still points at `expo-router/entry` inside the
      // symlinked template (see ensureExpoProjectLocalEntry). The app then LOOKS
      // rendered but no JavaScript ever runs, so nothing in it can be clicked. Fall
      // through to the full boot so the entry heal runs and Metro restarts on it.
      const probe = await this.makeExec(containerId)(
        `if grep -qs pgTable ${workDir}/lib/db/schema.ts ${workDir}/src/db/schema.ts ${workDir}/server/src/db/schema.ts; ` +
          `then echo DB; fi; ` +
          `if grep -qs '"expo"' ${workDir}/package.json; then echo EXPO; fi; echo PROBE_OK`,
      );
      const isDbApp = probe.includes('DB');
      const isExpo = probe.includes('EXPO');
      if (!isDbApp && !isExpo) {
        this.log.info(
          { projectId, containerId, previewPort, workDir, lane },
          'preview_already_healthy_skip_reboot',
        );
        try {
          await this.container.setState(projectId, {
            status: 'running',
            containerId,
            ...laneState(previewPort),
          });
        } catch (err) {
          this.log.warn({ err, projectId, containerId, previewPort, lane }, 'preview_port_register_failed');
        }
        return laneUrl(previewPort);
      }
      this.log.info(
        { projectId, containerId, previewPort, workDir, isDbApp, isExpo, lane },
        'preview_db_app_full_boot_despite_healthy',
      );
    }
    // Run every preview-boot exec as the workspace owner — anton for an Anton
    // (web) run, dax for a Dax (Expo/mobile) run — NOT root. The container drops
    // CAP_KILL, so a root exec can neither signal the engine's leftover dev
    // server nor `npm install` into the engine-owned /app. See makeExec.
    const user = await this.detectWorkspaceUser(containerId);
    const exec = this.makeExec(containerId, user);
    // RESUME/REFINE PARITY: re-own the workspace to the dev-server user BEFORE any
    // materialize / npm install / boot. On RESUME the volume is restored into /app
    // by a ROOT helper container (volume.service.hydrateWorkspace), so /app — and
    // any node_modules rebuilt under a root-owned tree — can land root-owned. The
    // dev server then runs as `user` (anton/dax) and cannot even TRAVERSE into a
    // root-owned node_modules to exec its binary → `sh: 1: next: Permission denied`
    // (EACCES). The exec-bit chmod further down fixes FILE modes but not the
    // directory OWNERSHIP/traversal, which is the actual gap a resumed preview hits
    // while generation (engine already owns /app) does not. chown's default (-P)
    // does NOT follow the baked-template node_modules symlink, so the read-only
    // /opt/templates tree is never touched.
    //
    // This chown was a NO-OP until T042 (CapDrop:ALL meant uid 0 could not
    // chown, and `2>/dev/null || true` swallowed the EPERM). The sandbox now
    // holds CAP_CHOWN, so it works — but it should find nothing to do, because
    // /app has a single owner and the agent creates its files as that user. Keep
    // it as a cheap safety net for anything a template copy leaves root-owned;
    // do NOT let it become the thing that establishes ownership. If a permission
    // bug in here tempts you toward a broader root chown, the bug is upstream:
    // something is running as the wrong user.
    const rootExec = this.makeExec(containerId);
    await rootExec(`chown -R ${user}:${user} ${workDir} 2>/dev/null || true`);
    // RESUME FAST PATH: seed node_modules from the closest baked template when
    // it's ABSENT — a resumed /app has none (node_modules is excluded from the
    // project volume). stageStarterTemplate does this symlink at GENERATION but
    // the resume path never runs it, so a resumed preview otherwise falls through
    // to a FULL `npm install` (the multi-minute cost the user sees as "preview
    // takes 4-5 min"). Symlinking to the matching template's baked node_modules
    // turns the install below into a fast DELTA reconcile (materialize copies the
    // symlink to a real dir first). Best-effort — a miss just leaves the
    // full-install path intact.
    await this.seedResumeNodeModulesFromTemplate(exec, workDir);
    // TEMPLATE-BACKED FAST PATH (both generation AND resume). `node_modules` is a
    // symlink to the read-only baked template — put there by stageStarterTemplate
    // at generation, or by the seed above on resume. When every declared
    // dependency already resolves against it, the dev server (next/vite/expo
    // write only into /app: .next / .expo) needs no writable node_modules at all,
    // so skip the materialize, the blanket reconcile install, and the recursive
    // chmod and run straight off the symlink. When a few packages ARE missing they
    // are installed into their own prefix and spliced into a per-package symlink
    // farm over the template (resume-deps.ts + reconcileResumeNodeModules) — an
    // ordinary complete node_modules that Next/webpack and Metro resolve with no
    // config.
    //
    // This used to be gated on `resume`, which meant EVERY generation paid
    // materializeNodeModulesIfSymlinked's `cp -a` of the whole baked tree —
    // measured at 33 s on a standard template and 85 s on the 3D one, all of it
    // gVisor-taxed syscalls, before the preview could even start compiling. The
    // reconcile makes that copy the exception rather than the rule; the copy is
    // still the fallback for anything we cannot reproduce faithfully (unparseable
    // package.json, non-semver spec, SDK-pinned Expo web dep, absurd delta).
    const depsReady = await this.timedStep(projectId, 'deps_reconcile', resume, () =>
      this.reconcileResumeNodeModules(exec, projectId, workDir),
    );
    // Materialize a symlinked node_modules BEFORE any npm install. The seeded
    // template symlinks /app/node_modules → the read-only baked
    // /opt/templates/<id>/node_modules. A targeted `npm install` (ensureCompatible-
    // Deps / the blanket reconcile) can't write through the symlink to the
    // read-only target, so npm CLOBBERS the symlink with a partial real dir —
    // losing next/react/all baked packages, so the dev server can't start
    // (`next: Permission denied`/not found → preview_boot_failed). Replacing the
    // symlink with a real copy first gives npm a real, complete node_modules to
    // add to. No-op when it isn't a symlink.
    //
    // WHY THIS IS STILL `cp -a` AND NOT A SYMLINK FARM. This branch is reached
    // only when the reconcile above DECLINED, i.e. precisely the case where a real
    // blanket `npm install` has to run next. npm's reify replaces a top-level
    // package that is a symlink with a registry install (a link and a registry
    // node never compare equal in arborist's tree diff), so an install over a farm
    // re-downloads the entire tree in a sandbox whose egress is allowlisted — the
    // failure mode this repo already documents for the heal path further down. The
    // farm is the right answer whenever no npm install follows, which is what the
    // reconcile now delivers for the overwhelming majority of runs.
    if (!depsReady) {
      await this.materializeNodeModulesIfSymlinked(exec, workDir);
    }
    // Template-first: skip the blanket reconcile install when the workspace was
    // seeded from the baked catalog template (node_modules already present from
    // the image layer). The targeted missing-import install below still fetches
    // any genuinely-absent package, so a rare new dep is covered without paying
    // the full install. The marker is web-only, so mobile-lane runs are
    // unaffected.
    //
    // CRITICAL: this must NOT fire when node_modules is actually MISSING. On
    // RESUME the workspace is rehydrated from the project volume, which EXCLUDES
    // node_modules (dehydrateWorkspace in volume.service), yet the root
    // `.anton-template` marker DOES survive into the volume. Trusting the marker
    // alone then skips the only step that rebuilds node_modules, leaving /app
    // with no node_modules at all → the dev-server binary (`next`/`vite`/...) is
    // unresolvable → `sh: next: Permission denied` (EACCES) and the preview
    // never boots. So honour the marker only when the dev-server bins are
    // genuinely present; otherwise fall through to the install, which recreates
    // node_modules (with executable shims) — and the chmod below re-arms them.
    if (!depsReady) {
      const nodeModulesReady =
        (
          await exec(
            `test -d ${workDir}/node_modules/.bin && ls -1 ${workDir}/node_modules/.bin 2>/dev/null | head -1 | grep -q . && echo y || echo n`,
          )
        ).trim() === 'y';
      const templateFirst =
        nodeModulesReady &&
        (await exec(`test -f ${workDir}/.anton-template && echo y || echo n`)).trim() === 'y';
      if (templateFirst) {
        this.log.info({ projectId }, 'preview_template_first_skip_install');
      } else {
        this.log.info({ projectId, nodeModulesReady }, 'preview_install_deps');
        await exec(`cd ${workDir} && npm install --prefer-offline 2>&1 | tail -10`);
      }
    }

    // Restore exec bits on the dev-server binaries BEFORE we try to spawn one.
    // A node_modules tree that was hydrated/copied through a path that dropped
    // mode bits leaves node_modules/.bin/next non-executable, so `npm run dev`
    // dies instantly with `sh: 1: next: Permission denied` (EACCES) and the
    // preview boot then times out.
    //
    // Run this AS THE WORKSPACE USER, not root. It used to use `rootExec` on the
    // reasoning that "a root exec can always set the bits". That is false in this
    // container, so the block was a guaranteed no-op — it never restored a single
    // mode bit, and its `2>/dev/null` hid that completely. Three separate reasons,
    // any one of which is sufficient:
    //
    //   1. `chmod` requires you to OWN the file or hold CAP_FOWNER. The sandbox
    //      runs CapDrop:ALL (container-launcher.ts / container.service.ts), so uid
    //      0 here has no CAP_FOWNER and cannot chmod an astra-owned tree.
    //   2. When node_modules is still the astra-owned SYMLINK into the baked
    //      template, /app is mode 1777 (sticky, world-writable) and
    //      fs.protected_symlinks refuses to let root follow a symlink it does not
    //      own in a directory it does not own — the same EACCES documented in
    //      clean-build-gate-exec-identity.test.ts.
    //   3. Root holds no CAP_DAC_OVERRIDE either, so it cannot brute-force past
    //      either of the above.
    //
    // The workspace user has none of these problems, because it OWNS the tree:
    // everything that can produce node_modules on this path runs as that user —
    // materializeNodeModulesIfSymlinked's `cp -a` (a non-root copy takes the
    // copier's ownership) and the `npm install` above, both through `exec`. The
    // original premise, that a resumed node_modules "can land root-owned" from the
    // root hydrate helper, cannot happen: node_modules is EXCLUDED from the
    // project volume (dehydrateWorkspace), so hydrate never creates one.
    //
    // Not deleted, even though `cp -a` preserves modes and npm sets its own: this
    // is the backstop for a tree that came through some path that dropped the bits,
    // and as the owner it is now a cheap, idempotent operation that actually works.
    //
    // `find -L` FOLLOWS the .bin symlinks to their real targets (a plain
    // `chmod node_modules/.bin/*` misses anything the glob doesn't match), and
    // `chmod -R a+rX` grants traversal (x on dirs) + read to every user so the
    // runner can descend, with capital X adding x only to dirs and
    // already-executable files rather than to data files.
    //
    // GUARDED ON `! -L`: materialize runs under this same `!depsReady` branch and
    // normally leaves a real directory, but if it declined or failed, node_modules
    // is still the symlink into the SHARED READ-ONLY baked template. As the owner
    // of that link the workspace user CAN now follow it — so without this guard
    // the recursive chmod would walk a 478 MB tree it must not modify, burning
    // gVisor-taxed syscalls to collect EPERM on every file.
    if (!depsReady) {
      await exec(
        `cd ${workDir} 2>/dev/null && ` +
          // Both chmods inside the `if` — a `;` between them would leave the
          // recursive one running unguarded, which is the expensive half.
          `if [ ! -L node_modules ]; then ` +
          `find -L node_modules/.bin -type f -exec chmod +x {} + 2>/dev/null; ` +
          `chmod -R a+rX node_modules 2>/dev/null; ` +
          `fi; true`,
      );
    }

    // Kill any dev server the engine left running — Anton/Dax boot one during
    // codegen to self-verify, and a leftover would squat the preview port so
    // core-services' own server can't bind and we'd poll a stale, broken build.
    // `pkill -9 node` (run as the engine user) covers next/vite AND expo/metro.
    //
    // MOBILE LANE: this blanket kill is FATAL here. The dual mobile boot runs
    // AFTER the website's dev server is already live on :3000, and `pkill -9 node`
    // would take it straight back down — trading one working preview for another
    // instead of ending up with two. Narrow it to this lane's own leftovers,
    // matched by the port that appears verbatim in the Expo argv
    // (`expo start --web --port 3001`) and in the supervisor's workDir argument.
    // Nothing else in the container matches either pattern.
    //
    // TERM BEFORE KILL on the supervisor. `pkill -9` on dev-server.sh cannot be
    // trapped, so its cleanup never runs and the dev server it was supervising
    // is ORPHANED — still holding the port, owned by nobody, which is what the
    // next launch then EADDRINUSE-loops against. SIGTERM lets the supervisor
    // take its child down with it and drop its lock; the -9 a second later is
    // the backstop for a supervisor that ignored it. Killing the supervisor
    // FIRST also closes the window where it notices its child died and helpfully
    // restarts it after we just killed it.
    await exec(
      lane === 'mobile'
        ? `pkill -TERM -f 'dev-server.sh ${workDir} ' 2>/dev/null; sleep 1; ` +
            `pkill -9 -f 'dev-server.sh ${workDir} ' 2>/dev/null; ` +
            `pkill -9 -f 'expo start --web --port ${internalPort}' 2>/dev/null; true`
        : 'pkill -9 -f next 2>/dev/null; pkill -9 -f vite 2>/dev/null; pkill -9 -f expo 2>/dev/null; pkill -9 node 2>/dev/null; true',
    );
    // Deterministically install every bare import the app actually uses but that
    // isn't in node_modules (e.g. a frontend run that imports `zustand` but never
    // lists it in package.json), pinning known breaking-major packages to a
    // compatible version. This fixes the dependency BEFORE the dev server starts,
    // so it boots clean; the readiness-wait heal below stays as a backstop.
    //
    // GENERATION always runs this — undeclared bare imports are a generated-code
    // problem, and it is the only pass that catches them before first compile.
    // RESUME on the fast path skips it: that code already booted once, so there is
    // nothing new to discover and the scan would be pure cost.
    //
    // `viaDelta` is the routing switch. When the tree is template-backed (the
    // reconcile succeeded), node_modules is a symlink/farm over the READ-ONLY
    // template and an `npm install` inside /app would reify over it — so the scan
    // only REPORTS what is missing and the install goes through the delta prefix +
    // farm re-splice instead. When the tree is a real materialized copy the
    // in-container install is used exactly as before.
    if (!depsReady || !resume) {
      await this.ensureCompatibleDeps(exec, projectId, containerId, workDir, depsReady);
    }
    // Push the generated Drizzle schema to the app's own Neon branch and write
    // the branch DSN into .env.local BEFORE the dev server starts, so DB tables
    // exist and `next dev` connects to the app's own database. Without this the
    // branch is an empty copy of its parent and every DB route 500s with
    // `relation "<table>" does not exist`. No-op for a static (no-schema) app;
    // best-effort (see provisionAppDatabase). Runs as the workspace user so
    // .env.local lands owned by the dev-server user.
    //
    // SERIALIZED PER PROJECT. Two boots of the same project can overlap in the
    // PM2 cluster (a resume landing on one worker while a generation's finalize
    // boots on another), and they would both be rewriting the same `.env.local`
    // and pushing the same schema. The advisory lock makes the loser a clean
    // no-op — but it reports `dbProvisioned: null`, NOT false: "another worker is
    // provisioning this right now" is not evidence that provisioning failed, and
    // the post-generation summary reads this field.
    const dbProvision = await this.timedStep(
      projectId,
      'provision_app_db',
      resume,
      async () => {
        const outcome = await this.container.withProjectLock('app-db-provision', projectId, () =>
          this.provisionAppDatabase(exec, projectId, workDir, resume),
        );
        if (outcome.ran) return outcome.value;
        this.log.warn({ projectId, workDir }, 'db_provision_skipped_lock_contended');
        return {
          seedPending: false,
          dbProvisioned: null as boolean | null,
          envInjected: null as boolean | null,
        };
      },
      // The step is a FAILURE when the DSN did not reach the app's environment,
      // however well the Neon side went. `null` (nothing to write, or a resume
      // that proved it was already there) is not a failure.
      (r) => r.envInjected !== false,
    );
    onDbProvisionOutcome?.(dbProvision);
    // Companion API backend (<workDir>/server): provision its DB, write the app's
    // API base URL, and boot it on :5000. Platform-AGNOSTIC — it lives here rather
    // than inside the Expo branch below because a pairing-A extend run stages the
    // same `server/` workspace into a WEB repo, and the function already self-gates
    // on `test -f <workDir>/server/package.json`, so a project without one is a
    // no-op. Runs BEFORE the dev server launches: Expo inlines EXPO_PUBLIC_* and
    // Next.js inlines NEXT_PUBLIC_* at bundle time, so the URL must exist first.
    // Best-effort — a backend failure must not stop the app preview.
    //
    // MOBILE LANE EXCEPTION: a container has exactly ONE :5000, and the web lane of
    // the same dual project already ran this for /app/website. Running it again for
    // /app/mobile-app would `pkill` the website's backend and take the port — so the
    // dual mobile app deliberately does NOT get its own companion backend here. That
    // matches today's behaviour (dual mobile had no preview at all), and the app
    // still reaches the project's ONE backend through the shared `api-<id>` lane.
    if (lane !== 'mobile') {
      await this.bootMobileBackendBestEffort(
        exec,
        containerId,
        projectId,
        workDir,
        backendPort,
        resume,
        liveBackendTier,
      );
    } else {
      // …but it STILL NEEDS THE URL. Skipping the boot skipped step 1 with it, so
      // the dual mobile app was bundled with no EXPO_PUBLIC_API_URL at all: every
      // `apiFetch` in it resolved against nothing while the shared backend sat
      // healthy on its own lane. Metro inlines EXPO_PUBLIC_* at bundle time, so
      // this must land before the dev server starts — same ordering constraint,
      // just without the pkill/relaunch that the exception exists to avoid.
      // Self-gating on the WEB lane's `server/`: no shared backend, no URL.
      await this.writeCompanionApiEnv(exec, projectId, workDir, backendPort, DUAL_WEB_DIR);
    }
    // Heal broken @/ imports (wrong casing / missing modules) BEFORE boot — the
    // #1 cause of a dev-server 500 / blank preview on the case-sensitive Linux
    // container (the generator's imports compile on case-insensitive macOS).
    // On resume the code was already healed at generation time, so these idempotent
    // passes are pure no-op cost — skip them.
    if (!resume) {
      await this.healGeneratedImports(exec, projectId, containerId, workDir);
      // Heal a Tailwind v4 globals.css that @apply-s colour utilities (border-border,
      // bg-background, ...) without an @theme block — the other common preview 500.
      await this.healTailwindV4Theme(exec, projectId, containerId, workDir);
    }

    // An Expo (React Native) app has no `dev` script — chooseDevServer would
    // pick `npm start` (= `expo start`, which binds Metro on 8081 with NO
    // browsable page on 3000). Serve the web build on :3000 via `expo start
    // --web` instead. The web deps (react-dom, react-native-web,
    // @expo/metro-runtime) ship in the Expo scaffold. CI=1 → non-interactive.
    let strategy: DevServerStrategy;
    let framework: FrameworkHint = 'react';
    // Hoisted out of the `if` so the readiness budget below can be chosen per
    // lane: Metro's cold-bundle distribution is nothing like Next/Vite's.
    const isExpo = await this.isExpoApp(exec, workDir);
    if (isExpo) {
      // (The companion backend was already booted above — it is not Expo-specific.)
      // Resume only: drop any stale `.expo` restored from the volume. Historically
      // the dehydrate zip excluded `.next` but NOT `.expo`, so a mobile project's
      // Metro cache + `packager-info.json` (which pins the PREVIOUS container's
      // dev-server host/port) rode the volume across a stop→resume. `expo start
      // --web` then read that stale state in the fresh container and served a
      // blank bundle. Nuke it so Metro rebuilds clean; the dehydrate now also
      // excludes `.expo`, so new volumes never carry it. Cheap (Metro rebuilds).
      // Point `main` at a project-local entry file BEFORE Metro starts. The
      // templates ship `"main": "expo-router/entry"`, which resolves through the
      // node_modules symlink into the baked template — OUTSIDE the project root — so
      // Metro emits a bundle URL that escapes the root and 404s. The page still
      // server-renders, so the app looks fine while no JS ever runs and nothing can
      // be clicked. Runs on BOTH generation and resume: the broken `main` is baked
      // into the template, so it is present on first boot and persists in the volume.
      const entryHealed = await this.ensureExpoProjectLocalEntry(exec, projectId, containerId, workDir);
      if (resume || entryHealed) {
        // Resume: drop any stale `.expo` restored from the volume. Historically the
        // dehydrate zip excluded `.next` but NOT `.expo`, so a mobile project's Metro
        // cache + `packager-info.json` (which pins the PREVIOUS container's
        // dev-server host/port) rode the volume across a stop→resume. `expo start
        // --web` then read that stale state in the fresh container and served a blank
        // bundle. Nuke it so Metro rebuilds clean; the dehydrate now also excludes
        // `.expo`, so new volumes never carry it. Cheap (Metro rebuilds).
        //
        // entryHealed: the cache also holds the entry resolved on the PREVIOUS boot,
        // which is the escaping path we just fixed — serving it would re-emit the
        // 404ing bundle URL, so the heal only takes effect once the cache is dropped.
        await exec(`rm -rf ${workDir}/.expo`).catch(() => undefined);
      }
      if (!resume) {
        // Ensure "/" opens the tab navigator, not a leftover starter index that
        // shadows the real `app/(tabs)/index.tsx` home.
        await this.healExpoEntryRoute(exec, projectId, containerId, workDir);
      }
      // EXPO_OFFLINE=1 is REQUIRED here. On every `expo start`, the Expo CLI
      // fetches its native-module version map from api.expo.dev to run a
      // dependency-version doctor check (validateDependenciesVersionsAsync →
      // getNativeModuleVersionsAsync → fetch). The sandbox's Squid egress
      // allowlist blocks that host, so the fetch throws `TypeError: fetch failed`
      // and `expo start` exits rc=1 in a crash-restart loop — nothing ever binds
      // :3000 and the preview proxy 503s forever (ECONNREFUSED). Offline mode
      // makes the CLI use the version data bundled in the installed `expo`
      // package instead of the network, so the doctor check no longer needs
      // api.expo.dev. Metro bundles from local node_modules (no network), so the
      // web preview serves fully offline. CI=1 keeps it non-interactive.
      //
      // Ensure the web deps too (react-native-web + react-dom +
      // @expo/metro-runtime) — `expo start --web` needs them and a native-first
      // generated app can omit them. In offline mode `expo install` resolves the
      // SDK-compatible versions from bundled data, then installs from the npm
      // registry (which IS allowed). Best-effort: a no-op when already present.
      // On the resume fast path the deps reconcile already verified the web-preview
      // trio resolves (a missing one forces the full path precisely because only
      // `expo install` knows the SDK-correct version), so skip this install — it
      // would clobber the read-only template symlink.
      if (!depsReady) {
        this.log.info({ projectId, containerId, workDir }, 'preview_expo_web_ensure_deps');
        await exec(
          `cd ${workDir} && CI=1 EXPO_NO_TELEMETRY=1 EXPO_OFFLINE=1 npx expo install react-native-web react-dom @expo/metro-runtime 2>&1 | tail -8`,
        ).catch((err: unknown) => {
          this.log.warn({ err, projectId, containerId }, 'preview_expo_web_ensure_deps_failed');
          return '';
        });
      }
      // FIX-1b — redirect Metro's transform cache OFF the container's ephemeral
      // /tmp and INTO the project tree. Metro's default `FileStore` roots at
      // `os.tmpdir()/metro-cache` (the mobile-expo template's metro.config.js
      // never overrides `cacheStores`), and Node's `os.tmpdir()` resolves
      // `TMPDIR` when set — so pointing it at `<workDir>/.metro-cache` makes
      // Metro cache THERE instead, with no metro.config.js / new dependency
      // required. `<workDir>/.metro-cache` is what volume.service.ts's
      // buildMetroCachePreserveScript now persists across dehydrate/hydrate
      // (capped, mirroring `.next/cache` — see FIX-R), so a resumed container
      // gets a WARM Metro cache instead of re-transforming every module from
      // scratch on every resume. `mkdir -p` first: TMPDIR must exist for
      // downstream writers, and re-running it on a supervised restart is a
      // no-op. Scoped to this one `env`-prefixed launch — never exported to the
      // rest of the container's execs.
      strategy = {
        command:
          `mkdir -p ${workDir}/.metro-cache && ` +
          `CI=1 EXPO_NO_TELEMETRY=1 EXPO_OFFLINE=1 TMPDIR=${workDir}/.metro-cache ` +
          `nohup npx expo start --web --port ${internalPort} > ${workDir}/.expo-web.log 2>&1 &`,
        cwd: workDir,
        expectedPort: internalPort,
        label: 'npm-dev',
      };
      // Expo web build (react-native-web) has no Next/Vite health path — the
      // GET / gate is authoritative.
      framework = 'react';
      this.log.info({ projectId, containerId, user, workDir, lane, internalPort }, 'preview_expo_web');
    } else if (lane === 'mobile') {
      // The mobile lane exists to run a SECOND server beside the website's, and the
      // only strategy that can be retargeted off :3000 is the Expo one above. Every
      // other strategy chooseDevServer picks hard-binds :3000, so booting it here
      // would fight the website for the port and take BOTH previews down. A
      // /app/mobile-app that isn't an Expo app is a broken dual layout — skip the
      // lane, leave the web preview alone, and let the caller log the miss.
      this.log.warn({ projectId, containerId, workDir }, 'preview_mobile_lane_not_expo_skipped');
      return null;
    } else {
      const appInspect = await this.inspectAppDir(exec, workDir);
      // pinDevServerToInternalPort BEFORE retargeting the cwd: chooseDevServer emits
      // a bare `npm run dev` that merely ASSUMES the app binds :3000 — true for our
      // own Next templates, false for a user's imported Vite/CRA app, whose server
      // then listens on 5173 / on localhost only and is unreachable through the
      // host:previewPort → container:3000 publish. See the RC-A note on
      // pinDevServerToInternalPort.
      // ONE DETECTOR for the boot path and for the gates (T101). `detectStack`
      // produces its `devServer` by calling `chooseDevServer` itself, so this is
      // the same command for every workspace that booted before it existed —
      // including the fall-through to the inert `none` strategy for a workspace
      // nothing matches, which still throws WorkspaceNotBootableError below.
      // What it adds is a NAME for what this workspace is, in the same log line
      // as the strategy: `preview_no_strategy` used to say only that nothing
      // matched, which is the least useful moment to have no idea what you are
      // looking at.
      const detected = detectStack(appInspect);
      this.log.info(
        {
          projectId,
          containerId,
          workDir,
          lane,
          stack: detected.stack,
          why: detected.reason,
          recipe: describeRecipe(detected.verification),
        },
        'stack_detected',
      );
      strategy = this.retargetStrategyCwd(
        pinDevServerToInternalPort(detected.devServer, appInspect.packageJson),
        workDir,
      );
      framework = deriveFrameworkHint(strategy.label, appInspect.packageJson);
      // T12-B: an imported Vite app's own config can't know the proxied preview
      // hostname, so Vite's Host-header allowlist (>=5.4.12/6.0.9) blocks every
      // proxied request with its "Blocked request" page even though RC-A above
      // got the server listening on the right port. Patch the launch to accept
      // it — see applyDevServerAllowedHosts for the mechanism and why it's safe
      // for CRA / Next / static-html / no-vite repos too.
      const hostsPatch = applyDevServerAllowedHosts(strategy, appInspect.packageJson, appInspect.files, workDir);
      if (hostsPatch.configFile) {
        const { path, contents } = hostsPatch.configFile;
        const write =
          `cat > '${path.replace(/'/g, "'\\''")}' <<'__MD_VITE_ALLOWED_HOSTS_EOF__'\n` +
          `${contents}\n__MD_VITE_ALLOWED_HOSTS_EOF__\n`;
        try {
          await exec(write);
          // Only switch to the --config-pointing command once the file it points
          // at actually landed — launching with a dangling --config would fail
          // Vite outright, which is worse than leaving the host block in place.
          strategy = hostsPatch.strategy;
        } catch (err) {
          this.log.warn({ err, projectId, containerId, workDir, path }, 'preview_vite_allowed_hosts_write_failed');
        }
      } else {
        strategy = hostsPatch.strategy;
      }
    }
    if (!strategy.command || strategy.label === 'none') {
      this.log.warn({ projectId, containerId, workDir, lane }, 'preview_no_strategy');
      // A workspace with no bootable root is TERMINAL on both paths — nothing about
      // retrying or waiting changes it — and the swallowed `null` is exactly what
      // left the client refreshing "Starting your preview…" forever. Throw the
      // tagged signal for GENERATION too, not only resume: every generation caller
      // already wraps this in a try/catch, so a typed throw carries strictly more
      // information than a silent `null` (which is indistinguishable from "this
      // lane simply has no preview") and lets finalizeGeneration make the project
      // row terminal.
      throw new WorkspaceNotBootableError(projectId, workDir);
    }
    if (strategy.label === 'static-html') {
      const probe = (await exec('command -v python3 || echo missing')).trim();
      if (probe.endsWith('missing') || !probe) return null;
    }
    // Launch under the in-container supervisor (restart-on-crash) when the image
    // ships it; otherwise fall back to the legacy fire-and-forget launch so an
    // un-rebuilt warm image still previews.
    const launch = await this.launchSupervisedDevServer(exec, strategy);

    // Readiness wait WITH undeclared-dependency self-heal. AI codegen sometimes
    // imports a package it forgot to add to package.json (e.g. a frontend run
    // that imports `zustand` but never lists it — common when the agent exhausts
    // its budget before reconciling). `next dev` then boots fine but 500s every
    // request with "Module not found: Can't resolve 'X'". Whenever a 5xx names
    // such modules, `npm install` them and restart the dev server so the bundler
    // re-resolves, then keep polling; a healthy (<500) response wins. This MUST
    // span the WHOLE readiness window rather than run as a pre-step: on a cold,
    // heavy container the dev server can take well over a minute (npm install +
    // first compile) to first-respond with the error, so a short pre-poll misses
    // it. Package names are sanitised to a strict npm-name allowlist before they
    // reach the shell.
    const canHeal = strategy.label !== 'static-html';
    const readyOpts: {
      maxWaitMs: number;
      checkProcess: () => Promise<string>;
      healMissing?: (modules: string[]) => Promise<void>;
      healthPath?: string | null;
      progressProbe?: () => Promise<string>;
    } = {
      // FIX-A1 — the Expo lane gets its own (much larger) budget. See the
      // EXPO_READY_TIMEOUT_MS note: Metro cold-bundles through a symlinked
      // node_modules that sits outside its watched root, so 180s cut a WORKING
      // app off at 37.3% bundled in production run 2d464e3b.
      maxWaitMs: isExpo ? EXPO_READY_TIMEOUT_MS : DEV_SERVER_READY_TIMEOUT_MS,
      checkProcess: async () =>
        exec(
          "ps aux | grep -E '[n]ode|vite|next dev|npm run dev|expo|metro|python3 -m http.server' | head -20 || true",
        ),
      // FIX-A2 — the bundler's own log is the progress signal. Metro writes its
      // "Web Bundling … NN%" line into `.expo-web.log`; every other strategy
      // writes to `.dev.log`. A tail that keeps changing means the lane is slow,
      // not dead, and earns a bounded grace extension instead of a terminal throw.
      progressProbe: async () =>
        exec(
          `tail -c 600 ${workDir}/${isExpo ? '.expo-web.log' : '.dev.log'} 2>/dev/null || true`,
        ),
      // Framework-aware second gate (TASK 1.2): for Next/Vite, GET / <500 alone
      // can pass on a still-compiling shell — also require the framework health
      // path before declaring the preview ready.
      //
      // On RESUME the code is known-good (it already served at generation time), so
      // drop the strict second gate and publish the preview the instant GET / answers
      // <500 — the proxy tolerates a brief compiling-state 503 and the user sees the
      // preview far sooner instead of waiting out the full first compile.
      healthPath: resume ? null : appHealthPath(framework),
    };
    if (canHeal) {
      readyOpts.healMissing = async (mods: string[]) => {
        // Install each missing package at its pinned-compatible version when
        // we know one (e.g. zustand@4.5.5), else `latest`. A bare install of
        // `latest` can pull a new major that breaks the generated API.
        const specs = mods.map((m) =>
          PINNED_HEAL_DEP_VERSIONS[m] ? `${m}@${PINNED_HEAL_DEP_VERSIONS[m]}` : m,
        );
        this.log.warn({ projectId, containerId, missing: mods, specs }, 'preview_healing_missing_modules');
        // On the template-backed fast path node_modules is a symlink farm over the
        // READ-ONLY baked template, so an `npm install` here would reify over it —
        // npm replaces what it can't write through with a partial real directory,
        // losing next/react and killing the very dev server we are healing. Route
        // the heal through the delta prefix + re-splice the farm instead. Falls
        // through to the plain install only when the farm isn't in play (the full
        // materialized path). This now covers generation as well as resume.
        if (depsReady && (await this.installResumeDeltaPackages(exec, projectId, workDir, specs))) {
          this.log.info({ projectId, specs }, 'preview_heal_via_resume_delta');
        } else {
          await exec(`cd ${strategy.cwd} && npm install ${specs.join(' ')} 2>&1 | tail -5`);
        }
        // Restart ONLY this lane's dev server. The unqualified `pkill -f expo`
        // here used to be harmless because a container ran exactly one dev
        // server; in a DUAL project it would reach across and kill the OTHER
        // lane's Expo/Metro while healing the website. Both patterns below are
        // port-qualified or dir-qualified, so each lane only signals its own.
        await exec(
          lane === 'mobile'
            ? `pkill -f 'expo start --web --port ${internalPort}' 2>/dev/null; true`
            : "pkill -f 'next dev' 2>/dev/null; pkill -f 'next-server' 2>/dev/null; " +
                "pkill -f 'npm run dev' 2>/dev/null; pkill -f vite 2>/dev/null; " +
                "pkill -f 'expo start --web --port 3000' 2>/dev/null; true",
        );
        await new Promise((r) => setTimeout(r, 2000));
        // Under supervision the pkill above already triggers an automatic restart
        // (the supervisor re-reads the cmd file and relaunches), so a manual
        // re-exec would spawn a duplicate that races to bind :3000. Only re-launch
        // ourselves on the legacy fire-and-forget path.
        if (!launch.supervised) {
          await exec(`cd ${strategy.cwd} && ${strategy.command}`);
        }
      };
    }
    const devServerHost = await this.reachableHost(containerId);
    const waitReady = (): Promise<unknown> =>
      this.timedStep(projectId, 'devserver_ready', resume, () =>
        this.waitForDevServerReady(devServerHost, previewPort, readyOpts),
      );

    /**
     * Everything that can only happen once the dev server actually answers.
     * Extracted so the wake path can run it LATER, in the background, rather
     * than not at all.
     */
    const afterReady = async (): Promise<void> => {
      // AUTO-SEED (FIX-G part c). A verified-empty database and a verified-applied
      // schema look identical from the outside: the generated loaders all
      // `catch { return [] }`, so an app whose tables exist but hold no rows renders
      // as a polished, completely empty product. The scaffold documents an
      // `app/seed/route.ts` convention (see the web-crud-db AGENTS.md) whose whole
      // job is to insert the app's initial dataset idempotently; hit it exactly ONCE,
      // here, because it can only run through the app's OWN data layer — which needs
      // the dev server up and is the only thing wired to reach Neon over the 443
      // proxy shim. Gated on a verified schema apply and a once-only marker in the
      // project volume, and best-effort: an unseeded app is far better than a
      // preview that fails to boot.
      if (dbProvision.seedPending) {
        await this.timedStep(projectId, 'app_seed', resume, () =>
          seedAppOnce(
            { projectId, workDir, host: devServerHost, previewPort },
            {
              exec,
              fetchSeed: async (url) => {
                const res = await fetch(url, { signal: AbortSignal.timeout(SEED_TIMEOUT_MS) });
                return { status: res.status, body: await res.text().catch(() => '') };
              },
              log: this.log,
            },
          ),
        ).catch((err: unknown) => this.log.warn({ err, projectId }, 'app_seed_step_failed'));
      }
      // Register the live preview port in the Redis ContainerState the instant the
      // dev server is confirmed healthy — INDEPENDENT of whether the terminal
      // pipeline status (finalizeGeneration) ever runs. The preview proxy gates the
      // web lane on (status==='running' && port); the warm-gen path otherwise never
      // wrote `port`, so a reaped/aborted-but-serving preview 503'd 'not_registered'
      // even though Postgres + the dev server were both correct. Best-effort: a
      // Redis hiccup must not fail an otherwise-healthy preview.
      try {
        await this.container.setState(projectId, {
          status: 'running',
          containerId,
          ...laneState(previewPort),
        });
      } catch (err) {
        this.log.warn({ err, projectId, containerId, previewPort, lane }, 'preview_port_register_failed');
      }
    };

    if (!awaitDevServer) {
      // LAUNCH-AND-RETURN (the wake path). Register the port NOW: the proxy needs
      // a target before it can serve anything, the interstitial included. Without
      // this the lane answers 503 `not_registered`, which reads as broken rather
      // than busy.
      try {
        await this.container.setState(projectId, {
          status: 'running',
          containerId,
          ...laneState(previewPort),
        });
      } catch (err) {
        this.log.warn({ err, projectId, containerId, previewPort, lane }, 'preview_port_register_failed');
      }
      // Watched but not waited on: the readiness timing still reaches the log, and
      // the seed still runs once the server is genuinely up.
      void waitReady()
        .then(afterReady)
        .catch((err: unknown) =>
          this.log.warn({ err, projectId, previewPort, lane }, 'devserver_never_became_ready_after_wake'),
        );
      return laneUrl(previewPort);
    }

    await waitReady();
    await afterReady();
    return laneUrl(previewPort);
  }

  /**
   * Boot the companion Node backend, if one was staged (<workDir>/server) — a
   * greenfield full-stack mobile app, or a partial/extend run for either backend
   * pairing (D1). Self-gating on `server/package.json`, so it is a no-op for a
   * project without one and is therefore safe to call unconditionally.
   * Best-effort: everything here is wrapped so a backend failure NEVER stops the
   * app's own preview from coming up.
   *
   * Order matters: the app's API base URL is written into <workDir>/.env FIRST —
   * Expo inlines EXPO_PUBLIC_* and Next.js inlines NEXT_PUBLIC_* at bundle time, so
   * it must exist before the caller launches the dev server. Then the backend's DB
   * is provisioned and the server is booted on :5000 under the in-container
   * supervisor.
   */
  /**
   * Write the shared backend's base URL into an app workspace's `.env`, under
   * BOTH public prefixes (Expo inlines EXPO_PUBLIC_*, Next.js inlines
   * NEXT_PUBLIC_*, and the same `server/` is staged beside either kind of app).
   *
   * Split out of `bootMobileBackendBestEffort` because the dual MOBILE lane needs
   * exactly this and nothing else: it must not boot a second server (one :5000
   * per container) but its bundle is useless without the URL.
   *
   * `gateOnServerDir` — when given, the write is skipped unless that directory
   * holds a real backend (`server/package.json`). The dual mobile lane points it
   * at the WEBSITE workspace, so an app in a project with no shared backend is
   * never handed a URL to a server that does not exist.
   */
  private async writeCompanionApiEnv(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    workDir: string,
    backendPort: number | undefined,
    gateOnServerDir?: string,
  ): Promise<void> {
    if (gateOnServerDir) {
      const present = (
        await exec(`test -f ${gateOnServerDir}/server/package.json && echo y || echo n`).catch(
          () => 'n',
        )
      ).trim();
      if (present !== 'y') return;
    }
    const apiUrl = buildBackendUrl(projectId, backendPort ?? 5000, {
      hostSuffix: this.config.preview.hostSuffix,
      publicScheme: this.config.preview.publicScheme,
      previewBaseUrl: this.config.docker.previewBaseUrl,
      previewHost: this.config.docker.previewHost,
    });
    await exec(
      `cd ${workDir} && ` +
        `{ grep -vE '^(NEXT|EXPO)_PUBLIC_API_URL=' .env 2>/dev/null || true; } > .env.next && ` +
        `printf 'EXPO_PUBLIC_API_URL=%s\\nNEXT_PUBLIC_API_URL=%s\\n' '${apiUrl}' '${apiUrl}' >> .env.next && ` +
        `mv .env.next .env`,
    ).catch((err: unknown) => this.log.warn({ err, projectId }, 'mobile_backend_app_envwrite_failed'));
    this.log.info({ projectId, apiUrl, workDir }, 'mobile_backend_api_url_set');
  }

  private async bootMobileBackendBestEffort(
    exec: (cmd: string) => Promise<string>,
    containerId: string,
    projectId: string,
    workDir: string,
    backendPort: number | undefined,
    resume: boolean,
    // D6: true only for a PARTIAL run that generated the backend the user will
    // develop against. A greenfield app's backend stays on the preview lifecycle —
    // promoting every one of them to the long-lived tier is the cost blow-up R2 warns
    // about.
    liveBackendTier = false,
  ): Promise<void> {
    try {
      const serverDir = `${workDir}/server`;
      const hasBackend =
        (await exec(`test -f ${serverDir}/package.json && echo y || echo n`)).trim() === 'y';
      if (!hasBackend) return;

      // 1. Write the app's API base URL into <workDir>/.env BEFORE the bundler runs.
      // BOTH names: Expo inlines EXPO_PUBLIC_*, Next.js inlines NEXT_PUBLIC_*, and
      // a partial run stages the same `server/` into either kind of repo. Note this
      // file is gitignored in most repos — the PR gets its URL from the committed
      // client module instead (see stagePartialApiClient).
      await this.writeCompanionApiEnv(exec, projectId, workDir, backendPort);

      // Publish the host-published backend port into the container state so the
      // preview proxy's OPEN `api-<projectId>` lane can route to it (only a mobile
      // app with a backend writes backendPort; the later running-state flip merges,
      // preserving it). Skipped in local dev where there's no api- subdomain anyway.
      if (backendPort !== undefined) {
        await this.container
          .setState(projectId, { backendPort, backendLane: 'starting' })
          .catch((err: unknown) => this.log.warn({ err, projectId }, 'mobile_backend_state_write_failed'));
      }

      // D6 — arm the longer-lived tier. Done HERE (not at finalize) because this is
      // the point at which we know a backend exists and has been launched, so an
      // extend run that produced nothing never buys a container days of life. Marked
      // before the readiness probe on purpose: the probe is fire-and-forget below,
      // and the idle reaper's clock starts now.
      if (liveBackendTier) {
        await this.container.markLiveBackend(projectId);
      }

      // 2. Ensure the backend's node_modules resolves. On resume, /app/server is
      // restored WITHOUT node_modules (dehydrate excludes it), so re-link the baked
      // template — same trick stageMobileBackendTemplate uses at generation.
      await exec(
        `test -e ${serverDir}/node_modules || ` +
          `ln -sfn /opt/resources/templates/mobile-backend/node_modules ${serverDir}/node_modules 2>/dev/null || true`,
      ).catch(() => undefined);

      // 3. Provision the backend DB (Neon) + write server/.env; get the runtime env.
      const dbEnv = await this.provisionMobileBackend(exec, projectId, serverDir, resume);

      // 4. Boot the backend on :5000 under the supervisor. Run tsx DIRECTLY (not
      // `npm run dev`) so the app's own missing-module heal — which does
      // `pkill -f 'npm run dev'` — can't kill the backend. Inject the DB env inline;
      // single-quoted values keep the DSN's ?/&/= intact.
      //
      // FREE THE PORT FIRST, by socket ownership rather than by argv. The old
      // `pkill -9 -f 'tsx src/index.ts'` here provably could not match the process
      // holding :5000 — tsx re-execs the server as a child with a completely
      // different argv — so a leftover (typically one the model started during a
      // repair turn) survived, and every launch below then EADDRINUSE-looped while
      // the leftover answered the health probe. See buildBackendPortFreeScript.
      const freed = await exec(buildBackendPortFreeScript(BACKEND_INTERNAL_PORT)).catch(() => '');
      const freedPids = parseFreedPids(freed);
      if (freedPids.length > 0) {
        this.log.info({ projectId, serverDir, freedPids }, 'mobile_backend_port_freed');
      }
      const envPrefix =
        `PORT=${BACKEND_INTERNAL_PORT} ` +
        (dbEnv
          ? `DATABASE_URL='${dbEnv.databaseUrl}' NEON_URL='${dbEnv.databaseUrl}' AUTH_SECRET='${dbEnv.authSecret}' `
          : '');
      const backendStrategy: DevServerStrategy = {
        command: `${envPrefix}CI=1 nohup node_modules/.bin/tsx src/index.ts > ${serverDir}/.backend.log 2>&1 &`,
        cwd: serverDir,
        expectedPort: BACKEND_INTERNAL_PORT,
        label: 'npm-dev',
      };
      await this.launchSupervisedDevServer(exec, backendStrategy);

      // 5. Confirm it answers on its host-published port (GET / <500), but do NOT
      // block the app preview on it. The backend was already launched (step 4) and
      // the app's EXPO_PUBLIC_API_URL is written (step 1), so Metro can bundle +
      // serve while the backend finishes coming up (the app's apiFetch retries
      // transient unavailability). Awaiting the up-to-90s readiness here needlessly
      // delayed the app preview — worst on resume, where the app waited on the
      // backend before Metro even started.
      //
      // THIS PROBE IS DIAGNOSTIC ONLY, and its `catch` is no longer the last word.
      // It used to be: a backend that never came up produced exactly the warn line
      // below and nothing else, while the generation reported success. The verdict
      // now belongs to `enforceBackendReady`, which runs before Phase 3, repairs
      // what it can, and tells the USER when it cannot. Keep this one for the early
      // timeline in the logs; do not add user-facing behaviour here.
      if (backendPort !== undefined) {
        void this.waitForDevServer(await this.reachableHost(containerId), backendPort, {
          maxWaitMs: 90_000,
          checkProcess: async () => exec("ps aux | grep -E '[t]sx|[n]ode' | head -20 || true"),
        })
          .then(() => this.log.info({ projectId, backendPort }, 'mobile_backend_ready'))
          .catch(async (err: unknown) => {
            const tail = await exec(`tail -30 ${serverDir}/.backend.log 2>/dev/null || true`).catch(() => '');
            this.log.warn(
              { err, projectId, backendPort, backendLog: tail.slice(-1500) },
              'mobile_backend_not_ready_continuing',
            );
          });
      }
    } catch (err) {
      this.log.warn({ err, projectId, workDir }, 'mobile_backend_boot_failed_continuing');
    }
  }

  /**
   * Provision the companion mobile backend's database: create/reuse the app's Neon
   * branch (the SAME `app-<projectId>` project the web-db path uses), write
   * server/.env, and push the Drizzle schema. Returns the runtime env for the boot
   * (DATABASE_URL + a stable AUTH_SECRET), or null when there's nothing to
   * provision (no schema / Neon unconfigured). Mirrors provisionAppDatabase.
   *
   * Like the web path, drizzle-kit push connects over Postgres/TLS (5432), so the
   * sandbox egress allowlist must permit the Neon host on 5432 (see the infra rules).
   */
  private async provisionMobileBackend(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    serverDir: string,
    resume: boolean,
  ): Promise<{ databaseUrl: string; authSecret: string } | null> {
    // A backend the model left as the empty scaffold (no pgTable) still boots and
    // serves /health — skip the Neon round-trip for it.
    const hasSchema =
      (await exec(`if grep -qs 'pgTable' ${serverDir}/src/db/schema.ts; then echo y; else echo n; fi`)).trim() === 'y';
    if (!hasSchema) {
      this.log.info({ projectId }, 'mobile_backend_no_schema_skip_provision');
      return null;
    }

    // RESUME: skip the Neon round-trip + drizzle push when the schema is unchanged
    // since the last boot AND server/.env already carries the branch DSN (both
    // persist in the project volume). drizzle-kit push over Postgres/TLS is a
    // 10-40s round-trip even for a no-op diff; reuse the persisted DSN + stable
    // AUTH_SECRET so the backend still boots with a working DB. Mirrors the web
    // provisionAppDatabase resume guard.
    // The marker is `.vessel-schema-applied` (written only after a host-side
    // verification proves the tables exist) — NOT the old `.vessel-schema-hash`,
    // which recorded nothing more than "push exited 0". See schema-apply.ts.
    if (resume) {
      const persisted = (
        await exec(
          `cd ${serverDir} && ` +
            `H=$( { cat src/db/schema.ts 2>/dev/null; } | sha256sum | cut -d' ' -f1 ); ` +
            `PREV=$(cat ${SCHEMA_APPLIED_MARKER} 2>/dev/null || echo none); ` +
            `DSN=$(grep -m1 '^DATABASE_URL=' .env 2>/dev/null | sed "s/^DATABASE_URL=//; s/'//g"); ` +
            `SEC=$(grep -m1 '^AUTH_SECRET=' .env 2>/dev/null | sed "s/^AUTH_SECRET=//; s/'//g"); ` +
            `if [ "$H" = "$PREV" ] && [ -n "$DSN" ]; then printf 'SKIP\\n%s\\n%s\\n' "$DSN" "$SEC"; else echo RUN; fi`,
        )
      ).trim();
      if (persisted.startsWith('SKIP')) {
        const lines = persisted.split('\n');
        const databaseUrl = lines[1]?.trim() ?? '';
        const authSecret = lines[2]?.trim() ?? '';
        if (databaseUrl) {
          this.log.info({ projectId }, 'mobile_backend_provision_skipped_unchanged_schema');
          return { databaseUrl, authSecret };
        }
      }
    }

    let neonUrl: string | null = null;
    try {
      neonUrl = await this.neon.provisionForApp(projectId);
    } catch (err) {
      this.log.warn({ err, projectId }, 'mobile_backend_provision_lookup_failed');
      return null;
    }
    if (!neonUrl || neonUrl.includes('neon-stub')) {
      this.log.info({ projectId }, 'mobile_backend_provision_skipped_no_real_branch');
      return null;
    }

    // Reuse a STABLE per-app AUTH_SECRET across restarts (a rotating one would
    // invalidate every issued Bearer token). Read the existing value from
    // server/.env, else generate one.
    const prevSecret = (
      await exec(
        `grep -m1 '^AUTH_SECRET=' ${serverDir}/.env 2>/dev/null | sed "s/^AUTH_SECRET=//; s/'//g" || true`,
      )
    ).trim();
    const authSecret = /^[0-9a-f]{16,}$/.test(prevSecret) ? prevSecret : randomBytes(32).toString('hex');

    // Write server/.env (single-quoted values so the DSN's ?/&/= survive a later
    // shell source; Neon DSNs never contain a single quote).
    await exec(
      `cd ${serverDir} && ` +
        `printf "DATABASE_URL='%s'\\nNEON_URL='%s'\\nAUTH_SECRET='%s'\\nPORT=5000\\n" ` +
        `'${neonUrl}' '${neonUrl}' '${authSecret}' > .env`,
    ).catch((err: unknown) => this.log.warn({ err, projectId }, 'mobile_backend_envwrite_failed'));

    // Apply the schema to the branch and VERIFY it landed before recording the
    // resume marker — the companion backend's tables were applied by exactly the
    // same trust-the-exit-code push that left a converted web app with an empty
    // database, so it gets the same host-side verification + offline-DDL fallback.
    // The backend still boots either way (its routes just 500 on a missing table),
    // so this stays best-effort.
    await applySchemaWithVerification(
      {
        projectId,
        dsn: neonUrl,
        workDir: serverDir,
        schemaFiles: ['src/db/schema.ts'],
        migrationsOut: 'src/db/migrations',
        pushLogPath: '/tmp/mobile-backend-dbpush.log',
      },
      { exec, db: this.schemaDb, log: this.log },
    );
    return { databaseUrl: neonUrl, authSecret };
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
  private async waitForDevServerReady(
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
    const maxWaitMs = options.maxWaitMs ?? DEV_SERVER_READY_TIMEOUT_MS;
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
        if (await this.probePreviewPortHealthy(host, port, options.healthPath)) return;
        // FIX-A2 — never declare a lane dead while it is demonstrably working.
        if (extensions < READY_PROGRESS_MAX_EXTENSIONS && (await stillMakingProgress())) {
          extensions += 1;
          deadline = Date.now() + READY_PROGRESS_GRACE_MS;
          this.log.info(
            { port, extensions, graceMs: READY_PROGRESS_GRACE_MS },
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
          if (!options.healthPath || (await this.probeHealthPath(host, port, options.healthPath))) {
            return; // preview is genuinely serving
          }
        } else {
          body = await res.text();
        }
      } catch {
        /* not listening / still compiling — fall through to probe + wait */
      }

      if (status >= 500 && options.healMissing && heals < maxHeals) {
        const missing = this.extractMissingModules(body).filter((m) => !healed.has(m));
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
   * If `workDir/node_modules` is a symlink (the baked-template seed points it at
   * the read-only /opt/templates/<id>/node_modules), replace it with a hardlink
   * copy so a subsequent `npm install` adds to a real, complete directory instead
   * of clobbering the symlink and losing every baked package. Hardlinks are
   * instant and share storage (same filesystem), so this keeps the template-first
   * speed win. Best-effort: any failure leaves the symlink as-is.
   */
  /**
   * When `workDir/node_modules` is ABSENT (a resumed workspace — node_modules is
   * excluded from the project volume), symlink it to the closest baked template's
   * node_modules (`/opt/resources/templates/<name>/node_modules`, npm-installed at
   * image-build time). Mirrors what `stageStarterTemplate` does at generation but
   * which the resume path never runs — so the install in bootPreviewBestEffort
   * becomes a fast DELTA reconcile (materializeNodeModulesIfSymlinked then copies
   * the symlink to a real, writable dir) instead of a multi-minute full install.
   * Best-effort: any failure leaves node_modules absent and the full-install
   * fallback runs exactly as before.
   */
  private async seedResumeNodeModulesFromTemplate(
    exec: (cmd: string) => Promise<string>,
    workDir: string,
  ): Promise<void> {
    try {
      // Only when node_modules is genuinely missing. Present (a generation run,
      // or a symlink already seeded upstream) → nothing to do. `-e` also catches
      // an existing (possibly broken) symlink so we never clobber one.
      const present =
        (await exec(`test -e ${workDir}/node_modules && echo y || echo n`)).trim() === 'y';
      if (present) return;
      const pkgRaw = await exec(`cat ${workDir}/package.json 2>/dev/null || echo '{}'`);
      const template = this.pickTemplateForWorkspace(pkgRaw);
      const src = `/opt/resources/templates/${template}/node_modules`;
      const out = (
        await exec(
          `if [ -d "${src}" ]; then ln -sfn "${src}" "${workDir}/node_modules" && echo LINKED; else echo NO_TEMPLATE; fi`,
        )
      ).trim();
      this.log.info(
        { workDir, template, out: out.slice(-40) },
        'resume_node_modules_seeded_from_template',
      );
    } catch (err) {
      this.log.warn({ err, workDir }, 'resume_node_modules_seed_failed');
    }
  }

  /**
   * Pick the baked template whose stack best matches the app's package.json, so a
   * resume seeds the node_modules that needs the smallest delta install. Any
   * Next.js template already carries next+react+the common UI deps, so a
   * mismatch among the web templates still saves almost the whole install.
   *
   * The motion/3D (`web-experience`) check sits right after the Expo one: those
   * deps (three / @react-three/fiber / gsap / motion / framer-motion) exist in NO
   * other template, so a workspace that DECLARES them would otherwise be seeded a
   * node_modules missing its heaviest packages. Only a declared motion dep hits
   * this branch, so a plain DB app still lands on web-crud-db.
   */
  private pickTemplateForWorkspace(pkgRaw: string): string {
    try {
      const pkg = JSON.parse(pkgRaw) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      if (deps['expo']) return 'mobile-expo';
      if (
        deps['three'] ||
        deps['@react-three/fiber'] ||
        deps['gsap'] ||
        deps['motion'] ||
        deps['framer-motion']
      ) {
        return 'web-experience';
      }
      if (deps['recharts']) return 'web-dashboard';
      if (deps['drizzle-orm'] || deps['@neondatabase/serverless'] || deps['pg'] || deps['postgres']) {
        return 'web-crud-db';
      }
      return 'web-blank';
    } catch {
      return 'web-blank';
    }
  }

  /**
   * node_modules reconcile against the baked template. Returns true when the
   * workspace's dependency tree is ready to boot a dev server WITHOUT the
   * expensive path (the ~478 MB `cp -a` materialize + blanket `npm install` +
   * recursive `chmod -R`).
   *
   * Named for resume because that is where it started, but it now runs on the
   * GENERATION preview boot too: `stageStarterTemplate` leaves node_modules as the
   * same read-only template symlink the resume seed creates, so the same probe →
   * delta → farm sequence applies and a generation no longer pays the full copy
   * (33 s standard / 85 s on the 3D template) just to reach a dev server.
   *
   * Two ways that can be true:
   *   • `symlink` — every declared dependency already resolves against the baked
   *     template the seed symlinked in, so there is nothing to do at all.
   *   • `delta`   — a few declared packages are missing, so install JUST those (at
   *     their DECLARED ranges, into their own prefix) and splice them into a
   *     symlink farm over the template. The result is an ordinary complete
   *     node_modules, so Next/webpack and Metro resolve normally.
   *
   * Returns false — the caller then takes the proven full path — for anything we
   * cannot reproduce faithfully: an unreadable package.json, a non-semver spec, a
   * missing SDK-pinned Expo web package, a delta big enough to mean the template
   * simply doesn't match this app, or any step of the delta failing. Generation
   * saves every healed dep into package.json, so on resume the declared set is the
   * authoritative "what this app needs" list.
   *
   * See resume-deps.ts for the (unit-tested) script builders and the dedupe rule.
   */
  private async reconcileResumeNodeModules(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    workDir: string,
  ): Promise<boolean> {
    try {
      const pkgRaw = await exec(`cat ${workDir}/package.json 2>/dev/null || echo '{}'`);
      const declared = collectDeclaredDeps(pkgRaw);
      const names = declared ? declared.deps.map((d) => d.name) : [];
      // `expo start --web` needs these three; `expo install` adds them out-of-band
      // so they may not appear in package.json — probe them explicitly for a mobile
      // app (a miss forces the full path, which runs the real `expo install`).
      if (declared?.isExpo) {
        for (const n of EXPO_WEB_TRIO) if (!names.includes(n)) names.push(n);
      }
      const missing = names.length
        ? parseMissingNames(await exec(buildMissingProbeScript(workDir, names)), names)
        : null;
      const plan = planResumeDeps(declared, missing);

      if (plan.mode === 'symlink') {
        this.log.info({ projectId }, 'resume_node_modules_symlink_fast_path');
        return true;
      }
      if (plan.mode === 'full') {
        this.log.info(
          { projectId, reason: plan.reason, missing: missing?.slice(0, 20) },
          'resume_node_modules_full_path',
        );
        return false;
      }
      this.log.info(
        { projectId, missing: plan.missing, specs: plan.specs },
        'resume_node_modules_delta_start',
      );
      const ok = await this.installResumeDeltaPackages(exec, projectId, workDir, plan.specs);
      if (ok) this.log.info({ projectId, count: plan.specs.length }, 'resume_node_modules_delta_fast_path');
      return ok;
    } catch (err) {
      this.log.warn({ err, projectId, workDir }, 'resume_node_modules_reconcile_failed');
      return false;
    }
  }

  /**
   * Install `specs` into the resume delta prefix and re-splice the symlink farm so
   * `<workDir>/node_modules` exposes template + delta as one tree. Used both by the
   * resume reconcile and by the readiness heal (an undeclared bare import), because
   * both must add packages WITHOUT writing through the read-only template symlink.
   *
   * Returns false on any failure — the caller falls back to the path that predates
   * this (materialize + install), so a delta that can't be built never leaves the
   * workspace un-bootable.
   */
  private async installResumeDeltaPackages(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    workDir: string,
    specs: string[],
  ): Promise<boolean> {
    if (specs.length === 0) return false;
    const installOut = await exec(buildDeltaInstallScript(specs));
    if (!deltaInstallOk(installOut)) {
      this.log.warn({ projectId, specs, tail: installOut.slice(-800) }, 'resume_delta_install_failed');
      return false;
    }
    const newPkgs = parseDeltaNewPackages(await exec(buildDeltaListScript(workDir)));
    if (!newPkgs || newPkgs.length === 0) {
      this.log.warn({ projectId, specs }, 'resume_delta_list_empty');
      return false;
    }
    const farmOut = await exec(buildSymlinkFarmScript({ workDir, deltaPackages: newPkgs }));
    if (!farmOk(farmOut)) {
      this.log.warn(
        { projectId, packages: newPkgs.length, out: farmOut.slice(-400) },
        'resume_delta_farm_failed',
      );
      return false;
    }
    this.log.info({ projectId, packages: newPkgs.length }, 'resume_delta_farm_ok');
    return true;
  }

  private async materializeNodeModulesIfSymlinked(
    exec: (cmd: string) => Promise<string>,
    workDir: string,
  ): Promise<void> {
    try {
      // Real recursive copy (cp -a), NOT a hardlink (cp -al): the baked
      // node_modules lives in a read-only LOWER overlay layer and /app is the
      // upper layer, so overlayfs rejects cross-layer hardlinks even though both
      // report the same st_dev. Copy into a temp dir, verify it actually has the
      // `next`/`react` packages, THEN swap — so a partial copy never replaces a
      // working symlink with a broken real dir. node_modules is excluded from the
      // dehydrate (volume.service), so the copy never bloats the project volume.
      const out = (
        await exec(
          `cd ${workDir} && if [ -L node_modules ]; then ` +
            `T="$(readlink -f node_modules)"; ` +
            `if [ -d "$T" ]; then ` +
            `rm -rf .node_modules.real 2>/dev/null; cp -a "$T" .node_modules.real 2>/dev/null; ` +
            `if [ -d .node_modules.real/next ] || [ -e .node_modules.real/.bin/next ]; then ` +
            `rm -f node_modules && mv .node_modules.real node_modules && echo MATERIALIZED; ` +
            `else rm -rf .node_modules.real 2>/dev/null; echo MATERIALIZE_FAILED; fi; ` +
            `else echo MATERIALIZE_NO_TARGET; fi; ` +
            `else echo NOT_SYMLINK; fi`,
        )
      ).trim();
      if (out.endsWith('MATERIALIZED')) {
        this.log.info({ workDir }, 'preview_node_modules_materialized');
      } else if (out.endsWith('MATERIALIZE_FAILED') || out.endsWith('MATERIALIZE_NO_TARGET')) {
        this.log.warn({ workDir, out }, 'preview_node_modules_materialize_failed');
      }
    } catch (err) {
      this.log.warn({ err, workDir }, 'preview_node_modules_materialize_error');
    }
  }

  /**
   * Launch the dev server under the in-container supervisor (dev-server.sh)
   * baked into the sandbox image, so a crashed dev server restarts itself with
   * no docker-exec from the host (TASK 1.2). The raw command is written to a
   * file and the supervisor reads it from there — keeping 'npm run dev' out of
   * the supervisor's argv so the missing-dep heal's `pkill -f 'npm run dev'`
   * hits only the real server, never the supervisor.
   *
   * Falls back to the legacy fire-and-forget launch when the image predates the
   * supervisor or the command can't be parsed, so an un-rebuilt warm image still
   * serves a preview. Returns whether supervision is active (the heal path must
   * NOT re-exec under supervision — the supervisor handles the restart).
   */
  private async launchSupervisedDevServer(
    exec: (cmd: string) => Promise<string>,
    strategy: DevServerStrategy,
  ): Promise<{ supervised: boolean }> {
    const parsed = parseSupervisableLaunch(strategy.command);
    const hasSupervisor =
      !!parsed &&
      (await exec('test -x /usr/local/bin/dev-server.sh && echo yes || echo no')).trim().endsWith('yes');
    if (!parsed || !hasSupervisor) {
      await exec(`cd ${strategy.cwd} && ${strategy.command}`);
      return { supervised: false };
    }
    const cmdFile = `${strategy.cwd}/.dev-server.cmd`;
    const b64 = Buffer.from(parsed.inner, 'utf8').toString('base64');
    await exec(`printf %s '${b64}' | base64 -d > ${cmdFile}`);
    await exec(
      `cd ${strategy.cwd} && nohup sh /usr/local/bin/dev-server.sh ` +
        `${strategy.cwd} ${parsed.logFile} ${cmdFile} > /dev/null 2>&1 &`,
    );
    return { supervised: true };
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
  async provisionDevWorkspace(
    projectId: string,
    userId: string,
  ): Promise<{
    containerId: string;
    containerIp: string;
    previewPort: number;
    claimMs: number;
    stageMs: number;
    bootMs: number;
  }> {
    if (!this.warmPool) {
      throw new Error('provisionDevWorkspace: warm pool not configured');
    }
    const generationId = randomUUID();

    const t0 = Date.now();
    const entry = await this.warmPool.claimContainer(projectId);
    const { containerId, previewPort } = entry;
    const claimMs = Date.now() - t0;

    // WRITE THE project_containers ROW, via the same call the resume path uses.
    //
    // Skipping this is survivable for a preview — the proxy falls back to the
    // Redis ContainerState — and invisible until something asks the DATABASE
    // about this workspace. Then everything does: stop, resume, delete and both
    // reapers all start from `SELECT * FROM project_containers`, and a workspace
    // with no row is one they cannot see. It read as "stop is a no-op" (T046).
    await this.container.provisionContainer({
      projectId,
      userId,
      generationId,
      entry,
      bridgeIp: entry.host,
    });

    await this.container.setState(projectId, {
      projectId,
      generationId,
      userId,
      status: 'running',
      containerId,
    });

    const t1 = Date.now();
    const staged = await this.stageStarterTemplate(
      containerId,
      'web',
      '/app',
      { projectId, generationId },
      false,
      'standard',
      false,
    );
    const stageMs = Date.now() - t1;
    this.log.info({ projectId, containerId, ...staged, stageMs }, 'dev_workspace_staged');

    const t2 = Date.now();
    await this.bootPreviewBestEffort(containerId, previewPort, projectId, '/app');
    const bootMs = Date.now() - t2;

    const containerIp = await this.reachableHost(containerId);
    // 'provisioning' → 'running' through the status funnel, which writes the
    // typed columns and rolls the Redis cache forward together. Without it the
    // row stays 'provisioning', where the inactivity reaper (running-only) never
    // looks and the stale-provisioning reaper eventually collects it.
    await this.container.transitionStatus({ projectId }, 'running', {
      touchLastActiveAt: true,
      containerId,
      previewPort,
      startedAt: Date.now(),
    });
    await this.container.setState(projectId, { containerIp, port: previewPort, status: 'running' });

    this.log.info(
      { projectId, containerId, containerIp, previewPort, claimMs, stageMs, bootMs },
      'dev_workspace_ready',
    );
    return { containerId, containerIp, previewPort, claimMs, stageMs, bootMs };
  }

  private async reachableHost(containerId: string): Promise<string> {
    // try/catch around the CALL, not just the promise: a narrow test double
    // may not implement getContainerEndpoints at all, and a missing method
    // throws a TypeError synchronously — before any .catch() could see it.
    try {
      const ep = await this.container.getContainerEndpoints(containerId);
      return ep?.host ?? '127.0.0.1';
    } catch {
      return '127.0.0.1';
    }
  }

  private async probeHealthPath(host: string, port: number, healthPath: string): Promise<boolean> {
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
  private async probePreviewPortHealthy(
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
    return this.probeHealthPath(host, port, healthPath);
  }

  /**
   * One-shot liveness probe of the companion backend's host-published port.
   *
   * `< 500` rather than `=== 200` on purpose: a REST API that serves nothing at
   * `/` answers 404, and a 404 from the app's own router is positive proof the
   * process is up and routing. Only a 5xx or a refused connection means it is
   * not. Never throws.
   */
  private async probeBackendHealthy(host: string, backendPort: number): Promise<boolean> {
    try {
      const res = await fetch(`http://${host}:${backendPort}/`, {
        signal: AbortSignal.timeout(8_000),
      });
      return res.status < 500;
    } catch {
      return false;
    }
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
  private earlyRegisterPreviewWhenHealthy(spec: {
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
  }): void {
    void (async (): Promise<void> => {
      const deadline = Date.now() + 300_000;
      try {
        while (Date.now() < deadline && !spec.signal.aborted) {
          if (
            await this.probePreviewPortHealthy(
              await this.reachableHost(spec.containerId),
              spec.previewPort,
            )
          ) {
            if (spec.signal.aborted) return;
            const previewUrl = buildPreviewUrl(spec.projectId, spec.previewPort, {
              hostSuffix: this.config.preview.hostSuffix,
              publicScheme: this.config.preview.publicScheme,
              previewBaseUrl: this.config.docker.previewBaseUrl,
              previewHost: this.config.docker.previewHost,
            });
            await this.container.setState(spec.projectId, {
              status: 'running',
              containerId: spec.containerId,
              port: spec.previewPort,
              previewUrl,
            });
            // defect #3: publish the readiness payload the 503 body reads. Before
            // this, NOTHING wrote it for a web preview, so `buildNotReadyResponse`
            // reported state 'unknown' with a null reason for every project.
            await publishPreviewReadiness(this.redis, spec.projectId, {
              state: 'ready',
              strategyLabel: spec.strategyLabel ?? 'dev-server',
              previewPort: spec.previewPort,
              previewUrl,
            });
            this.log.info(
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
          await publishPreviewReadiness(this.redis, spec.projectId, {
            state: 'failed',
            reason: 'dev_server_never_answered',
            strategyLabel: spec.strategyLabel ?? 'dev-server',
            previewPort: spec.previewPort,
            devLogTail: await this.readDevLogTail(spec.containerId),
          });
        }
      } catch (err) {
        this.log.warn({ err, projectId: spec.projectId }, 'preview_early_register_probe_failed');
      }
    })();
  }

  /**
   * Last few dev-server log lines, for a `failed` readiness payload.
   *
   * One-shot and best-effort — deliberately NOT `tailDevLogs`, which is a
   * streaming generator built for the live log route. Here the process has
   * already given up waiting; all that is wanted is the tail that explains why,
   * and an empty string is an acceptable answer.
   */
  private async readDevLogTail(containerId: string, lines = 5): Promise<string> {
    const paths = ['/app/.dev.log', '/app/website/.dev.log'];
    try {
      const out = await this.makeExec(containerId)(
        paths.map((p) => `[ -f ${p} ] && tail -n ${lines} ${p}`).join('; ') + '; true',
      );
      return out.trim().slice(-2000);
    } catch {
      return '';
    }
  }

  /** Extract sanitised npm package names from a bundler "module not found" page. */
  private extractMissingModules(body: string): string[] {
    const out = new Set<string>();
    const add = (raw: string | undefined): void => {
      if (!raw) return;
      const pkg = this.basePackageName(raw);
      // Strict npm package-name allowlist — never pass arbitrary source-derived
      // text into a shell `npm install`. Node built-ins (path, url, ...) are
      // auto-polyfilled by the bundler and must never be npm-installed.
      if (pkg && !isBuiltin(pkg) && /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(pkg)) out.add(pkg);
    };
    // webpack / Next.js phrasing.
    const re = /(?:Can't resolve|Cannot find module|Module not found:[^'"]*?)['"]([^'"]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) add(m[1]);
    // Metro / Expo phrasing: `Unable to resolve module zustand from …` (the
    // specifier is often unquoted), or quoted variants.
    const metro = /Unable to resolve module\s+['"]?([@\w./-]+)['"]?/g;
    while ((m = metro.exec(body)) !== null) add(m[1]);
    return [...out];
  }

  /** 'zustand/middleware' -> 'zustand'; '@scope/pkg/sub' -> '@scope/pkg'; local -> null. */
  private basePackageName(spec: string): string | null {
    if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@/')) return null;
    const parts = spec.split('/');
    if (spec.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
    return parts[0] ?? null;
  }

  /**
   * Install every bare npm import the generated app uses that is missing from
   * node_modules — pinning known breaking-major packages
   * (PINNED_HEAL_DEP_VERSIONS) to a compatible version. Runs DEP_SCAN_SCRIPT
   * inside the container (base64-piped, so no shell-escaping of the import
   * regex). Best-effort: a failure is logged and the readiness wait (with its
   * own heal) still runs.
   *
   * `templateBacked` routes the INSTALL, not the scan. When node_modules is a
   * symlink/farm over the read-only baked template, the scanner only reports the
   * gaps and they are installed into the resume delta prefix and spliced into the
   * farm — an in-app `npm install` there would reify the farm's per-package
   * symlinks into registry downloads of the entire tree.
   */
  private async ensureCompatibleDeps(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    containerId: string,
    workDir = '/app',
    templateBacked = false,
  ): Promise<void> {
    const script = buildDepScanScript({ workDir, install: !templateBacked });
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    try {
      const out = await exec(
        `echo ${b64} | base64 -d > /tmp/md-dep-scan.cjs && cd ${workDir} && node /tmp/md-dep-scan.cjs 2>&1 | tail -40; rm -f /tmp/md-dep-scan.cjs`,
      );
      if (templateBacked) {
        const specs = parseScannedMissingSpecs(out);
        if (specs === null) {
          this.log.warn({ projectId, containerId, tail: out.slice(-400) }, 'preview_dep_scan_incomplete');
          return;
        }
        if (specs.length === 0) return;
        const ok = await this.installResumeDeltaPackages(exec, projectId, workDir, specs);
        this.log.info({ projectId, containerId, specs, ok }, 'preview_dep_scan_via_delta');
        return;
      }
      const grab = (re: RegExp): string[] => (out.match(re) || []).map((s) => s.split(' ')[1] ?? '');
      const installed = grab(/INSTALLED \S+/g);
      const failed = grab(/INSTALL_FAILED \S+/g);
      if (installed.length || failed.length) {
        this.log.info(
          { projectId, containerId, installed, failed },
          'preview_dep_scan_installed_missing',
        );
      }
      // Wholesale failure (everything failed, nothing installed) is a SYSTEMIC
      // cause — no registry/network reachable, or no write perms as the sandbox
      // uid — not a per-package problem. Surface the npm reason we now capture
      // plus the failed count so it's actionable instead of an opaque list of 18.
      if (failed.length > 0 && installed.length === 0) {
        const sampleReason =
          (out.match(/INSTALL_FAILED \S+ :: (.+)/) || [])[1] || 'no npm error captured';
        this.log.warn(
          { projectId, containerId, failedCount: failed.length, sampleReason },
          'preview_dep_scan_all_failed',
        );
      }
    } catch (err) {
      this.log.warn({ err, projectId, containerId }, 'preview_dep_scan_failed');
    }
  }

  /**
   * Heal the generated app's broken `@/` imports (wrong casing / missing module)
   * before the dev server boots — see IMPORT_HEAL_SCRIPT. Best-effort: never
   * throws, never touches an import that already resolves.
   */
  private async healGeneratedImports(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    containerId: string,
    workDir = '/app',
  ): Promise<void> {
    const script = IMPORT_HEAL_SCRIPT.replace('__APPDIR__', JSON.stringify(workDir));
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    try {
      const out = await exec(
        `echo ${b64} | base64 -d > /tmp/md-import-heal.cjs && cd ${workDir} && node /tmp/md-import-heal.cjs 2>&1 | tail -120; rm -f /tmp/md-import-heal.cjs`,
      );
      const count = (re: RegExp): number => (out.match(re) || []).length;
      const fixed = count(/IMPORT_FIXED /g);
      const stubbed = count(/IMPORT_STUBBED /g);
      const missing = count(/IMPORT_MISSING /g);
      const exportHealed = count(/IMPORT_EXPORT_HEALED /g);
      // PASS 3 — components used in JSX but never imported (the ReferenceError
      // that renders "something went wrong"); an import was injected from src.
      const compHealed = count(/IMPORT_COMPONENT_HEALED /g);
      if (fixed || stubbed || missing || exportHealed || compHealed) {
        this.log.info(
          { projectId, containerId, fixed, stubbed, missing, exportHealed, compHealed },
          'preview_import_heal',
        );
      }
    } catch (err) {
      this.log.warn({ err, projectId, containerId }, 'preview_import_heal_failed');
    }
  }

  /**
   * Heal a Tailwind v4 globals.css that @apply-s colour utilities without an
   * @theme block — see TAILWIND_HEAL_SCRIPT. Best-effort; only touches v4 files
   * missing @theme, so a correctly-generated app is untouched.
   */
  private async healTailwindV4Theme(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    containerId: string,
    workDir = '/app',
  ): Promise<void> {
    const script = TAILWIND_HEAL_SCRIPT.replace('__APPDIR__', JSON.stringify(workDir));
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    try {
      const out = await exec(
        `echo ${b64} | base64 -d > /tmp/md-tw-heal.cjs && cd ${workDir} && node /tmp/md-tw-heal.cjs 2>&1 | tail -20; rm -f /tmp/md-tw-heal.cjs`,
      );
      const injected = (out.match(/TAILWIND_THEME_INJECTED /g) || []).length;
      if (injected) {
        this.log.info({ projectId, containerId, injected }, 'preview_tailwind_heal');
      }
    } catch (err) {
      this.log.warn({ err, projectId, containerId }, 'preview_tailwind_heal_failed');
    }
  }

  /**
   * Heal the mobile ENTRY ROUTE — remove a leftover Expo-template `app/index.tsx`
   * starter that shadows the real `app/(tabs)/index.tsx` home (see
   * MOBILE_ENTRY_HEAL_SCRIPT). Best-effort; only deletes a non-Redirect index
   * when a `(tabs)` home exists, so a correctly-built app is untouched.
   */
  private async healExpoEntryRoute(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    containerId: string,
    workDir = '/app',
  ): Promise<void> {
    const script = MOBILE_ENTRY_HEAL_SCRIPT.replace('__APPDIR__', JSON.stringify(workDir));
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    try {
      const out = await exec(
        `echo ${b64} | base64 -d > /tmp/md-entry-heal.cjs && cd ${workDir} && node /tmp/md-entry-heal.cjs 2>&1 | tail -10; rm -f /tmp/md-entry-heal.cjs`,
      );
      if (/MOBILE_ENTRY_HEALED /.test(out)) {
        this.log.info({ projectId, containerId }, 'preview_mobile_entry_heal');
      }
    } catch (err) {
      this.log.warn({ err, projectId, containerId }, 'preview_mobile_entry_heal_failed');
    }
  }

  /**
   * Make an Expo app's entry module resolve INSIDE the project root, so Metro's
   * bundle URL doesn't escape it and 404 (see EXPO_LOCAL_ENTRY_SCRIPT for the full
   * mechanism). Without this the preview renders — Expo server-renders the HTML —
   * but its JS bundle 404s, so React never hydrates and NOTHING in the app can be
   * clicked.
   *
   * Returns true when it changed the workspace, so the caller can drop Metro's
   * `.expo` cache: the cache holds the resolved entry from the previous boot, and
   * serving that would re-emit the escaping URL we just fixed.
   *
   * Idempotent + best-effort: a `main` that is already project-local is left alone,
   * and any failure leaves the app exactly as it was (the preview is then no worse
   * than before this heal existed).
   */
  private async ensureExpoProjectLocalEntry(
    exec: (cmd: string) => Promise<string>,
    projectId: string,
    containerId: string,
    workDir = '/app',
  ): Promise<boolean> {
    const script = EXPO_LOCAL_ENTRY_SCRIPT.replace('__APPDIR__', JSON.stringify(workDir));
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    try {
      const out = await exec(
        `echo ${b64} | base64 -d > /tmp/md-expo-entry.cjs && cd ${workDir} && ` +
          `node /tmp/md-expo-entry.cjs 2>&1 | tail -6; rm -f /tmp/md-expo-entry.cjs`,
      );
      if (/EXPO_ENTRY_HEALED /.test(out)) {
        this.log.info({ projectId, containerId, workDir, out: out.trim().slice(-120) }, 'preview_expo_local_entry_healed');
        return true;
      }
      if (/EXPO_ENTRY_HEAL_ERROR/.test(out)) {
        this.log.warn({ projectId, containerId, out: out.trim().slice(-200) }, 'preview_expo_local_entry_error');
      }
      return false;
    } catch (err) {
      this.log.warn({ err, projectId, containerId }, 'preview_expo_local_entry_failed');
      return false;
    }
  }

  /**
   * Tear down a project's container on cancel — stops + removes it regardless of
   * status (a mid-clone/mid-build container is recorded as 'provisioning', which
   * the inactivity reaper ignores, so it must be removed explicitly or it leaks).
   * Idempotent: a no-op when there is no project_containers row.
   */
  async releaseProjectContainer(projectId: string): Promise<void> {
    // Belt-and-suspenders: the watcher's own staleness check would notice this
    // within one poll interval anyway (getState no longer matches once the row
    // is destroyed), but cancel it immediately here rather than leaving it to
    // poll a container we already know is gone.
    this.cancelMobileLaneWatcher(projectId);
    await this.container.deleteProjectContainer(projectId);
  }

  /**
   * Marks a generation as cancelled so that:
   * 1. finalizeAfterGeneration skips the npm install / dev-server startup if the
   *    a late completion callback arrives after the user cancelled (checks
   *    EITHER the container-status cache OR the gen:<id>:cancelled marker below
   *    — see item 2).
   * 2. Any status endpoint reflects the cancellation immediately (unless
   *    preserved — see opts.preservePreview).
   *
   * A `gen:<generationId>:cancelled` marker is ALWAYS written first,
   * independent of what happens to the container-status cache. This is the
   * durable, generation-scoped record of "this generation was cancelled" —
   * it used to live ONLY in the container-status cache (setState({status:
   * 'cancelled'})), which conflated a generation-lifecycle fact with a
   * container-lifecycle fact: the preview proxy serves only when the cache
   * says status==='running' && port (preview-proxy.server.ts:137-150), so
   * that single write 503'd a container that was still up and fine.
   *
   * `opts.preservePreview` (set by the two client-close handlers in
   * generation.routes.ts — a close is NOT necessarily a real disconnect; see
   * their comments) skips the cache downgrade when the container is provably
   * wired and serving (cached status 'running' + a truthy port): the marker
   * above already carries the cancellation, so finalizeAfterGeneration still
   * skips correctly, and the healthy preview is left alone. Every OTHER
   * caller (explicit cancel routes, cancelEnginePipeline, early-cancel-during-
   * provisioning) omits opts and keeps the original unconditional downgrade —
   * those really do mean "kill it".
   *
   * This is intentionally non-throwing — cancellation is best-effort.
   */
  async cancelGeneration(
    projectId: string,
    generationId: string,
    opts?: { preservePreview?: boolean },
  ): Promise<void> {
    // TTL mirrors the gen:<id>:project binding (GENERATION_PROJECT_BINDING_TTL_SECONDS,
    // defined above) — both keys are bound to the same generationId's lifecycle.
    // Fall back to the container TTL config in the (currently hypothetical)
    // case that constant goes away.
    const cancelMarkerTtlSeconds =
      GENERATION_PROJECT_BINDING_TTL_SECONDS || this.config.docker.containerTtlMinutes * 60;

    // STOP THE ENGINE FIRST, before any await that can fail.
    //
    // This is the step web run-4 never got: the project-keyed cancel route
    // lives in a different file from the generation route's AbortController
    // map, so it wrote the markers below and nothing else — opencode ran on for
    // 14 more minutes and $0.50. Aborting the registered controller is what
    // reaches `runAstraOverHttp`, which turns it into `client.abort(sessionId)`
    // (the opencode session-abort endpoint) plus an abort of the blocking
    // prompt POST, and is what every gate/repair loop's `abortSignal?.aborted`
    // check reads between iterations.
    //
    // Returns false when this process does not own the run (PM2 cluster: the
    // cancel landed on another worker). The `gen:<id>:cancelled` marker written
    // below is the cross-process path — the owning worker's registry poll picks
    // it up within one poll period.
    const signalled = this.cancelRegistry.abortLocal(generationId);
    this.log.info({ projectId, generationId, signalled }, 'cancel_engine_abort_signalled');

    try {
      await this.redis.setex(`gen:${generationId}:cancelled`, cancelMarkerTtlSeconds, '1');
      // ENGINE-READABLE cooperative-cancel flag. The in-container react_agent
      // polls `engine:cancel:{projectId}` each loop iteration (same Redis — the
      // container's REDIS_URL is injected by core-services) and stops before the
      // next LLM call. Project-keyed because the engine agent has project_id, not
      // generationId. It's cleared at generation start (runGenerationInWarmContainer)
      // so a stale flag can't cancel a fresh run; the TTL is a backstop.
      await this.redis.setex(`engine:cancel:${projectId}`, cancelMarkerTtlSeconds, '1');
    } catch (err) {
      // Non-fatal — the container-status cache write below (or its
      // preservePreview skip) is the primary signal; this marker is a backstop
      // for finalizeAfterGeneration when preview was preserved.
      this.log.warn({ err, projectId, generationId }, 'cancel_marker_write_failed');
    }

    try {
      let previewPreserved = false;
      if (opts?.preservePreview) {
        const current = await this.container.getState(projectId);
        if (current?.status === 'running' && current.port) {
          previewPreserved = true;
        }
      }
      if (previewPreserved) {
        // The container is genuinely up and serving — do NOT downgrade the
        // status cache (that's what 503s a healthy preview). The marker
        // above already recorded the cancellation for finalizeAfterGeneration.
        this.log.info({ projectId, generationId }, 'generation_cancelled_preview_preserved');
      } else {
        await this.container.setState(projectId, {
          status: 'cancelled',
          stoppedAt: Date.now(),
        });
        this.log.info({ projectId, generationId }, 'generation_cancelled');
      }
    } catch (err) {
      // Non-fatal — TTL-based expiry will clean up state eventually
      this.log.warn({ err, projectId, generationId }, 'cancel_state_update_failed');
    }
    // Clear the project→active-generation binding so a subsequent project-keyed
    // cancel reports no_active_generation instead of re-resolving this dead
    // generationId. Only clear when it still points at THIS generation — a newer
    // generation may already have overwritten it. Best-effort.
    try {
      const active = await this.redis.get(`project:${projectId}:active_gen`);
      if (active === generationId) {
        await this.redis.del(`project:${projectId}:active_gen`);
      }
    } catch (err) {
      this.log.warn({ err, projectId, generationId }, 'project_active_gen_clear_failed');
    }
  }

  /**
   * Resolve the project's currently-active generationId (the inverse of
   * getProjectIdForGeneration). Written at prepare time and cleared on a
   * terminal cancel; the binding's TTL bounds staleness. Returns null when no
   * generation is in flight for the project.
   */
  async getActiveGenerationForProject(projectId: string): Promise<string | null> {
    return this.redis.get(`project:${projectId}:active_gen`);
  }

  /**
   * Shared cancel mechanism used by both cancel routes (the generationId-keyed
   * POST /generate/plan/:generationId/cancel and the projectId-keyed
   * POST /projects/:id/cancel). Flips the container state to 'cancelled' (so a
   * late finalize is skipped) and tells the host-side Anton to kill the detached
   * pipeline task (LLM calls + SSH sessions). Best-effort and non-throwing: the
   * container-state flip is the authoritative stop signal, and the
   * grace-then-escalate backstop is the insurance behind it.
   */
  async cancelEnginePipeline(projectId: string, generationId: string): Promise<void> {
    await this.cancelGeneration(projectId, generationId);

    // Persist the terminal project status as a user-abort. The live streaming
    // handler also writes this when its abort fires (warm path), but a
    // project-keyed cancel can't reach that handler's in-process AbortController,
    // so the engine run may end as a premature stream-close (→ failed_pipeline)
    // instead. Setting it here makes the cancel authoritative regardless of how
    // the stream observes the kill. Best-effort; projectsRepo is optional.
    if (this.projectsRepo) {
      await this.projectsRepo
        .updateOnTermination(projectId, { status: 'ready', termination_reason: 'aborted_by_user' })
        .catch((err: unknown) => {
          this.log.warn({ err, projectId, generationId }, 'cancel_project_status_update_failed');
        });
    }

    // There used to be a POST to a separate engine HTTP service here. That
    // service no longer exists — its image was deleted in P4 and its client in
    // T009 — so the call could only ever fail, and the `engine_unreachable`
    // note it produced made a SUCCESSFUL cancel look like a failed one to the
    // caller. What actually stops a run is the container-state flip above plus
    // the escalation backstop below, which needs a containerId and nothing else.
    const containerState = await this.container.getState(projectId).catch((err: unknown) => {
      this.log.warn({ err, projectId, generationId }, 'cancel_container_state_lookup_failed');
      return null;
    });
    const containerId = containerState?.containerId ?? null;

    // Tell the agent to stop. Everything above is bookkeeping on OUR side — it
    // makes the run look cancelled without the model ever hearing about it.
    if (containerId) await this.abortAgentSessions(projectId, generationId, containerId);

    this.scheduleCancelEscalation(containerId, projectId, generationId);
  }

  /**
   * Ask the in-container agent to abort its live session(s).
   *
   * Cancelling used to be purely local: flip the container state and drop the
   * SSE stream. Dropping an SSE stream does NOT abort an opencode session — the
   * agent keeps driving the model, and keeps spending, long after the user
   * clicked Stop. `POST /session/:id/abort` is the only thing that actually
   * stops the work.
   *
   * A project can hold more than one session (the per-platform `astra_sessions`
   * map for a dual web+mobile run), so every id is aborted, not just the scalar
   * pointer. Best-effort and non-throwing throughout: the container-state flip
   * is authoritative, this is what makes the cancel real.
   *
   * Returns the number of sessions successfully aborted (for logging/tests).
   */
  private async abortAgentSessions(
    projectId: string,
    generationId: string,
    containerId: string,
  ): Promise<number> {
    const endpoints = await this.container.getContainerEndpoints(containerId).catch((err: unknown) => {
      this.log.warn({ err, projectId, generationId, containerId }, 'cancel_agent_endpoint_failed');
      return null;
    });
    if (!endpoints) {
      this.log.warn({ projectId, generationId, containerId }, 'cancel_agent_endpoint_unresolved');
      return 0;
    }

    const record = this.projectsRepo
      ? await this.projectsRepo.getAstraSession(projectId).catch((err: unknown) => {
          this.log.warn({ err, projectId, generationId }, 'cancel_agent_session_lookup_failed');
          return null;
        })
      : null;

    const sessionIds = new Set<string>();
    if (record?.astraSessionId) sessionIds.add(record.astraSessionId);
    for (const id of Object.values(record?.sessions ?? {})) {
      if (id) sessionIds.add(id);
    }
    if (sessionIds.size === 0) {
      // Nothing to abort: a run cancelled before the agent opened a session.
      this.log.info({ projectId, generationId, containerId }, 'cancel_agent_no_session');
      return 0;
    }

    let aborted = 0;
    for (const sessionId of sessionIds) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const res = await fetch(
          `http://${endpoints.host}:${endpoints.ports.agent}/session/${encodeURIComponent(sessionId)}/abort`,
          { method: 'POST', signal: ctrl.signal },
        );
        if (res.ok) {
          aborted += 1;
          this.log.info({ projectId, generationId, sessionId }, 'cancel_agent_session_aborted');
        } else {
          this.log.warn({ projectId, generationId, sessionId, status: res.status }, 'cancel_agent_session_abort_rejected');
        }
      } catch (err) {
        this.log.warn({ err, projectId, generationId, sessionId }, 'cancel_agent_session_abort_failed');
      } finally {
        clearTimeout(timer);
      }
    }
    return aborted;
  }

  /**
   * Fire-and-forget the grace-then-escalate backstop.
   *
   * Extracted because it used to be reachable ONLY after a successful POST to
   * the retired engine service — which always failed, so the whole backstop had
   * quietly become dead code. That is what let a stopped run keep spending: the
   * cancel route returned early and nothing ever killed the run.
   *
   * The thing worth escalating to is the kill, which needs a containerId and
   * nothing else.
   */
  private scheduleCancelEscalation(
    containerId: string | null,
    projectId: string,
    generationId: string,
  ): void {
    if (!containerId) return;
    void this.escalateCancelIfStillRunning(containerId, projectId, generationId).catch((err: unknown) => {
      this.log.warn({ err, projectId, generationId, containerId }, 'cancel_escalation_unexpected_failure');
    });
  }

  /**
   * Grace-then-escalate backstop for cancelEnginePipeline, for a task wedged
   * in an uncancellable native call so even the container's direct
   * `task.cancel()` (CancelledError injection) doesn't land. Waits out a short
   * grace window, then escalates.
   *
   * If the task is STILL live after the grace window, re-issue the agent abort.
   *
   * It used to dehydrate FIRST, so the partial /app reached the project volume
   * before the kill and a stopped run's files stayed inspectable. Since ADR-0002
   * that copy buys nothing — /app IS the volume, so the partial work is already
   * durable — and it does harm: it is a self-copy whose staging swap transiently
   * removes every top-level entry of the volume, `.next` included, from under a
   * dev server that is very likely still serving the last good preview (T106b).
   * Removed, exactly as the `cancelled` branch in runGenerationInWarmContainer
   * was. Best-effort and fully non-throwing throughout.
   */
  private async escalateCancelIfStillRunning(
    containerId: string,
    projectId: string,
    generationId: string,
  ): Promise<void> {
    // Grace window before escalating — the cancel above is normally enough, and
    // hard-killing a workspace that is still mid-write is worse than waiting.
    await new Promise((resolve) => setTimeout(resolve, 15_000));

    this.log.warn({ projectId, generationId, containerId }, 'cancel_escalation_grace_expired');
    // NO DEHYDRATE (ADR-0002 / T106b) — see the doc comment above. The partial
    // /app is the volume, so it is already inspectable after the kill.
    this.log.info({ projectId, generationId, containerId }, 'cancel_escalation_work_already_on_volume');
    // Second abort attempt. `POST /session/:id/abort` is idempotent, and the
    // first one can legitimately miss: the agent may not have registered the
    // session yet when Stop was clicked. Until T009 this branch called
    // reapStrayEngineProcesses — which that task deleted, leaving a bare
    // `pkill_done` log that killed nothing while reporting success.
    const aborted = await this.abortAgentSessions(projectId, generationId, containerId).catch(
      (err: unknown) => {
        this.log.warn({ err, projectId, generationId, containerId }, 'cancel_escalation_abort_failed');
        return 0;
      },
    );
    this.log.warn({ projectId, generationId, containerId, aborted }, 'cancel_escalation_complete');
  }


  /** Resolve projectId for a given generationId (stored during provisioning). */
  async getProjectIdForGeneration(generationId: string): Promise<string | null> {
    return this.redis.get(`gen:${generationId}:project`);
  }



  /**
   * Inspect /app inside the container to feed the file-heuristic dev-server
   * picker. Only used when the code.generated event has no techStack — e.g.
   * older runs or refinement paths that pre-date that field.
   *
   * Returns the data shape `chooseDevServer` expects. Failures collapse to
   * empty inputs so the picker falls through to label='none' rather than
   * exploding here.
   */
  /**
   * Read the workspace once and ask `stack-detector.ts` what it is (T101).
   *
   * The extra manifests on top of `inspectAppDir`'s file list and package.json
   * are the ones that identify a project with no npm surface at all — a Python
   * service, a Go module, an Expo app whose package.json we could not parse.
   * Each is a `cat` that costs nothing when the file is absent, and skipping
   * them would make every non-Node workspace `unknown`, which is the answer
   * that turns the whole detector off.
   *
   * Best-effort and non-throwing: `null` means "we could not look", which the
   * caller must treat as "keep doing what you did before" and never as "this
   * project has no checks".
   */
  private async detectWorkspaceStack(
    exec: (cmd: string) => Promise<string>,
    workDir: string,
  ): Promise<StackDetection | null> {
    try {
      const app = await this.inspectAppDir(exec, workDir);
      const read = async (name: string): Promise<string | null> => {
        try {
          const raw = await exec(`cat ${workDir}/${name} 2>/dev/null || true`);
          return raw.trim() ? raw : null;
        } catch {
          return null;
        }
      };
      const [requirementsTxt, pyprojectToml, goMod, appJson] = await Promise.all([
        read('requirements.txt'),
        read('pyproject.toml'),
        read('go.mod'),
        read('app.json'),
      ]);
      return detectStack({
        files: app.files,
        packageJson: app.packageJson,
        manifests: { requirementsTxt, pyprojectToml, goMod, appJson },
      });
    } catch {
      return null;
    }
  }

  private async inspectAppDir(
    exec: (cmd: string) => Promise<string>,
    workDir = '/app',
  ): Promise<{ files: Set<string>; packageJson: { scripts?: Record<string, string> } | null }> {
    let files = new Set<string>();
    try {
      const out = await exec(
        `cd ${workDir} 2>/dev/null && find . -maxdepth 3 -type f -not -path './node_modules/*' -not -path './.git/*' 2>/dev/null | sed 's|^./||' | head -200 || true`,
      );
      files = new Set(
        out.split('\n').map((s) => s.trim()).filter((s) => s.length > 0),
      );
    } catch {
      // Empty file set — chooseDevServer returns label='none'.
    }

    let packageJson: { scripts?: Record<string, string> } | null = null;
    try {
      const raw = await exec(`cat ${workDir}/package.json 2>/dev/null || true`);
      const trimmed = raw.trim();
      if (trimmed) {
        packageJson = JSON.parse(trimmed) as { scripts?: Record<string, string> };
      }
    } catch {
      // Malformed or missing package.json — heuristic falls through to static-html.
    }

    return { files, packageJson };
  }

  private async waitForDevServer(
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
          this.log.debug(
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
   * Download a single file from a container via docker archive (tar).
   * The tar from getArchive contains exactly one entry when given a file path.
   * Tar format: 512-byte header (size at offset 124, 12 bytes octal) + file content.
   */
  private async downloadFileFromContainer(
    containerId: string,
    docker: import('dockerode'),
    remotePath: string,
  ): Promise<Buffer> {
    const container = await resolveSandboxContainer(docker, containerId);
    const tarStream = await container.getArchive({ path: remotePath });
    const chunks: Uint8Array[] = [];
    await new Promise<void>((resolve, reject) => {
      tarStream.on('data', (c: Uint8Array) => chunks.push(c));
      tarStream.on('end', resolve);
      tarStream.on('error', reject);
    });
    const tarBuf = Buffer.concat(chunks);
    // Parse POSIX tar header: file size is at offset 124, 12-byte null-padded octal string
    const sizeOctal = tarBuf.subarray(124, 136).toString('ascii').replace(/\0/g, '').trim();
    const size = parseInt(sizeOctal, 8);
    // File content begins at byte 512
    return tarBuf.subarray(512, 512 + size);
  }
}
