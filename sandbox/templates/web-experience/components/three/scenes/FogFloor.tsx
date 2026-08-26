'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { Float, Grid, MeshDistortMaterial } from '@react-three/drei';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import { clampProgress, progressTo, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { resolveSceneParams, scaleMotion, type SceneParams } from '../scene-params';
import { SceneBackground, createSwatchFactory } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

/** Motion + cost budget. `subtle` is calm and cheap, `high` is showy and heavier. */
type SceneIntensity = 'subtle' | 'medium' | 'high';

interface Budget {
  readonly floatSpeed: number;
  readonly floatAmount: number;
  readonly distort: number;
  readonly distortSpeed: number;
  readonly drift: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { floatSpeed: 0.5, floatAmount: 0.5, distort: 0.16, distortSpeed: 0.6, drift: 0.008 },
  medium: { floatSpeed: 0.85, floatAmount: 0.95, distort: 0.3, distortSpeed: 1.1, drift: 0.02 },
  high: { floatSpeed: 1.35, floatAmount: 1.5, distort: 0.46, distortSpeed: 1.8, drift: 0.04 },
};

/** Rate-like budget fields `params.speed` scales. `distort` is a magnitude, never a rate. */
const MOTION_KEYS = ['floatSpeed', 'distortSpeed', 'drift'] as const;

/**
 * `params.variant` — which solids populate the haze AND how they are arranged, not just their
 * tint. `'plain'` is four hand-authored solids in fixed spots; every other option is a
 * closed-form generator that swaps the shape, the count or the arrangement (often more than
 * one), so each reads as a structurally different composition over the same grid and fog.
 *
 * - `'plain'` (default) — the original four distorted solids (mixed spheres, an icosahedron, a
 *   torus), unchanged.
 * - `'monoliths'` — 2-3 much larger slab/obelisk solids: tall stretched boxes instead of
 *   organic distorted blobs.
 * - `'shards'` — many (14) small angular tetrahedra scattered low over the fog on a golden-angle
 *   spiral, instead of four larger solids.
 * - `'ring'` — solids arranged in a literal circular ring formation around a centre point,
 *   facing tangent to it.
 * - `'avenue'` — solids arranged in two receding rows either side of the camera's flight path,
 *   shrinking with distance, forming a perspective corridor leading away into the fog.
 */
type HazeVariant = 'plain' | 'monoliths' | 'shards' | 'ring' | 'avenue';

const HAZE_VARIANTS: readonly HazeVariant[] = ['plain', 'monoliths', 'shards', 'ring', 'avenue'];

/** Y of the grid plane. Everything else is laid out relative to it. */
const FLOOR_Y = -1.25;

/** Fog band at rest, in world units. The scene opens hazy: the far solids are half-dissolved. */
const FOG_NEAR = 9;
const FOG_FAR = 32;
/** Grid `fadeDistance` at rest — kept in sync with the `<Grid>` prop below. */
const GRID_FADE = 26;

/**
 * The scroll-driven flight, expressed as `[start, end]` bands.
 *
 * Progress 0 is the standalone framing exactly (camera on the default `[0, 1.15, 7.6]` looking
 * at the origin, fog as authored); progress 1 has flown the camera a long way forward and
 * upward over the plane, burned the haze back and pushed the solids ahead so they resolve out
 * of the distance as you arrive. Scrolling back retraces every metre of it.
 */
const SCRUB = {
  /** Camera travel along -Z: over ten world units of ground crossed, the core of the effect. */
  cameraZ: [7.6, -2.6] as const,
  /** …while climbing, so the solids pass below the lens rather than through it. */
  cameraY: [1.15, 2.6] as const,
  /** A slight sideways drift, so the travel is not a dead-straight dolly. */
  cameraX: [0, -0.6] as const,
  /** Look-at point, which runs ahead of the camera and tips it down over the grid. */
  targetZ: [0, -10] as const,
  targetY: [0, 0.5] as const,
  /**
   * The solids run ahead of the camera at roughly half its speed, so they are approached
   * rather than left behind — the plane never empties out.
   */
  fieldZ: [0, -5] as const,
  /**
   * Radians the field is turned by the scroll, on top of its ambient drift. Deliberately
   * small: a big turn swings the solids out of frame just as the camera catches them.
   */
  fieldTurn: 0.35,
  /** Haze thins out, revealing the depth the opening frame hides. */
  fogNear: [FOG_NEAR, 18] as const,
  fogFar: [FOG_FAR, 70] as const,
  /** The grid keeps its hairlines much further out once the haze lifts. */
  gridFade: [GRID_FADE, 62] as const,
};

