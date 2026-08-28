// The scroll film's RULES, with none of its I/O.
//
// Kept apart from `media.ts` for the same reason `motion-gates.ts` and
// `scene-catalog.ts` are kept apart from the pipeline: eligibility, the clip
// budget, the staging layout and the prompt gating are pure decisions, and a
// pure decision should be testable without a container, a fal key or a clock.

import nodePath from 'node:path';

import type { AstraPlatform } from '../controller/index.js';
import type { SceneMatch } from '../sandbox/scene-catalog.js';
import type { ScrollVideoAsset } from '../media/index.js';
import type { MotionLevel } from './policy.js';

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

// The watchdog budgets and the no-write ceiling moved with the turn they bound,
// into run/turn.ts. Re-exported: motion-watchdog.test.ts pins them from here.
export { THREE_D_NO_WRITE_MULTIPLIER, astraWatchdogBudgets } from '../run/turn.js';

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
