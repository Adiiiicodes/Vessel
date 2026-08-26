'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { Edges, Environment, Lightformer, MeshReflectorMaterial } from '@react-three/drei';
import { Bloom, EffectComposer, Vignette } from '@react-three/postprocessing';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { clampProgress, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import {
  resolveSceneParams,
  scaleMotion,
  type SceneIntensity,
  type SceneParams,
} from '../scene-params';
import { SceneBackground, createSwatchFactory } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

/**
 * Motion + cost budget. `subtle` is a single quiet stone, `high` is a full jewellery-counter
 * spread. Unlike `RefractionGems`, none of these numbers drive per-stone spin — this rig turns
 * as ONE body.
 */
interface Budget {
  /** Satellite stones ringed around the centre. `'facet'` ignores this — it shows one stone only. */
  readonly satellites: number;
  /** Additive light shafts raking through the arrangement. */
  readonly shafts: number;
  /** Ambient yaw of the whole rig, radians per second. */
  readonly turn: number;
  /** Ambient orbital rate of the sweeping lightformer, radians per second. */
  readonly sweep: number;
  /** Plinth mirror resolution — the most expensive knob in this scene. */
  readonly reflector: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { satellites: 3, shafts: 2, turn: 0.035, sweep: 0.06, reflector: 192, bloom: 0.26 },
  medium: { satellites: 5, shafts: 3, turn: 0.05, sweep: 0.085, reflector: 320, bloom: 0.4 },
  high: { satellites: 8, shafts: 3, turn: 0.068, sweep: 0.11, reflector: 480, bloom: 0.56 },
};

/** Rate-like budget fields `speed` scales. Never `satellites`/`shafts` — that is `density`'s job. */
const MOTION_KEYS = ['turn', 'sweep'] as const;

/** Which arrangement takes the plinth. `params.variant` selects it. */
type PrismVariant = 'obelisk' | 'cluster' | 'facet';

const PRISM_VARIANTS: readonly PrismVariant[] = ['obelisk', 'cluster', 'facet'];

/** Top surface of the plinth. Everything is measured off it. */
const FLOOR_Y = -1.05;
/** Height of the solid riser under the mirrored cap. */
const PLINTH_HEIGHT = 0.5;
/** Radius of the plinth cap and riser. */
const PLINTH_RADIUS = 2.1;
/** Resting height of the crystal arrangement's own origin, a hover above the mirrored cap. */
const STONE_Y = FLOOR_Y + 0.66;

/** The scrub, as absolute endpoints — progress 0 must reproduce the standalone framing exactly. */
const ORBIT = {
  azimuth: [0.42, -0.95] as const,
  radius: [6.4, 3.6] as const,
  height: [1.55, 0.75] as const,
  targetY: [STONE_Y + 0.15, STONE_Y - 0.05] as const,
};

/** How far satellites push out along their own ring at full scroll, as a fraction of their radius. */
const SEPARATE_RADIAL = 0.85;
/** How far satellites rise at full scroll, in world units. */
const SEPARATE_RISE = 0.95;
/** Extra sweep rotation layered on top of the ambient patrol as the scroll runs. */
const SCRUB_SWEEP_SPIN = Math.PI * 2.4;

/** Iridescence at rest / at full scroll. The material recipe's headline "iridescence" is the climaxed value. */
const BASE_IRIDESCENCE = 0.32;
const SCRUB_IRIDESCENCE_GAIN = 0.5;
/** Clearcoat at rest / at full scroll — the material recipe's "clearcoat: 1" is the climaxed value. */
const BASE_CLEARCOAT = 0.58;
const SCRUB_CLEARCOAT_GAIN = 0.42;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both ends of the scrub so nothing snaps at the top or bottom. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the arrangement is set identically on every render and machine. */
function makeRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** Writes the orbit pose for `value` into the two scratch vectors. Allocates nothing. */
function sampleOrbit(value: number, position: THREE.Vector3, target: THREE.Vector3): void {
  const t = smoothstep01(clamp01(value));
  const azimuth = lerp(ORBIT.azimuth[0], ORBIT.azimuth[1], t);
  const radius = lerp(ORBIT.radius[0], ORBIT.radius[1], t);
  position.set(
    Math.sin(azimuth) * radius,
    lerp(ORBIT.height[0], ORBIT.height[1], t),
    Math.cos(azimuth) * radius,
  );
  target.set(0, lerp(ORBIT.targetY[0], ORBIT.targetY[1], t), 0);
}

/** Resolved once at module scope so the canvas preset and progress 0 are the same shot. */
const START_POSITION = new THREE.Vector3();
const START_TARGET = new THREE.Vector3();
sampleOrbit(0, START_POSITION, START_TARGET);

interface Palette {
  /** The crystal body itself — kept close to white/brand-neutral, high metalness, so the
   *  Lightformers do the talking rather than a tinted diffuse colour. Sits at hue-shift 0, so
   *  `accent` never moves it. */
  readonly crystal: THREE.Color;
  /** The emissive edge line traced on the centre stone. */
  readonly wire: THREE.Color;
  /** The one hard key light. */
  readonly key: THREE.Color;
  /** The sweeping strip lightformer. */
  readonly sweep: THREE.Color;
  /** A fixed accent lightformer, opposite the sweep. */
  readonly rimGlow: THREE.Color;
  /** The additive light shafts. */
  readonly beam: THREE.Color;
  /** The riser — polished stone or gunmetal beneath the mirrored cap. */
  readonly plinth: THREE.Color;
  readonly plate: THREE.Color;
}

/** Derive the whole counter-shot rig from one brand colour (plus an optional accent and tone). */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    crystal: at(0, hsl.s * 0.14, 0.87),
    wire: at(0.05, Math.min(1, hsl.s + 0.35), 0.62),
    key: at(-0.02, hsl.s * 0.12 + 0.03, 0.94),
    sweep: at(0.09, Math.min(1, hsl.s + 0.4), 0.68),
    rimGlow: at(-0.11, Math.min(1, hsl.s + 0.28), 0.58),
    beam: at(0.03, hsl.s * 0.45 + 0.2, 0.78),
    plinth: at(-0.07, hsl.s * 0.22, 0.09),
    plate: at(-0.05, hsl.s * 0.2, 0.05),
  };
}

