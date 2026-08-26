'use client';

import * as React from 'react';
import type { HTMLMotionProps, Transition } from 'motion/react';
import * as m from 'motion/react-m';

import { MotionFeatures } from '@/components/motion/MotionProvider';
import { usePrefersReducedMotion } from '@/components/motion/usePrefersReducedMotion';
import {
  distance as distanceTokens,
  stagger as staggerTokens,
  transitions,
  type DistanceName,
  type Ease,
  type RevealDirection,
  type StaggerName,
  type TransitionName,
} from '@/lib/motion/theme';

/**
 * Elements a reveal is allowed to render as. Keeps the markup semantic without
 * opening the door to tags that make no sense as an animated block.
 *
 * @example
 * <Reveal as="section">…</Reveal>
 */
export type RevealTag =
  | 'div'
  | 'section'
  | 'article'
  | 'aside'
  | 'header'
  | 'footer'
  | 'main'
  | 'nav'
  | 'ul'
  | 'ol'
  | 'li'
  | 'p'
  | 'span'
  | 'figure'
  | 'blockquote';

/** Props of a motion DOM element. All reveal props extend this so `{...rest}` spreads cleanly. */
type MotionElementProps = HTMLMotionProps<'div'>;

/** Props the component drives itself — a caller setting these would fight the choreography. */
type DrivenProps =
  | 'children'
  | 'ref'
  | 'initial'
  | 'animate'
  | 'whileInView'
  | 'viewport'
  | 'variants'
  | 'transition'
  | 'exit';

/**
 * Where a child sits in the sequence. The whole point of `RevealGroup` is that
 * these three do NOT move identically.
 *
 * - `lead`  the first child (eyebrow / heading): travels further, settles slower
 * - `body`  everything in between: the baseline motion
 * - `trail` the last child of 3+ (CTA row / meta): shorter travel, snappier arrival
 */
export type RevealRole = 'lead' | 'body' | 'trail';

/**
 * Order in which a group's children fire.
 *
 * - `cascade`    first → last (the default)
 * - `center-out` middle first, rippling outwards
 * - `edges-in`   both ends first, closing on the middle
 */
export type RevealPattern = 'cascade' | 'center-out' | 'edges-in';

/** Longest a whole group sequence may take before the per-item step is compressed. */
const MAX_SEQUENCE_SECONDS = 0.9;

/** How far each role travels, as a multiple of the group's base distance. */
const ROLE_TRAVEL: Record<RevealRole, number> = { lead: 1.6, body: 1, trail: 0.55 };

/** How long each role takes, as a multiple of the chosen transition's duration. */
const ROLE_DURATION: Record<RevealRole, number> = { lead: 1.2, body: 1, trail: 0.78 };

/** Curve per role: the lead settles for longer, the trail arrives with a click. */
const ROLE_EASE: Record<RevealRole, Ease> = {
  lead: [0.16, 1, 0.3, 1],
  body: [0.22, 1, 0.36, 1],
  trail: [0.32, 0.94, 0.6, 1],
};

/** Spring equivalents of `ROLE_DURATION` / `ROLE_EASE`, used when `transition="lively"`. */
const ROLE_SPRING: Record<RevealRole, { stiffness: number; damping: number }> = {
  lead: { stiffness: 0.8, damping: 1.1 },
  body: { stiffness: 1, damping: 1 },
  trail: { stiffness: 1.3, damping: 0.95 },
};

