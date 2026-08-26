import type { Transition, Variants } from 'motion/react';

/**
 * Motion design tokens.
 *
 * This file is the single source of truth for HOW things move. Components never
 * invent their own durations or easings — they name a purpose (`snap`, `ui`,
 * `gentle`, `lively`, `ambient`) and get a consistent feel across the whole site.
 *
 * Pure data: no React, no browser APIs, no side effects. Safe to import from a
 * Server Component, a Client Component, or a route handler.
 */

/**
 * A cubic-bezier control tuple, shaped exactly like motion's `BezierDefinition`
 * so it stays assignable to the `ease` field of a motion `Transition`.
 *
 * @example
 * const ease: Ease = [0.22, 1, 0.36, 1];
 */
export type Ease = [number, number, number, number];

/**
 * Semantic transitions keyed by PURPOSE, not by duration. Pick the one that
 * matches what the element is doing — never hand-write a duration in a component.
 *
 * - `snap`    instant UI feedback (press states, cursor followers, hover ticks)
 * - `ui`      buttons, toggles, tabs, menus — anything the user directly drives
 * - `gentle`  content reveals — the default for scroll-in and page-in motion
 * - `lively`  playful cards, badges, pills — spring physics, slight overshoot
 * - `ambient` background loops — linear so a repeating loop has no visible seam
 *
 * @example
 * import * as m from 'motion/react-m';
 * import { transitions } from '@/lib/motion/theme';
 *
 * <m.div animate={{ opacity: 1 }} transition={transitions.gentle} />
 * <m.button whileTap={{ scale: 0.97 }} transition={transitions.snap} />
 */
export const transitions = {
  /** 120ms — instant UI feedback. Feels like a physical click. */
  snap: { duration: 0.12, ease: [0.2, 0, 0, 1] as Ease },
  /** 240ms — buttons, toggles, tabs. The standard interface curve. */
  ui: { duration: 0.24, ease: [0.4, 0, 0.2, 1] as Ease },
  /** 500ms — content reveals. Fast out, long settle. The default. */
  gentle: { duration: 0.5, ease: [0.22, 1, 0.36, 1] as Ease },
  /** Spring — playful cards and badges. Slight, controlled overshoot. */
  lively: { type: 'spring' as const, stiffness: 300, damping: 24 },
  /** 1.2s linear — background loops. Linear keeps repeats seamless. */
  ambient: { duration: 1.2, ease: 'linear' as const },
} satisfies Record<string, Transition>;

/**
 * Name of a semantic transition.
 *
 * @example
 * function Card({ speed = 'gentle' }: { speed?: TransitionName }) {
 *   return <m.div transition={transitions[speed]} />;
 * }
 */
export type TransitionName = keyof typeof transitions;

/**
 * Delay in seconds between siblings in a staggered group.
 *
 * - `tight`  50ms — dense lists, nav items, tags
 * - `normal` 80ms — the default for cards and feature grids
 * - `loose`  120ms — a few large, deliberate items (editorial)
 *
 * @example
 * <m.ul variants={staggerContainerVariants(stagger.tight)} initial="hidden" animate="visible" />
 */
export const stagger = {
  tight: 0.05,
  normal: 0.08,
  loose: 0.12,
} as const;

/**
 * Name of a stagger step.
 *
 * @example
 * const step: StaggerName = 'normal';
 * const seconds = stagger[step];
 */
export type StaggerName = keyof typeof stagger;

/**
 * Reveal travel distance in pixels. Keep it small — big travel reads as cheap.
 *
 * - `sm` 8px  — inline text, small labels
 * - `md` 16px — the default for cards and paragraphs
 * - `lg` 24px — section headings
 * - `xl` 40px — full-bleed hero blocks only
 *
 * @example
 * <Reveal y={distance.lg}>…</Reveal>
 */
export const distance = {
  sm: 8,
  md: 16,
  lg: 24,
  xl: 40,
} as const;

/**
 * Name of a reveal distance.
 *
 * @example
 * const size: DistanceName = 'lg';
 * const travel = distance[size]; // 24
 */
export type DistanceName = keyof typeof distance;

