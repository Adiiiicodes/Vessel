'use client';

// NOTE — this module must NEVER import `@react-three/fiber` (or anything that pulls three.js).
// `<Scene3DStory>` imports the provider from here, and a page imports `<Scene3DStory>`, so any
// three.js reachable from this file lands in the INITIAL page bundle and defeats the whole
// lazy-loading design (measured: 141 kB -> 351 kB First Load). The one hook that genuinely
// needs the R3F context lives in `scene-progress-frame.ts`, which only lazily-loaded scenes
// import.
import * as React from 'react';
import type { MotionValue } from 'motion/react';

/**
 * Scroll progress for a 3D scene, as a 0..1 `MotionValue`.
 *
 * This is what turns a decorative canvas into a scroll-driven one: `<Scene3DStory>`
 * publishes the section's scroll progress here, and any scene can pick it up and steer a
 * camera, a rotation or a shader uniform with it.
 *
 * Why a `MotionValue` and not React state: a scroll-linked value changes on every frame of
 * a scroll. As state it would re-render the whole React tree ~60×/s and stutter. A
 * `MotionValue` mutates outside React — the scene samples it inside `useFrame`, so nothing
 * above it ever re-renders.
 *
 * IMPORTANT — where you may read this. `<Canvas>` mounts its own reconciler, and React
 * context does NOT cross that boundary in R3F v8. Read it in the scene component (which
 * lives OUTSIDE the canvas) and hand the value to your meshes as a plain prop:
 *
 * ```tsx
 * export default function MyScene(props: SceneComponentProps) {
 *   const progress = useSceneProgress();          // outside the canvas — fine
 *   return (
 *     <R3FCanvas {...props}>
 *       <Rig progress={progress} />               // inside — receives it as a prop
 *     </R3FCanvas>
 *   );
 * }
 * ```
 */
const SceneProgressContext = React.createContext<MotionValue<number> | null>(null);

export const SceneProgressProvider = SceneProgressContext.Provider;

/**
 * The scroll progress of the surrounding `<Scene3DStory>`, or `null` when the scene is
 * standing alone (a plain `<Hero3D>`). `null` is the signal to fall back to the scene's own
 * ambient motion — every scene must still look right without it.
 */
export function useSceneProgress(): MotionValue<number> | null {
  return React.useContext(SceneProgressContext);
}

/**
 * Read scroll progress inside `useFrame` without subscribing React to it.
 *
 * Returns a stable getter, so a scene can do `const p = readProgress()` each frame and
 * drive whatever it likes. Falls back to `fallback` (default 0) when there is no story.
 */
export function useProgressReader(
  progress: MotionValue<number> | null | undefined,
  fallback = 0,
): () => number {
  const ref = React.useRef(progress);
  ref.current = progress;
  return React.useCallback(() => ref.current?.get() ?? fallback, [fallback]);
}

/** Clamp to the 0..1 band scenes expect, so a bad range can never produce NaN geometry. */
export function clampProgress(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Map 0..1 progress onto an arbitrary output band — the workhorse for scroll-driven
 * cameras (`progressTo(p, 8, 2)` dollies from z=8 to z=2 across the section).
 */
export function progressTo(value: number, from: number, to: number): number {
  return from + (to - from) * clampProgress(value);
}

/**
 * Progress within one step of an `n`-step story, as 0..1.
 *
 * Lets a scene run a per-chapter beat (a rotation, a pulse) rather than one long sweep.
 */
export function stepProgress(value: number, steps: number): { index: number; local: number } {
  if (steps < 1) return { index: 0, local: clampProgress(value) };
  const scaled = clampProgress(value) * steps;
  const index = Math.min(steps - 1, Math.floor(scaled));
  return { index, local: scaled - index };
}
