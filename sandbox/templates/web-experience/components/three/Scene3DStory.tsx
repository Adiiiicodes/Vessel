'use client';

import * as React from 'react';
import { useScroll, useTransform, type MotionValue } from 'motion/react';
import * as m from 'motion/react-m';

import { cn } from '@/lib/utils';
import { MotionFeatures } from '@/components/motion/MotionProvider';
import { Poster, type PosterVariant } from './Poster';
import { resolveScene, PosterSlotContext, type Scene3DFrame } from './Hero3DLoader';
import { SceneLookProvider } from './scene-look';
import type { AnySceneName, SceneParams } from './scene-params';
import { SceneProgressProvider } from './scene-progress';
import { usePrefersReducedMotion } from './usePrefersReducedMotion';

/** One chapter of the story. The 3D scene is scrubbed continuously; these are the beats. */
export interface StoryStep {
  /** Short chapter heading, e.g. `T-0: Ignition`. */
  title: string;
  /** One or two sentences of detail. */
  description: string;
}

export interface Scene3DStoryProps {
  /** Which curated scene to scrub. Every scene accepts scroll progress. */
  scene?: AnySceneName;
  /**
   * Brand + theme parameters for the scene — see `./scene-params`. Give the story the SAME
   * params as the page's hero so the two read as one art direction, and a different `scene`.
   */
  params?: SceneParams;
  /** The chapters, in order. Two to six reads best. */
  steps: StoryStep[];
  /**
   * Total scroll distance of the section. Rule of thumb: `${(steps.length + 1) * 100}vh`.
   * Longer means a slower, more cinematic scrub; shorter feels snappier.
   */
  height?: string;
  /** Eyebrow above the chapter list. */
  eyebrow?: string;
  /** Section heading, rendered once above the chapters. */
  title?: string;
  /** Describe the scene for assistive tech, or omit to mark the canvas decorative. */
  ariaLabel?: string;
  /** Art direction for the fallback poster. */
  posterVariant?: PosterVariant;
  /** Put the canvas on the left instead of the right. Ignored when `frame="bleed"`. */
  reverse?: boolean;
  /**
   * How much frame the scene gets.
   *
   * - `'card'` (default) — exactly what this section has always been: a bordered, rounded canvas
   *   in one column of a two-column grid, chapters in the other.
   * - `'bleed'` — the canvas fills the pinned viewport edge to edge, with no border and no
   *   rounding, and the chapters sit OVER it on a soft scrim. One idea, full screen, scrubbed.
   *
   * See {@link Scene3DFrame}. `'bleed'` needs short chapters — anything longer than a couple of
   * lines is easier to read on the card layout.
   */
  frame?: Scene3DFrame;
  className?: string;
}

/** Clamped, non-decreasing crossfade band for one chapter. See the note in the body. */
function chapterRange(index: number, total: number): number[] {
  const segment = 1 / Math.max(1, total);
  const fade = segment / 4;
  const start = index * segment;
  const end = start + segment;
  const isFirst = index === 0;
  const isLast = index === total - 1;
  return [
    isFirst ? 0 : Math.max(0, start - fade),
    isFirst ? 0 : Math.max(0, start + fade),
    isLast ? 1 : Math.min(1, end - fade),
    isLast ? 1 : Math.min(1, end + fade),
  ];
}

interface ChapterProps {
  step: StoryStep;
  index: number;
  total: number;
  progress: MotionValue<number>;
  reduced: boolean;
}

/**
 * One chapter. Its own component because each calls `useTransform` — mapping inside the
 * parent would change the parent's hook count whenever `steps.length` changes.
 */
