'use client';

import * as React from 'react';
import dynamic from 'next/dynamic';

import { cn } from '@/lib/utils';
import { Poster, type PosterVariant } from './Poster';
import { SceneLookProvider } from './scene-look';
import type { AnySceneName, SceneParams } from './scene-params';

/**
 * The prop contract every `components/three/scenes/*` module's default export accepts.
 * All optional — a scene must render correctly with no props at all.
 */
export interface SceneComponentProps {
  /** Forwarded to the canvas: omit for a decorative scene, provide to expose `role="img"`. */
  ariaLabel?: string;
  /** Override the scene's own static/ambient classification. */
  ambient?: boolean;
  /** Replaces the scene's fallback poster. */
  poster?: React.ReactNode;
  /**
   * Forwarded to `R3FCanvas`; fires once the scene has actually painted. Every scene must
   * pass this straight through, or the poster behind it never retires and bleeds through.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters — colours, density, speed, variant. EVERY scene accepts them, and
   * every field is optional: omit `params` entirely and the scene renders exactly the frame it
   * always has. See `./scene-params`.
   */
  params?: SceneParams;
  className?: string;
}

type LazyScene = React.ComponentType<SceneComponentProps>;

/**
 * Carries the caller's poster down to `next/dynamic`'s `loading` fallback. Each `dynamic()`
 * is created once at module scope — re-creating it per render would re-request the chunk on
 * every paint — so the fallback cannot close over the poster and reads it from here instead.
 */
const PosterSlotContext = React.createContext<React.ReactNode>(null);

/** The chunk-loading fallback: the caller's poster, never a second freshly defaulted one. */
function PosterSlot(): React.ReactElement {
  return <>{React.useContext(PosterSlotContext)}</>;
}

/**
 * `ssr: false` + poster fallback, applied identically to every scene.
 * The `unknown` loader keeps this frozen wrapper immune to each scene's own prop shape.
 */
function lazyScene(load: () => Promise<unknown>): LazyScene {
  const Loaded = dynamic<SceneComponentProps>(
    async () => {
      const mod = (await load()) as { default: LazyScene };
      return mod.default;
    },
    { ssr: false, loading: () => <PosterSlot /> },
  );

  return function LazySceneWithPoster(props: SceneComponentProps) {
    return (
      <PosterSlotContext.Provider value={props.poster}>
        <Loaded {...props} />
      </PosterSlotContext.Provider>
    );
  };
}

/**
 * Every `AnySceneName` -> its lazily loaded module. Exhaustive by type: adding a name to
 * `SCENE_NAMES` or `DOMAIN_SCENE_NAMES` without a scene file here is a compile error.
 *
 * The first sixteen are the classics — ten abstract moods plus six subject scenes. The rest are
 * the DOMAIN set: each one models a specific industry's subject, so a gym, a bakery and a clinic
 * get three genuinely different pages instead of the same glowing blob in three brand colours.
 */
const SCENES: Record<AnySceneName, LazyScene> = {
  GlassBlob: lazyScene(() => import('./scenes/GlassBlob')),
  ParticleGalaxy: lazyScene(() => import('./scenes/ParticleGalaxy')),
  ShaderGradient: lazyScene(() => import('./scenes/ShaderGradient')),
  FloatingGrid: lazyScene(() => import('./scenes/FloatingGrid')),
  FogFloor: lazyScene(() => import('./scenes/FogFloor')),
  WireframeTerrain: lazyScene(() => import('./scenes/WireframeTerrain')),
  EnergySphere: lazyScene(() => import('./scenes/EnergySphere')),
  CursorField: lazyScene(() => import('./scenes/CursorField')),
  RefractionGems: lazyScene(() => import('./scenes/RefractionGems')),
  AuroraWaves: lazyScene(() => import('./scenes/AuroraWaves')),
  RocketVehicle: lazyScene(() => import('./scenes/RocketVehicle')),
  GlobeNetwork: lazyScene(() => import('./scenes/GlobeNetwork')),
  KeyboardArray: lazyScene(() => import('./scenes/KeyboardArray')),
  DeviceShowcase: lazyScene(() => import('./scenes/DeviceShowcase')),
  CityGrid: lazyScene(() => import('./scenes/CityGrid')),
  DataTowers: lazyScene(() => import('./scenes/DataTowers')),
  FitnessRig: lazyScene(() => import('./scenes/FitnessRig')),
  CulinaryTable: lazyScene(() => import('./scenes/CulinaryTable')),
  FinanceFlow: lazyScene(() => import('./scenes/FinanceFlow')),
  TravelHorizon: lazyScene(() => import('./scenes/TravelHorizon')),
  AudioWaves: lazyScene(() => import('./scenes/AudioWaves')),
  FashionFabric: lazyScene(() => import('./scenes/FashionFabric')),
  ArchStructure: lazyScene(() => import('./scenes/ArchStructure')),
  EduOrbit: lazyScene(() => import('./scenes/EduOrbit')),
  MedicalHelix: lazyScene(() => import('./scenes/MedicalHelix')),
  GameGrid: lazyScene(() => import('./scenes/GameGrid')),
  EcoBloom: lazyScene(() => import('./scenes/EcoBloom')),
  LuxuryPrism: lazyScene(() => import('./scenes/LuxuryPrism')),
};

