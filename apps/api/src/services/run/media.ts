// THE SCROLL FILM — the one part of a generation that spends money OUTSIDE the
// language model, and the only one that can half-succeed.
//
// A film is four steps that can each fail on their own: source an image (the
// user's attachment, an Unsplash photo, or a generated one), turn it into frames
// through fal, stage the frames into the workspace, and describe them to the
// build model. Any of them can fail with the ones before it already paid for,
// which is why the poster is staged FIRST and separately: a page with a still
// hero is a page, and a page describing a `/media/hero` directory that does not
// exist sends the model composing a component against 404s.
//
// Everything here is bounded and metered. The clip budget is per generation, the
// job has a hard deadline, and `mediaContainerIsLive` is checked before staging
// because a container that died mid-render must not have bytes written into it.

import nodePath from 'node:path';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import {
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
} from '../media/index.js';
import {
  searchImageCandidates,
  triggerChosenDownload,
  type UnsplashPhoto,
} from '../images/index.js';
import { askImageChoice } from '../generation/questions/image-choice.js';
import type { RecordedUsage } from '../generation/openrouter.client.js';
import type { MediaSpendCounts } from '../sandbox/run-cost.js';
import type { QuestionEmitter } from '../generation/questions/pre-build-gate.js';
import type { AttachmentRecord } from '../generation/attachment.repository.js';
import type { SandboxPipelineService } from '../sandbox/pipeline.service.js';
import {
  SCROLL_VIDEO_JOB_DEADLINE_MS,
  SCROLL_VIDEO_MAX_ATTACHMENT_BYTES,
  SCROLL_VIDEO_POSTER_FILE,
  SCROLL_VIDEO_PUBLIC_PATH,
  meterScrollVideoClip,
  planScrollVideoStaging,
  posterOnlyBanner,
  scrollVideoClipBudget,
  scrollVideoTargetDir,
} from './media-policy.js';

/**
 * What this module reaches for on the pipeline, and nothing else.
 * A `Pick`, so an undeclared `this.` is a compile error rather than a
 * runtime surprise.
 */
export type MediaDeps = Pick<
  SandboxPipelineService,
  | 'config'
  | 'log'
  | 'mediaContainerIsLive'
  | 'redis'
  | 'sideCallSink'
  | 'stageMediaFiles'
  | 'storage'
