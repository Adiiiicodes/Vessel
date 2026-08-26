/**
 * Motion component library — the ONLY way to add animation to this app.
 *
 * Import everything from `@/components/motion`:
 *
 * ```tsx
 * import { Reveal, RevealGroup, KineticHeading, MagneticButton } from '@/components/motion';
 * ```
 *
 * Every component here is SSR-safe, respects `prefers-reduced-motion` automatically, and
 * animates only `transform`/`opacity`. Compose these — never hand-write motion/gsap code.
 */

// Providers — mount these once in app/layout.tsx.
export { MotionProvider, MotionFeatures, useMotionFeatures } from './MotionProvider';
export type { MotionProviderProps, MotionFeaturesProps } from './MotionProvider';

export { SmoothScroll } from './SmoothScroll';
export type { SmoothScrollProps } from './SmoothScroll';

export { PageTransition, TransitionLink } from './PageTransition';
export type { PageTransitionProps } from './PageTransition';

// Entrance choreography — the workhorses.
export { Reveal, RevealGroup } from './Reveal';
export type {
  RevealProps,
  RevealGroupProps,
  RevealTag,
  RevealRole,
  RevealPattern,
} from './Reveal';

// Typography.
export { KineticHeading } from './KineticHeading';
export type { KineticHeadingProps, KineticHeadingTag, KineticSplit } from './KineticHeading';

// Signature interactions.
export { MagneticButton } from './MagneticButton';
export type { MagneticButtonProps } from './MagneticButton';

export { CustomCursor } from './CustomCursor';
export type { CustomCursorProps } from './CustomCursor';

export { Marquee } from './Marquee';
export type { MarqueeProps, MarqueeDirection } from './Marquee';

export { ParallaxLayer } from './ParallaxLayer';
export type { ParallaxLayerProps } from './ParallaxLayer';

// Scroll-driven.
export { ScrollProgress } from './ScrollProgress';
export type { ScrollProgressProps } from './ScrollProgress';

export { StickyScrollSection } from './StickyScrollSection';
export type { StickyScrollSectionProps, ScrollStep } from './StickyScrollSection';

export { AnimatedCounter } from './AnimatedCounter';
export type { AnimatedCounterProps } from './AnimatedCounter';

// Reduced-motion awareness — every component above already uses this; reach for it
// directly only when you hand-write an animation the library does not cover.
export { usePrefersReducedMotion } from './usePrefersReducedMotion';

// Advanced escape hatch — prefer the components above.
export { useGsapScope } from './useGsapScope';
export type { GsapScopeApi, GsapScopeCallback, GsapContext, GsapContextSafe } from './useGsapScope';
