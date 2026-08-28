/**
 * Scroll-video hero + 3D scene wiring — the rules that decide whether this build
 * spends money, where the resulting bytes land, and what the model is told.
 *
 * Same idiom as motion-routing.test.ts: the service is never booted. Every rule
 * that matters here is a pure exported helper precisely so it can be pinned
 * without docker, redis, fal or an LLM.
 *
 * Four classes of test, in descending order of how expensive the failure is:
 *
 *  1. ELIGIBILITY. Every clause is a path that either cannot render the
 *     component, should not pay for a clip, or already has a page. A regression
 *     here is a silent per-generation charge on traffic that never wanted one.
 *  2. THE STAGING LAYOUT. `resolveScrollVideo` reports its output through
 *     `framesDir`/`posterPath`; the generated component reads everything FLAT
 *     under one URL prefix. Getting that mapping wrong renders a placeholder
 *     gradient with a perfectly green build — invisible to tsc, invisible to
 *     `npm run build`, invisible in logs. It is also locked against the
 *     component's own source, on disk, below.
 *  3. PROMPT GATING. A block that describes files which do not exist sends the
 *     model composing a component against 404s.
 *  4. THE CAP. `config.media.maxPerGeneration` had no reader at all before this.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  SCROLL_VIDEO_FINALIZE_GRACE_MS,
  SCROLL_VIDEO_JOB_DEADLINE_MS,
  SCROLL_VIDEO_MANIFEST_FILE,
  SCROLL_VIDEO_POSTER_FILE,
  SCROLL_VIDEO_PUBLIC_PATH,
  SCROLL_VIDEO_SLOT_DIR,
  buildAstraPrompt,
  meterScrollVideoClip,
  planScrollVideoStaging,
  sceneBlockEligible,
  sceneMatchIsFallback,
  scrollVideoClipBudget,
  scrollVideoEligible,
  scrollVideoFrameName,
  scrollVideoTargetDir,
  userRequestedFilm,
  type MotionLevel,
  type ScrollVideoEligibilityInput,
} from './pipeline.service.js';
import { matchScene, renderSceneMatchPrompt } from './scene-catalog.js';
import { renderScrollVideoPrompt, type ScrollVideoAsset } from '../media/index.js';
import { templateDir } from '../../test-helpers/paths.js';

/** The eligible case; each test flips exactly one field away from it. */
const ELIGIBLE: ScrollVideoEligibilityInput = {
  platform: 'web',
  motionLevel: '3d',
  isPartial: false,
  adminPanel: false,
  isResume: false,
  mediaEnabled: true,
  userRequestedFilm: true,
};

