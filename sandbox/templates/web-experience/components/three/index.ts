/**
 * 3D library — the ONLY way to add 3D to this app. Four entry points, one scene set.
 *
 * ```tsx
 * import { Hero3D, Product3D, Scene3DStory, Scene3DBackdrop } from '@/components/three';
 *
 * // Ambient: the scene lives on its own timeline, BEHIND the hero copy. Atmosphere.
 * <Hero3D scene="GlassBlob" className="h-[70vh] w-full" />
 *
 * // Subject: the object centre stage, nothing painted over it, copy around it. Drag to turn.
 * <Product3D scene="KeyboardArray" title="Machined from one billet"
 *   highlights={[{ label: 'Travel', value: '3.4 mm' }]} />
 *
 * // Scroll-driven: the SAME scene, scrubbed by the section's scroll, chapters beside it.
 * <Scene3DStory scene="GlassBlob" height="400vh" steps={[{ title: 'Shape', description: '…' }]} />
 *
 * // The surface: the scene IS the page, fixed behind every section, scrubbed by the document.
 * <Scene3DBackdrop scene="CityGrid" params={{ look: 'noir' }}>{wholePage}</Scene3DBackdrop>
 * ```
 *
 * `Hero3D` vs `Product3D` is the art-direction call, and it matters more than the scene: a
 * scene used as wallpaper reads as decoration no matter how good it is. If the site sells the
 * thing the scene models, put it on the pedestal with `Product3D`; if the 3D is mood, let it
 * sit behind the words with `Hero3D`.
 *
 * All three already handle: lazy loading past the fold, `ssr: false`, a code-drawn poster
 * fallback, WebGL-unavailable detection, DPR clamping, context-loss recovery and reduced
 * motion. Never create your own `<Canvas>` and never import `three` / `@react-three/*`
 * directly in a page — the scenes below are the supported surface.
 *
 * `Scene3DBackdrop` is the fourth, and it is a different kind of decision: it takes the WHOLE
 * PAGE as its children and pins the scene behind all of it, so the canvas stops being an element
 * on the page and becomes the page's surface. It is the 3D twin of `ScrollVideoBackground` —
 * reach for it when the brief has no footage and the 3D still has to carry the site. Every
 * section then chooses for itself whether it shows the scene, exactly as it would over a film.
 *
 * Budget for a page: ONE of `Hero3D` / `Product3D` / `Scene3DBackdrop`, plus at most one
 * `Scene3DStory`. Every scene works in all four, so choosing a scene is the only other decision
 * a page has to make.
 *
 * **Every entry point also takes `params`** — one small object of brand and theme values
 * (`primary`, `accent`, `background`, `density`, `speed`, `variant`, `look`) that every scene,
 * classic or domain, understands. Every field is optional, and omitting `params` entirely leaves
 * each scene wearing the look it was designed with:
 *
 * ```tsx
 * <Hero3D scene="FitnessRig" params={{ primary: '#ff4d00', density: 'dense' }} className="h-[80vh]" />
 * ```
 *
 * **The other framing lever is `frame`**, on `Hero3D` / `Product3D` / `Scene3DStory`: `'card'`
 * (the default, and exactly what each has always rendered) or `'bleed'` — no border, no rounding,
 * edge to edge, the canvas as the surface rather than a block inside the page.
 *
 * The scene set is `SCENE_NAMES` (the ten abstract moods and six subject scenes) plus
 * `DOMAIN_SCENE_NAMES` (twelve industry subjects — a gym rig, a plated dish, a candlestick
 * series, a horizon, a spectrum, cloth, a colonnade, a book orbit, a helix, a voxel arena, a
 * growing plant, a crystal). `AnySceneName` is the union of the two and is what `scene` accepts.
 *
 * The sandbox is OFFLINE: every scene is 100% procedural and loads no external asset.
 */

export { Hero3D, default as Hero3DDefault } from './Hero3DLoader';
export type { Hero3DProps, SceneComponentProps } from './Hero3DLoader';

export { Product3D, default as Product3DDefault } from './Product3D';
export type { Product3DProps, ProductHighlight } from './Product3D';

export { Scene3DStory, default as Scene3DStoryDefault } from './Scene3DStory';
export type { Scene3DStoryProps, StoryStep } from './Scene3DStory';