interface Palette {
  readonly cell: THREE.Color;
  readonly section: THREE.Color;
  readonly fog: THREE.Color;
  readonly solidA: THREE.Color;
  readonly solidB: THREE.Color;
  readonly solidC: THREE.Color;
  readonly emissive: THREE.Color;
}

/**
 * Derive the grid lines, the haze and the solid tints from a single brand colour.
 *
 * `accent` and `variant` come from `SceneParams`: `createSwatchFactory` pulls the hue-SHIFTED
 * swatches toward the accent hue and leaves the on-brand ones alone, and applies the reserved tone
 * variants. With neither supplied it reproduces the hand-rolled `at()` this palette used to
 * declare, bit for bit.
 */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    cell: at(0, hsl.s * 0.55 + 0.05, 0.4),
    section: at(0.04, hsl.s + 0.2, 0.66),
    fog: at(-0.02, hsl.s * 0.4, 0.1),
    solidA: at(0, hsl.s + 0.12, 0.6),
    solidB: at(0.11, hsl.s + 0.18, 0.7),
    solidC: at(-0.1, hsl.s + 0.1, 0.5),
    emissive: at(0.05, hsl.s + 0.25, 0.34),
  };
}

/**
 * Mulberry32 — a tiny deterministic PRNG. `'shards'`, `'ring'` and `'avenue'` are generated
 * rather than hand-authored, so they must look identical on every render and every machine;
 * `Math.random` is never used here.
 */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Solid {
  readonly id: string;
  readonly geometry: THREE.BufferGeometry;
  readonly position: readonly [number, number, number];
  readonly rotation: readonly [number, number, number];
  readonly scale: number;
  readonly color: THREE.Color;
  readonly distorted: boolean;
  /** Only read on non-distorted solids. `crystals` sets it so its facets stay hard-edged. */
  readonly flatShading?: boolean;
  readonly floatSpeed: number;
  readonly floatIntensity: number;
  readonly rotationIntensity: number;
}

/**
 * `'plain'` — today's exact mixed sphere/icosahedron/torus composition: four hand-placed
 * distorted solids. This is the original (and only) haze content before the variant axis
 * existed, unchanged, byte-for-byte.
 */
function buildPlainSolids(palette: Palette): readonly Solid[] {
  return [
    {
      id: 'sphere-lg',
      // Enough segments that the vertex-shader distortion stays smooth instead of faceting.
      geometry: new THREE.SphereGeometry(1, 64, 48),
      position: [-2.75, 0.5, -1.5],
      rotation: [0, 0, 0],
      scale: 1.05,
      color: palette.solidA,
      distorted: true,
      floatSpeed: 0.7,
      floatIntensity: 1,
      rotationIntensity: 0.35,
    },
    {
      id: 'ico',
      geometry: new THREE.IcosahedronGeometry(1, 6),
      position: [2.65, 1.2, -2.3],
      rotation: [0.4, 0.2, 0.1],
      scale: 0.74,
      color: palette.solidB,
      distorted: true,
      floatSpeed: 1.15,
      floatIntensity: 0.8,
      rotationIntensity: 0.5,
    },
    {
      id: 'sphere-sm',
      geometry: new THREE.SphereGeometry(1, 48, 36),
      position: [1.55, -0.4, 1.05],
      rotation: [0, 0, 0],
      scale: 0.44,
      color: palette.solidC,
      distorted: true,
      floatSpeed: 1.5,
      floatIntensity: 1.2,
      rotationIntensity: 0.25,
    },
    {
      id: 'torus',
      geometry: new THREE.TorusGeometry(1, 0.3, 28, 96),
      position: [-1.35, 1.6, -3.5],
      rotation: [1.15, 0.35, -0.4],
      scale: 0.6,
      color: palette.solidB,
      distorted: false,
      floatSpeed: 0.95,
      floatIntensity: 0.7,
      rotationIntensity: 0.6,
    },
  ];
}