// ── Arrangement ──────────────────────────────────────────────────────────────────────────────

/** One satellite's seeded ring placement plus the non-uniform scale that makes it a distinct cut. */
interface Satellite {
  readonly angle: number;
  readonly radius: number;
  readonly y: number;
  readonly scale: THREE.Vector3;
  readonly seed: number;
}

interface Arrangement {
  /** `null` for `'cluster'`, which has no dedicated centre stone. */
  readonly center: { readonly scale: THREE.Vector3 } | null;
  readonly satellites: readonly Satellite[];
  /** `'facet'` uses the higher-detail geometry so its one huge stone still reads as cut up close. */
  readonly detailed: boolean;
}

/**
 * Lay the arrangement out once, deterministically. `'obelisk'` (default) is a tall centre stone
 * flanked by smaller satellites on a seeded ring; `'cluster'` drops the centre for an even ring
 * of roughly equal stones; `'facet'` is one enormous centre stone with no satellites at all — an
 * extreme close product shot.
 */
function createArrangement(variant: PrismVariant, budget: Budget): Arrangement {
  const rng = makeRng(0x2c9e7b41 ^ (variant === 'cluster' ? 0x1 : variant === 'facet' ? 0x2 : 0x0));

  if (variant === 'facet') {
    return {
      center: {
        scale: new THREE.Vector3(1.55 + rng() * 0.12, 2.05 + rng() * 0.15, 1.55 + rng() * 0.12),
      },
      satellites: [],
      detailed: true,
    };
  }

  const hasCenter = variant === 'obelisk';
  const count = hasCenter ? budget.satellites : budget.satellites + 1;
  const satellites: Satellite[] = [];

  for (let i = 0; i < count; i += 1) {
    const angle = (i / count) * Math.PI * 2 + rng() * 0.35;
    const radius = 1.0 + rng() * 0.55;
    const y = STONE_Y + (rng() - 0.35) * 0.3;

    // `'cluster'` keeps the stones close in size — "an even ring of equal stones" — while
    // `'obelisk'`'s satellites vary more, since they are deliberately the supporting cast.
    const base = hasCenter ? 0.3 + rng() * 0.22 : 0.4 + rng() * 0.08;
    const jitter = hasCenter ? 0.3 : 0.08;
    const scale = new THREE.Vector3(
      base * (0.85 + rng() * jitter),
      base * (0.95 + rng() * (jitter + 0.15)),
      base * (0.85 + rng() * jitter),
    );

    satellites.push({ angle, radius, y, scale, seed: rng() });
  }

  return {
    center: hasCenter
      ? { scale: new THREE.Vector3(0.52 + rng() * 0.06, 1.3 + rng() * 0.12, 0.52 + rng() * 0.06) }
      : null,
    satellites,
    detailed: false,
  };
}

