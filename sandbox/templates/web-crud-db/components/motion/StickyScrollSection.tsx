'use client';

import * as React from 'react';
import * as m from 'motion/react-m';
import { useMotionValueEvent, useScroll, useTransform, type MotionValue } from 'motion/react';

import { MotionFeatures } from '@/components/motion/MotionProvider';
import { usePrefersReducedMotion } from '@/components/motion/usePrefersReducedMotion';
import { cn } from '@/lib/utils';

/**
 * One beat of a scroll story. `title` is required; everything else is optional,
 * so the smallest useful step is `{ title: 'Step one' }`.
 *
 * Keep copy SHORT — the pinned stage is exactly one viewport tall and anything
 * taller than that gets clipped.
 *
 * @example
 * const steps: ScrollStep[] = [
 *   { title: 'Capture', description: 'Everything lands in one inbox.' },
 *   { title: 'Shape', description: 'Turn raw notes into a plan.' },
 *   { title: 'Ship', description: 'Hand off with one link.', content: <Button>See how</Button> },
 * ];
 */
export interface ScrollStep {
  /** Headline for this beat. */
  title: string;
  /** One or two supporting sentences. */
  description?: string;
  /** Anything extra for this beat — a CTA, a stat row, a small illustration. */
  content?: React.ReactNode;
}

/** Stable identity so the default prop never invalidates a memo. */
const EMPTY_STEPS: ScrollStep[] = [];

/** `1` -> `"01"`. Keeps the step counter optically aligned. */
function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Which step owns a given 0..1 scroll progress. Always in range, never NaN. */
function activeIndexFor(progress: number, total: number): number {
  if (total < 1 || !Number.isFinite(progress)) {
    return 0;
  }
  return Math.min(total - 1, Math.max(0, Math.floor(progress * total)));
}

interface StickyStepProps {
  step: ScrollStep;
  index: number;
  total: number;
  progress: MotionValue<number>;
  isActive: boolean;
}

/**
 * A single cross-fading beat. Lives in its own component ON PURPOSE: each step
 * calls `useTransform`, so putting them in a `.map()` inside the parent would
 * change the parent's hook count whenever `steps.length` changes. One component
 * per step means React reconciles the list instead.
 */
function StickyStep({ step, index, total, progress, isActive }: StickyStepProps) {
  const segment = 1 / total;
  const fade = segment / 4;
  const start = index * segment;
  const end = start + segment;
  const isFirst = index === 0;
  const isLast = index === total - 1;

  // The input range MUST stay inside [0, 1] and be non-decreasing. `progress` is
  // a 0..1 scroll progress, and motion hands these breakpoints to the Web
  // Animations API as keyframe offsets — WAAPI rejects an offset outside [0, 1]
  // with "Offsets must be monotonically non-decreasing", which throws during
  // mount and takes the whole React tree down with it. That failure is invisible
  // to `tsc` and `next build`: the server HTML is perfect and the page only goes
  // blank after hydration. So never widen this past the edges — express
  // "already visible at the start" and "stays visible at the end" with the
  // OUTPUT values instead, clamping the input.
  const first = Math.max(0, start - fade);
  const firstFull = Math.max(0, start + fade);
  const lastFull = Math.min(1, end - fade);
  const last = Math.min(1, end + fade);
  const range = [
    isFirst ? 0 : first,
    isFirst ? 0 : firstFull,
    isLast ? 1 : lastFull,
    isLast ? 1 : last,
  ];

  // Hold the edges open rather than fading past them: the first step is already
  // at full opacity at progress 0, the last stays lit through progress 1.
  const opacity = useTransform(progress, range, [isFirst ? 1 : 0, 1, 1, isLast ? 1 : 0]);
  const y = useTransform(progress, range, [isFirst ? 0 : 24, 0, 0, isLast ? 0 : -24]);

  // `pointer-events-none` does NOT remove an element from the tab order, so a
  // keyboard user could focus a control inside a faded-out, aria-hidden step —
  // an axe `aria-hidden-focus` failure. `visibility: hidden` does remove the
  // subtree from it. Drive it from `opacity`, not `isActive`: `isActive` flips
  // mid-crossfade, so hiding on it would cut the fade in half.
  const visibility = useTransform(opacity, (value) => (value > 0 ? 'visible' : 'hidden'));

  return (
    <m.div
      style={{ opacity, y, visibility }}
      aria-hidden={!isActive}
      className={cn(
        'absolute inset-0 flex flex-col justify-center',
        isActive ? 'pointer-events-auto' : 'pointer-events-none',
      )}
    >
      <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground tabular-nums">
        {pad2(index + 1)} / {pad2(total)}
      </p>
      <h3 className="mt-4 text-balance text-3xl font-semibold leading-tight tracking-tight text-foreground sm:text-4xl">
        {step.title}
      </h3>
      {step.description ? (
        <p className="mt-4 max-w-prose text-base leading-relaxed text-muted-foreground sm:text-lg">
          {step.description}
        </p>
      ) : null}
      {step.content ? <div className="mt-6">{step.content}</div> : null}
    </m.div>
  );
}

interface StepProgressBarProps {
  index: number;
  total: number;
  progress: MotionValue<number>;
}

/** One segment of the progress rail. Fills with `scaleX` — transform only. */
function StepProgressBar({ index, total, progress }: StepProgressBarProps) {
  const segment = 1 / total;
  const scaleX = useTransform(progress, [index * segment, (index + 1) * segment], [0, 1], {
    clamp: true,
  });

  return (
    <li className="h-0.5 flex-1 overflow-hidden rounded-full bg-border">
      <m.div style={{ scaleX }} className="h-full w-full origin-left rounded-full bg-foreground" />
    </li>
  );
}