/** Round to millisecond precision so no float noise reaches the DOM. */
function seconds(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Resolve a distance token (or a raw pixel number) to pixels. */
function resolveDistance(value: DistanceName | number): number {
  return typeof value === 'number' ? value : distanceTokens[value];
}

/**
 * Per-item delay step, compressed so a long list never takes longer than
 * `MAX_SEQUENCE_SECONDS` to finish arriving.
 */
function resolveStagger(value: StaggerName | number, total: number): number {
  const step = typeof value === 'number' ? value : staggerTokens[value];
  const span = Math.max(total - 1, 1);
  return Math.min(step, MAX_SEQUENCE_SECONDS / span);
}

/** Starting offset (px) for something travelling in `direction`. */
function directionOffset(direction: RevealDirection, travel: number): { x: number; y: number } {
  switch (direction) {
    case 'up':
      return { x: 0, y: travel };
    case 'down':
      return { x: 0, y: -travel };
    case 'left':
      return { x: travel, y: 0 };
    case 'right':
      return { x: -travel, y: 0 };
    case 'none':
    default:
      return { x: 0, y: 0 };
  }
}

/** First child leads, last child of a 3+ group trails, everything else is body. */
function roleFor(index: number, total: number): RevealRole {
  if (index === 0) return 'lead';
  if (total >= 3 && index === total - 1) return 'trail';
  return 'body';
}

/** Position in the firing order — this is what `pattern` actually changes. */
function orderFor(pattern: RevealPattern, index: number, total: number): number {
  if (total <= 1) return 0;
  const centre = (total - 1) / 2;

  // `floor` (not `round`) keeps the first slot at 0 for even counts too, so a
  // sequence never opens with a step of dead time.
  switch (pattern) {
    case 'center-out':
      return Math.floor(Math.abs(index - centre));
    case 'edges-in':
      return Math.floor(centre - Math.abs(index - centre));
    case 'cascade':
    default:
      return index;
  }
}

/** A named transition, bent to suit a role and given its slot in the sequence. */
function roleTransition(name: TransitionName, role: RevealRole, delay: number): Transition {
  if (name === 'lively') {
    const base = transitions.lively;
    const scale = ROLE_SPRING[role];
    return {
      ...base,
      stiffness: Math.round(base.stiffness * scale.stiffness),
      damping: Math.round(base.damping * scale.damping),
      delay,
    };
  }

  const base = transitions[name];
  return {
    duration: seconds(base.duration * ROLE_DURATION[role]),
    ease: ROLE_EASE[role],
    delay,
  };
}

/** Look up an `m.*` component by tag name without a union-of-signatures headache. */
function motionTag(tag: RevealTag): typeof m.div {
  const tags = m as unknown as Record<string, typeof m.div | undefined>;
  return tags[tag] ?? m.div;
}

/** Reuse a child's own key when it has one so re-orders stay stable. */
function itemKey(child: React.ReactNode, index: number): string {
  if (React.isValidElement(child) && child.key !== null) {
    return String(child.key);
  }
  return `reveal-item-${index}`;
}

/** The motion props a reveal drives itself. Empty object = static, fully visible. */
type RevealMotionProps = Pick<MotionElementProps, 'initial' | 'animate' | 'whileInView' | 'viewport' | 'transition'>;

/**
 * True when the element must render its FINAL visible state immediately,
 * instead of waiting for a scroll trigger. Exactly two cases qualify:
 *
 * 1. **Reduced motion.** The user asked for no movement, so the content simply
 *    has to be there.
 * 2. **No `IntersectionObserver` in this environment.** `whileInView` has
 *    nothing to fire it, so every reveal would sit at `opacity: 0` forever with
 *    no error and a green build.
 *
 * Threading this into `animate` (rather than only `whileInView`) matters
 * because of Motion's own priority order: `whileInView` outranks `animate`
 * ONLY while its viewport condition is active. Before that — including both
 * cases above — Motion falls back to `animate`, so giving it the same final
 * values there is what actually shows the content instead of leaving it pinned
 * at the `initial` opacity:0.
 *
 * ## Why this is NOT a timer
 *
 * It used to be: a 1500ms `setTimeout` that flipped every reveal visible. But
 * `animate` applies whenever `whileInView` is INACTIVE, and `whileInView` is
 * inactive for everything the user has not scrolled to yet — so the timer did
 * not just cover the stranded-element case, it completed every off-screen
 * reveal on the page 1.5s after load. The user then scrolled through a site
 * whose content had already faded in off-screen and saw nothing move at all.
 * A timeout cannot distinguish "has not scrolled into view YET" from "never
 * will", so it silently deleted the entire scroll-reveal layer while leaving
 * `tsc`, `next build` and the server HTML perfectly green.
 *
 * The stranding failure it was covering for is prevented at the source
 * instead: `amount` defaults to `'some'` (threshold 0) and `margin` to `'0px'`,
 * so ANY element that ever intersects the viewport by one pixel fires. Keep
 * both defaults — a positive threshold is unreachable for a target taller than
 * ~3.3 viewports, and a negative bottom margin is unreachable for an element
 * that comes to rest in the last strip of a page.
 */
function useForceVisible(reduced: boolean): boolean {
  const [unobservable, setUnobservable] = React.useState(false);
  React.useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      setUnobservable(true);
    }
  }, []);
  return reduced || unobservable;
}