/**
 * `'monoliths'` — 2-3 much larger slab/obelisk solids: tall, narrow stretched boxes baked
 * directly into the geometry (not a uniform `scale`), standing in for the usual organic
 * distorted blobs. Fewer, bigger, undistorted and slow — a minimal architectural read instead
 * of a floaty one.
 */
function buildMonolithSolids(palette: Palette): readonly Solid[] {
  return [
    {
      id: 'monolith-a',
      geometry: new THREE.BoxGeometry(0.85, 3.6, 0.85),
      position: [-2.5, 1.3, -2.2],
      rotation: [0, 0.22, 0],
      scale: 1,
      color: palette.solidA,
      distorted: false,
      floatSpeed: 0.55,
      floatIntensity: 0.35,
      rotationIntensity: 0.08,
    },
    {
      id: 'monolith-b',
      geometry: new THREE.BoxGeometry(0.7, 4.4, 0.7),
      position: [2.3, 1.7, -3.0],
      rotation: [0, -0.35, 0],
      scale: 1,
      color: palette.solidB,
      distorted: false,
      flatShading: true,
      floatSpeed: 0.45,
      floatIntensity: 0.3,
      rotationIntensity: 0.06,
    },
    {
      id: 'monolith-c',
      geometry: new THREE.BoxGeometry(0.95, 2.7, 0.95),
      position: [0.2, 0.9, 0.6],
      rotation: [0, 0.6, 0],
      scale: 1,
      color: palette.solidC,
      distorted: false,
      floatSpeed: 0.65,
      floatIntensity: 0.28,
      rotationIntensity: 0.09,
    },
  ];
}

/**
 * `'shards'` — many (14) small angular tetrahedra on a golden-angle spiral, kept low near the
 * fog/floor line. Where `'monoliths'` is fewer-and-bigger, `'shards'` is many-and-tiny: the
 * opposite count extreme from `'plain'`'s four, and each shard is cheap (four vertices) so the
 * total cost stays well under the scene's other variants.
 */
function buildShardSolids(palette: Palette): readonly Solid[] {
  const random = createRandom(0x7f4a7c15);
  const count = 14;
  const goldenAngle = 2.399963;
  const solids: Solid[] = [];

  for (let i = 0; i < count; i += 1) {
    const angle = i * goldenAngle;
    const radius = 0.9 + Math.sqrt(i / count) * 3.6;
    const colorPick = i % 3;

    solids.push({
      id: `shard-${i}`,
      geometry: new THREE.TetrahedronGeometry(1, 0),
      position: [Math.cos(angle) * radius, -0.85 + random() * 0.5, Math.sin(angle) * radius - 1.4],
      rotation: [random() * Math.PI, random() * Math.PI, random() * Math.PI],
      scale: 0.16 + random() * 0.22,
      color: colorPick === 0 ? palette.solidA : colorPick === 1 ? palette.solidB : palette.solidC,
      distorted: false,
      flatShading: true,
      floatSpeed: 0.6 + random() * 1.3,
      floatIntensity: 0.5 + random() * 0.8,
      rotationIntensity: 0.4 + random() * 0.9,
    });
  }

  return solids;
}

/**
 * `'ring'` — six distorted icosahedra arranged on a literal circle around the centre, each
 * yawed to face tangent to the ring. Unlike the old torus-shaped composition this replaced, the
 * RING here is an ARRANGEMENT of ordinary solids, not a donut-shaped geometry.
 */
function buildRingSolids(palette: Palette): readonly Solid[] {
  const random = createRandom(0x4d2d6a1f);
  const count = 6;
  const radius = 2.6;
  const solids: Solid[] = [];

  for (let i = 0; i < count; i += 1) {
    const angle = (i / count) * Math.PI * 2;
    const colorPick = i % 3;

    solids.push({
      id: `ringform-${i}`,
      geometry: new THREE.IcosahedronGeometry(1, 3),
      position: [Math.cos(angle) * radius, 0.3 + Math.sin(angle * 2) * 0.35, Math.sin(angle) * radius - 1.4],
      rotation: [0, -angle, 0],
      scale: 0.5 + (i % 2) * 0.14,
      color: colorPick === 0 ? palette.solidA : colorPick === 1 ? palette.solidB : palette.solidC,
      distorted: true,
      floatSpeed: 0.7 + random() * 0.6,
      floatIntensity: 0.6 + random() * 0.5,
      rotationIntensity: 0.2 + random() * 0.3,
    });
  }

  return solids;
}