/** One additive light shaft's static seeded placement. */
interface Shaft {
  readonly position: THREE.Vector3;
  readonly rotation: THREE.Euler;
  readonly length: number;
  readonly radius: number;
}

/** Raking shafts through the arrangement, seeded so they read the same on every render. */
function createShafts(count: number): readonly Shaft[] {
  const rng = makeRng(0x7fae21c3);
  const shafts: Shaft[] = [];

  for (let i = 0; i < count; i += 1) {
    const angle = (i / count) * Math.PI * 2 + rng() * 0.6;
    const tilt = 0.16 + rng() * 0.14;
    const distance = 0.4 + rng() * 0.4;

    shafts.push({
      position: new THREE.Vector3(Math.cos(angle) * distance, STONE_Y + 1.5 + rng() * 0.3, Math.sin(angle) * distance),
      rotation: new THREE.Euler(Math.PI + tilt * Math.cos(angle), 0, tilt * Math.sin(angle)),
      length: 2.5 + rng() * 0.7,
      radius: 0.14 + rng() * 0.08,
    });
  }

  return shafts;
}

/** The crystal body: a faceted icosahedron, flat-shaded per-instance via non-uniform scale. */
function createCrystalGeometry(detail: 0 | 1): THREE.BufferGeometry {
  const geometry = new THREE.IcosahedronGeometry(1, detail);
  geometry.computeVertexNormals();
  return geometry;
}

/** The mirrored cap: a flat disc, reflecting the arrangement straight back down through itself. */
function createCapGeometry(radius: number): THREE.BufferGeometry {
  return new THREE.CircleGeometry(radius, 56);
}

/** The solid riser beneath the cap — what turns a mirror plane into an actual pedestal object. */
function createRiserGeometry(radius: number, height: number): THREE.BufferGeometry {
  return new THREE.CylinderGeometry(radius * 0.94, radius * 1.04, height, 56);
}

