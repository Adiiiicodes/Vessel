'use client';

// Canvas-only half of the `SceneParams` plumbing — the bit that needs `THREE.Color`.
//
// This module imports three.js, so ONLY a lazily-loaded scene may import it. Its sibling
// `scene-params.ts` is deliberately three-free because `Hero3DLoader.tsx` imports `SceneParams`
// from there, and every page imports `<Hero3D>`; keeping the two apart is what stops three.js
// landing in the initial page bundle. Exactly the same split, for exactly the same reason, as
// `scene-progress.ts` vs `scene-progress-frame.ts`.

import * as React from 'react';
import * as THREE from 'three';

import type { SceneParams } from './scene-params';

/** The colour half of {@link SceneParams}, as a scene passes it to its own `buildPalette()`. */
export interface SceneTone {
  /** `params.accent` — pulls hue-shifted swatches toward a second brand hue. */
  accent?: string | undefined;
  /** `params.variant` — only the three reserved saturation names are read here. */
  variant?: string | undefined;
}

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/**
 * Hue shift at which a swatch is pulled ALL the way onto the accent hue.
 *
 * Chosen from the shipped palettes: their secondary swatches sit 0.02–0.16 off the primary, and
 * their "opposite" swatches at 0.5+. So a small editorial shift lands part-way toward the accent
 * and a deliberate complement lands exactly on it — while a swatch at shift 0 (the brand colour
 * itself) never moves at all, which is what keeps the primary the primary.
 */
const ACCENT_FULL_SHIFT = 0.12;

/** Saturation multipliers for the three reserved `variant` names. Anything else is left alone. */
const TONE_SATURATION: Record<string, number> = { mono: 0.12, soft: 0.62, vivid: 1.4 };

/** Saturation multiplier for a `variant`. `1` — no change — for a scene-specific alternate. */
function saturationFor(tone: SceneTone | undefined): number {
  const variant = tone?.variant;
  if (!variant) return 1;
  const scale = TONE_SATURATION[variant];
  return typeof scale === 'number' ? scale : 1;
}

/** Shortest-arc hue interpolation on the 0..1 wheel — 0.95 to 0.05 crosses through 1.0, not 0.5. */
function mixHue(from: number, to: number, t: number): number {
  let delta = to - from;
  delta -= Math.round(delta);
  return from + delta * t;
}

interface AccentHsl {
  readonly h: number;
  readonly s: number;
}

/**
 * `colorSpace` is threaded through as-is — including `undefined`.
 *
 * three's `getHSL` / `setHSL` default the argument to `ColorManagement.workingColorSpace`, so
 * passing `undefined` is byte-identical to omitting it. That is what makes an unparameterised
 * palette reproduce the old inline maths exactly, while `KeyboardArray` and `DeviceShowcase`
 * keep the explicit `SRGBColorSpace` they were authored against.
 */
type OptionalColorSpace = THREE.ColorSpace | undefined;

function readAccent(tone: SceneTone | undefined, space: OptionalColorSpace): AccentHsl | null {
  const accent = tone?.accent;
  if (!accent) return null;
  const hsl = { h: 0, s: 0, l: 0 };
  new THREE.Color(accent).getHSL(hsl, space);
  return { h: hsl.h, s: hsl.s };
}

/** Base hue/saturation/lightness of the brand colour, exposed so a palette can read `hsl.s`. */
export interface SwatchHsl {
  h: number;
  s: number;
  l: number;
}

/** What {@link createSwatchFactory} hands back. */
export interface SwatchFactory {
  /** HSL of the brand colour, as `THREE.Color.getHSL` produced it. */
  readonly hsl: SwatchHsl;
  /**
   * One palette swatch: a hue offset from the brand colour, plus an absolute saturation and
   * lightness. Identical to the hand-rolled `at()` every shipped palette used to declare —
   * bit-for-bit, when no tone is supplied.
   */
  at(hueShift: number, saturation: number, lightness: number): THREE.Color;
}