/**
 * `'avenue'` — eight low-poly cones in two rows of four, flanking X = ±2.3 and marching back in
 * Z toward the fog, shrinking with distance. The scroll already flies the camera forward along
 * -Z (see `SCRUB.cameraZ`), so this arrangement reads as a perspective corridor the camera
 * travels down rather than a static prop field.
 */
function buildAvenueSolids(palette: Palette): readonly Solid[] {
  const random = createRandom(0x2545f491);
  const perSide = 4;
  const spacingZ = 2.6;
  const sideX = 2.3;
  const solids: Solid[] = [];

  for (let i = 0; i < perSide; i += 1) {
    const z = 2.5 - i * spacingZ;
    const t = i / Math.max(perSide - 1, 1);
    // Shrinking with distance reinforces the perspective read on top of the recession itself.
    const scale = 0.85 - t * 0.35;
    const colorPick = i % 2;

    for (const side of [-1, 1] as const) {
      solids.push({
        id: `avenue-${side < 0 ? 'l' : 'r'}-${i}`,
        geometry: new THREE.ConeGeometry(0.55, 1.9, 5),
        position: [side * sideX, 0.1, z],
        rotation: [0, side * 0.35, 0],
        scale,
        color: colorPick === 0 ? palette.solidA : palette.solidB,
        distorted: false,
        flatShading: true,
        floatSpeed: 0.5 + random() * 0.4,
        floatIntensity: 0.3 + random() * 0.3,
        rotationIntensity: 0.08 + random() * 0.12,
      });
    }
  }

  return solids;
}