export interface RevealProps extends Omit<MotionElementProps, DrivenProps> {
  /** Anything. A bare `<Reveal>Hi</Reveal>` works. */
  children?: React.ReactNode;
  /** Which way the element travels as it arrives. `none` is a pure fade. Default `up`. */
  direction?: RevealDirection;
  /** Travel distance — a token (`sm` `md` `lg` `xl`) or raw pixels. Default `md` (16px). */
  distance?: DistanceName | number;
  /** Named transition from the motion theme. Default `gentle`. */
  transition?: TransitionName;
  /** Seconds to wait after the element enters view. Default `0`. */
  delay?: number;
  /** Animate only the first time it enters view. Default `true`. */
  once?: boolean;
  /** Fraction of the element that must be visible to trigger. Default `0.3`. */
  amount?: number | 'some' | 'all';
  /** Grows/shrinks the trigger area, CSS margin syntax. Default `'0px'`. */
  margin?: string;
  /** Element to render. Default `div`. */
  as?: RevealTag;
  /** Classes for the animated element itself. */
  className?: string;
}

/**
 * The entrance primitive: fade + a short travel, fired when the element scrolls
 * into view. Transform and opacity only, so it stays on the compositor.
 *
 * Under `prefers-reduced-motion` it renders exactly the same markup with the
 * animation removed — full opacity, no offset — so content is never hidden.
 *
 * @example
 * // Zero config — the common case.
 * <Reveal>
 *   <h2 className="text-3xl font-semibold">Built for speed</h2>
 * </Reveal>
 *
 * @example
 * // A section that slides in from the left, a beat after it appears.
 * <Reveal as="section" direction="left" distance="lg" delay={0.1} className="py-24">
 *   <p className="text-muted-foreground">Everything you need, nothing you don&apos;t.</p>
 * </Reveal>
 *
 * @example
 * // A tall block: use `amount="some"` so it fires as soon as any part is visible.
 * <Reveal amount="some" transition="lively">
 *   <div className="min-h-[200vh] bg-card" />
 * </Reveal>
 */