/** A hollow, open-ended cone — the honest shape for a light shaft, no cap discs to catch light. */
function createShaftGeometry(): THREE.BufferGeometry {
  return new THREE.ConeGeometry(0.5, 1, 16, 1, true);
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The environment probe and the mirrored plinth each need a real frame before they are correct,
 * and under reduced motion nothing else ever invalidates.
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
  variant: PrismVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function LuxuryPrismContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const rigRef = React.useRef<THREE.Group>(null);
  const sweepRef = React.useRef<THREE.Group>(null);
  const satelliteRef = React.useRef<THREE.InstancedMesh>(null);
  const clock = React.useRef(1.8);

  const camera = useThree((state) => state.camera);
  // Keyed on the one field `createArrangement` actually reads, NOT on `budget`: `scaleMotion`
  // mints a new budget object whenever `speed` is not `'normal'`, and re-laying the stones out
  // (which re-sizes the instanced mesh and re-picks the crystal geometry) because the ambient
  // turn got slower is pure waste.
  const arrangement = React.useMemo(
    () => createArrangement(variant, budget),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [variant, budget.satellites],
  );
  const shafts = React.useMemo(() => createShafts(budget.shafts), [budget.shafts]);

  const crystalGeometry = React.useMemo(
    () => createCrystalGeometry(arrangement.detailed ? 1 : 0),
    [arrangement.detailed],
  );
  const capGeometry = React.useMemo(() => createCapGeometry(PLINTH_RADIUS), []);
  const riserGeometry = React.useMemo(() => createRiserGeometry(PLINTH_RADIUS, PLINTH_HEIGHT), []);
  const shaftGeometry = React.useMemo(() => createShaftGeometry(), []);

  /**
   * One physical material for every crystal — centre and satellites alike. Kept close to white
   * (see `palette.crystal`) and high metalness so the specular the Lightformers throw is the
   * whole show; iridescence and clearcoat are mutated per-frame below, never the base colour.
   */
  const crystalMaterial = React.useMemo(
    () =>
      new THREE.MeshPhysicalMaterial({
        color: palette.crystal,
        flatShading: true,
        metalness: 1,
        roughness: 0.1,
        clearcoat: BASE_CLEARCOAT,
        clearcoatRoughness: 0.06,
        iridescence: BASE_IRIDESCENCE,
        iridescenceIOR: 1.3,
        iridescenceThicknessRange: [120, 420],
        envMapIntensity: 2.4,
      }),
    [palette],
  );
  const riserMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.plinth,
        roughness: 0.32,
        metalness: 0.55,
        envMapIntensity: 1,
      }),
    [palette],
  );
  const beamMaterial = React.useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: palette.beam,
        transparent: true,
        opacity: 0.14,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      }),
    [palette],
  );

  React.useEffect(
    () => () => {
      [crystalGeometry, capGeometry, riserGeometry, shaftGeometry].forEach((item) => item.dispose());
      [crystalMaterial, riserMaterial, beamMaterial].forEach((item) => item.dispose());
    },
    [crystalGeometry, capGeometry, riserGeometry, shaftGeometry, crystalMaterial, riserMaterial, beamMaterial],
  );

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      position: new THREE.Vector3(),
      cameraPosition: new THREE.Vector3(),
      cameraTarget: new THREE.Vector3(),
    }),
    [],
  );

  /**
   * Place every satellite. `spread` is the scrub (0..1, driven directly from progress with no
   * accumulation, so scrolling back retraces exactly): at 0 each satellite sits exactly on its
   * seeded ring — the standalone hero's resting arrangement — and as it rises the ring widens
   * and each stone lifts clear of the centre, each on its own seeded rate.
   */
  const arrange = React.useCallback(
    (spread: number) => {
      const mesh = satelliteRef.current;
      if (!mesh) return;

      const radial = 1 + SEPARATE_RADIAL * spread;

      for (let index = 0; index < arrangement.satellites.length; index += 1) {
        const satellite = arrangement.satellites[index];
        if (!satellite) continue;
        const rise = spread * SEPARATE_RISE * (0.55 + 0.45 * satellite.seed);

        scratch.position.set(
          Math.cos(satellite.angle) * satellite.radius * radial,
          satellite.y + rise,
          Math.sin(satellite.angle) * satellite.radius * radial,
        );
        scratch.matrix.compose(scratch.position, scratch.quaternion, satellite.scale);
        mesh.setMatrixAt(index, scratch.matrix);
      }

      mesh.instanceMatrix.needsUpdate = true;
    },
    [arrangement, scratch],
  );

  // Arrange before the first paint, so there is never a frame of stacked unit icosahedra. The
  // satellite mesh is absent on `'facet'`, so its setup is guarded and the rest of the pose —
  // which reduced motion freezes on — still runs.
  React.useLayoutEffect(() => {
    const mesh = satelliteRef.current;
    if (mesh) {
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      arrange(0);
    }

    const rig = rigRef.current;
    if (rig) rig.rotation.y = 0;
    const sweep = sweepRef.current;
    if (sweep) sweep.rotation.y = 0;
    crystalMaterial.iridescence = BASE_IRIDESCENCE;
    crystalMaterial.clearcoat = BASE_CLEARCOAT;
  }, [arrange, crystalMaterial]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(10);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the rig would never
  // answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effect already set: the seeded resting
    // arrangement, fully lit and completely still, sweep and rig parked at their start pose.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const time = clock.current;
    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    arrange(eased);

    // Restraint is the luxury: the rig itself only ever carries the slow ambient turn — the
    // scroll's job is the separation, the sweep and the material climb, not a second spin.
    const rig = rigRef.current;
    if (rig) rig.rotation.y = time * budget.turn;

    // The sweep patrols slowly at rest and accelerates through an extra turn as the scroll runs.
    const sweep = sweepRef.current;
    if (sweep) sweep.rotation.y = time * budget.sweep + eased * SCRUB_SWEEP_SPIN;

    // The glints intensify as the piece is "revealed" — mutated directly, never via setState.
    crystalMaterial.iridescence = Math.min(1, BASE_IRIDESCENCE + eased * SCRUB_IRIDESCENCE_GAIN);
    crystalMaterial.clearcoat = Math.min(1, BASE_CLEARCOAT + eased * SCRUB_CLEARCOAT_GAIN);

    // Standalone: the slow turn and sweep above are the whole performance, camera untouched.
    if (!progress) return;

    sampleOrbit(clampProgress(readProgress()), scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      <group ref={rigRef}>
        {arrangement.center ? (
          <mesh geometry={crystalGeometry} material={crystalMaterial} position={[0, STONE_Y, 0]} scale={arrangement.center.scale}>
            {/* The cut lines — a thin emissive wireframe is what tells the eye this is a
                deliberately faceted stone and not a rough polyhedron. */}
            <Edges color={palette.wire} lineWidth={1.1} threshold={12} />
          </mesh>
        ) : null}

        {/* Every satellite, whatever the variant, from one instanced faceted icosahedron —
            non-uniform per-instance scale is what makes each read as a distinct cut. Mounted only
            when there ARE satellites: `'facet'` has none, and a count-1 mesh `arrange()` never
            writes is a permanent zero-matrix draw call (three.js zero-fills the instance buffer,
            it does not identity-fill it) with `frustumCulled` off, so it can never be skipped. */}
        {arrangement.satellites.length > 0 ? (
          <instancedMesh
            ref={satelliteRef}
            args={[undefined, undefined, arrangement.satellites.length]}
            geometry={crystalGeometry}
            material={crystalMaterial}
            frustumCulled={false}
          />
        ) : null}

        {/* Additive light shafts raking down through the arrangement. */}
        {shafts.map((shaft, index) => (
          <mesh
            key={index}
            geometry={shaftGeometry}
            material={beamMaterial}
            position={shaft.position}
            rotation={shaft.rotation}
            scale={[shaft.radius, shaft.length, shaft.radius]}
            raycast={() => null}
          />
        ))}
      </group>

      {/* The one hard key — a jewellery-counter spotlight. Everything else is Lightformer
          reflection, which is what keeps the read honestly "specular", not "lit". */}
      <directionalLight position={[2.4, 4.6, 3.2]} intensity={2.6} color={palette.key} />

      <mesh geometry={riserGeometry} material={riserMaterial} position={[0, FLOOR_Y - PLINTH_HEIGHT / 2, 0]} />
      <mesh geometry={capGeometry} position={[0, FLOOR_Y + 0.006, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <MeshReflectorMaterial
          mirror={0.85}
          resolution={budget.reflector}
          blur={[220, 70]}
          mixBlur={0.9}
          mixStrength={22}
          mixContrast={1.15}
          depthScale={0.9}
          minDepthThreshold={0.25}
          maxDepthThreshold={1.3}
          roughness={0.18}
          metalness={0.85}
          color={palette.plate}
        />
      </mesh>

      {/* Studio softboxes — no HDRI, no network. Only these plus the key light touch the
          crystal; tuning them, not the material colour, is what "tunes" the scene. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={3.2} color="#ffffff" scale={[6, 3, 1]} position={[0, 5.5, 3]} />
        <Lightformer form="rect" intensity={1.6} color={palette.rimGlow} scale={[2.5, 6, 1]} position={[-5, 1, -2]} />
        {/* The sweep: a rotating group so its child orbits the rig without any per-frame
            re-positioning maths — only `sweepRef.current.rotation.y` is ever touched. */}
        <group ref={sweepRef}>
          <Lightformer form="rect" intensity={4.4} color={palette.sweep} scale={[1.3, 3.4, 1]} position={[3.4, 1.1, 0]} />
        </group>
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.62}
          luminanceSmoothing={0.32}
          radius={0.55}
          mipmapBlur
        />
        <Vignette eskil={false} offset={0.22} darkness={0.6} />
      </EffectComposer>
    </>
  );
}

export interface LuxuryPrismProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Satellite/shaft count and the plinth's mirror resolution. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the Lightformer tints, the wireframe and the plinth — never the crystal's own base colour. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the rig always carries its slow ambient turn. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the lightformers, wireframe and plinth, `accent`
   * re-hues the sweep and rim glow, `density` sets the satellite/shaft count, `speed` sets the
   * turn and sweep rate, and `variant` picks the arrangement: `'obelisk'` (default, one tall
   * centre stone flanked by satellites), `'cluster'` (no centre — an even ring of equal stones)
   * or `'facet'` (one enormous single stone filling the frame, an extreme close product shot).
   */
  params?: SceneParams;
}

