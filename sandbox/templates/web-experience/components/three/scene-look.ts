'use client';

// NOTE — this module must NEVER import `three` / `@react-three/*` (or anything that pulls them
// in). `Hero3DLoader.tsx`, `Product3D.tsx`, `Scene3DStory.tsx` and `Scene3DBackdrop.tsx` all
// import `SceneLookProvider` from here, and every page imports at least one of those, so three.js
// reachable from this file would land in the INITIAL page bundle and defeat the whole
// lazy-loading design. The half that genuinely needs three (tone mapping, the effect composer,
// depth of field) lives in `scene-look-three.tsx`, which only `R3FCanvas` — itself only reachable
// from a lazily loaded scene chunk — imports. Same split, and the same reason, as
// `scene-progress.ts` vs `scene-progress-frame.ts`.
import * as React from 'react';

import type { SceneLook } from './scene-params';

/** Depth-of-field settings for a look. `null` on a look that should stay perfectly sharp. */
export interface SceneDofPreset {
  /**
   * Blur radius multiplier on the out-of-focus circle of confusion. The COST here is nearly flat
   * — postprocessing's bokeh kernel has a fixed sample count and this only widens the offsets —
   * so this is a taste knob, not a performance one. `resolutionScale` is the performance one.
   */
  readonly bokehScale: number;
  /**
   * Depth of the sharp band, as a FRACTION of the camera's distance to the world origin. Relative
   * rather than absolute on purpose: the scenes are modelled at wildly different world scales (a
   * 4-unit gradient plane, a 6-unit plinth, a 30-unit city flyover), and a fixed world-space
   * range would leave one tack-sharp and dissolve another completely. `0.55` means "everything
   * within ±55% of the subject's distance stays sharp".
   */
  readonly focusRatio: number;
}

/** One grade, as the numbers the canvas actually applies. */
export interface SceneLookPreset {
  /**
   * `WebGLRenderer.toneMappingExposure`. `1` is three's default and leaves the render untouched.
   *
   * > Reaches a scene only when THAT scene does not mount its own `<EffectComposer>`:
   * > `@react-three/postprocessing` forces `gl.toneMapping = NoToneMapping` while a composer is
   * > mounted, and three skips tone mapping entirely when rendering into a render target.
   */
  readonly exposure: number;
  /** Peak opacity of the corner darkening, `0`..`1`. `0` mounts no vignette at all. */
  readonly vignette: number;
  /** A CSS `filter` applied to the canvas surface, or `null`. Composited on the GPU; ~free. */
  readonly filter: string | null;
  /** Depth of field, or `null`. */
  readonly dof: SceneDofPreset | null;
}

/**
 * The four grades.
 *
 * `natural` is deliberately all-neutral: every consumer below tests the individual fields, so a
 * `natural` look mounts no vignette, no filter, no composer and leaves the exposure alone — it is
 * the same render as passing no `look` at all, just said out loud.
 */
export const LOOK_PRESETS: Record<SceneLook, SceneLookPreset> = {
  natural: {
    exposure: 1,
    vignette: 0,
    filter: null,
    dof: null,
  },
  cinematic: {
    exposure: 1.12,
    vignette: 0.42,
    filter: 'contrast(1.06) saturate(1.06)',
    dof: { bokehScale: 2, focusRatio: 0.55 },
  },
  noir: {
    // Drained, not monochrome. A full desaturation would throw away `params.primary`, which is
    // the brand — and a page whose 3D ignores its own brand colour is a worse trade than a
    // slightly less pure genre reference.
    exposure: 0.92,
    vignette: 0.62,
    filter: 'saturate(0.35) contrast(1.24)',
    dof: { bokehScale: 2.4, focusRatio: 0.45 },
  },
  dreamy: {
    exposure: 1.2,
    vignette: 0.28,
    filter: 'saturate(1.14) brightness(1.03)',
    dof: { bokehScale: 3, focusRatio: 0.72 },
  },
};

/**
 * Safe lookup: an unrecognised string (a stale param on a generated page) returns `undefined`
 * rather than throwing, exactly like `resolveScene` treats an unknown scene name.
 *
 * @example
 * const preset = lookPreset(params?.look); // undefined -> today's render, unchanged
 */
export function lookPreset(look: string | undefined): SceneLookPreset | undefined {
  if (look === undefined) return undefined;
  return Object.prototype.hasOwnProperty.call(LOOK_PRESETS, look)
    ? LOOK_PRESETS[look as SceneLook]
    : undefined;
}

/** True for a look this library actually implements. */
export function isSceneLook(value: string): value is SceneLook {
  return Object.prototype.hasOwnProperty.call(LOOK_PRESETS, value);
}

/**
 * The vignette, as a CSS `background` value.
 *
 * Written as an inline style rather than a Tailwind arbitrary class on purpose: the value is
 * computed from `strength`, and Tailwind's JIT only ever sees class names that exist verbatim in
 * the source. It darkens toward black — a vignette is a lens artefact, not a theme surface, and
 * it has to read the same in a light theme as in a dark one.
 */
export function vignetteBackground(strength: number): string {
  const outer = Math.max(0, Math.min(1, strength));
  const mid = outer * 0.32;
  return (
    `radial-gradient(ellipse 78% 78% at 50% 50%, rgba(0,0,0,0) 42%,` +
    ` rgba(0,0,0,${mid.toFixed(3)}) 74%, rgba(0,0,0,${outer.toFixed(3)}) 100%)`
  );
}

/**
 * The grade a canvas should wear, published by the entry point that mounted the scene.
 *
 * Why a context and not a prop: `params` is handed to the SCENE, and it is the scene that renders
 * `<R3FCanvas>` — there is no prop path from `<Hero3D params={{ look }}>` to the canvas without
 * touching all twenty-eight scene files. `R3FCanvas` runs OUTSIDE its own `<Canvas>` (the R3F
 * reconciler boundary is the `<Canvas>` element it returns, not the component itself), so it can
 * read normal React context from the page tree.
 */
const SceneLookContext = React.createContext<SceneLook | undefined>(undefined);

export const SceneLookProvider = SceneLookContext.Provider;

/**
 * The grade published by the surrounding entry point, or `undefined` when a scene was mounted on
 * its own. `undefined` is the signal to render exactly what the scene has always rendered.
 */
export function useSceneLook(): SceneLook | undefined {
  return React.useContext(SceneLookContext);
}