export function Reveal({
  children,
  direction = 'up',
  distance = 'md',
  transition = 'gentle',
  delay = 0,
  once = true,
  // `amount` maps to the IntersectionObserver threshold, i.e. the fraction of the
  // TARGET's own area that must be visible — capped at viewportHeight/targetHeight.
  // A target taller than ~3.3 viewports can never reach 0.3, so it would stay at
  // opacity:0 forever. 'some' (threshold 0) is what an entrance reveal wants.
  amount = 'some',
  margin = '0px',
  as = 'div',
  className,
  ...rest
}: RevealProps) {
  const reduced = usePrefersReducedMotion();
  const forceVisible = useForceVisible(reduced);
  const Tag = motionTag(as);
  const offset = directionOffset(direction, resolveDistance(distance));

  // NEVER change the SHAPE of these props between renders — only the values.
  // usePrefersReducedMotion starts false (it can only read matchMedia after
  // mount), so the first render always commits `initial`. Motion snapshots that
  // via useConstant; if the props later collapse to {} the element is stranded
  // at opacity:0 with no animation left to run — the content silently never
  // appears for reduced-motion users, with a green build and no console error.
  // Keeping the shape stable and zeroing the offset/duration animates it to the
  // visible state instantly instead.
  //
  // `animate` is the extra guard: `whileInView` only outranks it once the
  // element has actually scrolled into view, so BEFORE that Motion renders
  // `animate` instead. It is left `undefined` on a normal page precisely so
  // the reveal still WAITS for the viewport — it is filled in only for the two
  // cases in `useForceVisible` (reduced motion, no IntersectionObserver),
  // where no scroll trigger is ever coming.
  const motionProps: RevealMotionProps = {
    initial: { opacity: 0, x: reduced ? 0 : offset.x, y: reduced ? 0 : offset.y },
    animate: forceVisible ? { opacity: 1, x: 0, y: 0 } : undefined,
    whileInView: { opacity: 1, x: 0, y: 0 },
    viewport: { once, amount, margin },
    transition: reduced ? { duration: 0 } : { ...transitions[transition], delay },
  };

  return (
    <MotionFeatures>
      <Tag {...rest} className={className} {...motionProps}>
        {children}
      </Tag>
    </MotionFeatures>
  );
}

export interface RevealGroupProps extends Omit<MotionElementProps, DrivenProps> {
  /** The items to choreograph. Each direct child gets its own wrapper and timing. */
  children?: React.ReactNode;
  /** Delay step between items — a token (`tight` `normal` `loose`) or raw seconds. Default `normal`. */
  stagger?: StaggerName | number;
  /** Named transition from the motion theme; each role bends it slightly. Default `gentle`. */
  transition?: TransitionName;
  /** Which way items travel as they arrive. Default `up`. */
  direction?: RevealDirection;
  /** Base travel distance — roles scale it up (lead) and down (trail). Default `md`. */
  distance?: DistanceName | number;
  /** Firing order: `cascade`, `center-out`, `edges-in`. Default `cascade`. */
  pattern?: RevealPattern;
  /** Seconds added in front of the whole sequence. Default `0`. */
  delay?: number;
  /** Animate each item only the first time it enters view. Default `true`. */
  once?: boolean;
  /** Fraction of an item that must be visible to trigger it. Default `0.3`. */
  amount?: number | 'some' | 'all';
  /** Grows/shrinks the trigger area, CSS margin syntax. Default `'0px'`. */
  margin?: string;
  /** Element the group renders as. Default `div`. */
  as?: RevealTag;
  /** Element each item wrapper renders as — use `li` inside a `ul`/`ol`. Default `div`. */
  itemAs?: RevealTag;
  /** Classes for every item wrapper. Grid children usually want `h-full` here. */
  itemClassName?: string;
  /** Classes for the group container. Put your `grid` / `flex` layout here. */
  className?: string;
}