/** Used when no `scene` is given: the cheapest scene in the set. */
const DEFAULT_SCENE: AnySceneName = 'ShaderGradient';

/**
 * Runtime-safe lookup. TypeScript already guarantees the key, but a generated page can
 * still pass a stale string — an unknown name degrades to the poster instead of crashing.
 */
export function resolveScene(name: AnySceneName | undefined): LazyScene | undefined {
  const key = name ?? DEFAULT_SCENE;
  return Object.prototype.hasOwnProperty.call(SCENES, key) ? SCENES[key] : undefined;
}

/** Shared with `<Scene3DStory>` so both mount scenes through the identical lazy + poster path. */
export { PosterSlotContext };
export type { LazyScene };

/**
 * How much frame the 3D gets — the difference between a widget and a surface.
 *
 * - `'card'` (the default everywhere) — the scene sits inside the page's own rhythm: a measured
 *   block, inside the container, with whatever border and rounding that entry point has always
 *   drawn. Nothing about it changes.
 * - `'bleed'` — no border, no rounding, edge to edge, and taller. The canvas stops being an
 *   element on the page and becomes the page's surface, with the copy laid over it.
 *
 * Neither is "better". `'bleed'` is a commitment: it only works when the scene really is the
 * page's main idea and the copy is short enough to live on top of it. A page with real reading to
 * do is better served by `'card'`. Pick it from the brief, like every other structural decision.
 */
export type Scene3DFrame = 'card' | 'bleed';

export interface Hero3DProps {
  /** Which curated scene to mount. Omitted -> the default scene. */
  scene?: AnySceneName;
  /**
   * Brand + theme parameters for the scene: `primary`, `accent`, `background`, `density`,
   * `speed`, `variant`. All optional — omit it and the scene wears its own designed look.
   *
   * @example
   * <Hero3D scene="FitnessRig" params={{ primary: '#ff4d00', density: 'dense' }} />
   */
  params?: SceneParams;
  /**
   * How much frame the scene gets. `'card'` (default) is the block this component has always
   * rendered — `h-[70vh] min-h-[420px]`; `'bleed'` gives it the full viewport with no minimum, so
   * the scene reads as the page's surface rather than as a band on it. See {@link Scene3DFrame}.
   *
   * `'bleed'` wants to sit OUTSIDE any container: put it at the top level of the page, not inside
   * a `container mx-auto px-6`, or it will be edge-to-edge everywhere except the edges.
   */
  frame?: Scene3DFrame;
  /** Sizing/positioning for the wrapper. ALWAYS set a height here (e.g. `h-[80vh]`). */
  className?: string;
  /** Omit for a decorative hero (`aria-hidden`); provide to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Force the scene's frameloop: `true` = continuous, `false` = on demand. Omit to let the scene decide. */
  ambient?: boolean;
  /** Replaces the code-drawn fallback that sits behind the canvas. */
  poster?: React.ReactNode;
  /** Art direction for the built-in poster. */
  posterVariant?: PosterVariant;
  /** Skip the scroll gate and load three.js immediately. Use only for an above-the-fold hero. */
  eager?: boolean;
  /** How early the scroll gate fires. Default `'200px'`. */
  rootMargin?: string;
  /** Content laid over the scene — headline, CTA, etc. */
  children?: React.ReactNode;
}

