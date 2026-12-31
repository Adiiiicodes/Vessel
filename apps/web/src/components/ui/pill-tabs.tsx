'use client';

/**
 * A row of options where the selection is a pill that travels.
 *
 * TAB PILL GLIDE. One highlight exists per group and it moves between options
 * (`layoutId`) instead of one being switched off and another on, so the eye is
 * told where the selection went, not merely that it changed. The spring is
 * stiff and well damped: it arrives in about a fifth of a second and does not
 * wobble, because this sits in tool chrome that is clicked hundreds of times a
 * day. `MotionConfig reducedMotion="user"` in the root layout makes the move
 * instant for anybody who has asked for that.
 *
 * THIS IS THE HIGHLIGHT ONLY. The buttons, their roles, their `data-testid`s
 * and their handlers stay with the caller, because a panel's tabs, a form's
 * mode switch and a filter row are different controls that happen to share a
 * look. A caller renders `<PillHighlight>` inside whichever option is selected
 * and marks that option `relative`; the label sits above it with `z-10`.
 */

import { motion } from 'motion/react';

import { cn } from '@/lib/utils';

export function PillHighlight({
  group,
  className,
}: {
  /** Unique per row on the page: it is the shared-layout id. */
  group: string;
  className?: string;
}) {
  return (
    <motion.span
      layoutId={`pill-${group}`}
      aria-hidden="true"
      transition={{ type: 'spring', stiffness: 520, damping: 38, mass: 0.7 }}
      className={cn('absolute inset-0 rounded-full bg-vessel-text/[0.11]', className)}
    />
  );
}