>;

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
export async function sourceScrollVideoImage(
  deps: MediaDeps,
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
      deps.log.info(
        { ...ctx, bytes: attachment.bytes, cap: SCROLL_VIDEO_MAX_ATTACHMENT_BYTES },
        'scroll_video_attachment_too_large_falling_back_to_search',
      );
    } else {
      try {
        const buffer = await deps.storage.downloadAssetBuffer(attachment.storageKey);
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
        deps.log.warn({ err, ...ctx }, 'scroll_video_attachment_read_failed_falling_back');
      }
    }
  }

  // Reaching here means (1) produced nothing — no attachment, one over the
  // size cap, or an unreadable download — so the remaining order is decided by
  // the pure helper rather than by the shape of this function.
  let plan = planHeroImageSource({
    hasUsableAttachment: false,
    imageGenEnabled: deps.config.media.imageEnabled,
    imagePrompt: intent.imagePrompt,
  });

  // ── 2. Generated hero keyframe (A1) ──────────────────────────────────────
  if (plan.source === 'generated') {
    // A SECOND paid fal call. The abort gates on either side of this function
    // bracket the clip, not this — so re-check here, or a Stop pressed during
    // the (network-bound) intent call still buys an image.
    if (spec.abortSignal?.aborted) {
      deps.log.info({ ...ctx }, 'scroll_video_abandoned_cancelled_pre_image_gen');
      return null;
    }
    const generated = await generateHeroImage(
      // Both sizing dialects are sent: `image_size` suits the flux-pro enum
      // models, `aspect_ratio` the ultra/Seedream/Imagen family (which is
      // where the high-resolution stills come from). fal ignores whichever
      // field a given model does not declare, so this stays swap-safe.
      { prompt: intent.imagePrompt, aspectRatio: '16:9' },
      {
        apiKey: deps.config.media.falApiKey,
        model: deps.config.media.imageModel,
        timeoutMs: deps.config.media.timeoutMs,
        pollIntervalMs: deps.config.media.pollIntervalMs,
        imageSize: deps.config.media.imageSize,
        log: deps.log,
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
        log: deps.log,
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
    deps.log.warn(
      // `generated` separates the two failure modes: fal never produced an
      // image (false) vs it did and the CDN download failed (true).
      { ...ctx, model: deps.config.media.imageModel, generated: generated !== null },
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
    accessKey: deps.config.unsplash.accessKey,
    timeoutMs: deps.config.unsplash.timeoutMs,
    log: deps.log,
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
      redis: deps.redis,
      log: deps.log,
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
    timeoutMs: deps.config.unsplash.timeoutMs,
    log: deps.log,
  });
  if (!ok) {
    deps.log.warn({ ...ctx, photoId: chosen.id }, 'scroll_video_source_download_failed');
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

/** The actual produce → guard → stage sequence. See runScrollVideoJob. */
export async function produceAndStageScrollVideo(
  deps: MediaDeps,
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
  deps.log.info(
    { ...ctx, kind: 'scroll_video', count: 1, provider: 'fal', model: deps.config.media.falModel },
    'scroll_video_fal_call_started',
  );
  const asset = await resolveScrollVideo(
    {
      imageUrl: spec.imageUrl,
      motionPrompt: spec.motionPrompt,
      workDir: spec.workDir,
    },
    {
      enabled: deps.config.media.enabled,
      apiKey: deps.config.media.falApiKey,
      model: deps.config.media.falModel,
      timeoutMs: deps.config.media.timeoutMs,
      pollIntervalMs: deps.config.media.pollIntervalMs,
      durationSeconds: deps.config.media.durationSeconds,
      frameCount: deps.config.media.frameCount,
      frameWidth: deps.config.media.frameWidth,
      mobileFrameWidth: deps.config.media.mobileFrameWidth,
      ffmpegPath: deps.config.media.ffmpegPath || undefined,
      log: deps.log,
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
    model: deps.config.media.falModel,
    credit_cost: deps.config.media.creditCost,
  };
  if (metered) {
    deps.log.info({ ...clipLog, metered: true }, '[media] clip generated (metered)');
  } else {
    // No hook wired (or it threw): the clip was produced and nothing was
    // billed. Keep this a WARN — it is real spend leaving no ledger row.
    deps.log.warn(
      { ...clipLog, unmetered: true },
      '[media] clip generated (unmetered — no billing hook)',
    );
  }

  if (spec.abortSignal?.aborted) {
    deps.log.info({ ...ctx }, 'scroll_video_staging_abandoned_cancelled');
    return 'skipped';
  }
  if (!(await deps.mediaContainerIsLive(spec.projectId, spec.containerId))) {
    deps.log.info({ ...ctx, containerId: spec.containerId }, 'scroll_video_staging_abandoned_container_gone');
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
    deps.log.warn({ ...ctx, planned: body.length }, 'scroll_video_no_frames_readable');
    return 'failed';
  }
  await deps.stageMediaFiles(spec.containerId, payload);

  // Re-check immediately before the READY-SIGNAL: the frame copy above can take
  // seconds, and publishing a manifest into a container that just died (or was
  // reclaimed by another project) is the one write that actively misleads.
  if (spec.abortSignal?.aborted) return 'skipped';
  if (!(await deps.mediaContainerIsLive(spec.projectId, spec.containerId))) return 'skipped';

  // manifest.json LAST — its presence is what tells the component the sequence
  // is complete and it may start requesting frames.
  await deps.stageMediaFiles(spec.containerId, [
    { containerPath: manifest.containerPath, content: await readFile(manifest.hostPath) },
  ]);
  spec.onChunk?.(`[media] scroll video ready — ${framesStaged} frames staged\n`);
  return 'staged';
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
export async function runScrollVideoJob(
  deps: MediaDeps,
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
): Promise<void> {
  const ctx = { projectId: spec.projectId, generationId: spec.generationId };
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), SCROLL_VIDEO_JOB_DEADLINE_MS);
      // Never hold the process open for a media job.
      timer.unref?.();
    });
    const outcome = await Promise.race([produceAndStageScrollVideo(deps, spec, ctx), deadline]);
    deps.log.info(
      { ...ctx, outcome, latency_ms: Date.now() - startedAt },
      'scroll_video_job_finished',
    );
    if (outcome === 'failed' || outcome === 'deadline') {
      spec.onChunk?.(posterOnlyBanner(outcome, Date.now() - startedAt));
    }
  } catch (err) {
    deps.log.warn({ err, ...ctx }, 'scroll_video_job_failed');
    spec.onChunk?.(posterOnlyBanner('threw', Date.now() - startedAt, (err as Error).message));
  } finally {
    if (timer) clearTimeout(timer);
    // Unconditional: staged, skipped, failed or abandoned past the deadline,
    // the clip + frames are tens of MB of host temp files.
    await rm(spec.workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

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
export async function prepareScrollVideoHero(
  deps: MediaDeps,
  spec: {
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
  },
): Promise<{ promptBlock: string; job: Promise<void> | null }> {
  const NONE: { promptBlock: string; job: Promise<void> | null } = { promptBlock: '', job: null };
  const ctx = { projectId: spec.projectId, generationId: spec.generationId };

  // The cap is enforced HERE, before anything is spent. One call site, one
  // retained promise ⇒ structurally impossible to fire fal twice for one run.
  if (scrollVideoClipBudget(deps.config.media.maxPerGeneration) < 1) {
    deps.log.info(
      { ...ctx, maxPerGeneration: deps.config.media.maxPerGeneration },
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
  const ffmpegBin = resolveFfmpegPath(deps.config.media.ffmpegPath || undefined);
  if (ffmpegBin === null || !existsSync(ffmpegBin)) {
    deps.log.warn(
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
      apiKey: deps.config.openrouter.apiKey,
      model: deps.config.openrouter.classifierModel,
      timeoutMs: deps.config.openrouter.timeoutMs,
      appUrl: deps.config.github.frontendUrl,
      log: deps.log,
      filmAlreadyRequested: spec.filmRequestedOutsideBrief === true,
      ...(((): { onUsage?: (u: RecordedUsage) => void } => {
        const sink = deps.sideCallSink(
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
      deps.log.info({ ...ctx }, 'scroll_video_not_wanted');
      return NONE;
    }

    // Re-checked after the (network-bound) intent call and again before the
    // fal call: the user may have pressed Stop while it was in flight, and
    // every step past here either asks them something or costs money.
    if (spec.abortSignal?.aborted) {
      deps.log.info({ ...ctx }, 'scroll_video_abandoned_cancelled_pre_source');
      return NONE;
    }

    const dir = await mkdtemp(nodePath.join(tmpdir(), `astra-scrollvideo-${spec.generationId}-`));
    workDir = dir;

    const sourced = await sourceScrollVideoImage(deps, intent, dir, spec);
    if (!sourced) {
      // No attachment, no candidates, or the download failed. Silent
      // feature-off — the build proceeds exactly as it would have.
      deps.log.info({ ...ctx, query: intent.imageQuery }, 'scroll_video_no_source_image');
      return NONE;
    }

    // POSTER FIRST, synchronously. This is what guarantees the component has
    // something real to paint even if fal is slow, fails, or the whole clip
    // never arrives — the difference between a poster-only hero and the
    // code-drawn placeholder gradient.
    const targetDir = scrollVideoTargetDir(spec.webOutputDir);
    await deps.stageMediaFiles(spec.containerId, [
      {
        containerPath: `${targetDir}/${SCROLL_VIDEO_POSTER_FILE}`,
        content: sourced.posterBytes,
      },
    ]);
    deps.log.info(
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
      deps.log.info({ ...ctx }, 'scroll_video_abandoned_cancelled_pre_fal');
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
      durationSeconds: deps.config.media.durationSeconds,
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
    deps.log.info(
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
    const job = runScrollVideoJob(deps, {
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
      deps.log.error({ err, ...ctx }, 'scroll_video_job_unhandled');
    });
    workDir = null;

    return {
      // hasVideo:false — the frames are still being produced. The block's
      // poster-only wording tells the model exactly that, and the component
      // already handles the arriving-late case.
      promptBlock: renderScrollVideoPrompt(SCROLL_VIDEO_PUBLIC_PATH, {
        frameCount: deps.config.media.frameCount,
        hasVideo: false,
      }),
      job,
    };
  } catch (err) {
    deps.log.warn({ err, ...ctx }, 'scroll_video_prepare_failed_continuing');
    return NONE;
  } finally {
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