export interface StickyScrollSectionProps
  extends Omit<React.ComponentPropsWithoutRef<'section'>, 'children'> {
  /** The persistent visual pinned beside the steps — a canvas, an image, a card. Optional. */
  children?: React.ReactNode;
  /** The beats of the story, in order. Defaults to none. */
  steps?: ScrollStep[];
  /** Total scroll distance of the section. Rule of thumb: `${(steps.length + 1) * 100}vh`. */
  height?: string;
}

/**
 * Pinned scroll storytelling — the "award site" pattern. The section is tall, an
 * inner wrapper is `position: sticky; top: 0` and one viewport tall, and each
 * step cross-fades in as you scroll through the section.
 *
 * Built on CSS sticky + motion's `useScroll` / `useTransform` — deliberately NOT
 * GSAP ScrollTrigger. There is no plugin lifecycle to leak, nothing to clean up,
 * it survives React StrictMode's double-invoked effects, and it cannot
 * double-register on hot reload.
 *
 * Guarantees:
 * - zero-prop safe — `<StickyScrollSection />` renders an empty pinned stage, it never throws;
 * - `children` alone works (a visual pinned for the whole section);
 * - `steps` alone works (a centred single column);
 * - reduced motion renders every step stacked in normal flow, all visible, nothing pinned;
 * - animates `opacity` and `transform` only.
 *
 * Requirement: no ancestor may set `overflow: hidden` / `overflow: clip`, or CSS
 * sticky silently stops working. (Motion features are handled for you — the
 * pinned stage is wrapped in `MotionFeatures`, so it animates with or without a
 * `MotionProvider` at the root.)
 *
 * @example
 * // Steps beside a pinned visual
 * <StickyScrollSection
 *   height="400vh"
 *   steps={[
 *     { title: 'Capture', description: 'Everything lands in one inbox.' },
 *     { title: 'Shape', description: 'Turn raw notes into a plan.' },
 *     { title: 'Ship', description: 'Hand off with one link.' },
 *   ]}
 * >
 *   <div className="aspect-square w-full rounded-xl border border-border bg-card" />
 * </StickyScrollSection>
 *
 * @example
 * // Steps only
 * <StickyScrollSection steps={[{ title: 'One' }, { title: 'Two' }]} />
 */
export function StickyScrollSection({
  children,
  steps = EMPTY_STEPS,
  className,
  height = '300vh',
  style,
  ...props
}: StickyScrollSectionProps) {
  const sectionRef = React.useRef<HTMLElement>(null);
  const reduced = usePrefersReducedMotion();
  const [active, setActive] = React.useState(0);

  // The ref is attached to the outer <section> in BOTH branches below, so this
  // always has a real target to measure.
  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ['start start', 'end end'],
  });

  const total = steps.length;

  useMotionValueEvent(scrollYProgress, 'change', (latest: number) => {
    const next = activeIndexFor(latest, total);
    setActive((current) => (current === next ? current : next));
  });

  // The page can load already scrolled into the section (restored position, or a
  // hash link), and `change` only fires on movement — so sync once on mount.
  React.useEffect(() => {
    setActive(activeIndexFor(scrollYProgress.get(), total));
  }, [scrollYProgress, total]);

  const hasSteps = total > 0;
  const hasVisual = Boolean(children);

  if (reduced) {
    return (
      <section ref={sectionRef} className={cn('relative', className)} style={style} {...props}>
        <div className="mx-auto w-full max-w-6xl px-6 py-16 sm:py-24">
          {hasVisual ? <div className="relative mb-12">{children}</div> : null}
          {hasSteps ? (
            <ol className="space-y-12 sm:space-y-16">
              {steps.map((step, index) => (
                <li key={`${index}-${step.title}`}>
                  <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground tabular-nums">
                    {pad2(index + 1)} / {pad2(total)}
                  </p>
                  <h3 className="mt-4 text-balance text-3xl font-semibold leading-tight tracking-tight text-foreground sm:text-4xl">
                    {step.title}
                  </h3>
                  {step.description ? (
                    <p className="mt-4 max-w-prose text-base leading-relaxed text-muted-foreground sm:text-lg">
                      {step.description}
                    </p>
                  ) : null}
                  {step.content ? <div className="mt-6">{step.content}</div> : null}
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      </section>
    );
  }

  return (
    <MotionFeatures>
      <section
        ref={sectionRef}
        className={cn('relative', className)}
        style={{ height, ...style }}
        {...props}
      >
        <div className="sticky top-0 flex h-screen w-full items-center overflow-hidden">
          <div
            className={cn(
              'mx-auto flex w-full max-w-6xl flex-col gap-10 px-6',
              hasSteps && hasVisual && 'lg:flex-row lg:items-center lg:gap-16',
            )}
          >
            {hasSteps ? (
              <div className="relative w-full min-w-0 lg:flex-1">
                <ol aria-hidden className="flex w-full items-center gap-2">
                  {steps.map((step, index) => (
                    <StepProgressBar
                      key={`${index}-${step.title}`}
                      index={index}
                      total={total}
                      progress={scrollYProgress}
                    />
                  ))}
                </ol>
                <div className="relative mt-10 min-h-[18rem]">
                  {steps.map((step, index) => (
                    <StickyStep
                      key={`${index}-${step.title}`}
                      step={step}
                      index={index}
                      total={total}
                      progress={scrollYProgress}
                      isActive={index === Math.min(active, total - 1)}
                    />
                  ))}
                </div>
              </div>
            ) : null}
            {hasVisual ? <div className="relative w-full min-w-0 lg:flex-1">{children}</div> : null}
          </div>
        </div>
      </section>
    </MotionFeatures>
  );
}
