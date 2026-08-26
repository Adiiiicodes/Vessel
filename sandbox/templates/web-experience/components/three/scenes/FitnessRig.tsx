'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { ContactShadows, Environment, Grid, Lightformer } from '@react-three/drei';
import { Bloom, EffectComposer } from '@react-three/postprocessing';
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

/** Motion + cost budget. `subtle` is a quiet studio, `high` is a full rack. */
interface Budget {
  /** Plate pairs on each rack peg. The rack is one instanced draw call whatever this is. */
  readonly plates: number;
  /** Reps per second of the ambient lift. */
  readonly rep: number;
  /** How far the hero object travels through one rep, in world units. */
  readonly lift: number;
  /** Ambient yaw, radians per second. */
  readonly turn: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { plates: 3, rep: 0.16, lift: 0.16, turn: 0.09, bloom: 0.34 },
  medium: { plates: 4, rep: 0.24, lift: 0.24, turn: 0.14, bloom: 0.52 },
  high: { plates: 6, rep: 0.34, lift: 0.32, turn: 0.2, bloom: 0.78 },
};

/** Rate-like budget fields `speed` scales. Never `plates` — that is `density`'s job. */
const MOTION_KEYS = ['rep', 'turn'] as const;

/** Which object takes the middle of the frame. `params.variant` selects it. */
type RigVariant = 'kettlebell' | 'barbell' | 'plates';

const RIG_VARIANTS: readonly RigVariant[] = ['kettlebell', 'barbell', 'plates'];

/** Floor height. Everything is measured off it. */
const FLOOR_Y = -1.15;
/** Resting height of the hero object's origin. */
const HERO_Y = FLOOR_Y + 0.62;
/** Half-length of the rack pegs, so plates and uprights agree without a magic number each. */
const RACK_HALF = 2.05;
const RACK_Z = -1.9;

/** The scrub, as absolute endpoints — progress 0 must reproduce the standalone framing exactly. */
const ORBIT = {
  azimuth: [0.24, -0.5] as const,
  radius: [6.2, 4.7] as const,
  height: [1.35, 2.15] as const,
  targetY: [HERO_Y, HERO_Y + 0.5] as const,
};

/** One full rep is played across the section, on top of the ambient one. */
const SCRUB_LIFT = 1.15;
const SCRUB_SPIN = Math.PI * 1.15;
/** The rack lights up as the set progresses — the "you did the work" beat. */
const SCRUB_GLOW = 1.4;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both ends of the scrub so nothing snaps at the top or bottom. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the rack is loaded identically on every render and machine. */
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
  /** Cast iron / machined steel: the bell body and the bar. */
  readonly iron: THREE.Color;
  /** Bumper-plate rubber — the branded surface, so this one carries the accent. */
  readonly rubber: THREE.Color;
  /** Knurled grip and collars. */
  readonly grip: THREE.Color;
  /** The rubber mat. */
  readonly mat: THREE.Color;
  /** Underlight and the emissive edge on the plates. */
  readonly glow: THREE.Color;
  /** Rim light from the far side of the studio. */
  readonly rim: THREE.Color;
  readonly gridCell: THREE.Color;
  readonly gridSection: THREE.Color;
}

/** Derive the whole gym floor from one brand colour (plus an optional accent and tone). */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    iron: at(0, hsl.s * 0.14, 0.2),
    rubber: at(0.03, Math.min(1, hsl.s + 0.12), 0.34),
    grip: at(-0.01, hsl.s * 0.1, 0.62),
    mat: at(-0.02, hsl.s * 0.3, 0.045),
    glow: at(0.05, Math.min(1, hsl.s + 0.24), 0.6),
    rim: at(-0.09, Math.min(1, hsl.s + 0.18), 0.52),
    gridCell: at(0, hsl.s * 0.45, 0.18),
    gridSection: at(0.04, hsl.s * 0.6, 0.36),
  };
}

// ── Geometry ─────────────────────────────────────────────────────────────────────────────────

