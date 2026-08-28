// PHASE 1 — PREPARE: claim a container, bind the run to its project, hydrate the
// workspace, and stage whatever the request arrived with.
//
// This is the phase that turns a request into a place to work: a warm container
// claimed out of the pool, the generation->project binding the internal figma
// routes verify, the per-project volume hydrated into `/app`, a user repository
// cloned and analysed for an extend run, and a Figma design or the user's
// attachments staged when either is present.
//
// WHAT THROWS AND WHAT WARNS is the distinction this phase is built around. A
// missing warm pool and a container that could not be claimed throw, because
// there is no run without one. Everything else degrades to a warning carried out
// in the result — `figmaWarning`, `attachmentWarning` — because a design that
// could not be ingested must not cost the user the generation. Both staging paths
// are wrapped in `withDeadline` for the same reason: a rate-limiting Figma has to
// surface here as a catchable error, not as a workflow timeout five minutes later.
//
// It reads no environment of its own. `FIGMA_FAITHFUL_HOME` arrives as
// `figmaFaithfulHome` on the input, because a phase that reads `process.env` is
// a phase you cannot test without setting one.

import type { AttachmentRecord } from '../generation/attachment.repository.js';
import { analyzeRepository } from '../ingestion/analyzer.js';
import { createContainerFileSystem } from '../ingestion/container-fs.js';
import {
  sampleDesignFiles,
  sampleSourceDataFiles,
  type SampledFile,
} from '../ingestion/design-sampler.js';
import { cloneUserRepository, type ContainerExec } from '../ingestion/repo-clone.util.js';
import type { AnalysisResult } from '../ingestion/types.js';
import type { SandboxPipelineService } from '../sandbox/pipeline.service.js';
import { WORKSPACE_USER } from '../sandbox/workspace-user.js';
import { runPhase } from './pipeline.js';
import type { RunContext } from './run-context.js';

/**
 * TTL for the gen:<generationId>:project Redis binding written at prepare
 * time. The /internal/figma/* routes require this binding, so it must outlive
 * the longest possible generation (workflow execution timeout is 30 min) with
 * a comfortable margin.
 */
export const GENERATION_PROJECT_BINDING_TTL_SECONDS = 2 * 60 * 60;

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
 * What this phase reaches for on the pipeline, and nothing else.
 *
 * A `Pick` rather than a hand-written interface, so the signatures cannot drift
 * from the class's: every member below is checked against the real one, and a
 * `this.` the move forgot to declare is a compile error rather than a runtime
 * surprise.
 */
export type PrepareDeps = Pick<
  SandboxPipelineService,
  | 'attachmentService'
  | 'config'
  | 'container'
  | 'figma'
  | 'log'
  | 'makeExec'
  | 'redis'
  | 'warmPool'
>;

/** What the prepare phase is asked to do. */
export interface PrepareSpec {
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
}

/** What the prepare phase reports back. */
export interface PrepareResult {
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
}

/** The phase's one input: the run it belongs to, its request, and its one flag. */
export interface PreparePhaseInput {
  readonly ctx: RunContext;
  readonly spec: PrepareSpec;
  /**
   * `FIGMA_FAITHFUL_HOME=1`, resolved by the caller. Opt-in and off by default:
   * with cached geometry present the faithful page is injected later from that
   * cache, so the live ingest is skipped. Read as a parameter rather than from
   * the environment so this phase has no hidden input.
   */
  readonly figmaFaithfulHome: boolean;
}