/**
 * The palette builder every scene shares.
 *
 * Each scene used to open `buildPalette()` with the same five lines: read the brand colour's HSL,
 * then declare a local `at(hueShift, saturation, lightness)` that emits
 * `setHSL((h + hueShift + 1) % 1, …)`. This is that, plus two brand levers:
 *
 * - **accent** — a swatch is pulled toward the accent hue in proportion to how far its own
 *   `hueShift` moves it off the brand hue (fully, at {@link ACCENT_FULL_SHIFT} and beyond). A
 *   swatch at shift 0 is untouched.
 * - **variant** — `'mono'`, `'soft'` and `'vivid'` scale saturation. Any other string is a
 *   scene-specific alternate and is ignored here.
 *
 * With no tone at all the output is EXACTLY what the old inline `at()` produced, which is the
 * contract that lets every existing scene adopt this without changing a pixel.
 *
 * @example
 * function buildPalette(color: string, accent?: string, variant?: string): Palette {
 *   const { hsl, at } = createSwatchFactory(color, { accent, variant });
 *   return { core: at(0, hsl.s + 0.2, 0.7), rim: at(-0.11, hsl.s + 0.25, 0.42) };
 * }
 */
export function createSwatchFactory(
  color: string,
  tone?: SceneTone,
  colorSpace?: THREE.ColorSpace,
): SwatchFactory {
  const space: OptionalColorSpace = colorSpace;
  const hsl: SwatchHsl = { h: 0, s: 0, l: 0 };
  new THREE.Color(color).getHSL(hsl, space);

  const accent = readAccent(tone, space);
  const saturationScale = saturationFor(tone);

  const at = (hueShift: number, saturation: number, lightness: number): THREE.Color => {
    let hue = hsl.h + hueShift;
    if (accent && hueShift !== 0) {
      hue = mixHue(hue, accent.h, Math.min(1, Math.abs(hueShift) / ACCENT_FULL_SHIFT));
    }
    return new THREE.Color().setHSL(
      (hue + 1) % 1,
      clamp01(saturation * saturationScale),
      clamp01(lightness),
      space,
    );
  };

  return { hsl, at };
}

/**
 * The other palette shape the shipped scenes use: derive a swatch from an existing `THREE.Color`
 * by shifting its hue and scaling its saturation and lightness.
 *
 * Same tone rules as {@link createSwatchFactory}, and identical to the old inline helper when no
 * tone is supplied — including its `0.03` lightness floor, which several scenes depend on to keep
 * a "black" swatch off pure black.
 *
 * @example
 * const cool = shiftBrandColor(base, 0.52, 0.95, 0.42, { accent, variant });
 */
export function shiftBrandColor(
  base: THREE.Color,
  hueShift: number,
  satMul: number,
  lightMul: number,
  tone?: SceneTone,
  colorSpace?: THREE.ColorSpace,
): THREE.Color {
  const space: OptionalColorSpace = colorSpace;
  const hsl = { h: 0, s: 0, l: 0 };
  base.getHSL(hsl, space);

  const accent = readAccent(tone, space);
  const saturationScale = saturationFor(tone);

  let hue = hsl.h + hueShift;
  if (accent && hueShift !== 0) {
    hue = mixHue(hue, accent.h, Math.min(1, Math.abs(hueShift) / ACCENT_FULL_SHIFT));
  }

  return new THREE.Color().setHSL(
    (hue + 1) % 1,
    Math.min(1, Math.max(0, hsl.s * satMul * saturationScale)),
    Math.min(1, Math.max(0.03, hsl.l * lightMul)),
    space,
  );
}

/**
 * `params.background` as the canvas clear colour.
 *
 * Renders NOTHING when no background was given, which is the default and leaves the canvas
 * transparent — so the `<Poster>` behind it still shows through while the scene warms up, exactly
 * as before. Mount it as the first child inside a scene's `<R3FCanvas>`.
 *
 * @example
 * <R3FCanvas {...}>
 *   <SceneBackground color={background} />
 *   <MySceneContents />
 * </R3FCanvas>
 */
export function SceneBackground({ color }: { color?: string | undefined }): React.ReactElement | null {
  const value = React.useMemo(() => (color ? new THREE.Color(color) : null), [color]);
  if (!value) return null;
  return <color attach="background" args={[value]} />;
}
