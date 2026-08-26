/**
 * `SceneParams` — the one brand/theme contract every 3D scene accepts.
 *
 * A scene with no props has to look intentional on its own; a scene handed a brand colour, a
 * density and a speed has to look like it was made for that brand. `SceneParams` is how the
 * second happens without forking a scene per client: one small, serialisable object that every
 * scene in `components/three/scenes/*` understands, threaded from `<Hero3D params={…}>` /
 * `<Product3D params={…}>` / `<Scene3DStory params={…}>` straight down to materials, instance
 * counts and animation rates.
 *
 * The absolute rule: **every field is optional, and an absent field must reproduce the scene's
 * historical look exactly.** `resolveSceneParams()` and `scaleMotion()` below are both written
 * so that "no params" is a bit-for-bit no-op — a params-aware scene renders the same frame it
 * rendered before it learned about params.
 *
 * > NOTE — this module must NEVER import `three` (or anything that pulls three.js in).
 * > `Hero3DLoader.tsx` imports `SceneParams` from here, and every page imports `Hero3D`, so
 * > three.js reachable from this file would land in the INITIAL page bundle and defeat the
 * > whole lazy-loading design. The colour helpers that genuinely need `THREE.Color` live in
 * > `scene-params-three.tsx`, which only lazily-loaded scenes import. Same split, and the same
 * > reason, as `scene-progress.ts` vs `scene-progress-frame.ts`.
 *
 * Plain module (no `'use client'`) on purpose — pure types and pure functions, so it is safe to
 * import from a Server Component too.
 *
 * @example
 * // A page hands the brand down; the scene does the rest.
 * <Hero3D scene="FitnessRig" params={{ primary: '#ff4d00', density: 'dense', speed: 'energetic' }} />
 */

import { SCENE_NAMES, type SceneName } from '@/lib/motion/presets';

/**
 * How much stuff is in the scene: instance counts, particle budgets, route counts.
 * Maps onto each scene's existing `intensity` ladder, so it genuinely changes the geometry
 * budget rather than just the vibe.
 */
export type SceneDensity = 'sparse' | 'normal' | 'dense';

/** How fast the ambient loop runs. A multiplier on the scene's own motion rates, never on its counts. */
export type SceneSpeed = 'calm' | 'normal' | 'energetic';

/** The motion + cost ladder every scene already had. `SceneDensity` maps onto it. */
export type SceneIntensity = 'subtle' | 'medium' | 'high';

/**
 * The GRADE — how the render is exposed, vignetted and focused, i.e. the difference between a
 * correctly lit 3D object and a shot of one.
 *
 * It is applied at the CANVAS, not inside a scene: `R3FCanvas` reads it (from
 * `<SceneLookProvider>`, which the four entry points supply from `params.look`) and layers
 * exposure, a vignette, a subtle colour grade and — where the scene does not already own its own
 * `<EffectComposer>` — real depth of field over whatever the scene drew. That is why every one of
 * the scenes understands `look` without a single line of scene code knowing about it.
 *
 * - `'natural'` — exactly today's render. A no-op, spelled out, so a brief can say "leave it".
 * - `'cinematic'` — lifted exposure, a soft vignette, shallow focus. The default "film" grade.
 * - `'noir'` — pulled-down exposure, hard contrast, drained colour, a heavy vignette.
 * - `'dreamy'` — over-exposed and soft, a wide bokeh and barely any vignette.
 *
 * @see `./scene-look` for the actual numbers behind each name.
 */
export type SceneLook = 'natural' | 'cinematic' | 'noir' | 'dreamy';

/**
 * Brand + theme parameters accepted by EVERY scene, old and new.
 *
 * @example
 * const params: SceneParams = { primary: '#0f766e', accent: '#f59e0b', density: 'sparse' };
 */