/**
 * The choreography engine — and the cure for the "everything fades up in unison"
 * look that instantly reads as machine-generated.
 *
 * It wraps each direct child in its own animated element and gives it a DIFFERENT
 * motion depending on where it sits:
 *
 * - **Lead** (first child — eyebrow, headline) travels ~1.6× further and settles on
 *   a slower expo curve, so it feels like it carries weight.
 * - **Body** (everything between) uses the baseline travel and curve.
 * - **Trail** (last child of 3+ — CTAs, meta, footnotes) travels ~0.55× and snaps in
 *   ~20% quicker, so the sequence lands instead of trailing off.
 *
 * On top of that, `pattern` changes the ORDER items fire in, and the per-item step
 * is auto-compressed so even a 20-item list finishes arriving within ~0.9s.
 *
 * Each item triggers on its own viewport entry, so a group taller than the screen
 * still reveals correctly as you scroll — nothing can get stranded invisible.
 *
 * Under `prefers-reduced-motion` the markup is identical (same wrappers, same
 * classes, same layout) with every animation and delay removed.
 *
 * ### Layout note
 * The item wrappers are the flex/grid children, so put the layout on the group and
 * any per-cell classes on `itemClassName`:
 *
 * ```tsx
 * <RevealGroup className="grid gap-6 md:grid-cols-3" itemClassName="h-full">
 * ```
 *
 * Pass plain elements as children — do NOT nest `<Reveal>` inside, or the child
 * animates twice.
 *
 * @example
 * // Hero stack: the headline leads, the CTA row lands.
 * <RevealGroup className="flex flex-col items-start gap-6">
 *   <p className="text-sm uppercase tracking-widest text-muted-foreground">Introducing</p>
 *   <h1 className="text-5xl font-semibold tracking-tight">A faster way to ship</h1>
 *   <p className="max-w-prose text-muted-foreground">Design, build and launch in one place.</p>
 *   <div className="flex gap-3">
 *     <Button>Start free</Button>
 *     <Button variant="outline">Book a demo</Button>
 *   </div>
 * </RevealGroup>
 *
 * @example
 * // Feature grid, tight cascade.
 * <RevealGroup className="grid gap-6 md:grid-cols-3" itemClassName="h-full" stagger="tight">
 *   {features.map((feature) => (
 *     <FeatureCard key={feature.title} {...feature} />
 *   ))}
 * </RevealGroup>
 *
 * @example
 * // Logo wall that ripples out from the middle.
 * <RevealGroup as="ul" itemAs="li" pattern="center-out" direction="none" className="flex flex-wrap gap-8">
 *   {logos.map((logo) => (
 *     <LogoMark key={logo.name} {...logo} />
 *   ))}
 * </RevealGroup>
 */
export function RevealGroup({
  children,
  stagger = 'normal',
  transition = 'gentle',
  direction = 'up',
  distance = 'md',
  pattern = 'cascade',
  delay = 0,
  once = true,
  // See the note on Reveal's `amount`: a threshold of 0.3 is unreachable for a
  // target taller than ~3.3 viewports, which would pin it at opacity:0 forever.
  amount = 'some',
  margin = '0px',
  as = 'div',
  itemAs = 'div',
  itemClassName,
  className,
  ...rest
}: RevealGroupProps) {
  const reduced = usePrefersReducedMotion();
  const forceVisible = useForceVisible(reduced);
  const Group = motionTag(as);
  const Item = motionTag(itemAs);

  const items = React.Children.toArray(children);
  const total = items.length;

  const choreography = React.useMemo<RevealMotionProps[]>(() => {
    const step = resolveStagger(stagger, total);
    const travel = resolveDistance(distance);

    return Array.from({ length: total }, (_unused, index) => {
      const role = roleFor(index, total);
      const offset = directionOffset(direction, travel * ROLE_TRAVEL[role]);
      const order = orderFor(pattern, index, total);

      return {
        // Same rule as Reveal: keep the prop SHAPE identical and fold `reduced`
        // into the VALUES. Collapsing to {} after the first render strands every
        // item at opacity:0 — an entire page of invisible content. `animate`
        // stays `undefined` on a normal page so each item still waits for its
        // OWN viewport entry; see `useForceVisible` for the two cases that
        // fill it in.
        initial: { opacity: 0, x: reduced ? 0 : offset.x, y: reduced ? 0 : offset.y },
        animate: forceVisible ? { opacity: 1, x: 0, y: 0 } : undefined,
        whileInView: { opacity: 1, x: 0, y: 0 },
        viewport: { once, amount, margin },
        transition: reduced
          ? { duration: 0 }
          : roleTransition(transition, role, seconds(delay + order * step)),
      };
    });
  }, [
    total,
    stagger,
    distance,
    direction,
    pattern,
    transition,
    delay,
    forceVisible,
    once,
    amount,
    margin,
    reduced,
  ]);

  return (
    <MotionFeatures>
      <Group {...rest} className={className}>
        {items.map((child, index) => (
          <Item key={itemKey(child, index)} className={itemClassName} {...choreography[index]}>
            {child}
          </Item>
        ))}
      </Group>
    </MotionFeatures>
  );
}