describe('scroll-video eligibility', () => {
  it('allows the two motion tiers on a greenfield web build', () => {
    expect(scrollVideoEligible({ ...ELIGIBLE, motionLevel: '3d' })).toBe(true);
    expect(scrollVideoEligible({ ...ELIGIBLE, motionLevel: 'animated' })).toBe(true);
  });

  it('refuses a standard build — the tier that carries ~all of today traffic', () => {
    expect(scrollVideoEligible({ ...ELIGIBLE, motionLevel: 'standard' })).toBe(false);
  });

  it('refuses mobile at every motion level — RN cannot render the DOM canvas', () => {
    for (const motionLevel of ['standard', 'animated', '3d'] as MotionLevel[]) {
      expect(scrollVideoEligible({ ...ELIGIBLE, platform: 'mobile', motionLevel })).toBe(false);
    }
  });

  it('refuses partial/extend, admin-panel and resume runs', () => {
    expect(scrollVideoEligible({ ...ELIGIBLE, isPartial: true })).toBe(false);
    expect(scrollVideoEligible({ ...ELIGIBLE, adminPanel: true })).toBe(false);
    // The costly one: a regenerate on an existing project must not silently buy
    // another clip for a page that already exists.
    expect(scrollVideoEligible({ ...ELIGIBLE, isResume: true })).toBe(false);
  });

  it('refuses everything when the feature is off (no FAL key)', () => {
    expect(scrollVideoEligible({ ...ELIGIBLE, mediaEnabled: false })).toBe(false);
  });

  it('refuses a run the user never asked for a film on', () => {
    // THE clause that makes this a spend authorisation rather than a
    // capability check. Motion is the baseline for every website now, so
    // without it a plain "build me a bakery site" would be eligible for a paid
    // fal clip on the strength of the classifier's guess alone.
    expect(scrollVideoEligible({ ...ELIGIBLE, userRequestedFilm: false })).toBe(false);
    // ...at BOTH motion tiers, including the 3D build type: picking 3D asks for
    // 3D, and the film is a separate switch on top of it.
    expect(
      scrollVideoEligible({ ...ELIGIBLE, motionLevel: 'animated', userRequestedFilm: false }),
    ).toBe(false);
  });

  it('is conjunctive — the full matrix has exactly the expected true cells', () => {
    const platforms = ['web', 'mobile'] as const;
    const levels: MotionLevel[] = ['standard', 'animated', '3d'];
    const flags = [false, true];
    let allowed = 0;
    let total = 0;
    for (const platform of platforms) {
      for (const motionLevel of levels) {
        for (const isPartial of flags) {
          for (const adminPanel of flags) {
            for (const isResume of flags) {
              for (const mediaEnabled of flags) {
                for (const userRequestedFilm of flags) {
                  total += 1;
                  const ok = scrollVideoEligible({
                    platform,
                    motionLevel,
                    isPartial,
                    adminPanel,
                    isResume,
                    mediaEnabled,
                    userRequestedFilm,
                  });
                  if (ok) {
                    allowed += 1;
                    expect(platform).toBe('web');
                    expect(motionLevel === 'animated' || motionLevel === '3d').toBe(true);
                    expect(isPartial).toBe(false);
                    expect(adminPanel).toBe(false);
                    expect(isResume).toBe(false);
                    expect(mediaEnabled).toBe(true);
                    expect(userRequestedFilm).toBe(true);
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(total).toBe(192);
    // web x {animated,3d} x the single all-false/enabled/requested corner.
    expect(allowed).toBe(2);
  });
});

describe('clip budget (config.media.maxPerGeneration)', () => {
  it('allows exactly one clip per generation for any sane cap', () => {
    expect(scrollVideoClipBudget(1)).toBe(1);
    // A larger cap does NOT buy a second clip — the orchestration has one call
    // site by construction, and this is the rule that says so out loud.
    expect(scrollVideoClipBudget(5)).toBe(1);
  });

  it('turns the feature off for a zero/negative/garbage cap', () => {
    expect(scrollVideoClipBudget(0)).toBe(0);
    expect(scrollVideoClipBudget(-3)).toBe(0);
    expect(scrollVideoClipBudget(Number.NaN)).toBe(0);
    expect(scrollVideoClipBudget(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

/**
 * 5. THE METERING HOOK. A clip is the only thing in a build that spends
 *    third-party money per run, and it shipped unbilled. The two failure modes
 *    are opposite and both expensive: firing when no clip was produced charges
 *    a user for nothing, and firing twice double-charges them.
 */
describe('clip metering hook (meterScrollVideoClip)', () => {
  it('invokes the hook exactly once and reports the clip as metered', () => {
    const hook = vi.fn();
    expect(meterScrollVideoClip(hook)).toBe(true);
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('reports UNMETERED when no hook is wired — and does not throw', () => {
    // The pre-metering behaviour, preserved: a route that passes no hook still
    // gets its clip, and the pipeline says out loud that nobody billed for it.
    expect(meterScrollVideoClip(undefined)).toBe(false);
  });

  it('swallows a throwing hook and reports UNMETERED rather than claiming a charge', () => {
    // Billing must never break a build — but it must also never log a charge
    // that did not happen.
    const hook = vi.fn(() => {
      throw new Error('billing down');
    });
    expect(() => meterScrollVideoClip(hook)).not.toThrow();
    expect(meterScrollVideoClip(hook)).toBe(false);
  });
});

/**
 * The ORDERING guard, in the same read-the-source idiom as the component sync
 * guard below: the hook must sit after the fal call has actually returned an
 * asset, and there must be exactly one call site. Neither property is
 * expressible in the type system, and both are what stop a user being charged
 * for a clip that was never produced (or charged twice for one that was).
 */
describe('where the metering hook fires', () => {
  // T100 split these two apart: the ELIGIBILITY-GATED call site is still in the
  // orchestrator, and the metering itself moved into run/media.ts with the fal
  // call it meters. The property is about the pair, so read both.
  const SOURCE =
    readFileSync(path.join(process.cwd(), 'src/services/sandbox/pipeline.service.ts'), 'utf-8') +
    readFileSync(path.join(process.cwd(), 'src/services/run/media.ts'), 'utf-8');

  it('has exactly ONE invocation, in produceAndStageScrollVideo', () => {
    const calls = SOURCE.match(/meterScrollVideoClip\(spec\.onMediaClipGenerated\)/g) ?? [];
    expect(calls).toHaveLength(1);
  });

  it('fires only AFTER a successful fal call — never on the failure return', () => {
    const failureReturn = SOURCE.indexOf("if (!asset) return 'failed';");
    const invocation = SOURCE.indexOf('meterScrollVideoClip(spec.onMediaClipGenerated)');
    expect(failureReturn).toBeGreaterThan(-1);
    expect(invocation).toBeGreaterThan(failureReturn);
  });

  it('is threaded from ONE eligibility-gated call site into the media job', () => {
    // prepareScrollVideoHero is called once per generation, inside
    // `if (mediaEligible)`, which is what makes "one clip, one charge"
    // structural. Eligibility itself (no refine/resume/partial/mobile) is
    // pinned by the eligibility suite above.
    const passes = SOURCE.match(/onMediaClipGenerated: spec\.onMediaClipGenerated/g) ?? [];
    expect(passes).toHaveLength(2); // prepareScrollVideoHero → runScrollVideoJob
  });
});

describe('scroll-video staging layout', () => {
  /**
   * The producer's contract as consumed here: everything is addressed through
   * `framesDir` (frames + manifest) and `posterPath` (poster), so this mapping
   * holds whether the producer writes them flat in workDir or in a subdirectory.
   */
  const WORK_DIR = path.join(path.sep, 'tmp', 'astra-scrollvideo-abc');
  const ASSET: ScrollVideoAsset = {
    framesDir: WORK_DIR,
    frameCount: 3,
    posterPath: path.join(WORK_DIR, 'poster.webp'),
    videoPath: path.join(WORK_DIR, 'video.mp4'),
    width: 1280,
    ext: 'webp',
    // The BASE asset has no ladder rung — which is the shape every assertion
    // below was written against, and the shape a build gets whenever the second
    // ffmpeg pass is disabled or fails.
    mobile: null,
  };

  it('flattens poster + frames + manifest into ONE directory, single-engine layout', () => {
    const plan = planScrollVideoStaging(ASSET, '/app');
    expect(plan.map((f) => f.containerPath)).toEqual([
      '/app/public/media/hero/poster.webp',
      '/app/public/media/hero/frame-0001.webp',
      '/app/public/media/hero/frame-0002.webp',
      '/app/public/media/hero/frame-0003.webp',
      '/app/public/media/hero/manifest.json',
    ]);
  });

  it('follows the web dir of a DUAL web+mobile project', () => {
    const plan = planScrollVideoStaging(ASSET, '/app/website');
    expect(plan.map((f) => f.containerPath)).toEqual([
      '/app/website/public/media/hero/poster.webp',
      '/app/website/public/media/hero/frame-0001.webp',
      '/app/website/public/media/hero/frame-0002.webp',
      '/app/website/public/media/hero/frame-0003.webp',
      '/app/website/public/media/hero/manifest.json',
    ]);
  });

  it('reads the frames and the manifest out of framesDir, and the poster out of posterPath', () => {
    const plan = planScrollVideoStaging(ASSET, '/app');
    expect(plan[0]?.hostPath).toBe(ASSET.posterPath);
    expect(plan[1]?.hostPath).toBe(path.join(WORK_DIR, 'frame-0001.webp'));
    expect(plan.at(-1)?.hostPath).toBe(path.join(WORK_DIR, 'manifest.json'));
  });

  it('puts manifest.json LAST — it is the ready-signal, not a member of the payload', () => {
    // Shipping it first makes the component start requesting frames that have
    // not arrived, and a 404 storm is exactly what the poster-only mode exists
    // to avoid. The producer/consumer handshake is this ordering and nothing else.
    const plan = planScrollVideoStaging(ASSET, '/app');
    expect(plan.at(-1)?.containerPath.endsWith(`/${SCROLL_VIDEO_MANIFEST_FILE}`)).toBe(true);
    expect(
      plan.slice(0, -1).some((f) => f.containerPath.endsWith(`/${SCROLL_VIDEO_MANIFEST_FILE}`)),
    ).toBe(false);
    // …and the poster first, so a partial drop still paints something.
    expect(plan[0]?.containerPath.endsWith(`/${SCROLL_VIDEO_POSTER_FILE}`)).toBe(true);
  });

  it('NEVER stages video.mp4 — tens of MB of dead weight in the shipped site', () => {
    const plan = planScrollVideoStaging(ASSET, '/app');
    expect(plan.some((f) => f.hostPath === ASSET.videoPath)).toBe(false);
    expect(plan.some((f) => f.containerPath.endsWith('.mp4'))).toBe(false);
    // Explicit patterns only: exactly poster + frameCount frames + manifest.
    expect(plan).toHaveLength(ASSET.frameCount + 2);
  });

  it('degenerates safely for a zero-frame asset (poster + manifest only)', () => {
    const plan = planScrollVideoStaging({ ...ASSET, frameCount: 0 }, '/app');
    expect(plan.map((f) => f.containerPath)).toEqual([
      '/app/public/media/hero/poster.webp',
      '/app/public/media/hero/manifest.json',
    ]);
  });

  /**
   * THE MOBILE RUNG. The frame set IS the page's weight (it all downloads before
   * the scrub can start), so a phone getting the 1920px sequence is a hero that
   * never plays. The rung is staged into its own subdirectory, and the ORDERING
   * is the whole handshake: the manifest is what tells the component the rung
   * exists, so it must still land last or the component can ask for an `m/`
   * frame that has not been copied.
   */
  const WITH_MOBILE: ScrollVideoAsset = {
    ...ASSET,
    mobile: { path: 'm', frameCount: 2, width: 960 },
  };

  it('stages the mobile rung into its own subdirectory, after the full-size frames', () => {
    const plan = planScrollVideoStaging(WITH_MOBILE, '/app');
    expect(plan.map((f) => f.containerPath)).toEqual([
      '/app/public/media/hero/poster.webp',
      '/app/public/media/hero/frame-0001.webp',
      '/app/public/media/hero/frame-0002.webp',
      '/app/public/media/hero/frame-0003.webp',
      '/app/public/media/hero/m/frame-0001.webp',
      '/app/public/media/hero/m/frame-0002.webp',
      '/app/public/media/hero/manifest.json',
    ]);
  });

  it('reads the rung out of framesDir/<path>, and keeps manifest.json last', () => {
    const plan = planScrollVideoStaging(WITH_MOBILE, '/app');
    expect(plan[4]?.hostPath).toBe(path.join(WORK_DIR, 'm', 'frame-0001.webp'));
    expect(plan.at(-1)?.containerPath.endsWith(`/${SCROLL_VIDEO_MANIFEST_FILE}`)).toBe(true);
  });

  it("uses the RUNG's own frame count, not the full-size one", () => {
    // Separate ffmpeg passes over the same clip land ±1-2 frames apart, so
    // staging the rung against the headline count would plan a file that was
    // never written (a 404 the component then retries for two minutes).
    const plan = planScrollVideoStaging(WITH_MOBILE, '/app');
    expect(plan.filter((f) => f.containerPath.includes('/m/'))).toHaveLength(2);
    expect(plan).toHaveLength(ASSET.frameCount + WITH_MOBILE.mobile!.frameCount + 2);
  });

  it('stages nothing extra when there is no rung — byte-for-byte the old plan', () => {
    expect(planScrollVideoStaging({ ...ASSET, mobile: null }, '/app')).toEqual(
      planScrollVideoStaging(ASSET, '/app'),
    );
  });

  it('scales the zero-padding past frame 999 without renaming earlier frames', () => {
    expect(scrollVideoFrameName(1, 'webp')).toBe('frame-0001.webp');
    expect(scrollVideoFrameName(120, 'webp')).toBe('frame-0120.webp');
    expect(scrollVideoFrameName(1000, 'webp')).toBe('frame-1000.webp');
  });

  it('normalises a trailing slash on the output dir', () => {
    expect(scrollVideoTargetDir('/app/')).toBe('/app/public/media/hero');
    expect(scrollVideoTargetDir('/app')).toBe('/app/public/media/hero');
  });

  it('serves the staged slot at the public path the prompt names', () => {
    // public/ is Next's static root, so public/media/hero -> /media/hero.
    expect(scrollVideoTargetDir('/app')).toBe(`/app/public${SCROLL_VIDEO_PUBLIC_PATH}`);
    expect(SCROLL_VIDEO_SLOT_DIR).toBe(`public${SCROLL_VIDEO_PUBLIC_PATH}`);
  });
});

/**
 * THE SYNC GUARD (same shape as scene-catalog.test.ts's): the staging layout is
 * a hand-written mirror of what a component in ANOTHER repo folder fetches.
 * Nothing in the type system connects them, so read the component off disk and
 * assert the three URL shapes it actually builds.
 */
describe('staging layout vs the component that reads it', () => {
  const COMPONENT = path.join(
    templateDir('web-experience'),
    'components/media/ScrollVideoFrames.tsx',
  );
  const source = readFileSync(COMPONENT, 'utf-8');

  it('fetches ${src}/manifest.json — flat under the slot dir', () => {
    expect(source).toContain('`${base}/manifest.json`');
    expect(SCROLL_VIDEO_MANIFEST_FILE).toBe('manifest.json');
  });

  it('defaults the poster to ${src}/poster.webp', () => {
    expect(source).toContain('`${base}/poster.webp`');
    expect(SCROLL_VIDEO_POSTER_FILE).toBe('poster.webp');
  });

  it('builds frame URLs 1-based and zero-padded to 4, flat under the same dir', () => {
    expect(source).toContain(
      '`${base}/frame-${String(index + 1).padStart(4, \'0\')}.${extension}`',
    );
    // The producer names them the same way — index+1 there is our 1-based i.
    expect(scrollVideoFrameName(1, 'webp')).toBe('frame-0001.webp');
  });

  it('re-polls a missing manifest, which is what makes late staging safe', () => {
    // This is the property the finalize grace relies on: shipping without the
    // clip is a delay, not a loss.
    expect(source).toContain('DEFAULT_POLL_WINDOW_MS');
    expect(SCROLL_VIDEO_FINALIZE_GRACE_MS).toBeLessThan(SCROLL_VIDEO_JOB_DEADLINE_MS);
  });
});

/**
 * THE OTHER HALF OF THE SAME SYNC GUARD. The prompt block orders the model to
 * import `ScrollVideoBackground` from `@/components/media` — a name in a string,
 * in this repo, resolved by a compiler in a different folder. If the template
 * does not export it under exactly that name the generated page fails to build,
 * and nothing in the type system connects the two.
 */
describe('the prompt names a component the template actually exports', () => {
  const TEMPLATE = templateDir('web-experience');
  const barrel = readFileSync(path.join(TEMPLATE, 'components/media/index.ts'), 'utf-8');
  const background = readFileSync(
    path.join(TEMPLATE, 'components/media/ScrollVideoBackground.tsx'),
    'utf-8',
  );
  const block = renderScrollVideoPrompt(SCROLL_VIDEO_PUBLIC_PATH, {
    frameCount: 120,
    hasVideo: true,
  });

  it('exports ScrollVideoBackground from the barrel the prompt imports from', () => {
    expect(block).toContain("import { ScrollVideoBackground } from '@/components/media';");
    expect(barrel).toContain("export { ScrollVideoBackground");
    expect(barrel).toContain("from './ScrollVideoBackground'");
  });

  it('takes `src` and children, exactly as the prompt composes it', () => {
    expect(block).toContain(`<ScrollVideoBackground src="${SCROLL_VIDEO_PUBLIC_PATH}">`);
    expect(block).toContain('</ScrollVideoBackground>');
    expect(background).toContain('src: string;');
    expect(background).toContain('children?: React.ReactNode;');
  });

  it('drives the painter from WHOLE-DOCUMENT scroll, not a per-section track', () => {
    // `useScroll()` with no target IS the document progress. A `target:` here
    // would silently pin the film to one section's runway and leave the rest of
    // the page on the last frame — a bug with a perfectly green build.
    expect(background).toContain('const { scrollYProgress } = useScroll();');
    expect(background).not.toContain('target:');
  });

  it('renders the film in a fixed layer BEHIND the content, and marks it eager', () => {
    expect(background).toContain('fixed inset-0 z-0');
    expect(background).toContain("cn('relative z-10', contentClassName)");
    // Above the fold by definition — the viewport gate has nothing to wait for.
    expect(background).toContain('eager');
  });

  it('offers the overlay scrim the prompt tells the model about', () => {
    for (const strength of ['none', 'soft', 'strong']) {
      expect(background).toContain(`${strength}:`);
      expect(block).toContain(strength);
    }
  });

  it('never pulls three.js into the page bundle through the background layer', () => {
    // It wraps EVERY route that uses it, so an import here lands in the initial
    // bundle of the whole site — the measured cost is in scene-progress.ts.
    expect(background).not.toMatch(/from '(three|@react-three)/);
  });
});

describe('3D scene block gating', () => {
  const base = { platform: 'web', isPartial: false, adminPanel: false } as const;

  it('applies to a 3d web build', () => {
    expect(sceneBlockEligible({ ...base, motionLevel: '3d' })).toBe(true);
  });

  it('never applies to the animated tier', () => {
    // 'animated' stages the same template but its prompt never orders a 3D hero,
    // so naming a scene would send the model importing components/three/* onto a
    // 2D page.
    expect(sceneBlockEligible({ ...base, motionLevel: 'animated' })).toBe(false);
  });

  it('never applies to standard, mobile, partial or admin-panel builds', () => {
    expect(sceneBlockEligible({ ...base, motionLevel: 'standard' })).toBe(false);
    expect(sceneBlockEligible({ ...base, platform: 'mobile', motionLevel: '3d' })).toBe(false);
    expect(sceneBlockEligible({ ...base, motionLevel: '3d', isPartial: true })).toBe(false);
    expect(sceneBlockEligible({ ...base, motionLevel: '3d', adminPanel: true })).toBe(false);
  });

  it('honours the 3D build type "Interactive 3D" switch', () => {
    // Turning scenes off is how a user asks for a film-only page. Anything
    // other than an explicit false keeps them on, so a 3D run from an API
    // client that never sends the field behaves exactly as it did before.
    expect(sceneBlockEligible({ ...base, motionLevel: '3d', interactive3d: false })).toBe(
      false,
    );
    expect(sceneBlockEligible({ ...base, motionLevel: '3d', interactive3d: true })).toBe(true);
    expect(sceneBlockEligible({ ...base, motionLevel: '3d', interactive3d: undefined })).toBe(
      true,
    );
  });
});

describe('userRequestedFilm — the three explicit authorisations', () => {
  const NONE = { requestedInBrief: false } as const;

  it('is false when nobody asked', () => {
    expect(userRequestedFilm(NONE)).toBe(false);
    expect(
      userRequestedFilm({
        requestedByComposer: false,
        requestedInBrief: false,
        requestedInAnswers: false,
      }),
    ).toBe(false);
  });

  it('accepts the composer switch on its own', () => {
    // The brief may say nothing about video ("a site for my dealership") — the
    // switch is the whole request.
    expect(userRequestedFilm({ ...NONE, requestedByComposer: true })).toBe(true);
  });

  it('accepts the words of the brief on its own', () => {
    expect(userRequestedFilm({ requestedInBrief: true })).toBe(true);
  });

  it('accepts an affirmative answer on its own', () => {
    expect(userRequestedFilm({ ...NONE, requestedInAnswers: true })).toBe(true);
  });

  it('treats a missing flag as "did not ask", never as consent', () => {
    expect(
      userRequestedFilm({
        requestedByComposer: undefined,
        requestedInBrief: false,
        requestedInAnswers: undefined,
      }),
    ).toBe(false);
  });
});

describe('sceneMatchIsFallback (the refine guard)', () => {
  it('is false for a brief that actually names a subject', () => {
    // A real match is what the greenfield path always injects.
    expect(sceneMatchIsFallback(matchScene('a landing page for my gym'))).toBe(false);
  });

  it('is true when nothing matched — the shape a refine instruction has', () => {
    // Without this, every follow-up turn ("make the hero bolder") would order the
    // model to re-skin a site that already made a deliberate scene choice.
    expect(sceneMatchIsFallback(matchScene('make the hero bolder'))).toBe(true);
    expect(sceneMatchIsFallback(matchScene(''))).toBe(true);
  });
});

describe('buildAstraPrompt media + scene blocks', () => {
  const base = 'a landing page for a specialty coffee roastery';

  it('injects the scene block verbatim, inside the 3d tier only', () => {
    const block = renderSceneMatchPrompt(matchScene(base));
    const p = buildAstraPrompt(base, {
      scaffold: 'web-experience',
      motionLevel: '3d',
      sceneMatchBlock: block,
    });
    expect(p).toContain(block);
    // Placed with the 3D directives it qualifies, not stranded at the bottom.
    expect(p.indexOf(block)).toBeGreaterThan(p.indexOf('Scene3DStory'));
  });

  it('leaves the prompt untouched when no scene block is supplied', () => {
    const without = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d' });
    expect(
      buildAstraPrompt(base, {
        scaffold: 'web-experience',
        motionLevel: '3d',
        sceneMatchBlock: undefined,
      }),
    ).toBe(without);
    expect(
      buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: '3d', sceneMatchBlock: '' }),
    ).toBe(without);
    expect(without).not.toMatch(/## 3D scene — already chosen/);
  });

  it('injects the media block verbatim when the feature engaged', () => {
    const block = renderScrollVideoPrompt(SCROLL_VIDEO_PUBLIC_PATH, {
      frameCount: 120,
      hasVideo: false,
    });
    expect(block).not.toBe('');
    const p = buildAstraPrompt(base, {
      scaffold: 'web-experience',
      motionLevel: 'animated',
      mediaAssetsBlock: block,
    });
    expect(p).toContain(block);
    // The DEFAULT treatment as of the full-page-background change: the film
    // wraps the whole page rather than being a section partway down it.
    expect(p).toContain('<ScrollVideoBackground src="/media/hero">');
  });

  it('says NOTHING about /media/hero when the feature did not engage', () => {
    // The silent-no-op contract: an intent of "no", no candidates, or a failed
    // poster stage must all leave the prompt exactly as it was.
    const p = buildAstraPrompt(base, { scaffold: 'web-experience', motionLevel: 'animated' });
    expect(p).not.toMatch(/media\/hero/);
    expect(p).not.toMatch(/ScrollVideoSection/);
    expect(
      buildAstraPrompt(base, {
        scaffold: 'web-experience',
        motionLevel: 'animated',
        mediaAssetsBlock: '',
      }),
    ).toBe(p);
  });

  it('keeps a standard build byte-identical — neither block can reach it', () => {
    // Guards the path that carries ~all of today's traffic.
    const plain = buildAstraPrompt(base, { scaffold: 'web' });
    expect(
      buildAstraPrompt(base, {
        scaffold: 'web',
        motionLevel: 'standard',
        sceneMatchBlock: undefined,
        mediaAssetsBlock: undefined,
      }),
    ).toBe(plain);
    // A scene block cannot leak into a non-3d prompt even if a caller passed one.
    expect(
      buildAstraPrompt(base, { scaffold: 'web', sceneMatchBlock: 'LEAKED SCENE BLOCK' }),
    ).toBe(plain);
  });

  it('applies both blocks on refine, where there is no scaffold', () => {
    const scene = renderSceneMatchPrompt(matchScene('a gym landing page'));
    const p = buildAstraPrompt('make the hero bolder', { motionLevel: '3d', sceneMatchBlock: scene });
    expect(p).toContain(scene);
    expect(p).toMatch(/MOTION:/);
  });
});