/**
 * The kettlebell body, as a lathe.
 *
 * A lathe is the honest tool for it: a kettlebell IS a profile revolved about its axis, so the
 * silhouette is exact rather than approximated by boxes, and the normals come out smooth for
 * free. The profile is a flat base, a full belly and a drawn-in neck.
 */
function createBellGeometry(): THREE.BufferGeometry {
  const profile: THREE.Vector2[] = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.2, 0.0),
    new THREE.Vector2(0.3, 0.012),
    new THREE.Vector2(0.38, 0.08),
    new THREE.Vector2(0.42, 0.22),
    new THREE.Vector2(0.41, 0.36),
    new THREE.Vector2(0.34, 0.46),
    new THREE.Vector2(0.24, 0.52),
    new THREE.Vector2(0.185, 0.56),
    new THREE.Vector2(0.17, 0.62),
  ];
  const geometry = new THREE.LatheGeometry(profile, 44);
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * A bumper plate: a disc with a rounded rim and a bored hub, also a lathe.
 *
 * Lathed about Y then stood on its edge, so one geometry serves the rack (axis along the peg)
 * and the barbell alike — and its rim, the only part that catches a highlight, is genuinely
 * round rather than a 20-sided cylinder wearing a smooth normal.
 */
function createPlateGeometry(): THREE.BufferGeometry {
  const profile: THREE.Vector2[] = [
    new THREE.Vector2(0.085, -0.05),
    new THREE.Vector2(0.26, -0.05),
    new THREE.Vector2(0.3, -0.042),
    new THREE.Vector2(0.325, -0.024),
    new THREE.Vector2(0.332, 0),
    new THREE.Vector2(0.325, 0.024),
    new THREE.Vector2(0.3, 0.042),
    new THREE.Vector2(0.26, 0.05),
    new THREE.Vector2(0.085, 0.05),
  ];
  const geometry = new THREE.LatheGeometry(profile, 40);
  // Stand it on its edge: the axis of revolution becomes the peg (and the bar) direction.
  geometry.rotateZ(Math.PI / 2);
  geometry.computeVertexNormals();
  return geometry;
}

interface RackSlot {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  /** Breathing phase, so the rack shimmers out of step rather than pulsing as one slab. */
  readonly phase: number;
}

/**
 * Load the rack: two pegs, plates stacked outward from the middle, biggest first.
 *
 * Deterministic — a seeded PRNG only jitters the shimmer phase, never the layout, so the rack is
 * loaded identically on the server, on the client and on every rebuild.
 */