/**
 * The `'use client'` + `ssr: false` boundary for every 3D hero. `next/dynamic` with
 * `ssr: false` is illegal inside a Server Component in Next 14, so this file owns it —
 * page files stay Server Components and just render `<Hero3D />`.
 *
 * Three.js is kept off the initial paint: the scene chunk is only requested once an
 * IntersectionObserver says the wrapper is within `rootMargin` of the viewport, and the
 * poster is painted behind the canvas the whole time, so there is never a blank frame.
 * The wrapper reserves its own space (`content-visibility` + `contain-intrinsic-size`)
 * so lazy mounting cannot cause layout shift.
 *
 * @example
 * // app/page.tsx — stays a Server Component
 * import { Hero3D } from '@/components/three/Hero3DLoader';
 *
 * export default function Page() {
 *   return (
 *     <Hero3D scene="ParticleGalaxy" eager className="h-[85vh]" posterVariant="dark">
 *       <div className="flex h-full items-center justify-center">
 *         <h1 className="text-6xl font-semibold text-foreground">Sound, in motion</h1>
 *       </div>
 *     </Hero3D>
 *   );
 * }
 *
 * @example
 * // Mid-page, loads when the user scrolls near it
 * <Hero3D scene="FogFloor" ariaLabel="Endless fog-lit plane" className="h-[60vh]" />
 *
 * @example
 * // Wearing the brand: colours, instance budget and animation rate, all optional.
 * <Hero3D
 *   scene="FitnessRig"
 *   params={{ primary: '#ff4d00', accent: '#111827', density: 'dense', speed: 'energetic' }}
 *   className="h-[80vh]"
 * />
 *
 * @example
 * // Full-bleed and graded: the scene IS the opening, not a band inside it.
 * <Hero3D scene="LuxuryPrism" frame="bleed" eager params={{ primary: '#c8a86b', look: 'cinematic' }}>
 *   <div className="flex h-full items-end p-10">
 *     <h1 className="max-w-2xl text-6xl font-semibold">Forty-one facets</h1>
 *   </div>
 * </Hero3D>
 */
export function Hero3D({
  scene,
  params,
  frame = 'card',
  className,
  ariaLabel,
  ambient,
  poster,
  posterVariant = 'brand',
  eager = false,
  rootMargin = '200px',
  children,
}: Hero3DProps) {
  const wrapperRef = React.useRef<HTMLDivElement | null>(null);
  const [near, setNear] = React.useState(false);
  const [painted, setPainted] = React.useState(false);
  const handlePainted = React.useCallback(() => setPainted(true), []);

  React.useEffect(() => {
    if (near) return;
    if (eager) {
      setNear(true);
      return;
    }

    const element = wrapperRef.current;
    if (!element) return;

    if (typeof IntersectionObserver === 'undefined') {
      setNear(true); // no observer support: just mount it
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin },
    );
    observer.observe(element);

    return () => observer.disconnect();
  }, [eager, near, rootMargin]);

  const Scene = resolveScene(scene);
  const posterNode = poster === undefined ? <Poster variant={posterVariant} /> : poster;

  return (
    <div
      ref={wrapperRef}
      className={cn(
        frame === 'bleed'
          ? 'relative isolate h-screen min-h-[560px] w-full overflow-hidden'
          : 'relative isolate h-[70vh] min-h-[420px] w-full overflow-hidden',
        '[contain-intrinsic-size:1px_600px] [content-visibility:auto]',
        className,
      )}
    >
      {/* The poster is the LCP element and the fallback, so it stays mounted — but a WebGL
          canvas is transparent, so once the scene has painted the poster's gradient shows
          THROUGH the finished render. Fade it out on the scene's first real frame; keep it
          instantly visible again if the context is later lost. */}
      <div
        className={cn(
          'absolute inset-0 transition-opacity duration-700',
          painted ? 'opacity-0' : 'opacity-100',
        )}
      >
        {posterNode}
      </div>
      {near && Scene ? (
        <div className="absolute inset-0 z-[1]">
          {/* Forward the SAME node: without it the scene falls back to `R3FCanvas`'s own
              default <Poster />, which stacks over this one and wins permanently when WebGL
              is unavailable — silently ignoring `poster` / `posterVariant`. */}
          {/* The grade travels by context, not by prop: `params` goes to the SCENE, and it is the
              scene that renders the canvas — so this is the only place it can be published. */}
          <SceneLookProvider value={params?.look}>
            <Scene
              ariaLabel={ariaLabel}
              ambient={ambient}
              poster={posterNode}
              onReady={handlePainted}
              params={params}
            />
          </SceneLookProvider>
        </div>
      ) : null}
      {children == null ? null : <div className="relative z-[2] h-full w-full">{children}</div>}
    </div>
  );
}

export default Hero3D;