/**
 * **Cut crystal, still and lit like a jewellery counter.** A tall faceted centre stone —
 * `IcosahedronGeometry` flat-shaded and stretched into a distinct cut — flanked by smaller
 * satellite stones on a seeded ring, standing on a mirrored plinth that doubles the whole piece
 * downward. Unlike `RefractionGems`, nothing here is transparent or individually tumbling: the
 * crystals are opaque `MeshPhysicalMaterial` with high metalness, low roughness, clearcoat and
 * iridescence, lit ONLY by procedural `Lightformer` reflections plus one hard key light — the
 * specular travelling across the facets is the entire performance. Additive light shafts rake
 * down through the arrangement, and the centre stone carries a thin emissive wireframe tracing
 * its cut lines.
 *
 * Entirely procedural: icosahedra, a lathed-free faceted geometry via flat shading, a disc and a
 * cylinder for the plinth, hollow cones for the shafts, softboxes built from emissive planes. No
 * model, no texture, no HDRI, no network.
 *
 * The ambient loop turns the whole rig as ONE body — restraint is the luxury here — while one
 * Lightformer sweeps slowly around it, so the glints travel across the facets without any stone
 * spinning on its own.
 *
 * Reduced motion holds the seeded resting arrangement, fully lit and completely still.
 *
 * **Inside `<Scene3DStory>` the scroll is the reveal.** Progress pushes the satellites out along
 * their own ring and lifts them clear of the centre stone, the light sweep accelerates through
 * an extra turn, the iridescence and clearcoat climb toward their fullest reading, and the
 * camera arcs down low and in close. Scroll back and the piece recombines exactly where it
 * started. The ambient turn and sweep keep running underneath the whole time.
 *
 * Use it for luxury goods, jewellery, watches, perfume, high-end spirits and premium beauty.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <LuxuryPrism />
 * </section>
 *
 * @example
 * // Brand-tinted, denser spread, announced to screen readers.
 * <LuxuryPrism
 *   params={{ primary: '#c8a86b', accent: '#f0f4ff', density: 'dense', speed: 'calm', variant: 'cluster' }}
 *   ariaLabel="An even ring of cut crystal stones on a mirrored plinth"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="LuxuryPrism" params={{ primary: '#c8a86b', variant: 'facet' }} className="h-[75vh]" />
 */
export function LuxuryPrism({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: LuxuryPrismProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#c8a86b' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(
    () => buildPalette(brand, accent, variant),
    [brand, accent, variant],
  );
  const prism = pickVariant(variant, PRISM_VARIANTS);

  // Read OUTSIDE the canvas — context does not cross the R3F reconciler — then hand the
  // MotionValue down as a plain prop.
  const progress = useSceneProgress();

  return (
    <R3FCanvas
      className={className}
      ariaLabel={ariaLabel}
      ambient={ambient}
      poster={poster}
      onReady={onReady}
      camera={{
        position: [START_POSITION.x, START_POSITION.y, START_POSITION.z],
        fov: 36,
        near: 0.1,
        far: 60,
      }}
    >
      <SceneBackground color={background} />
      <LuxuryPrismContents
        budget={budget}
        palette={palette}
        variant={prism}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default LuxuryPrism;
