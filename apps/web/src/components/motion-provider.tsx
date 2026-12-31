'use client';

/**
 * One setting for every `motion` component in the application: honour the
 * system's reduced-motion preference.
 *
 * The stylesheet already collapses CSS animations and transitions under
 * `prefers-reduced-motion` (`globals.css`), but a spring runs in JavaScript and
 * never sees that rule. `reducedMotion="user"` is the equivalent switch for
 * those: transforms and layout animations jump to their end state, so the pill
 * still lands on the selected tab, it just does not travel there.
 */

import type { ReactNode } from 'react';

import { MotionConfig } from 'motion/react';

export function MotionProvider({ children }: { children: ReactNode }) {
  return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
}