/**
 * Direction an element TRAVELS as it reveals. `up` starts below and moves up,
 * `left` starts on the right and moves left, `none` is a pure fade.
 *
 * @example
 * const variants = revealVariants('left');
 */
export type RevealDirection = 'up' | 'down' | 'left' | 'right' | 'none';

/** Starting offset (in px) for a reveal travelling in `direction`. */
function revealOffset(direction: RevealDirection, dist: number): { x: number; y: number } {
  switch (direction) {
    case 'up':
      return { x: 0, y: dist };
    case 'down':
      return { x: 0, y: -dist };
    case 'left':
      return { x: dist, y: 0 };
    case 'right':
      return { x: -dist, y: 0 };
    case 'none':
    default:
      return { x: 0, y: 0 };
  }
}

/**
 * Build motion variants for a content reveal. Transform + opacity only — no
 * scale, no blur, no filter — so it stays on the compositor and never jitters.
 *
 * Keys are always `hidden` / `visible`, which is the convention every component
 * in this library uses, so a parent stagger container can drive children.
 *
 * @example
 * import * as m from 'motion/react-m';
 * import { revealVariants, distance, transitions } from '@/lib/motion/theme';
 *
 * <m.div
 *   variants={revealVariants('up', distance.md, transitions.gentle)}
 *   initial="hidden"
 *   whileInView="visible"
 *   viewport={{ once: true, margin: '-10% 0px' }}
 * >
 *   Content
 * </m.div>
 */
export function revealVariants(
  direction: RevealDirection = 'up',
  dist: number = distance.md,
  transition: Transition = transitions.gentle,
): Variants {
  const offset = revealOffset(direction, dist);
  return {
    hidden: { opacity: 0, x: offset.x, y: offset.y },
    visible: { opacity: 1, x: 0, y: 0, transition },
  };
}

/**
 * Variants for a parent that orchestrates staggered children. The parent itself
 * does not animate — it only schedules its children.
 *
 * @example
 * <m.ul variants={staggerContainerVariants(stagger.normal, 0.1)} initial="hidden" whileInView="visible">
 *   {items.map((item) => (
 *     <m.li key={item} variants={revealVariants('up')}>{item}</m.li>
 *   ))}
 * </m.ul>
 */
export function staggerContainerVariants(
  amount: number = stagger.normal,
  delayChildren: number = 0,
): Variants {
  return {
    hidden: {},
    visible: { transition: { staggerChildren: amount, delayChildren } },
  };
}

/**
 * Drop-in replacement for `revealVariants()` when `prefers-reduced-motion` is on.
 * Content is ALWAYS fully visible in both states — opacity only, zero transform,
 * zero duration — so nothing is ever hidden from a user who reduced motion.
 *
 * @example
 * const reduce = useReducedMotion();
 * <m.div variants={reduce ? REDUCED_MOTION_VARIANTS : revealVariants('up')} initial="hidden" animate="visible" />
 */
export const REDUCED_MOTION_VARIANTS: Variants = {
  hidden: { opacity: 1 },
  visible: { opacity: 1, transition: { duration: 0 } },
};

/**
 * Instant, no-op transition. Use as the transition when reduced motion is on so
 * elements land on their final state immediately instead of being skipped.
 *
 * @example
 * <m.div animate={{ opacity: 1 }} transition={reduce ? REDUCED_MOTION_TRANSITION : transitions.gentle} />
 */
export const REDUCED_MOTION_TRANSITION: Transition = { duration: 0 };

/**
 * Look up a semantic transition by name, with a safe default. Handy when the
 * name arrives as a prop or from an art-direction preset.
 *
 * @example
 * const spec = ART_DIRECTIONS.editorial;
 * <m.div transition={getTransition(spec.motion.defaultTransition)} />
 */
export function getTransition(name: TransitionName = 'gentle'): Transition {
  return transitions[name];
}

/**
 * Resolve a stagger step to seconds, with a safe default.
 *
 * @example
 * const seconds = getStagger('loose'); // 0.12
 */
export function getStagger(name: StaggerName = 'normal'): number {
  return stagger[name];
}