export async function runPreparePhase(
  input: PreparePhaseInput,
  deps: PrepareDeps,
): Promise<PrepareResult> {
  const spec = input.spec;
  const out = await runPhase(input.ctx, 'prepare', async (): Promise<PrepareResult> => {
    const { projectId, userId, generationId } = spec;
    if (!deps.warmPool) {
      throw new Error('prepareForGeneration: warm pool not configured');
    }

    // Bind the generation to its project. The /internal/figma/* routes verify
    // this binding so a compromised container can't pass an arbitrary
    // projectId+generationId pair to read another project's design data.
    // Best-effort write: a Redis hiccup degrades figma tool calls (401) but
    // must not fail the generation itself.
    await deps.redis
      .setex(`gen:${generationId}:project`, GENERATION_PROJECT_BINDING_TTL_SECONDS, projectId)
      .catch((err: unknown) => {
        deps.log.warn({ err, projectId, generationId }, 'generation_project_binding_write_failed');
      });

    // Inverse binding (project → currently-active generation) so a cancel keyed
    // by projectId (POST /projects/:id/cancel) can resolve the generationId it
    // needs to cancel — the frontend doesn't always hold the generationId (e.g.
    // a first-generation handed off from the home page). A new generation for
    // the same project overwrites this; the shared TTL bounds staleness, and a
    // terminal cancel clears it (see cancelGeneration). Best-effort, same as
    // above.
    await deps.redis
      .setex(`project:${projectId}:active_gen`, GENERATION_PROJECT_BINDING_TTL_SECONDS, generationId)
      .catch((err: unknown) => {
        deps.log.warn({ err, projectId, generationId }, 'project_active_gen_binding_write_failed');
      });

    const claimed = await deps.warmPool.claimContainer(projectId);
    const { containerId, previewPort } = claimed;
    // Resolve the container's docker-network IP NOW — the hot path addresses the
    // already-running in-container engines + IC over it. The warm-pool claim
    // returns a PoolEntry WITHOUT the bridge IP (it's assigned at docker create,
    // not persisted on the pool row), so we re-inspect by container id.
    // Resolve the reachable host + per-engine ports. PROD: bridge IP + fixed
    // ports. LOCAL DEV (publishHostPorts): 127.0.0.1 + docker-published host
    // ports. The hot path drives the already-running engines + IC over these.
    const endpoints = await deps.container.getContainerEndpoints(containerId);
    const bridgeIp = endpoints?.host ?? null;
    const enginePorts = endpoints?.ports ?? { agent: deps.config.agent.opencodePort };
    deps.log.info(
      { projectId, generationId, userId, containerId, previewPort, bridgeIp, enginePorts },
      'warm_container_claimed',
    );
    await deps.container.setState(projectId, {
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
    await deps.container.recordGeneratingProjectContainer({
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
    await deps.makeExec(containerId)('rm -rf /app/.figma').catch((err: unknown) => {
      deps.log.warn({ err, projectId, generationId, containerId }, 'stale_figma_cleanup_failed');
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
        deps.container.execCaptureAsUser(cid, WORKSPACE_USER, cmd);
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
      await deps.container.resetAppDir(containerId);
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
      deps.log.info(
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
        input.figmaFaithfulHome &&
        deps.figma &&
        deps.figma.hasFaithfulCache(spec.figmaFileKey, spec.figmaNodeId)
      ) {
        // FAITHFUL-HOME mode only (opt-in): cached geometry present → the faithful
        // page is injected in Phase 3 from cache, so skip the live ingest. When
        // faithful home is OFF (default), we DON'T skip — we always run the live
        // ingest so the real content assets are (re)staged into public/ every
        // generation and the LLM's responsive page has working images.
        deps.log.info(
          { projectId, generationId, containerId, fileKey: spec.figmaFileKey, nodeId: spec.figmaNodeId },
          'figma_stage_skipped_faithful_cache',
        );
        // Inline the faithful design brief from the local cache (no Figma fetch).
        figmaPromptBlock =
          deps.figma.buildSpecFromFaithfulCache(spec.figmaFileKey, spec.figmaNodeId)?.promptBlock ?? null;
      } else if (!deps.figma) {
        figmaWarning = 'Figma service is not wired on this worker — continuing without the design.';
        deps.log.warn(
          { projectId, generationId, containerId },
          'figma_stage_skipped_service_missing',
        );
      } else {
        try {
          const stagedResult = await withDeadline(
            deps.figma.fetchAndStageContext(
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
          deps.log.warn(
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
      if (!deps.attachmentService) {
        attachmentWarning = 'Attachment staging is not wired on this worker — continuing without the images.';
        deps.log.warn(
          { projectId, generationId, containerId },
          'attachment_stage_skipped_service_missing',
        );
      } else {
        try {
          attachmentPaths = await withDeadline(
            deps.attachmentService.stageIntoContainer(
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
          deps.log.warn(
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
  });
  // What the rest of the run learns here. The container id in particular:
  // `null` still means nobody has claimed one, which is a different fact from a
  // claim that failed — and the `prep.containerId` local it replaces could not
  // tell those apart, because it was a string from the moment it existed.
  input.ctx.workspace.containerId = out.containerId;
  input.ctx.ports.preview = out.previewPort;
  input.ctx.ports.backend = out.backendPort ?? null;
  return out;
}