export interface SceneParams {
  /**
   * The brand colour. Any CSS colour string (`'#ff4d00'`, `'tomato'`, `'rgb(255,77,0)'`) — it is
   * fed to `THREE.Color`, which parses all of them. The scene derives its whole palette from it.
   */
  primary?: string;
  /**
   * A second brand colour. Where a scene derives a secondary swatch by shifting the primary's
   * hue, that swatch is pulled toward this hue instead. Swatches that sit ON the primary hue are
   * never moved, so the primary stays the primary.
   */
  accent?: string;
  /** Canvas clear colour. Omit (the default) and the canvas stays transparent, exactly as before. */
  background?: string;
  /** Instance/particle budget. Maps onto the scene's `intensity` ladder. */
  density?: SceneDensity;
  /** Ambient animation rate. A multiplier on the scene's motion, never on its counts. */
  speed?: SceneSpeed;
  /**
   * A scene-specific alternate. Each scene documents the strings it understands (e.g. `FitnessRig`
   * takes `'kettlebell' | 'barbell' | 'plates'`), and an unrecognised value is ignored rather than
   * throwing — a stale param can never blank a hero.
   *
   * Three names are RESERVED across every scene and adjust the whole palette's saturation:
   * `'mono'` (near-greyscale), `'soft'` (muted) and `'vivid'` (punched up).
   */
  variant?: string;
  /**
   * The GRADE — exposure, vignette, colour and depth of field, applied at the canvas over
   * whatever the scene drew. Omit (the default) and the scene renders exactly the frame it always
   * has; `'natural'` means the same thing out loud. See {@link SceneLook}.
   */
  look?: SceneLook;
}

/**
 * The domain scenes added on top of the sixteen in `SCENE_NAMES`.
 *
 * They live here rather than in `@/lib/motion/presets` so the 3D library owns its own catalogue:
 * `presets.ts` is the art-direction module, and its `SceneName` union stays the "classic sixteen"
 * that the art directions' mood pools are written against.
 *
 * @example
 * DOMAIN_SCENE_NAMES.includes('MedicalHelix'); // true
 */
export const DOMAIN_SCENE_NAMES = [
  'FitnessRig',
  'CulinaryTable',
  'FinanceFlow',
  'TravelHorizon',
  'AudioWaves',
  'FashionFabric',
  'ArchStructure',
  'EduOrbit',
  'MedicalHelix',
  'GameGrid',
  'EcoBloom',
  'LuxuryPrism',
] as const;

/** Name of one of the domain scenes. */
export type DomainSceneName = (typeof DOMAIN_SCENE_NAMES)[number];

/**
 * Any scene this library can mount: the classic sixteen plus the domain set.
 *
 * @example
 * function mount(scene: AnySceneName) { return <Hero3D scene={scene} />; }
 */
export type AnySceneName = SceneName | DomainSceneName;

/** Every mountable scene name, classics first, in a stable order. */
export const ALL_SCENE_NAMES: readonly AnySceneName[] = [...SCENE_NAMES, ...DOMAIN_SCENE_NAMES];

/**
 * Runtime guard for a scene name that arrived as a plain string (a generated page, a CMS field).
 *
 * @example
 * const name = isSceneName(input) ? input : 'ShaderGradient';
 */
export function isSceneName(value: string): value is AnySceneName {
  return (ALL_SCENE_NAMES as readonly string[]).indexOf(value) !== -1;
}

/** `density` -> the scene's own `intensity` ladder. */
const DENSITY_INTENSITY: Record<SceneDensity, SceneIntensity> = {
  sparse: 'subtle',
  normal: 'medium',
  dense: 'high',
};

/**
 * Translate `density` onto the `intensity` ladder every scene already has, or `undefined` when
 * no density was supplied — which is the signal to keep the scene's own default.
 *
 * @example
 * densityToIntensity('dense'); // 'high'
 */
export function densityToIntensity(density: SceneDensity | undefined): SceneIntensity | undefined {
  return density === undefined ? undefined : DENSITY_INTENSITY[density];
}

/** `speed` -> a multiplier on motion rates. `1` is exactly today's behaviour. */
const SPEED_SCALE: Record<SceneSpeed, number> = { calm: 0.62, normal: 1, energetic: 1.55 };

/**
 * The animation-rate multiplier for a `speed`. Returns exactly `1` when no speed was given, and
 * callers rely on that: `scaleMotion()` short-circuits on `1` and hands back the ORIGINAL budget
 * object, so an unparameterised scene keeps its object identity and its memo graph intact.
 *
 * @example
 * speedScale('calm'); // 0.62
 */
export function speedScale(speed: SceneSpeed | undefined): number {
  return speed === undefined ? 1 : SPEED_SCALE[speed];
}

/**
 * Pick one of three counts from a density. The direct lever for a NEW scene, whose instance
 * counts are not already on an `intensity` ladder.
 *
 * @example
 * const rings = densityCount(density, 5, 8, 13);
 */