function Chapter({ step, index, total, progress, reduced }: ChapterProps) {
  const isFirst = index === 0;
  const isLast = index === total - 1;
  const range = chapterRange(index, total);

  // The input range MUST stay inside [0, 1] and never decrease: motion forwards these to
  // the Web Animations API as keyframe offsets, and an out-of-range offset throws during
  // hydration and takes the React tree down with it — invisible to tsc and next build.
  // "Already lit at the start" / "stays lit at the end" is expressed in the OUTPUT instead.
  const opacity = useTransform(progress, range, [isFirst ? 1 : 0, 1, 1, isLast ? 1 : 0]);
  const y = useTransform(progress, range, [isFirst ? 0 : 20, 0, 0, isLast ? 0 : -20]);
  // `pointer-events-none` does not remove a node from the tab order; `visibility: hidden`
  // does. Without it a keyboard user can focus a control inside a faded-out chapter.
  const visibility = useTransform(opacity, (value) => (value > 0.02 ? 'visible' : 'hidden'));

  if (reduced) {
    // Reduced motion: every chapter is simply present, stacked and readable. Never hide
    // content behind an animation the user has asked not to see.
    return (
      <div className="border-l-2 border-border pl-5">
        <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground tabular-nums">
          {String(index + 1).padStart(2, '0')} / {String(total).padStart(2, '0')}
        </p>
        <h3 className="mt-3 text-2xl font-semibold tracking-tight sm:text-3xl">{step.title}</h3>
        <p className="mt-3 max-w-md text-muted-foreground">{step.description}</p>
      </div>
    );
  }

  return (
    <m.div style={{ opacity, y, visibility }} className="absolute inset-x-0 top-0">
      <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground tabular-nums">
        {String(index + 1).padStart(2, '0')} / {String(total).padStart(2, '0')}
      </p>
      <h3 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">{step.title}</h3>
      <p className="mt-4 max-w-md text-muted-foreground">{step.description}</p>
    </m.div>
  );
}

/** The scrub rail — one segment per chapter, filling as that chapter plays. */
function Rail({ index, total, progress }: { index: number; total: number; progress: MotionValue<number> }) {
  const segment = 1 / Math.max(1, total);
  const scaleX = useTransform(progress, [index * segment, (index + 1) * segment], [0, 1], {
    clamp: true,
  });
  return (
    <div className="h-px flex-1 overflow-hidden bg-border">
      <m.div style={{ scaleX }} className="h-full w-full origin-left bg-foreground" />
    </div>
  );
}

/**
 * **The scroll-driven 3D section.** A tall section that pins a WebGL scene and scrubs it
 * with the scroll, while the chapters beside it cross-fade in step.
 *
 * This is the difference between a decorative 3D object and a 3D *experience*: the scene is
 * not looping on its own timeline, it is being driven — scroll forward and the camera moves
 * forward; scroll back and it reverses. Use it for a process, a journey or a product story.
 *
 * ```tsx
 * <Scene3DStory
 *   scene="ParticleGalaxy"
 *   eyebrow="How a launch works"
 *   title="From ignition to orbit"
 *   height="500vh"
 *   steps={[
 *     { title: 'T-0: Ignition', description: 'Nine engines light in staggered pairs.' },
 *     { title: 'Max Q', description: 'Peak aerodynamic pressure, 80 seconds in.' },
 *     { title: 'Stage separation', description: 'The booster flips and burns back.' },
 *   ]}
 * />
 * ```
 *
 * `frame="bleed"` swaps the two-column card for a full-viewport canvas with the chapters set over
 * it on a scrim — the same scrub, given the whole screen instead of one column:
 *
 * ```tsx
 * <Scene3DStory scene="TravelHorizon" frame="bleed" params={{ look: 'cinematic' }} height="400vh"
 *   steps={[{ title: 'Dawn', description: 'The first ridge catches the light.' }]} />
 * ```
 *
 * Guarantees, all handled here so a page never has to think about them:
 * - three.js stays off the initial paint (the scene chunk loads when the section nears view);
 * - no WebGL, a thrown scene or a still-loading chunk all fall back to the poster;
 * - the canvas is on-demand — it paints while you scroll and costs nothing when you stop;
 * - `prefers-reduced-motion` renders every chapter statically and freezes the scene;
 * - the canvas is `aria-hidden` unless you name it, and never lands in the tab order.
 */
