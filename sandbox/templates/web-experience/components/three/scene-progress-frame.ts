'use client';

// Canvas-only half of the scroll-progress plumbing.
//
// This module imports `@react-three/fiber`, so ONLY a lazily-loaded scene may import it.
// Its sibling `scene-progress.ts` is deliberately three.js-free because `<Scene3DStory>` —
// and therefore every page that renders one — imports the provider from there. Keeping the
// two apart is what stops three.js landing in the initial page bundle.

import * as React from 'react';
import { useThree } from '@react-three/fiber';
import type { MotionValue } from 'motion/react';

/**
 * Keep an on-demand canvas painting while the user scrolls.
 *
 * A scroll-driven scene has no timeline of its own — it only changes when progress changes.
 * Under `frameloop="demand"` R3F renders once and then sleeps, so without this the scene
 * freezes on its first frame and never responds to the scroll at all. Subscribing to the
 * value and calling `invalidate()` paints exactly one frame per change: nothing is spent
 * while the user is still, which is the entire point of demand mode.
 *
 * MUST be called INSIDE the canvas — it reads the R3F context.
 *
 * @example
 * function Contents({ progress }: { progress: MotionValue<number> | null }) {
 *   const readProgress = useProgressReader(progress);
 *   useInvalidateOnProgress(progress);
 *   useFrame(() => { mesh.current.rotation.y = readProgress() * Math.PI * 2; });
 *   return <mesh ref={mesh} />;
 * }
 */
export function useInvalidateOnProgress(progress: MotionValue<number> | null | undefined): void {
  const invalidate = useThree((state) => state.invalidate);
  React.useEffect(() => {
    if (!progress) return;
    // `.on('change')` returns its own unsubscribe — returning it directly keeps the
    // subscription symmetrical under StrictMode's double-invoke.
    return progress.on('change', () => invalidate());
  }, [progress, invalidate]);
}