/** Dispatch to the variant-specific solids. See {@link HazeVariant} for what each does. */
function buildSolids(variant: HazeVariant, palette: Palette): readonly Solid[] {
  switch (variant) {
    case 'monoliths':
      return buildMonolithSolids(palette);
    case 'shards':
      return buildShardSolids(palette);
    case 'ring':
      return buildRingSolids(palette);
    case 'avenue':
      return buildAvenueSolids(palette);
    case 'plain':
    default:
      return buildPlainSolids(palette);
  }
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The canvas runs on a demand frameloop and the grid resolves its camera-relative uniforms in
 * a frame callback. Under reduced motion nothing else invalidates, so without this the scene
 * could settle on an unfinished frame.
 */
function useWarmFrames(frames: number): void {
  const invalidate = useThree((state) => state.invalidate);

  React.useEffect(() => {
    let remaining = frames;
    let handle = 0;

    const tick = (): void => {
      invalidate();
      remaining -= 1;
      if (remaining > 0) handle = requestAnimationFrame(tick);
    };

    if (remaining > 0) handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [frames, invalidate]);
}

interface ContentsProps {
  budget: Budget;
  palette: Palette;
  variant: HazeVariant;
  reduced: boolean;
  /** Scroll progress from a surrounding `<Scene3DStory>`, or `null` when standing alone. */
  progress: MotionValue<number> | null;
}

function FogFloorContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const fieldRef = React.useRef<THREE.Group>(null);
  const fogRef = React.useRef<THREE.Fog>(null);
  const gridRef = React.useRef<THREE.Mesh>(null);
  /** Ambient drift, accumulated apart from the scroll so the scroll term can be absolute. */
  const driftRef = React.useRef(0);

  const readProgress = useProgressReader(progress);
  const scrubbed = progress != null;
  // This scene runs on demand: without this it would paint once and never answer the scroll.
  useInvalidateOnProgress(progress);

  const solids = React.useMemo<readonly Solid[]>(() => buildSolids(variant, palette), [variant, palette]);

  React.useEffect(
    () => () => {
      solids.forEach((solid) => solid.geometry.dispose());
    },
    [solids],
  );

  useWarmFrames(6);

  useFrame((state, delta) => {
    if (reduced) return;
    driftRef.current += Math.min(delta, 0.05) * budget.drift;
    const p = clampProgress(readProgress());

    const field = fieldRef.current;
    // Ambient drift accumulates forward; the scroll adds an ABSOLUTE turn, so scrolling back
    // genuinely rewinds the composition instead of merely freezing it.
    if (field) field.rotation.y = driftRef.current + p * SCRUB.fieldTurn;

    if (!scrubbed) return;

    // Fly forward over the plane, climbing as we go, aiming at a point that runs further ahead
    // — the look-at never crosses the camera, so the view can't flip. At p = 0 this resolves to
    // the default camera placement looking at the origin.
    state.camera.position.set(
      progressTo(p, SCRUB.cameraX[0], SCRUB.cameraX[1]),
      progressTo(p, SCRUB.cameraY[0], SCRUB.cameraY[1]),
      progressTo(p, SCRUB.cameraZ[0], SCRUB.cameraZ[1]),
    );
    state.camera.lookAt(
      0,
      progressTo(p, SCRUB.targetY[0], SCRUB.targetY[1]),
      progressTo(p, SCRUB.targetZ[0], SCRUB.targetZ[1]),
    );

    // The solids keep their distance for most of the run, so there is always something to
    // travel toward rather than a plane that empties out behind us.
    if (field) field.position.z = progressTo(p, SCRUB.fieldZ[0], SCRUB.fieldZ[1]);

    const fog = fogRef.current;
    if (fog) {
      fog.near = progressTo(p, SCRUB.fogNear[0], SCRUB.fogNear[1]);
      fog.far = progressTo(p, SCRUB.fogFar[0], SCRUB.fogFar[1]);
    }

    // drei's <Grid> fades its hairlines in its own shader. Pushing that distance out as the
    // haze lifts is what turns "less fog" into visible depth. Written defensively: an
    // unexpected material simply leaves the grid as authored.
    const grid = gridRef.current;
    if (grid) {
      const material = grid.material as THREE.ShaderMaterial;
      const fade = material.uniforms?.fadeDistance;
      if (fade) fade.value = progressTo(p, SCRUB.gridFade[0], SCRUB.gridFade[1]);
    }
  });

  return (
    <>
      {/* Haze only reaches the far solids, so the near ones stay crisp. */}
      <fog ref={fogRef} attach="fog" args={[palette.fog, FOG_NEAR, FOG_FAR]} />

      <ambientLight intensity={0.7} />
      <hemisphereLight intensity={0.55} color={palette.solidB} groundColor={palette.fog} />
      <directionalLight position={[4, 7, 5]} intensity={1.35} />
      <directionalLight position={[-5, 2, -3]} intensity={0.45} color={palette.section} />

      <Grid
        ref={gridRef}
        position={[0, FLOOR_Y, 0]}
        args={[12, 12]}
        infiniteGrid
        cellSize={0.7}
        cellThickness={0.6}
        cellColor={palette.cell}
        sectionSize={3.5}
        sectionThickness={1.15}
        sectionColor={palette.section}
        fadeDistance={GRID_FADE}
        fadeStrength={1.4}
        fadeFrom={1}
        side={THREE.DoubleSide}
      />

      <group ref={fieldRef}>
        {solids.map((solid) => (
          <Float
            key={solid.id}
            enabled={!reduced}
            autoInvalidate
            speed={solid.floatSpeed * budget.floatSpeed}
            rotationIntensity={solid.rotationIntensity * budget.floatAmount}
            floatIntensity={solid.floatIntensity * budget.floatAmount}
            floatingRange={[-0.16, 0.16]}
          >
            <mesh
              geometry={solid.geometry}
              position={[solid.position[0], solid.position[1], solid.position[2]]}
              rotation={[solid.rotation[0], solid.rotation[1], solid.rotation[2]]}
              scale={solid.scale}
            >
              {solid.distorted ? (
                <MeshDistortMaterial
                  color={solid.color}
                  distort={budget.distort}
                  speed={reduced ? 0 : budget.distortSpeed}
                  roughness={0.28}
                  metalness={0.12}
                  emissive={palette.emissive}
                  emissiveIntensity={0.32}
                />
              ) : (
                <meshStandardMaterial
                  color={solid.color}
                  roughness={0.24}
                  metalness={0.35}
                  emissive={palette.emissive}
                  emissiveIntensity={0.28}
                  flatShading={solid.flatShading}
                />
              )}
            </mesh>
          </Float>
        ))}
      </group>
    </>
  );
}

export interface FogFloorProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** How much the solids drift and wobble. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the grid lines, the haze and every solid. */
  color?: string;
  /** Force the frameloop. Omit: the scene stays on demand and drives its own frames while floating. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /** Fires once the scene has actually painted, so the caller can retire the poster behind it. */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` drives the grid lines, the haze and every solid,
   * `accent` re-hues the shifted solid swatches, `density` moves the float/distort ladder,
   * `speed` scales the float, distort and drift rates, `background` sets the canvas clear
   * colour, and `variant` picks which solids populate the haze and how they are arranged —
   * `'plain'` (default) | `'monoliths'` | `'shards'` | `'ring'` | `'avenue'` — see
   * {@link HazeVariant}. All optional — omit `params` and the scene renders exactly the frame
   * it always has.
   */
  params?: SceneParams;
}

/**
 * The classic SaaS hero, done properly: an infinite hairline grid dissolving into haze, with a
 * few soft distorted solids drifting above it. Four meshes, one grid shader and no
 * postprocessing make this the lightest 3D scene in the library after `ShaderGradient` — it
 * sits happily behind dense product copy and still gives the page real depth.
 *
 * The grid fades with distance in its own shader, so it blends into whatever sits behind the
 * canvas rather than ending on a hard edge. Reduced motion parks the solids, un-warped and
 * fully lit.
 *
 * Inside `<Scene3DStory>` the scroll flies you across the plane: the camera travels forward
 * and climbs, the haze burns back from near-opaque to clear, the grid holds its hairlines out
 * to the horizon and the solids resolve out of the distance ahead. Scroll back and you retrace
 * it. Standing alone it keeps the same slow drift it has today.
 *
 * @example
 * // Scroll-scrubbed: a journey across the plane, one chapter per beat.
 * <Scene3DStory
 *   scene="FogFloor"
 *   title="The road to production"
 *   steps={[
 *     { title: 'Prototype', description: 'One machine, one afternoon.' },
 *     { title: 'Pilot', description: 'Ten customers, real data.' },
 *     { title: 'Scale', description: 'Every region, every day.' },
 *   ]}
 * />
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[70vh]">
 *   <FogFloor />
 * </section>
 *
 * @example
 * // Barely-there version for a page that is mostly text.
 * <FogFloor color="#14b8a6" intensity="subtle" ariaLabel="Softly lit endless plane" />
 *
 * @example
 * // Two receding rows of obelisks instead of four floating blobs — a corridor into the haze.
 * <FogFloor color="#14b8a6" params={{ variant: 'avenue' }} />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="FogFloor" className="h-[60vh]" />
 */
export function FogFloor({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = false,
  poster,
  onReady,
  params,
}: FogFloorProps) {
  const reduced = usePrefersReducedMotion();
  // An explicit `color` / `intensity` prop beats `params`, and `params` beats the scene's own
  // default — so a page that art-directs this scene by hand is never overruled by a site-wide
  // brand object. With no params at all these resolve to the historical values exactly.
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#6366f1' });
  // `scaleMotion` returns the ORIGINAL budget object when speed is 1, so the unparameterised
  // scene keeps the identity its contents used to receive and rebuilds nothing.
  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  // `variant` doubles as the reserved tone name (consumed above, by buildPalette) OR one of this
  // scene's own haze compositions — never both at once. Unrecognised or absent (including the
  // tone names themselves) resolves to 'plain', the original four solids, unchanged.
  const resolved = React.useMemo(() => pickVariant(variant, HAZE_VARIANTS), [variant]);
  // Read OUTSIDE the canvas: R3F mounts its own reconciler, and React context does not cross
  // that boundary — the value has to be handed to the scene graph as a plain prop.
  const progress = useSceneProgress();

  return (
    <R3FCanvas
      className={className}
      ariaLabel={ariaLabel}
      ambient={ambient}
      poster={poster}
      onReady={onReady}
      camera={{ position: [0, 1.15, 7.6], fov: 42 }}
    >
      <SceneBackground color={background} />
      <FogFloorContents
        budget={budget}
        palette={palette}
        variant={resolved}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default FogFloor;