function createRack(pairs: number): readonly RackSlot[] {
  const rng = makeRng(0x5f1c2a7b);
  const slots: RackSlot[] = [];
  const rows = [FLOOR_Y + 0.52, FLOOR_Y + 1.24];

  for (let row = 0; row < rows.length; row += 1) {
    const y = rows[row] ?? FLOOR_Y;
    for (let i = 0; i < pairs; i += 1) {
      // Biggest plates inboard, tapering out — how a rack is actually loaded.
      const scale = 1.15 - i * 0.13;
      const offset = 0.34 + i * 0.42;
      slots.push({ x: -offset, y, scale, phase: rng() * Math.PI * 2 });
      slots.push({ x: offset, y, scale, phase: rng() * Math.PI * 2 });
    }
  }

  return slots;
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The environment probe, the contact shadow and the bloom pass each need a real frame before they
 * are correct, and under reduced motion nothing else ever invalidates.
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
  variant: RigVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function FitnessRigContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const heroRef = React.useRef<THREE.Group>(null);
  const rackRef = React.useRef<THREE.InstancedMesh>(null);
  const underlightRef = React.useRef<THREE.PointLight>(null);
  const clock = React.useRef(2.4);

  const camera = useThree((state) => state.camera);
  const slots = React.useMemo(() => createRack(budget.plates), [budget.plates]);

  const bellGeometry = React.useMemo(() => createBellGeometry(), []);
  const plateGeometry = React.useMemo(() => createPlateGeometry(), []);
  const handleGeometry = React.useMemo(() => new THREE.TorusGeometry(0.24, 0.055, 14, 40), []);
  const barGeometry = React.useMemo(() => new THREE.CylinderGeometry(0.038, 0.038, 3.3, 18), []);
  const knurlGeometry = React.useMemo(() => new THREE.CylinderGeometry(0.045, 0.045, 1.05, 18), []);
  const pegGeometry = React.useMemo(() => new THREE.CylinderGeometry(0.05, 0.05, RACK_HALF * 2, 12), []);
  const uprightGeometry = React.useMemo(() => new THREE.BoxGeometry(0.13, 2.1, 0.13), []);
  const floorGeometry = React.useMemo(() => new THREE.PlaneGeometry(60, 60), []);

  const ironMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.iron,
        roughness: 0.42,
        metalness: 0.72,
        envMapIntensity: 1.15,
      }),
    [palette],
  );
  const gripMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.grip,
        roughness: 0.28,
        metalness: 0.95,
        envMapIntensity: 1.4,
      }),
    [palette],
  );
  /**
   * Rubber, and the only emissive surface in the scene. The plates are the branded object here,
   * so the accent is spent on their edge glow rather than on a coloured light washing everything.
   */
  const rubberMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.rubber,
        roughness: 0.78,
        metalness: 0.06,
        emissive: palette.glow,
        emissiveIntensity: 0.16,
        envMapIntensity: 0.7,
      }),
    [palette],
  );
  const matMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.mat,
        roughness: 0.94,
        metalness: 0.05,
        envMapIntensity: 0.4,
      }),
    [palette],
  );

  React.useEffect(
    () => () => {
      [
        bellGeometry,
        plateGeometry,
        handleGeometry,
        barGeometry,
        knurlGeometry,
        pegGeometry,
        uprightGeometry,
        floorGeometry,
      ].forEach((item) => item.dispose());
      [ironMaterial, gripMaterial, rubberMaterial, matMaterial].forEach((item) => item.dispose());
    },
    [
      bellGeometry,
      plateGeometry,
      handleGeometry,
      barGeometry,
      knurlGeometry,
      pegGeometry,
      uprightGeometry,
      floorGeometry,
      ironMaterial,
      gripMaterial,
      rubberMaterial,
      matMaterial,
    ],
  );

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      position: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      cameraPosition: new THREE.Vector3(),
      cameraTarget: new THREE.Vector3(),
    }),
    [],
  );

  /** Lay the rack out. `breath` is the idle shimmer; at 0 this is the exact resting pose. */
  const loadRack = React.useCallback(
    (time: number) => {
      const mesh = rackRef.current;
      if (!mesh) return;

      for (let index = 0; index < slots.length; index += 1) {
        const slot = slots[index];
        if (!slot) continue;
        // Plates settle a hair on their pegs — the tell that they are resting, not welded.
        const settle = Math.sin(time * 0.9 + slot.phase) * 0.006;
        scratch.position.set(slot.x, slot.y + settle, RACK_Z);
        scratch.scale.setScalar(slot.scale);
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        mesh.setMatrixAt(index, scratch.matrix);
      }

      mesh.instanceMatrix.needsUpdate = true;
    },
    [scratch, slots],
  );

  // Lay the rack out before the first paint, so there is never a frame of stacked unit discs.
  React.useLayoutEffect(() => {
    const mesh = rackRef.current;
    if (!mesh) return;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    loadRack(clock.current);
  }, [loadRack]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the rig would never
  // answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effect already posed: the rack loaded, the hero
    // object at the bottom of its rep, fully lit and completely still.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const time = clock.current;
    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    loadRack(time);

    // The ambient rep never stops — the scrub adds a full, deliberate lift on top of it, so the
    // scene keeps breathing at both ends of the runway instead of freezing into a pose.
    const cycle = 0.5 - 0.5 * Math.cos(time * budget.rep * Math.PI * 2);
    const hero = heroRef.current;
    if (hero) {
      hero.position.y = HERO_Y + cycle * budget.lift + eased * SCRUB_LIFT;
      hero.rotation.y = time * budget.turn + eased * SCRUB_SPIN;
      // A touch of tilt at the top of the lift, so it reads as a swing and not an elevator.
      hero.rotation.z = Math.sin(time * budget.rep * Math.PI * 2) * 0.09 * (1 - eased * 0.6);
    }

    // The plates glow harder as the set goes on; the underlight follows them.
    rubberMaterial.emissiveIntensity = 0.16 + SCRUB_GLOW * eased + cycle * 0.06;
    const underlight = underlightRef.current;
    if (underlight) underlight.intensity = 5 + eased * 9 + cycle * 1.5;

    // Standalone hero: the rep above is the whole performance, camera untouched.
    if (!progress) return;

    sampleOrbit(clampProgress(readProgress()), scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      {/* Just enough haze to sink the rack behind the hero object. */}
      <fog attach="fog" args={[palette.mat, 7, 22]} />

      <ambientLight intensity={0.34} />
      <hemisphereLight intensity={0.45} color={palette.rim} groundColor={palette.mat} />
      <directionalLight position={[4, 7, 5]} intensity={1.35} />
      <directionalLight position={[-6, 3, -4]} intensity={0.55} color={palette.rim} />
      {/* Underlight bounced off the mat — the thing that makes a gym floor look like a gym. */}
      <pointLight ref={underlightRef} position={[0, FLOOR_Y + 0.2, 0.6]} intensity={5} distance={9} color={palette.glow} />

      <group ref={heroRef} position={[0, HERO_Y, 0]}>
        {variant === 'kettlebell' ? (
          <>
            <mesh geometry={bellGeometry} material={ironMaterial} castShadow={false} />
            <mesh geometry={handleGeometry} material={gripMaterial} position={[0, 0.72, 0]} />
          </>
        ) : null}

        {variant === 'barbell' ? (
          <group rotation={[0, 0, Math.PI / 2]}>
            <mesh geometry={barGeometry} material={gripMaterial} />
            <mesh geometry={knurlGeometry} material={ironMaterial} />
            {/* Two plates a side, mirrored — the loaded bar reads instantly at any distance. */}
            {[-1, 1].map((side) => (
              <group key={side} rotation={[0, 0, -Math.PI / 2]}>
                <mesh
                  geometry={plateGeometry}
                  material={rubberMaterial}
                  position={[side * 1.16, 0, 0]}
                  scale={1.3}
                />
                <mesh
                  geometry={plateGeometry}
                  material={rubberMaterial}
                  position={[side * 1.32, 0, 0]}
                  scale={1.05}
                />
              </group>
            ))}
          </group>
        ) : null}

        {variant === 'plates' ? (
          <group rotation={[0, 0, Math.PI / 2]}>
            {/* A stack on its face: the plate itself as the subject. */}
            {[0, 1, 2, 3].map((index) => (
              <mesh
                key={index}
                geometry={plateGeometry}
                material={index % 2 === 0 ? rubberMaterial : ironMaterial}
                position={[index * 0.12 - 0.18, 0, 0]}
                scale={1.35 - index * 0.09}
              />
            ))}
          </group>
        ) : null}
      </group>

      {/* The rack. One instanced draw call for every plate on it, whatever the density. */}
      <instancedMesh
        ref={rackRef}
        args={[undefined, undefined, Math.max(slots.length, 1)]}
        geometry={plateGeometry}
        material={rubberMaterial}
        frustumCulled={false}
      />
      <mesh geometry={pegGeometry} material={gripMaterial} position={[0, FLOOR_Y + 0.52, RACK_Z]} rotation={[0, 0, Math.PI / 2]} />
      <mesh geometry={pegGeometry} material={gripMaterial} position={[0, FLOOR_Y + 1.24, RACK_Z]} rotation={[0, 0, Math.PI / 2]} />
      <mesh geometry={uprightGeometry} material={ironMaterial} position={[-RACK_HALF, FLOOR_Y + 1.05, RACK_Z]} />
      <mesh geometry={uprightGeometry} material={ironMaterial} position={[RACK_HALF, FLOOR_Y + 1.05, RACK_Z]} />

      <mesh geometry={floorGeometry} material={matMaterial} position={[0, FLOOR_Y, 0]} rotation={[-Math.PI / 2, 0, 0]} />

      {/* Interlocking mat tiles, drawn as gridlines rather than modelled. */}
      <Grid
        position={[0, FLOOR_Y + 0.004, 0]}
        args={[24, 24]}
        infiniteGrid
        cellSize={0.6}
        cellThickness={0.5}
        cellColor={palette.gridCell}
        sectionSize={2.4}
        sectionThickness={1}
        sectionColor={palette.gridSection}
        fadeDistance={24}
        fadeStrength={1.4}
        fadeFrom={1}
        side={THREE.DoubleSide}
      />

      <ContactShadows
        position={[0, FLOOR_Y + 0.01, 0]}
        scale={12}
        opacity={0.55}
        blur={2.4}
        far={4}
        resolution={256}
        color="#000000"
      />

      {/* Studio softboxes built from emissive planes — no HDRI, no network. They are what make
          the steel read as machined rather than painted. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={5} color="#ffffff" scale={[12, 4, 1]} position={[0, 8, 4]} />
        <Lightformer form="rect" intensity={2.8} color={palette.rim} scale={[3, 9, 1]} position={[-8, 2, 2]} />
        <Lightformer form="rect" intensity={2.2} color={palette.glow} scale={[3, 9, 1]} position={[8, 2, -1]} />
        <Lightformer form="rect" intensity={1.4} color="#ffffff" scale={[10, 3, 1]} position={[0, -4, 4]} />
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.5}
          luminanceSmoothing={0.42}
          radius={0.66}
          mipmapBlur
        />
      </EffectComposer>
    </>
  );
}

export interface FitnessRigProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Rack size, rep rate and bloom. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the plates, the underlight, the rim light and the mat. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the rig is always mid-rep. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the plates and the light, `accent` re-hues the
   * glow and rim, `density` loads the rack, `speed` sets the rep rate, and `variant` picks the
   * hero object: `'kettlebell'` (default), `'barbell'` or `'plates'`.
   */
  params?: SceneParams;
}

/**
 * **A gym floor, modelled.** A cast-iron kettlebell — a real lathed profile, flat base, full
 * belly, drawn-in neck, knurled steel handle — working through an endless rep above a rubber mat,
 * with a loaded plate rack behind it and an underlight bouncing off the floor. Every plate on the
 * rack is one instance of one lathed geometry, so the whole rack costs a single draw call however
 * densely it is loaded.
 *
 * Entirely procedural: two lathes, a torus, a few cylinders, softboxes made of emissive planes.
 * No model, no texture, no HDRI, no network.
 *
 * Reduced motion parks it at the bottom of the rep, fully lit and completely still.
 *
 * **Inside `<Scene3DStory>` the scroll runs the set.** Progress lifts the hero object through a
 * full rep and turns it while the camera arcs round and up, and the plates brighten as the work
 * accumulates. Scroll back and it racks the weight exactly where it started.
 *
 * Use it for gyms, personal training, fitness apps, supplements, sportswear and physio.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <FitnessRig />
 * </section>
 *
 * @example
 * // Brand-tinted, loaded up, and announced to screen readers.
 * <FitnessRig
 *   params={{ primary: '#ff4d00', density: 'dense', speed: 'energetic', variant: 'barbell' }}
 *   ariaLabel="A loaded barbell above a gym floor"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="FitnessRig" params={{ primary: '#ff4d00' }} className="h-[75vh]" />
 */
export function FitnessRig({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: FitnessRigProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#f97316' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(
    () => buildPalette(brand, accent, variant),
    [brand, accent, variant],
  );
  const rig = pickVariant(variant, RIG_VARIANTS);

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
        fov: 38,
        near: 0.1,
        far: 80,
      }}
    >
      <SceneBackground color={background} />
      <FitnessRigContents
        budget={budget}
        palette={palette}
        variant={rig}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default FitnessRig;