export function Scene3DStory({
  scene,
  params,
  steps,
  height,
  eyebrow,
  title,
  ariaLabel,
  posterVariant = 'brand',
  reverse = false,
  frame = 'card',
  className,
}: Scene3DStoryProps) {
  const sectionRef = React.useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = React.useState(false);
  const [painted, setPainted] = React.useState(false);
  const handlePainted = React.useCallback(() => setPainted(true), []);
  const reduced = usePrefersReducedMotion();
  const total = steps.length;

  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ['start start', 'end end'],
  });

  // Load three.js only when the section is close to view — same budget as <Hero3D>.
  React.useEffect(() => {
    const el = sectionRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setMounted(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setMounted(true);
          io.disconnect();
        }
      },
      { rootMargin: '300px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const Scene = resolveScene(scene);
  const poster = <Poster variant={posterVariant} />;
  const sectionHeight = height ?? `${(total + 1) * 100}vh`;
  const bleed = frame === 'bleed';

  const canvas = (
    <div
      className={
        bleed
          ? 'absolute inset-0 overflow-hidden'
          : 'relative h-[46vh] w-full overflow-hidden rounded-xl border border-border/40 lg:h-[70vh]'
      }
    >
      {/* Retired on the scene's first real frame — a WebGL canvas is transparent, so a
          poster left lit underneath bleeds through the finished render. */}
      <div
        className={cn(
          'absolute inset-0 transition-opacity duration-700',
          painted ? 'opacity-0' : 'opacity-100',
        )}
      >
        {poster}
      </div>
      {mounted && Scene ? (
        <PosterSlotContext.Provider value={poster}>
          {/* The scene reads this OUTSIDE its own <Canvas> and passes it to its meshes. */}
          <SceneLookProvider value={params?.look}>
            <SceneProgressProvider value={scrollYProgress}>
              <Scene
                {...(ariaLabel ? { ariaLabel } : {})}
                poster={poster}
                onReady={handlePainted}
                params={params}
                className="absolute inset-0"
              />
            </SceneProgressProvider>
          </SceneLookProvider>
        </PosterSlotContext.Provider>
      ) : null}
    </div>
  );

  const heading = (
    <>
      {eyebrow ? (
        <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground">
          {eyebrow}
        </p>
      ) : null}
      {title ? (
        <h2 className="mt-4 max-w-2xl text-3xl font-semibold tracking-tight sm:text-4xl">{title}</h2>
      ) : null}
    </>
  );

  const chapters = (
    <div>
      <div className="flex gap-2" aria-hidden="true">
        {steps.map((step, i) => (
          <Rail key={step.title} index={i} total={total} progress={scrollYProgress} />
        ))}
      </div>
      {/* Chapters are absolutely stacked so they cross-fade in place. The wrapper
          reserves the height of the tallest one so nothing below it shifts. */}
      <div className="relative mt-10 min-h-[260px]">
        {steps.map((step, i) => (
          <Chapter
            key={step.title}
            step={step}
            index={i}
            total={total}
            progress={scrollYProgress}
            reduced={false}
          />
        ))}
      </div>
    </div>
  );

  if (reduced) {
    // No pinning, no scrub: a plain, readable two-column section.
    return (
      <section className={cn('relative', className)}>
        <div className="container mx-auto px-6 py-24">
          {eyebrow ? (
            <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground">{eyebrow}</p>
          ) : null}
          {title ? <h2 className="mt-4 max-w-2xl text-4xl font-semibold tracking-tight">{title}</h2> : null}
          <div className={cn('mt-12 grid gap-12 lg:grid-cols-2', reverse && 'lg:[&>*:first-child]:order-2')}>
            <div className="flex flex-col gap-10">
              {steps.map((step, i) => (
                <Chapter key={step.title} step={step} index={i} total={total} progress={scrollYProgress} reduced />
              ))}
            </div>
            {/* Nothing is pinned here, so a full-bleed canvas has no viewport to fill: give it
                the same measured block the card layout uses and keep the section readable. */}
            {bleed ? (
              <div className="relative h-[46vh] w-full overflow-hidden lg:h-[70vh]">{canvas}</div>
            ) : (
              canvas
            )}
          </div>
        </div>
      </section>
    );
  }

  if (bleed) {
    return (
      <MotionFeatures>
        <section
          ref={sectionRef}
          style={{ height: sectionHeight }}
          className={cn('relative', className)}
        >
          <div className="sticky top-0 h-screen overflow-hidden">
            {/* Layer 0 — the scene, edge to edge. */}
            {canvas}
            {/* Layer 1 — the scrim. Densest top and bottom, where the heading and the chapters
                sit, thinnest through the middle where the picture should breathe. It pulls
                toward the THEME background, so one preset works in a light theme and a dark
                one over a render whose exposure nobody knows at build time. */}
            <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-background/80 via-background/25 to-background/80" />
            {/* Layer 2 — the words, over the picture. */}
            <div className="relative flex h-full items-center">
              <div className="container mx-auto px-6">
                {heading}
                <div className="mt-10 max-w-xl">{chapters}</div>
              </div>
            </div>
          </div>
        </section>
      </MotionFeatures>
    );
  }

  return (
    <MotionFeatures>
      <section
        ref={sectionRef}
        style={{ height: sectionHeight }}
        className={cn('relative', className)}
      >
        <div className="sticky top-0 flex h-screen items-center overflow-hidden">
          <div className="container mx-auto px-6">
            {heading}

            <div className={cn('mt-10 grid items-center gap-10 lg:grid-cols-2', reverse && 'lg:[&>*:first-child]:order-2')}>
              {chapters}
              {canvas}
            </div>
          </div>
        </div>
      </section>
    </MotionFeatures>
  );
}

export default Scene3DStory;
