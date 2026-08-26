/**
 * Runtime capability probes for the 3D layer.
 *
 * Plain module on purpose (no `'use client'`) so it can be imported from anywhere,
 * but every function is SSR-safe: on the server they return a conservative default
 * instead of touching `window`, and they never throw.
 *
 * @example
 * 'use client';
 * import { useEffect, useState } from 'react';
 * import { webglAvailable, isLowPowerDevice } from '@/components/three/webgl';
 *
 * function Scene() {
 *   const [ok, setOk] = useState<boolean | null>(null);
 *   useEffect(() => setOk(webglAvailable()), []);
 *   const budget = isLowPowerDevice() ? 8000 : 40000; // particle count, etc.
 *   return ok ? <Canvas>{...}</Canvas> : <Poster />;
 * }
 */

/** Probing costs a throwaway GL context, so the answer is memoised per document. */
let webglSupport: boolean | null = null;

/**
 * True when this browser can actually hand out a WebGL (2 or 1) context.
 *
 * Returns `false` during SSR — call it from an effect and store the result in state
 * so the server and the first client render agree (poster first, canvas after).
 *
 * @example
 * const [ok, setOk] = useState<boolean | null>(null);
 * useEffect(() => setOk(webglAvailable()), []);
 */
export function webglAvailable(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (webglSupport !== null) return webglSupport;

  let supported = false;
  try {
    if (typeof window.WebGLRenderingContext !== 'undefined') {
      const canvas = document.createElement('canvas');
      const gl2 = canvas.getContext('webgl2');
      if (gl2) {
        supported = true;
        gl2.getExtension('WEBGL_lose_context')?.loseContext();
      } else {
        const gl1 = canvas.getContext('webgl');
        if (gl1) {
          supported = true;
          gl1.getExtension('WEBGL_lose_context')?.loseContext();
        }
      }
    }
  } catch {
    // A blocked / crashed GPU process throws here. Treat it as "no WebGL".
    supported = false;
  }

  webglSupport = supported;
  return supported;
}

/**
 * Heuristic for phones and cheap tablets: a coarse pointer *and* few CPU cores.
 * Use it to shrink particle counts, drop postprocessing, or cap DPR — never to
 * hide content. Returns `false` during SSR and never throws.
 *
 * @example
 * const count = isLowPowerDevice() ? 6000 : 30000;
 * const positions = useMemo(() => buildSpiral(count), [count]);
 */
export function isLowPowerDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;

  try {
    const coarsePointer =
      typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    const cores =
      typeof navigator.hardwareConcurrency === 'number' ? navigator.hardwareConcurrency : 8;
    return coarsePointer && cores <= 4;
  } catch {
    // matchMedia can throw on very old engines with a malformed query.
    return false;
  }
}
