// Scroll-video orchestration — the single entrypoint the generation pipeline
// calls to turn a chosen still image into a folder of local WebP frames.
//
//   generateVideoFromImage(fal)  →  downloadToFile(video.mp4)  →
//   extractPoster(poster.webp)   →  extractFrames(frame-NNNN.webp) →
//   write manifest.json          →  ScrollVideoAsset
//
// Everything lands under `workDir` as PLAIN LOCAL FILES because the sandbox
// that builds the site has zero network egress — a remote video URL in the
// generated markup would render nothing.
//
// ── OUTPUT LAYOUT (load-bearing) ────────────────────────────────────────────
// FLAT. One directory, no `frames/` subdirectory:
//
//   workDir/poster.webp        the first frame
//   workDir/frame-0001.webp …  the sequence
//   workDir/m/frame-0001.webp… the SAME sequence at a phone-sized width
//   workDir/manifest.json      {"frameCount":N,"width":px,"ext":"webp","mobile":{…}}
//   workDir/video.mp4          the intermediate clip — NEVER staged
//
// ── THE MOBILE LADDER, and why it is not optional ───────────────────────────
// The whole sequence is downloaded before the scrub can start, so the frame set
// IS the page's weight. At the 240-frame / 1920px default that is ~25 MB, which
// a phone on cellular will simply never finish — and the frames were being
// cover-fitted down to a ~780px backing store on that device anyway, so ~95% of
// those bytes were decoded and thrown away. `m/` is the same film at
// SCROLL_VIDEO_MOBILE_FRAME_WIDTH (~1/4 the bytes) and the component picks the
// variant ONCE, from the space it actually has to paint into.
//
// It is a SUBDIRECTORY rather than a second name prefix so that `extractFrames`
// needs no changes at all: its stale-frame prune and its frame count both scan
// their own output directory, and two directories keep those two passes from
// counting each other's files.
//
// STRICTLY OPTIONAL: a failed mobile pass omits `mobile` from the manifest and
// changes nothing else. Every consumer treats its absence as "use the full-size
// frames", which is exactly the behaviour that shipped before it existed.
//
// It is flat because the generated component fetches `${src}/manifest.json`,
// `${src}/poster.webp` and `${src}/frame-NNNN.webp` from ONE url prefix (see
// sandbox-base/resources/templates/web-experience/components/media/
// ScrollVideoFrames.tsx). A `frames/` subdirectory here would put the frames one
// level below the manifest and every frame request would 404.
// `framesDir` therefore EQUALS `workDir`; it stays in ScrollVideoAsset because
// the staging planner addresses frames through it.
//
// > [!important] The staging step must copy `frame-*.webp`, `manifest.json` and
// > `poster.webp` EXPLICITLY, per file — never the whole directory, or the
// > tens-of-MB `video.mp4` ships into the project too. And `manifest.json` must
// > be copied LAST: its presence is the ready-signal the component polls for, so
// > shipping it first makes the canvas request frames that have not landed yet.
//
// DEGRADED-SAFE end to end: returns null when the feature is disabled or
// unconfigured, and on ANY step failing — never throws, so a slow or broken
// fal.ai / ffmpeg degrades to a build without the video hero instead of
// failing or stalling the generation. Same contract as
// images/image-asset.service.ts.
//
// On every failure path the intermediate clip and any partial frames/manifest
// are deleted (a failed run otherwise leaks tens of MB per generation). On
// SUCCESS `workDir` is left intact — the pipeline stages from it, then deletes
// it.

import { writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { generateVideoFromImage, type MediaLogger } from './fal.client.js';
import {
  downloadToFile,
  extractFrames,
  extractPoster,
  resolveFfmpegPath,
  FRAMES_TIMEOUT_MS,
  POSTER_TIMEOUT_MS,
} from './ffmpeg.js';

/** File names inside `workDir`. The generated component depends on these. */
const VIDEO_FILE = 'video.mp4';
const POSTER_FILE = 'poster.webp';
const MANIFEST_FILE = 'manifest.json';
/**
 * Subdirectory holding the phone-sized copy of the sequence. Published in the
 * manifest as `mobile.path`, so the component never hard-codes it — but it is
 * a fixed name here because the staging planner addresses those files by path.
 */
export const MOBILE_FRAMES_DIR = 'm';
/** Matches what extractFrames writes — used only to clean up a failed run. */
const FRAME_FILE_RE = /^frame-\d+\.webp$/i;

/**
 * Default ceiling for the WHOLE resolve (fal generate + download + poster +
 * frames). Deliberately ONE outer deadline rather than trusting the per-step
 * ceilings: those sum to ~14 minutes (240s fal + 240s download + 60s poster +
 * 300s frames), and a step that hangs just under its own timeout would keep the
 * promise — and the temp workDir — alive far past any useful point.
 */
export const DEFAULT_OVERALL_TIMEOUT_MS = 10 * 60 * 1000;

/** Everything the pipeline needs to stage the hero into the generated project. */
export interface ScrollVideoAsset {
  /**
   * Absolute path to the directory holding frame-NNNN.webp + manifest.json.
   * Under the flat layout this IS the work directory (poster and video.mp4 sit
   * beside them) — see the layout note at the top of this file.
   */
  framesDir: string;
  /** ACTUAL frames written (±1-2 vs the requested count — use this one). */
  frameCount: number;
  /** Absolute path to the first-frame poster. */
  posterPath: string;
  /** Absolute path to the downloaded source clip (not shipped to the project). */
  videoPath: string;
  /** Frame width in px. */
  width: number;
  /** Frame encoding — always WebP today; part of the manifest contract. */
  ext: 'webp';
  /**
   * The phone-sized ladder rung, or null when it was not produced (disabled,
   * configured no smaller than the full width, or the second ffmpeg pass
   * failed). Null is not an error — it means "full-size frames only".
   */
  mobile: ScrollVideoVariant | null;
}

/** One rung of the resolution ladder below the full-size sequence. */
export interface ScrollVideoVariant {
  /** Directory name relative to the media root, e.g. `m`. */
  path: string;
  /** ACTUAL frames written in this variant. */
  frameCount: number;
  /** Frame width in px. */
  width: number;
}

/** Shape written to `manifest.json` and read by the generated component. */
export interface ScrollVideoManifest {
  frameCount: number;
  width: number;
  ext: 'webp';
  /**
   * OPTIONAL and omitted entirely when there is no smaller rung. The component
   * reads its absence as "there is only one sequence", which is the behaviour
   * every manifest written before this field existed still gets.
   */
  mobile?: ScrollVideoVariant;
}

export interface ResolveScrollVideoConfig {
  /** Master switch — false ⇒ returns null immediately (config.media.enabled). */
  enabled: boolean;
  /** FAL_API_KEY. Empty ⇒ returns null immediately. */
  apiKey: string;
  /** FAL_VIDEO_MODEL slug. */
  model: string;
  /** Overall budget for the fal generate call (submit + poll + result), in ms. */
  timeoutMs: number;
  /** Delay between fal status polls, in ms. */
  pollIntervalMs: number;
  /** Requested fal output resolution (e.g. '1080p'); empty ⇒ model default. */
  resolution?: string | undefined;
  /** Requested clip length in seconds. */
  durationSeconds: number;
  /** Target frame count across the clip. */
  frameCount: number;
  /** Frame/poster width in px. */
  frameWidth: number;
  /**
   * Width of the phone-sized rung. 0/absent, or anything not smaller than
   * `frameWidth`, disables the second pass — an "identical but differently
   * named" sequence would double the staged bytes for nothing.
   */
  mobileFrameWidth?: number | undefined;
  /** Override for the ffmpeg binary (config.media.ffmpegPath ← FFMPEG_PATH). */
  ffmpegPath?: string | undefined;
  /** Override for the ffprobe binary. */
  ffprobePath?: string | undefined;
  /**
   * Ceiling for the whole resolve, defaulting to DEFAULT_OVERALL_TIMEOUT_MS.
   * Enforced with deadline checks BETWEEN steps (not a Promise.race) so the
   * cleanup of a partial run always runs before returning.
   */
  overallTimeoutMs?: number | undefined;
  log?: MediaLogger | undefined;
}

export interface ResolveScrollVideoInput {
  /** Publicly reachable still image to animate (e.g. a curated Unsplash URL). */
  imageUrl: string;
  /** Single-shot motion description from planMediaIntent. */
  motionPrompt: string;
  /**
   * ABSOLUTE path to a directory this run OWNS and may write into; created if
   * absent. Callers must pass a DEDICATED temp directory (one per job) — this
   * function writes fixed file names into it and deletes those files on a
   * failure, so pointing it at a shared or pre-populated directory would
   * clobber whatever else lives there. A relative path is rejected.
   */
  workDir: string;
}

/** Coerce an untrusted numeric to a positive integer, or 0. NaN-safe. */
function positiveIntOrZero(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : 0;
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Best-effort file removal. Never throws. */
async function removeQuietly(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    /* never created, already gone, or held open elsewhere */
  }
}

/**
 * Delete what a FAILED run produced: the intermediate clip (tens of MB), any
 * frames written before the failure, and the manifest.
 *
 * Targeted, never a recursive wipe of `workDir` — this function is handed a
 * caller-supplied path, and `rm -rf` on one of those is a footgun that only
 * needs to be wrong once. `poster.webp` is deliberately KEPT: it is a single
 * small file, it is not part of the leak this guards against, and leaving it
 * costs nothing (the pipeline only stages when a complete asset is returned,
 * and it deletes the whole temp dir afterwards regardless).
 */
async function cleanupPartial(workDir: string, log?: MediaLogger | undefined): Promise<void> {
  try {
    await removeQuietly(path.join(workDir, VIDEO_FILE));
    await removeQuietly(path.join(workDir, MANIFEST_FILE));
    // Both rungs. The mobile pass runs after the full-size one, so a failure
    // anywhere downstream of it can leave a second full sequence on disk —
    // which is the same tens-of-MB-per-generation leak this function exists to
    // prevent, just in a subdirectory where the top-level scan cannot see it.
    // The directory itself is left behind (empty, ~0 bytes); the caller deletes
    // the whole temp dir, and a recursive `rm` on a caller-supplied path is the
    // footgun this function deliberately avoids.
    for (const dir of [workDir, path.join(workDir, MOBILE_FRAMES_DIR)]) {
      const entries = await readdir(dir).catch(() => [] as string[]);
      await Promise.all(
        entries
          .filter((name) => FRAME_FILE_RE.test(name))
          .map((name) => removeQuietly(path.join(dir, name))),
      );
    }
  } catch (err) {
    // Cleanup is best-effort by definition — a failure here must never change
    // what the caller sees (still null), only cost some disk.
    log?.warn({ caller: 'scroll_video', err: (err as Error).message }, 'scroll_video_cleanup_failed');
  }
}

/**
 * Produce a scroll-scrub frame sequence for one build.
 *
 * Returns null when disabled/unconfigured or when ANY step fails. Note that a
 * successful poster with failed frames still returns null: the pipeline treats
 * poster-only as a separate concern, and keeping this contract binary ("a
 * complete asset, or nothing") means callers never have to reason about a
 * half-staged media directory.
 *
 * Never throws — including when handed a malformed `input`/`cfg` from a
 * non-TypeScript caller.
 */
export async function resolveScrollVideo(
  input: ResolveScrollVideoInput,
  cfg: ResolveScrollVideoConfig,
): Promise<ScrollVideoAsset | null> {
  // Defensive argument handling: every read below is typeof-guarded so a
  // malformed call degrades to null instead of throwing past the caller.
  if (typeof cfg !== 'object' || cfg === null) return null;
  if (typeof input !== 'object' || input === null) return null;
  if (!cfg.enabled || trimmed(cfg.apiKey).length === 0) return null;

  const imageUrl = trimmed(input.imageUrl);
  const motionPrompt = trimmed(input.motionPrompt);
  const rawWorkDir = trimmed(input.workDir);
  if (imageUrl.length === 0 || rawWorkDir.length === 0) return null;

  const frameCountRequested = positiveIntOrZero(cfg.frameCount);
  const frameWidth = positiveIntOrZero(cfg.frameWidth);
  if (frameCountRequested === 0 || frameWidth === 0) return null;

  // ── PREFLIGHT: do not buy a clip we cannot decode ──────────────────────────
  //
  // ffmpeg is needed at step 3 of 4, so until now the order of events on a host
  // without it was: pay fal, download tens of MB, THEN fail — and the user got a
  // static poster with no explanation and a real charge. Measured on the VPS
  // 2026-08-15: the whole feature presents as "the background is just an image
  // and does not react to scroll", which is indistinguishable from a bug in the
  // component.
  //
  // The binary is genuinely likely to be absent rather than this being defensive
  // programming: this repo's `.npmrc` sets `ignore-scripts=true`, so
  // ffmpeg-static's postinstall never downloads its payload and
  // `require('ffmpeg-static')` resolves to a PATH THAT DOES NOT EXIST. Hence the
  // existsSync — a non-empty string from that package proves nothing.
  const ffmpegBinary = resolveFfmpegPath(cfg.ffmpegPath);
  if (ffmpegBinary === null || !existsSync(ffmpegBinary)) {
    cfg.log?.warn(
      {
        caller: 'scroll_video',
        ffmpeg_path: ffmpegBinary ?? '(none resolved)',
        configured: trimmed(cfg.ffmpegPath).length > 0,
      },
      'scroll_video_no_ffmpeg_binary',
    );
    return null;
  }

  // Path containment: require an absolute path, THEN normalise. The order is
  // load-bearing — `path.resolve` makes every input absolute by joining it to
  // process.cwd(), so testing after resolving would accept a relative path and
  // quietly write frames into the server's working directory.
  if (!path.isAbsolute(rawWorkDir)) return null;
  const workDir = path.resolve(rawWorkDir);

  const startedAt = Date.now();
  const overallTimeoutMs =
    positiveIntOrZero(cfg.overallTimeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS) ||
    DEFAULT_OVERALL_TIMEOUT_MS;
  const deadline = startedAt + overallTimeoutMs;
  const remaining = (): number => deadline - Date.now();
  // A NaN/absent per-step budget would make every `Math.min(...)` below NaN and
  // abort each step instantly; fall back to the (already bounded) overall one.
  const stepTimeoutMs = positiveIntOrZero(cfg.timeoutMs) || overallTimeoutMs;

  // FLAT layout — frames, manifest and poster are siblings; see the header.
  const videoPath = path.join(workDir, VIDEO_FILE);
  const posterPath = path.join(workDir, POSTER_FILE);
  const framesDir = workDir;

  /** Log the overall-deadline miss, clean up, and return null. */
  const abandon = async (step: string): Promise<null> => {
    cfg.log?.warn(
      { caller: 'scroll_video', step, overall_timeout_ms: overallTimeoutMs },
      'scroll_video_overall_timeout',
    );
    await cleanupPartial(workDir, cfg.log);
    return null;
  };

  try {
    await mkdir(workDir, { recursive: true });
  } catch (err) {
    cfg.log?.warn(
      { caller: 'scroll_video', err: (err as Error).message },
      'scroll_video_workdir_failed',
    );
    return null;
  }

  if (remaining() <= 0) return abandon('generate');
  const generated = await generateVideoFromImage(
    {
      imageUrl,
      motionPrompt,
      durationSeconds: cfg.durationSeconds,
    },
    {
      apiKey: cfg.apiKey,
      model: cfg.model,
      // Clamp every step to the outer budget so the deadline is real rather
      // than advisory — otherwise the LAST step could start one tick before it.
      timeoutMs: Math.min(stepTimeoutMs, remaining()),
      pollIntervalMs: cfg.pollIntervalMs,
      ...(cfg.resolution ? { resolution: cfg.resolution } : {}),
      log: cfg.log,
    },
  );
  if (generated === null) {
    await cleanupPartial(workDir, cfg.log);
    return null;
  }

  if (remaining() <= 0) return abandon('download');
  const downloaded = await downloadToFile(generated.videoUrl, videoPath, {
    timeoutMs: Math.min(stepTimeoutMs, remaining()),
    log: cfg.log,
  });
  if (!downloaded) {
    await cleanupPartial(workDir, cfg.log);
    return null;
  }

  if (remaining() <= 0) return abandon('poster');
  const posterOk = await extractPoster(videoPath, posterPath, {
    width: frameWidth,
    ffmpegPath: cfg.ffmpegPath,
    timeoutMs: Math.min(POSTER_TIMEOUT_MS, remaining()),
    log: cfg.log,
  });
  if (!posterOk) {
    await cleanupPartial(workDir, cfg.log);
    return null;
  }

  if (remaining() <= 0) return abandon('frames');
  const frameCount = await extractFrames(videoPath, framesDir, {
    frameCount: frameCountRequested,
    width: frameWidth,
    ffmpegPath: cfg.ffmpegPath,
    ffprobePath: cfg.ffprobePath,
    timeoutMs: Math.min(FRAMES_TIMEOUT_MS, remaining()),
    log: cfg.log,
  });
  if (frameCount <= 0) {
    await cleanupPartial(workDir, cfg.log);
    return null;
  }

  // ── The phone-sized rung ───────────────────────────────────────────────────
  // Deliberately AFTER the full-size pass and deliberately non-fatal: a phone
  // getting the big frames is a slow page, but a generation that failed because
  // an optional second ffmpeg pass timed out is no page at all. Every failure
  // here leaves `mobile` null and the sequence behaves exactly as it did before
  // the ladder existed.
  const mobileWidth = positiveIntOrZero(cfg.mobileFrameWidth ?? 0);
  let mobile: ScrollVideoVariant | null = null;
  if (mobileWidth > 0 && mobileWidth < frameWidth && remaining() > 0) {
    const mobileDir = path.join(workDir, MOBILE_FRAMES_DIR);
    const mobileCount = await extractFrames(videoPath, mobileDir, {
      frameCount: frameCountRequested,
      width: mobileWidth,
      // The duration is already known from the full-size pass's own probe;
      // passing it skips a second ffprobe round-trip on the same file.
      ...(cfg.durationSeconds > 0 ? { durationSeconds: cfg.durationSeconds } : {}),
      ffmpegPath: cfg.ffmpegPath,
      ffprobePath: cfg.ffprobePath,
      timeoutMs: Math.min(FRAMES_TIMEOUT_MS, Math.max(1, remaining())),
      log: cfg.log,
    });
    if (mobileCount > 0) {
      mobile = { path: MOBILE_FRAMES_DIR, frameCount: mobileCount, width: mobileWidth };
    } else {
      cfg.log?.warn(
        { caller: 'scroll_video', mobile_width: mobileWidth },
        'scroll_video_mobile_frames_failed',
      );
    }
  }

  // The manifest carries the ACTUAL count — the component reads it to size its
  // preload loop, so writing the requested count would race past the last file.
  // Written LAST for the same reason it is COPIED last during staging.
  const manifest: ScrollVideoManifest = {
    frameCount,
    width: frameWidth,
    ext: 'webp',
    // OMITTED, not null: the field is optional in the contract and an absent
    // key is what every older manifest looks like.
    ...(mobile !== null ? { mobile } : {}),
  };
  try {
    await writeFile(path.join(workDir, MANIFEST_FILE), JSON.stringify(manifest), 'utf-8');
  } catch (err) {
    cfg.log?.warn(
      { caller: 'scroll_video', err: (err as Error).message },
      'scroll_video_manifest_failed',
    );
    await cleanupPartial(workDir, cfg.log);
    return null;
  }

  cfg.log?.info(
    {
      caller: 'scroll_video',
      frames: frameCount,
      width: frameWidth,
      mobile_frames: mobile?.frameCount ?? 0,
      mobile_width: mobile?.width ?? 0,
      duration_s: cfg.durationSeconds,
      latency_ms: Date.now() - startedAt,
    },
    'scroll_video_resolved',
  );

  return {
    framesDir,
    frameCount,
    posterPath,
    videoPath,
    width: frameWidth,
    ext: 'webp',
    mobile,
  };
}

export interface RenderScrollVideoPromptOptions {
  /** Frames actually staged (ScrollVideoAsset.frameCount), 0 when none. */
  frameCount: number;
  /** True once the full frame sequence is on disk and ready to scrub. */
  hasVideo: boolean;
}

/**
 * Render the prompt block injected into the build prompt (via buildAstraPrompt).
 * Returns '' when the feature produced nothing, so callers can append it
 * unconditionally. Ownership of the exact wording lives HERE (not in
 * pipeline.service) so it is unit-tested and evolves with the staging code —
 * same arrangement as renderImageAssetsPrompt.
 *
 * `publicMediaPath` is the path the files are reachable at INSIDE the generated
 * project (e.g. `/media/hero`), not a host path.
 */
export function renderScrollVideoPrompt(
  publicMediaPath: string,
  opts: RenderScrollVideoPromptOptions,
): string {
  const publicPath = publicMediaPath.trim().replace(/\/+$/, '');
  // Nothing staged at all ⇒ no block. A poster-only / still-arriving state
  // (frames > 0 but not yet complete) DOES get a block — the component handles it.
  if (publicPath.length === 0 || (!opts.hasVideo && opts.frameCount <= 0)) return '';

  const inventory = opts.hasVideo
    ? `\`poster.webp\` (the first frame), \`manifest.json\` ` +
      `({"frameCount":${opts.frameCount},"width":<px>,"ext":"webp"}), and ${opts.frameCount} ` +
      'sequential frames named `frame-0001.webp`, `frame-0002.webp`, … .'
    : '`poster.webp` (the first frame) and `manifest.json`. The frame files may ' +
      'still be arriving while you build — that is expected, and the component ' +
      'already handles the poster-only case (it paints poster.webp until the ' +
      'sequence is complete). Compose it exactly the same way.';

  return (
    '\n\n--- SCROLL-DRIVEN VIDEO BACKGROUND (already prepared — compose it) ---\n' +
    'A cinematic scroll-scrubbed film has been prepared for this build and staged as ' +
    `LOCAL files at \`${publicPath}\`. That directory contains ${inventory}\n\n` +
    // MEASURED, every film run to date: `app/page.tsx` ships as a 513-line demo
    // SaaS page ("Kestrel") with a pre-wired <Hero3D scene="ShaderGradient">, a
    // <Product3D> stage, a <Scene3DStory>, two <Marquee>s, an <AnimatedCounter>,
    // and sections carrying `bg-muted/40` and `border-y border-border`. The model
    // EDITS that page rather than replacing it, so every generated site inherited
    // the same skeleton — and the user's two standing complaints ("a bad 3D
    // element in the middle for no reason" and "the sections take the whole
    // screen and the video is not visible") are both just leftovers from it.
    //
    // The demo page is useful as a worked example of composition. It is actively
    // harmful as a starting point for a film page, so on this path it is ordered
    // DELETED rather than adapted, and the sections are ordered to come from the
    // brief. Stated first, before the composition instructions, because by the
    // time the model is choosing backgrounds it has already decided to keep them.
    'START BY EMPTYING app/page.tsx. It currently contains a DEMO PAGE for a fictional product ' +
    '— a 3D hero, a product stage, a scroll story, marquees, an animated stat row, a features ' +
    'grid, a customers strip and a CTA. NONE of that belongs in this build. Delete the whole ' +
    "page body and every import it used, then write the sections THIS brief asks for. Do not " +
    'adapt the demo sections, do not keep one "because it fits", and do not leave a <Hero3D>, ' +
    '<Product3D> or <Scene3DStory> behind — a leftover 3D element sitting in the middle of a ' +
    'film page is the single most common defect in these builds, and it is always a leftover ' +
    'rather than a decision. The page you ship should look like it was written for this brief ' +
    'and no other.\n' +
    "THE FILM IS THE PAGE'S FULL-PAGE BACKGROUND, NOT A SECTION. Wrap the ENTIRE page content in " +
    'the PRE-BUILT component from `components/media`, so the whole page scrolls over ' +
    'the film and the document scroll scrubs it from the first frame to the last:\n\n' +
    "    import { ScrollVideoBackground } from '@/components/media';\n\n" +
    `    <ScrollVideoBackground src="${publicPath}">\n` +
    '      {/* every section of the page, in order, unchanged */}\n' +
    '    </ScrollVideoBackground>\n\n' +
    // CHANGED 2026-08-15 after the first run where the film actually played.
    //
    // The old contract offered SOLID `bg-background` as the normal treatment for
    // "anything with real reading", and the model used it exactly as written:
    // solid, solid, transparent, solid, transparent, solid footer. The film was a
    // brief glimpse between opaque slabs, and the page read as black panels with
    // a video occasionally showing up — which is not what a film background is
    // for. The user's words: "most of the screen is taken by the other stuff and
    // the video has just fallen out".
    //
    // So OPAQUE IS NOW BANNED OUTRIGHT, and the legibility job moves to
    // translucency + blur. This is the one instruction the model followed
    // faithfully and still produced the wrong page, which is the signature of a
    // bad rule rather than a disobedient model.
    'THE FILM MUST BE VISIBLE THROUGH EVERY SECTION. It is the page\'s background from the ' +
    'first pixel to the last, and the reader should feel it moving under the content the ' +
    'whole way down. NEVER put an opaque background on a section — no `bg-background`, no ' +
    '`bg-black`, no solid colour, no opaque gradient. A section that blocks the film is the ' +
    'single worst thing you can do on this page.\n' +
    'Each section chooses only HOW MUCH the film shows, never whether:\n' +
    '  - NO background class — the film at full strength. Use it for the hero, chapter ' +
    'breaks, a single statement, a stat line. Make these tall (`min-h-screen`): that is the ' +
    'scroll distance the film gets to actually move through.\n' +
    '  - `bg-background/40 backdrop-blur-sm` — a light veil. Short paragraphs, a quote, a ' +
    'small list. The film still reads clearly behind it.\n' +
    '  - `bg-background/65 backdrop-blur-md` — THE READING TREATMENT, and the densest thing ' +
    'on the page. Use it for genuinely long copy, a table, a spec list. The film is still ' +
    'visible through it; that is the point of the blur.\n' +
    'If copy is hard to read, raise `overlay` on <ScrollVideoBackground> or put the panel on ' +
    'the INNER block (a card) rather than the whole section — never by making a section ' +
    'opaque. Prefer narrow, centred columns over full-bleed slabs: a `max-w-2xl` panel keeps ' +
    'most of the frame open while still giving type a home.\n' +
    'The SECTIONS come from the brief and the user\'s answers — this is how each one picks a ' +
    'background, never a running order to fill in.\n' +
    // The film is the most expensive asset on the page and the reason the user
    // switched this on. Two runs came back with it technically present and
    // visually incidental — a strip behind dense content. "Do not hide it" was
    // not enough; the BUDGET has to be stated as a number.
    'GIVE THE FILM THE MAJORITY OF THE SCREEN. Across the whole page, MOST of the vertical ' +
    'scroll should be sections with NO background at all — the film alone, carrying a headline ' +
    'or a single line and nothing else. Veiled reading panels are the minority, and each one ' +
    'should end well before the next screenful begins. If you find yourself writing a third ' +
    'veiled panel in a row, the copy belongs in fewer, shorter sections. Use `overlay="soft"` ' +
    'and let the footage carry the page: the film is the most expensive thing on this site and ' +
    'the reason the user asked for it — a page where it reads as a texture behind content has ' +
    'wasted it.\n' +
    'Pass `overlay="strong"` when the copy is dense or `overlay="none"` when every ' +
    'section brings its own panel; the default `soft` scrim suits most pages.\n' +
    'Render it ONCE, wrapping everything. Do NOT also render `<ScrollVideoSection>` on the ' +
    'same directory — each one preloads the entire frame sequence, so two of them cost ' +
    'twice the memory and twice the requests for one picture.\n' +
    'Do NOT hand-roll canvas scrubbing, scroll listeners, requestAnimationFrame frame ' +
    'swapping, a <video> element, or any scroll-video library — the component already ' +
    'implements preloading, canvas drawing, the scroll→frame mapping, and the ' +
    'reduced-motion fallback. Do NOT reference a remote video URL or any CDN asset: ' +
    'this build has NO network access, so only the local files under ' +
    `${publicPath} will load. Do not rename, move, or re-encode those files.\n` +
    // THE RUNWAY. 120 frames scrubbed across the WHOLE document: on a two-screen
    // page the entire film plays in two flicks of the wheel and reads as a jump
    // cut. Nothing else in the prompt tells the model how tall to build, and it
    // cannot infer it — the frame count is invisible from inside the component.
    "\nGIVE THE FILM ROOM TO PLAY. The whole document's scroll is what advances the film from " +
    'its first frame to its last, so a short page plays the entire film in two flicks of the ' +
    'wheel and reads as a jump cut. The page needs roughly SIX viewport heights of scroll before ' +
    'the film reads as motion. Get there from the CONTENT, never from padding: give each ' +
    'transparent reveal section `min-h-screen`, and let the reading sections be as long as their ' +
    'copy really is. If the brief genuinely calls for a short page, that is a signal the film ' +
    'should be a `<ScrollVideoSection>` chapter instead of the page background.\n' +
    // Frame 0 and frame 119 are the two frames a reader is guaranteed to sit on,
    // and both are currently left to chance.
    "The FIRST section must be transparent and `min-h-screen` — the reader lands on the film's " +
    'opening frame and it should be the hero. The FOOTER is the one place a denser panel is ' +
    "right (`bg-background/80 backdrop-blur-md`) — it sits on the film's final frame and small " +
    'print needs the contrast — but even it is TRANSLUCENT, never opaque: the last frame is the ' +
    'one the reader rests on and it should still be there behind the address.\n' +
    // PRECEDENCE against THREE_D_RULE, which on a '3d' build legitimately orders a
    // standing scene. Mirrored from the 3D side in THREE_D_RULE so the two
    // injected blocks cannot contradict each other.
    //
    // The COMPOSITE is now the sanctioned answer to "this build has both", and it
    // is deliberately the only one: nested, the two layers are one picture (the
    // scene drops its poster and scrim automatically — see
    // components/media/substrate-context.ts). SIDE BY SIDE they are still two
    // full-screen systems fighting for the same headline and the same GPU, which
    // is what this paragraph has always existed to prevent.
    // MEASURED FAILURE, 2026-08-15 (generation 996d1090): the first live build of
    // this instruction spent 17 minutes making 194 reads and ZERO writes, re-reading
    // Scene3DBackdrop.tsx x4, ScrollVideoBackground.tsx x3 and ScrollVideoFrames.tsx
    // x3, and was killed by the no-write watchdog at exactly 600s. The model went
    // looking for a props contract it had been told it did not need.
    //
    // So the snippet is now declared SUFFICIENT, in those words. "Pass nothing
    // extra" describes the code; "do not open the component source" is the
    // instruction that actually stops the reading. Everything explanatory moved to
    // the skill — an injected block is a work order, not a rationale.
    'IF THIS BUILD ALSO CALLS FOR A FULL-PAGE 3D SCENE, NEST IT — film outside, scene inside. ' +
    'Copy this exactly and fill in the scene name:\n\n' +
    `    <ScrollVideoBackground src="${publicPath}" overlay="soft">\n` +
    '      <Scene3DBackdrop scene="..." params={{ look: \'cinematic\' }}>\n' +
    '        {/* every section of the page, in order, unchanged */}\n' +
    '      </Scene3DBackdrop>\n' +
    '    </ScrollVideoBackground>\n\n' +
    'THAT SNIPPET IS THE WHOLE CONTRACT. Both components already handle the layering, the ' +
    'poster, the scrim and reduced motion between them — there is nothing to wire, nothing to ' +
    'pass down, and no prop you have not been shown. Do NOT open ScrollVideoBackground.tsx, ' +
    'Scene3DBackdrop.tsx or ScrollVideoFrames.tsx to check: reading them tells you nothing you ' +
    'need and it is how a build runs out of time before it writes anything. Set `overlay` on ' +
    'the FILM only, and keep the SCENE SPARSE — a scene that fills the frame hides the film.\n' +
    'Do NOT put them SIDE BY SIDE, and do NOT render `<Hero3D>` or `<Product3D>` anywhere on ' +
    'this page: those stand in the flow behind their own copy, so they compete with the film ' +
    'for the same headline and cost a second WebGL context. A `<Scene3DStory>` further down the ' +
    'page, inside a SOLID section, is still fine.\n' +
    "Type over the film must be SHORT. Over a transparent section put only headings, one-line " +
    'statements, stats or a CTA — never a paragraph, never a table, never a form. The film ' +
    'changes brightness frame to frame, so anything that takes more than a moment to read ' +
    'belongs in a solid or `bg-background/70 backdrop-blur` section. Do not compensate with a ' +
    'colour you picked or a text-shadow; the `overlay` prop is the contrast mechanism.\n' +
    'Load the `motion-and-3d` skill before you compose — it carries the full props table for ' +
    '`<ScrollVideoBackground>` / `<ScrollVideoSection>` and the rules about ancestors with ' +
    '`overflow-hidden`.'
  );
}
