'use client';

/**
 * A control that leans toward the pointer.
 *
 * The child is pulled a fraction of the way to the cursor while the cursor is
 * over it and sprung back when it leaves. It is a hover affordance and nothing
 * else: the child keeps its own click, focus and keyboard behaviour, a touch
 * screen never sees it (there is no hover to answer), and under
 * `prefers-reduced-motion` the wrapper is an inert `<span>`.
 */

import { useRef, type ReactNode } from 'react';

import { motion, useMotionValue, useReducedMotion, useSpring } from 'motion/react';

/** How far the child travels, as a fraction of the pointer's offset from centre. */
const PULL = 0.28;

export function Magnetic({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const reduced = useReducedMotion();

  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const spring = { stiffness: 320, damping: 18, mass: 0.6 };
  const sx = useSpring(x, spring);
  const sy = useSpring(y, spring);

  if (reduced) return <span className="inline-flex">{children}</span>;

  return (
    <motion.span
      ref={ref}
      className="inline-flex"
      style={{ x: sx, y: sy }}
      onPointerMove={(event) => {
        if (event.pointerType !== 'mouse' || !ref.current) return;
        const box = ref.current.getBoundingClientRect();
        x.set((event.clientX - (box.left + box.width / 2)) * PULL);
        y.set((event.clientY - (box.top + box.height / 2)) * PULL);
      }}
      onPointerLeave={() => {
        x.set(0);
        y.set(0);
      }}
    >
      {children}
    </motion.span>
  );
}