export function densityCount(
  density: SceneDensity | undefined,
  sparse: number,
  normal: number,
  dense: number,
): number {
  if (density === 'sparse') return sparse;
  if (density === 'dense') return dense;
  return normal;
}

/**
 * Multiply the named MOTION fields of a budget by `scale`, leaving every other field alone.
 *
 * Returns the budget UNCHANGED (same object identity) when `scale === 1`, which is what keeps a
 * scene's downstream `useMemo([budget])` chains from rebuilding geometry the moment it learns
 * about params. Only ever name rate-like fields here: scaling a count would change the geometry
 * budget, which is `density`'s job, not `speed`'s.
 *
 * @example
 * const budget = React.useMemo(
 *   () => scaleMotion(BUDGET[intensity], speed, ['floatSpeed', 'spin']),
 *   [intensity, speed],
 * );
 */
export function scaleMotion<T extends object>(
  budget: T,
  scale: number,
  keys: readonly (keyof T)[],
): T {
  if (scale === 1 || !Number.isFinite(scale)) return budget;
  const next = { ...budget } as unknown as Record<string, unknown>;
  for (const key of keys) {
    const name = key as string;
    const value = next[name];
    if (typeof value === 'number') next[name] = value * scale;
  }
  return next as unknown as T;
}

/** What a scene passes in: its own explicit props, plus the look it has always had by default. */
export interface SceneParamInputs {
  /** The scene's own explicit `color` prop. Wins over `params.primary` — a direct prop is more specific. */
  color?: string;
  /** The scene's own explicit `intensity` prop. Wins over `params.density`, for the same reason. */
  intensity?: SceneIntensity;
  /** The colour the scene shows with no props at all. Required, so "no params" is always defined. */
  defaultColor: string;
  /** The scene's own default rung of the ladder. Defaults to `'medium'`. */
  defaultIntensity?: SceneIntensity;
}

/** Everything a scene needs, already resolved. Destructure it — see the note on the fields. */
export interface ResolvedSceneParams {
  /** The brand colour to build the palette from. Never `undefined`. */
  color: string;
  /** The second brand colour, or `undefined` when none was given. */
  accent: string | undefined;
  /** Canvas clear colour, or `undefined` for a transparent canvas (the default). */
  background: string | undefined;
  /** The rung of the scene's own ladder to use. */
  intensity: SceneIntensity;
  /** The raw density, for scenes that size something directly with `densityCount()`. */
  density: SceneDensity | undefined;
  /** Motion multiplier — `1` when no speed was given. */
  speed: number;
  /** The scene-specific alternate, or `undefined`. */
  variant: string | undefined;
  /**
   * The requested grade, or `undefined`. Scenes almost never need this — `R3FCanvas` applies the
   * look itself — but it is here for the surgical case where a scene's own fog or clear colour
   * should follow the grade (a `'noir'` fog wants to be neutral, not brand-tinted).
   */
  look: SceneLook | undefined;
}

/**
 * Fold `SceneParams` together with the scene's own props and defaults.
 *
 * Precedence, deliberately: an explicit prop on the scene (`color`, `intensity`) beats `params`,
 * and `params` beats the scene's default. That way a page that art-directs one scene by hand is
 * never overruled by a site-wide brand object.
 *
 * The returned object is fresh on every call, so **destructure it** and depend on the primitive
 * fields — putting the object itself in a `useMemo` dependency array would rebuild geometry on
 * every render.
 *
 * @example
 * const { color, accent, background, intensity, speed, variant } =
 *   resolveSceneParams(params, { color, intensity, defaultColor: '#6d5efc' });
 * const palette = React.useMemo(() => buildPalette(color, accent, variant), [color, accent, variant]);
 */
export function resolveSceneParams(
  params: SceneParams | undefined,
  inputs: SceneParamInputs,
): ResolvedSceneParams {
  return {
    color: inputs.color ?? params?.primary ?? inputs.defaultColor,
    accent: params?.accent,
    background: params?.background,
    intensity:
      inputs.intensity ?? densityToIntensity(params?.density) ?? inputs.defaultIntensity ?? 'medium',
    density: params?.density,
    speed: speedScale(params?.speed),
    variant: params?.variant,
    look: params?.look,
  };
}