export { Scene3DBackdrop, default as Scene3DBackdropDefault } from './Scene3DBackdrop';
export type { Scene3DBackdropProps, Scene3DOverlayStrength } from './Scene3DBackdrop';

/** `'card'` (today's framing, everywhere) vs `'bleed'` (edge to edge). */
export type { Scene3DFrame } from './Hero3DLoader';

export { R3FCanvas, SceneReady, markSceneReady } from './R3FCanvas';
export type { R3FCanvasProps } from './R3FCanvas';

export { Poster } from './Poster';
export type { PosterProps, PosterVariant } from './Poster';

// Brand + theme parameters. `SceneParams` is the object a page hands to any of the three entry
// points; the helpers below are for SCENE authors resolving it against their own props.
//
// `scene-params.ts` is deliberately three.js-free so this barrel — which every page imports —
// stays clean. Its `THREE.Color` half lives in `scene-params-three.tsx` and is imported ONLY by
// lazily-loaded scenes, for exactly the reason `useInvalidateOnProgress` is not re-exported here.
export {
  ALL_SCENE_NAMES,
  DOMAIN_SCENE_NAMES,
  densityCount,
  densityToIntensity,
  isSceneName,
  resolveSceneParams,
  scaleMotion,
  speedScale,
} from './scene-params';
export type {
  AnySceneName,
  DomainSceneName,
  ResolvedSceneParams,
  SceneDensity,
  SceneIntensity,
  SceneLook,
  SceneParamInputs,
  SceneParams,
  SceneSpeed,
} from './scene-params';

// `params.variant` resolution — for SCENE authors. Each scene declares its own finite list of
// variant strings (e.g. `FitnessRig`'s `'kettlebell' | 'barbell' | 'plates'`) and resolves the
// incoming string against it with this one helper, same "unrecognised = default" contract as
// `resolveSceneParams` uses for everything else.
export { pickVariant } from './scene-variant';

// The GRADE. `params.look` is applied at the CANVAS, not inside a scene: an entry point publishes
// it on `SceneLookProvider` and `R3FCanvas` reads it, which is how one grade reaches all
// twenty-eight scenes without a line of scene code knowing about it. Pages only ever pass
// `params={{ look: … }}`; the exports below are for scene and entry-point authors.
//
// `scene-look.ts` is deliberately three.js-free so this barrel — which every page imports —
// stays clean. Its three.js half (tone mapping, the effect composer, depth of field) lives in
// `scene-look-three.tsx` and is imported ONLY by `R3FCanvas`, for exactly the reason
// `useInvalidateOnProgress` is not re-exported here.
export { LOOK_PRESETS, SceneLookProvider, isSceneLook, lookPreset, useSceneLook } from './scene-look';
export type { SceneDofPreset, SceneLookPreset } from './scene-look';

export { usePrefersReducedMotion } from './usePrefersReducedMotion';
export { webglAvailable, isLowPowerDevice } from './webgl';

// Scroll-progress plumbing — for SCENE authors, not for pages. `Scene3DStory` publishes its
// scroll progress and each scene reads it; a page never touches these. `useSceneProgress()`
// must be called OUTSIDE the scene's own `<Canvas>` (React context does not cross the R3F
// reconciler) and the value handed to meshes as a plain prop.
export {
  SceneProgressProvider,
  useSceneProgress,
  useProgressReader,
  clampProgress,
  progressTo,
  stepProgress,
} from './scene-progress';
// `useInvalidateOnProgress` is deliberately NOT re-exported here: it imports
// @react-three/fiber, and this barrel is what pages import. Re-exporting it would pull
// three.js into every initial page bundle. Scene authors import it directly from
// './scene-progress-frame'.

// Scene names live with the art directions so presets and scenes stay in sync.
export { SCENE_NAMES } from '@/lib/motion/presets';
export type { SceneName } from '@/lib/motion/presets';

// Choosing the scene. `pickSubjectScene(prompt, direction, seed)` reads the brief and returns
// the scene that MODELS the product — a rocket for a launch company, a keyboard for a
// keyboard studio — and only falls back to the direction's mood pool when the brief names
// nothing it recognises. Prefer it over `pickScene`: an abstract scene fits any site, which
// is exactly why a page wearing one looks like every other generated page.
export { SUBJECT_SCENES, pickSubjectScene } from '@/lib/motion/presets';
export type { SubjectSceneRule } from '@/lib/motion/presets';
