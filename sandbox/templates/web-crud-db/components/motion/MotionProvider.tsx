'use client';

import * as React from 'react';
import { LazyMotion, MotionConfig, domAnimation } from 'motion/react';

/**
 * True once a motion feature bundle is mounted above this point in the tree.
 * `MotionProvider` flips it on; `MotionFeatures` reads it to decide whether it has
 * to supply a bundle of its own.
 */
const MotionFeaturesContext = React.createContext(false);

export interface MotionProviderProps {
  /** The app subtree — normally `{children}` from `app/layout.tsx`. */
  children?: React.ReactNode;
}

/**
 * The one motion boundary for the whole site. Mount it ONCE, as high as possible —
 * normally wrapping `{children}` in `app/layout.tsx`.
 *
 * It does three things:
 * 1. Loads the `domAnimation` feature bundle (~4.6kb) that every animated component
 *    in this library needs — enter/exit animations, variants, `whileInView`,
 *    `whileHover`, `whileTap`, `whileFocus`.
 * 2. Turns on `strict` so the tiny `m.*` components are the only ones that work,
 *    which is what keeps the bundle at ~4.6kb instead of ~34kb.
 * 3. Sets `reducedMotion="user"`, so even a component that forgets to check
 *    `prefers-reduced-motion` will skip transform animation for users who asked
 *    for less movement (opacity still fades, so nothing is ever hidden).
 *
 * ## ⚠️ Strict mode: always `m.*`, never `motion.*`
 *
 * Because `strict` is on, rendering a `<motion.div>` ANYWHERE below this provider
 * throws at runtime ("You have rendered a `motion` component within a `LazyMotion`
 * component"). Every animated component in this library therefore imports the
 * namespace form:
 *
 * ```tsx
 * import * as m from 'motion/react-m';    // ✅ always — <m.div>, <m.section>, <m.li>
 * import { motion } from 'motion/react';  // ❌ never — throws under strict
 * ```
 *
 * HOOKS are unaffected: `useScroll`, `useInView`, `useSpring`, `useTransform`,
 * `useMotionValue` and the `Transition` / `Variants` types all still come from
 * `motion/react`. Only the COMPONENTS have to be the `m.*` ones.
 *
 * @example
 * // app/layout.tsx
 * import { MotionProvider } from '@/components/motion/MotionProvider';
 *
 * export default function RootLayout({ children }: { children: React.ReactNode }) {
 *   return (
 *     <html lang="en">
 *       <body className="min-h-screen antialiased">
 *         <MotionProvider>{children}</MotionProvider>
 *       </body>
 *     </html>
 *   );
 * }
 */
export function MotionProvider({ children }: MotionProviderProps) {
  return (
    <LazyMotion features={domAnimation} strict>
      <MotionConfig reducedMotion="user">
        <MotionFeaturesContext.Provider value={true}>{children}</MotionFeaturesContext.Provider>
      </MotionConfig>
    </LazyMotion>
  );
}

/**
 * Whether a motion feature bundle is available above this component. Useful when a
 * component wants to fall back to a CSS-only treatment instead of an `m.*` element.
 *
 * @example
 * 'use client';
 * import { useMotionFeatures } from '@/components/motion/MotionProvider';
 *
 * export function Badge() {
 *   const canAnimate = useMotionFeatures();
 *   return <span className={canAnimate ? 'transition-transform' : undefined}>New</span>;
 * }
 */
export function useMotionFeatures(): boolean {
  return React.useContext(MotionFeaturesContext);
}

export interface MotionFeaturesProps {
  /** Subtree that needs `m.*` components to actually animate. */
  children?: React.ReactNode;
}

/**
 * Safety net for library components. Renders `children` untouched when a
 * `MotionProvider` is already above it (the normal case, zero cost), and supplies
 * its own feature bundle when one is missing.
 *
 * Without this, a page that forgot `MotionProvider` would render every `m.*`
 * element frozen on its `initial` state — i.e. permanently invisible content. With
 * it, the worst case is a slightly larger tree, never a blank section.
 *
 * You normally never render this yourself: `Reveal`, `RevealGroup` and
 * `ScrollProgress` already do. Mount `MotionProvider` in `app/layout.tsx` instead.
 *
 * @example
 * 'use client';
 * import * as m from 'motion/react-m';
 * import { MotionFeatures } from '@/components/motion/MotionProvider';
 *
 * export function Pulse() {
 *   return (
 *     <MotionFeatures>
 *       <m.div animate={{ opacity: [0.4, 1, 0.4] }} transition={{ duration: 2, repeat: Infinity }} />
 *     </MotionFeatures>
 *   );
 * }
 */
export function MotionFeatures({ children }: MotionFeaturesProps) {
  const ready = React.useContext(MotionFeaturesContext);

  if (ready) {
    return <>{children}</>;
  }

  return <MotionProvider>{children}</MotionProvider>;
}
