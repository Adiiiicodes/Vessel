'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { ContactShadows, Environment, Lightformer, Sparkles } from '@react-three/drei';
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

/** Motion + cost budget. `subtle` is a short colonnade, `high` is a long, dusty one. */
interface Budget {
  /** Bays marching away from the camera. */
  readonly bays: number;
  /** Longitudinal roof purlins. */
  readonly purlins: number;
  /** Dust motes drifting through the bays. */
  readonly motesCount: number;
  /** Sweeps of the rake light across the whole colonnade, per second. */
  readonly sweep: number;
  /** Drift speed handed straight to `<Sparkles>`. */
  readonly motes: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { bays: 5, purlins: 6, motesCount: 50, sweep: 0.05, motes: 0.15, bloom: 0.3 },
  medium: { bays: 7, purlins: 9, motesCount: 80, sweep: 0.075, motes: 0.22, bloom: 0.42 },
  high: { bays: 10, purlins: 13, motesCount: 120, sweep: 0.1, motes: 0.32, bloom: 0.55 },
};

/** Rate-like budget fields `speed` scales. Never `bays`/`purlins`/`motesCount` — that is `density`'s job. */
const MOTION_KEYS = ['sweep', 'motes'] as const;

/** What spans each bay above the beam. `params.variant` selects it. */
type FeatureVariant = 'colonnade' | 'truss' | 'dome';

const FEATURE_VARIANTS: readonly FeatureVariant[] = ['colonnade', 'truss', 'dome'];

/** Half the distance between a bay's two columns, at full scale (`colonnade`/`truss`). */
const BAY_HALF_WIDTH = 1.55;
/** World units between successive bay centres. */
const BAY_SPACING = 1.85;
/** Column shaft height to the springline, at full scale. */
const COLUMN_HEIGHT = 2.05;
/** How far in the `dome` variant's deepest bay has closed, as a fraction of the first bay. */
const DOME_CLOSE_FACTOR = 0.42;

const BEAM_DEPTH = 0.16;
const BEAM_WIDTH = 0.14;
const BRACE_RADIUS = 0.045;
const ARCH_TUBE_RADIUS_UNIT = 0.045;
const PURLIN_RADIUS = 0.045;
/** Roof height, fixed regardless of density or variant — purlins run straight the whole length. */
const ROOF_Y = COLUMN_HEIGHT + BAY_HALF_WIDTH + 0.28;
const FLOOR_Y = 0;

/** How much of the scroll each bay's own assembly window spans before the next bay starts. */
const STAGGER_SPAN = 0.55;
/** The bay's height/width at progress 0 — compact but complete, never zero. */
const COMPACT_SCALE = 0.8;
/** Peak overshoot as a bay's own window passes — the "settling into place" snap. */
const OVERSHOOT_AMOUNT = 0.1;
/** How wide (in bay-index units) the rake light's glow pool spreads on the floor either side. */
const BAND_FALLOFF = 1.1;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both the camera track and every bay's settle so nothing snaps. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the colonnade is loaded identically on every render and machine. */
function makeRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** The forward track, as absolute endpoints — progress 0 must reproduce the standalone framing. */
const PATH = {
  x: [0.85, -0.35] as const,
  y: [1.55, 1.15] as const,
  z: [2.6, -4.4] as const,
  targetZ: [-1.1, -7.4] as const,
};

/** Writes the track pose for `value` into the two scratch vectors. Allocates nothing. */
function sampleOrbit(value: number, position: THREE.Vector3, target: THREE.Vector3): void {
  const t = smoothstep01(clamp01(value));
  position.set(lerp(PATH.x[0], PATH.x[1], t), lerp(PATH.y[0], PATH.y[1], t), lerp(PATH.z[0], PATH.z[1], t));
  target.set(0, 1.25, lerp(PATH.targetZ[0], PATH.targetZ[1], t));
}

/** Resolved once at module scope so the canvas preset and progress 0 are the same shot. */
const START_POSITION = new THREE.Vector3();
const START_TARGET = new THREE.Vector3();
sampleOrbit(0, START_POSITION, START_TARGET);

/** Shared, never mutated — `Matrix4.compose` and `Quaternion.setFromUnitVectors` only read it. */
const IDENTITY_QUATERNION = new THREE.Quaternion();
const UP_AXIS = new THREE.Vector3(0, 1, 0);
/** Purlins are built along +Y; this is the fixed rotation that lays them along +Z instead. */
const PURLIN_QUATERNION = new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 2, 0, 0));

interface Palette {
  /** The stone/steel every part shares — columns, beams, arches or braces, and purlins. */
  readonly stone: THREE.Color;
  /** The rake light and the floor's light pools. Carries the accent. */
  readonly warmGlow: THREE.Color;
  /** Backlight from the far end of the colonnade. */
  readonly rim: THREE.Color;
  readonly floor: THREE.Color;
  /** The floor's un-swept resting tint, between light pools. */
  readonly dim: THREE.Color;
}

/** Derive the whole structure — stone, rake light, floor — from one brand colour. */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    stone: at(0, hsl.s * 0.35 + 0.05, 0.42),
    warmGlow: at(0.07, Math.min(1, hsl.s + 0.35), 0.62),
    rim: at(-0.1, hsl.s * 0.5 + 0.15, 0.5),
    floor: at(-0.03, hsl.s * 0.3, 0.05),
    dim: at(-0.05, hsl.s * 0.25, 0.1),
  };
}

/**
 * A classical column, lathed at unit height (`y = 0` base to `y = 1` capital) so an instance's
 * uniform scale IS its height. Uniform on purpose: the flared base and capital have sloped
 * profiles, and three transforms instance normals with `mat3` rather than the inverse transpose —
 * a NON-uniform stretch would light those flares as if they faced the sky. A straight shaft would
 * tolerate a Y-only stretch; the flares would not, so the whole column stays uniform.
 */
function createColumnGeometry(): THREE.BufferGeometry {
  const profile: THREE.Vector2[] = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.135, 0.0),
    new THREE.Vector2(0.135, 0.03),
    new THREE.Vector2(0.09, 0.05),
    new THREE.Vector2(0.078, 0.05),
    new THREE.Vector2(0.078, 0.87),
    new THREE.Vector2(0.09, 0.89),
    new THREE.Vector2(0.145, 0.92),
    new THREE.Vector2(0.145, 0.965),
    new THREE.Vector2(0.1, 1.0),
    new THREE.Vector2(0.0, 1.0),
  ];
  const geometry = new THREE.LatheGeometry(profile, 20);
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * The spanning beam, built at unit LENGTH along X. Its faces stay axis-aligned, so — unlike the
 * column — stretching it along X only is perfectly safe: a box's normals never depend on the
 * length of the axis they're perpendicular to.
 */
function createBeamGeometry(): THREE.BufferGeometry {
  return new THREE.BoxGeometry(1, BEAM_DEPTH, BEAM_WIDTH);
}

/**
 * The semicircular arch, built at unit radius: it spans from `(-1, 0, 0)` to `(1, 0, 0)` and
 * crowns at `(0, 1, 0)`. A uniform per-instance scale by the bay's half-width turns it into a true
 * semicircle sized to that bay, springing exactly from its two column tops.
 */
function createArchGeometry(): THREE.BufferGeometry {
  const points: THREE.Vector3[] = [];
  const steps = 24;
  for (let i = 0; i <= steps; i += 1) {
    const t = (i / steps) * Math.PI;
    points.push(new THREE.Vector3(-Math.cos(t), Math.sin(t), 0));
  }
  const curve = new THREE.CatmullRomCurve3(points);
  return new THREE.TubeGeometry(curve, 28, ARCH_TUBE_RADIUS_UNIT, 8, false);
}

/**
 * One diagonal brace member, built at unit LENGTH along +Y. `truss` lays two of these per bay,
 * corner to corner, in place of the arch — stretched along their own axis only, which (like the
 * beam) is safe because a cylinder's radial normals never depend on how long it runs.
 */
function createBraceGeometry(): THREE.BufferGeometry {
  const geometry = new THREE.CylinderGeometry(BRACE_RADIUS, BRACE_RADIUS, 1, 8);
  geometry.translate(0, 0.5, 0);
  return geometry;
}

/** A roof purlin, built at unit LENGTH along +Y; `PURLIN_QUATERNION` lays it along +Z. */
function createPurlinGeometry(): THREE.BufferGeometry {
  const geometry = new THREE.CylinderGeometry(PURLIN_RADIUS, PURLIN_RADIUS, 1, 10);
  geometry.translate(0, 0.5, 0);
  return geometry;
}

/** A floor light pool, built as a unit square so per-instance scale sets its footprint. */
function createBandGeometry(): THREE.BufferGeometry {
  return new THREE.PlaneGeometry(1, 1);
}

/** One bay's layout — where it stands, how wide/tall it is, and when its assembly window opens. */
interface Bay {
  readonly z: number;
  readonly halfWidth: number;
  readonly columnHeight: number;
  /** 0 (nearest) .. 1 (deepest) — when this bay's assembly settles, relative to the others. */
  readonly stagger: number;
  /** A small seeded offset on the stagger, so the settle isn't perfectly mechanical. */
  readonly jitter: number;
}

/**
 * Lay the colonnade out. `colonnade`/`truss` bays are all the same size; `dome` bays shrink and
 * lower with depth, so the same repeated parts read as curving inward toward a close.
 */
function createBays(count: number, variant: FeatureVariant): readonly Bay[] {
  const rng = makeRng(0x8a41c3d7);
  const bays: Bay[] = [];

  for (let i = 0; i < count; i += 1) {
    const depthT = count > 1 ? i / (count - 1) : 0;
    const close = variant === 'dome' ? lerp(1, DOME_CLOSE_FACTOR, Math.pow(depthT, 1.4)) : 1;
    bays.push({
      z: -(i + 0.6) * BAY_SPACING,
      halfWidth: BAY_HALF_WIDTH * close,
      columnHeight: COLUMN_HEIGHT * close,
      stagger: depthT,
      jitter: rng() * 0.02,
    });
  }

  return bays;
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The environment probe, the contact shadow and the bloom pass each need a real frame before
 * they are correct, and under reduced motion nothing else ever invalidates.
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
  variant: FeatureVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function ArchStructureContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const columnsRef = React.useRef<THREE.InstancedMesh>(null);
  const beamsRef = React.useRef<THREE.InstancedMesh>(null);
  const featureRef = React.useRef<THREE.InstancedMesh>(null);
  const purlinsRef = React.useRef<THREE.InstancedMesh>(null);
  const bandsRef = React.useRef<THREE.InstancedMesh>(null);
  const sweepLightRef = React.useRef<THREE.PointLight>(null);
  const clock = React.useRef(2.2);

  const camera = useThree((state) => state.camera);
  const bays = React.useMemo(() => createBays(budget.bays, variant), [budget.bays, variant]);
  const featureCount = variant === 'truss' ? bays.length * 2 : bays.length;

  const columnGeometry = React.useMemo(() => createColumnGeometry(), []);
  const beamGeometry = React.useMemo(() => createBeamGeometry(), []);
  const archGeometry = React.useMemo(() => createArchGeometry(), []);
  const braceGeometry = React.useMemo(() => createBraceGeometry(), []);
  const purlinGeometry = React.useMemo(() => createPurlinGeometry(), []);
  const bandGeometry = React.useMemo(() => createBandGeometry(), []);
  const floorGeometry = React.useMemo(() => new THREE.PlaneGeometry(9, 34), []);
  const featureGeometry = variant === 'truss' ? braceGeometry : archGeometry;

  // One stone/steel material for every structural part — columns, beams, the arch or the braces,
  // and the purlins are all the same material, exactly how `FitnessRig` shares `ironMaterial`.
  const stoneMaterial = React.useMemo(
    () => new THREE.MeshStandardMaterial({ color: palette.stone, roughness: 0.72, metalness: 0.16 }),
    [palette],
  );
  const bandMaterial = React.useMemo(() => createBandMaterial(), []);
  const floorMaterial = React.useMemo(
    () => new THREE.MeshStandardMaterial({ color: palette.floor, roughness: 0.9, metalness: 0.06 }),
    [palette],
  );

  React.useEffect(
    () => () => {
      [columnGeometry, beamGeometry, archGeometry, braceGeometry, purlinGeometry, bandGeometry, floorGeometry].forEach(
        (item) => item.dispose(),
      );
      [stoneMaterial, bandMaterial, floorMaterial].forEach((item) => item.dispose());
    },
    [
      columnGeometry,
      beamGeometry,
      archGeometry,
      braceGeometry,
      purlinGeometry,
      bandGeometry,
      floorGeometry,
      stoneMaterial,
      bandMaterial,
      floorMaterial,
    ],
  );

  // Per-bay light-pool tint, rewritten every frame as the rake sweeps — `DataTowers`' technique,
  // aimed at a handful of floor tiles instead of a value ramp.
  const bandAttributes = React.useMemo(() => {
    const tint = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(bays.length, 1) * 3), 3);
    tint.setUsage(THREE.DynamicDrawUsage);
    return { tint };
  }, [bays]);

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      position: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      color: new THREE.Color(),
      braceFrom: new THREE.Vector3(),
      braceTo: new THREE.Vector3(),
      braceDirection: new THREE.Vector3(),
      braceQuaternion: new THREE.Quaternion(),
      cameraPosition: new THREE.Vector3(),
      cameraTarget: new THREE.Vector3(),
    }),
    [],
  );

  const writeBrace = React.useCallback(
    (mesh: THREE.InstancedMesh, index: number, ax: number, ay: number, bx: number, by: number, z: number) => {
      scratch.braceFrom.set(ax, ay, z);
      scratch.braceTo.set(bx, by, z);
      scratch.position.copy(scratch.braceFrom).add(scratch.braceTo).multiplyScalar(0.5);
      scratch.braceDirection.copy(scratch.braceTo).sub(scratch.braceFrom);
      const length = Math.max(scratch.braceDirection.length(), 1e-4);
      scratch.braceDirection.normalize();
      scratch.braceQuaternion.setFromUnitVectors(UP_AXIS, scratch.braceDirection);
      scratch.scale.set(1, length, 1);
      scratch.matrix.compose(scratch.position, scratch.braceQuaternion, scratch.scale);
      mesh.setMatrixAt(index, scratch.matrix);
    },
    [scratch],
  );

  /**
   * Assemble the colonnade. `eased` is the scroll: at 0 every bay stands at `COMPACT_SCALE` —
   * complete, lit and in place, just not yet at full height — and each bay rises to full scale on
   * its own staggered window as `eased` climbs, with a brief overshoot as its turn passes. Exactly
   * `DataTowers`' diagonal-front technique, staggered by depth down the colonnade instead of by a
   * 2D diagonal.
   */
  const assemble = React.useCallback(
    (eased: number) => {
      const columnsMesh = columnsRef.current;
      const beamsMesh = beamsRef.current;
      const featureMesh = featureRef.current;
      if (!columnsMesh || !beamsMesh || !featureMesh) return;

      for (let i = 0; i < bays.length; i += 1) {
        const bay = bays[i];
        if (!bay) continue;
        const start = clamp01(bay.stagger * STAGGER_SPAN + bay.jitter);
        const local = clamp01((eased - start) / (1 - STAGGER_SPAN));
        const settle = smoothstep01(local);
        const overshoot = 1 + Math.sin(local * Math.PI) * OVERSHOOT_AMOUNT;
        const assembly = lerp(COMPACT_SCALE, 1, settle) * overshoot;
        const columnHeight = bay.columnHeight * assembly;

        scratch.position.set(-bay.halfWidth, 0, bay.z);
        scratch.scale.setScalar(columnHeight);
        scratch.matrix.compose(scratch.position, IDENTITY_QUATERNION, scratch.scale);
        columnsMesh.setMatrixAt(i * 2, scratch.matrix);

        scratch.position.set(bay.halfWidth, 0, bay.z);
        scratch.matrix.compose(scratch.position, IDENTITY_QUATERNION, scratch.scale);
        columnsMesh.setMatrixAt(i * 2 + 1, scratch.matrix);

        scratch.position.set(0, columnHeight + BEAM_DEPTH / 2, bay.z);
        scratch.scale.set(bay.halfWidth * 2, 1, 1);
        scratch.matrix.compose(scratch.position, IDENTITY_QUATERNION, scratch.scale);
        beamsMesh.setMatrixAt(i, scratch.matrix);

        if (variant === 'truss') {
          const riseY = columnHeight + bay.halfWidth;
          writeBrace(featureMesh, i * 2, -bay.halfWidth, 0, bay.halfWidth, riseY, bay.z);
          writeBrace(featureMesh, i * 2 + 1, bay.halfWidth, 0, -bay.halfWidth, riseY, bay.z);
        } else {
          scratch.position.set(0, columnHeight, bay.z);
          scratch.scale.setScalar(bay.halfWidth * assembly);
          scratch.matrix.compose(scratch.position, IDENTITY_QUATERNION, scratch.scale);
          featureMesh.setMatrixAt(i, scratch.matrix);
        }
      }

      columnsMesh.instanceMatrix.needsUpdate = true;
      beamsMesh.instanceMatrix.needsUpdate = true;
      featureMesh.instanceMatrix.needsUpdate = true;
    },
    [bays, scratch, variant, writeBrace],
  );

  /** The purlins and the light-pool positions never change — laid out once, not every frame. */
  const layoutStatics = React.useCallback(() => {
    const purlinsMesh = purlinsRef.current;
    const bandsMesh = bandsRef.current;
    if (!purlinsMesh || !bandsMesh) return;

    const span = bays.length * BAY_SPACING + 1.4;
    const centerZ = -((bays.length - 1) * BAY_SPACING) / 2 - 0.6;
    for (let i = 0; i < budget.purlins; i += 1) {
      const half = (budget.purlins - 1) / 2;
      const x = half > 0 ? ((i - half) / half) * BAY_HALF_WIDTH * 0.92 : 0;
      scratch.position.set(x, ROOF_Y, centerZ);
      scratch.scale.set(1, span, 1);
      scratch.matrix.compose(scratch.position, PURLIN_QUATERNION, scratch.scale);
      purlinsMesh.setMatrixAt(i, scratch.matrix);
    }
    purlinsMesh.instanceMatrix.needsUpdate = true;

    for (let i = 0; i < bays.length; i += 1) {
      const bay = bays[i];
      if (!bay) continue;
      scratch.position.set(0, 0.006, bay.z);
      scratch.scale.set(bay.halfWidth * 2.2, BAY_SPACING * 0.86, 1);
      scratch.matrix.compose(scratch.position, PURLIN_QUATERNION, scratch.scale);
      bandsMesh.setMatrixAt(i, scratch.matrix);
    }
    bandsMesh.instanceMatrix.needsUpdate = true;
  }, [bays, budget.purlins, scratch]);

  // Assemble + lay out statics before the first paint, so there is never a frame of stacked
  // unit parts at the origin.
  React.useLayoutEffect(() => {
    const columnsMesh = columnsRef.current;
    const beamsMesh = beamsRef.current;
    const featureMesh = featureRef.current;
    const purlinsMesh = purlinsRef.current;
    const bandsMesh = bandsRef.current;
    if (!columnsMesh || !beamsMesh || !featureMesh || !purlinsMesh || !bandsMesh) return;

    [columnsMesh, beamsMesh, featureMesh, purlinsMesh, bandsMesh].forEach((mesh) => {
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    });
    bandGeometry.setAttribute('aTint', bandAttributes.tint);
    layoutStatics();
    assemble(0);
  }, [assemble, layoutStatics, bandGeometry, bandAttributes]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the colonnade would
  // never answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effect already assembled: every bay in place,
    // lit and completely still.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const time = clock.current;
    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    assemble(eased);

    // The rake light patrols the colonnade continuously — the "someone left the lamp on a
    // dolly" read — independent of the scroll, so it keeps moving at both ends of the runway.
    const cycle = ((time * budget.sweep) % 1 + 1) % 1;
    const sweepIndex = cycle * Math.max(bays.length, 1);
    const sweepZ = -(sweepIndex + 0.6) * BAY_SPACING;

    const light = sweepLightRef.current;
    if (light) light.position.set(BAY_HALF_WIDTH * 0.5, COLUMN_HEIGHT * 0.5, sweepZ);

    const bandsMesh = bandsRef.current;
    if (bandsMesh) {
      const array = bandAttributes.tint.array as Float32Array;
      for (let i = 0; i < bays.length; i += 1) {
        const distance = Math.abs(i - sweepIndex);
        const glow = Math.exp(-Math.pow(distance / BAND_FALLOFF, 2));
        scratch.color.copy(palette.dim).lerp(palette.warmGlow, glow);
        array[i * 3] = scratch.color.r;
        array[i * 3 + 1] = scratch.color.g;
        array[i * 3 + 2] = scratch.color.b;
      }
      bandAttributes.tint.needsUpdate = true;
    }

    // Standalone: the colonnade above is the whole performance, camera untouched.
    if (!progress) return;

    sampleOrbit(clampProgress(readProgress()), scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      <fog attach="fog" args={[palette.floor, 8, 26]} />

      <ambientLight intensity={0.22} />
      <hemisphereLight intensity={0.35} color={palette.rim} groundColor={palette.floor} />
      {/* The rake: a strong key from one side is what carves the bays into light and shadow. */}
      <directionalLight position={[6, 5, 1]} intensity={1.5} color="#fff4e0" />
      <directionalLight position={[-5, 3, -6]} intensity={0.4} color={palette.rim} />
      <pointLight ref={sweepLightRef} intensity={7} distance={6} color={palette.warmGlow} />

      <instancedMesh
        ref={columnsRef}
        args={[undefined, undefined, Math.max(bays.length * 2, 1)]}
        geometry={columnGeometry}
        material={stoneMaterial}
        frustumCulled={false}
      />
      <instancedMesh
        ref={beamsRef}
        args={[undefined, undefined, Math.max(bays.length, 1)]}
        geometry={beamGeometry}
        material={stoneMaterial}
        frustumCulled={false}
      />
      <instancedMesh
        ref={featureRef}
        args={[undefined, undefined, Math.max(featureCount, 1)]}
        geometry={featureGeometry}
        material={stoneMaterial}
        frustumCulled={false}
      />
      <instancedMesh
        ref={purlinsRef}
        args={[undefined, undefined, Math.max(budget.purlins, 1)]}
        geometry={purlinGeometry}
        material={stoneMaterial}
        frustumCulled={false}
      />
      <instancedMesh
        ref={bandsRef}
        args={[undefined, undefined, Math.max(bays.length, 1)]}
        geometry={bandGeometry}
        material={bandMaterial}
        rotation={[-Math.PI / 2, 0, 0]}
        frustumCulled={false}
      />

      <mesh
        geometry={floorGeometry}
        material={floorMaterial}
        position={[0, FLOOR_Y, -((bays.length - 1) * BAY_SPACING) / 2 - 0.6]}
        rotation={[-Math.PI / 2, 0, 0]}
      />

      <ContactShadows
        position={[0, FLOOR_Y + 0.012, -((bays.length - 1) * BAY_SPACING) / 2]}
        scale={bays.length * BAY_SPACING + 4}
        opacity={0.5}
        blur={2.2}
        far={5}
        resolution={256}
        color="#000000"
      />

      {/* Drifting dust in the raked light — cheap, and it's most of what sells "an interior". */}
      <Sparkles
        count={budget.motesCount}
        speed={budget.motes}
        size={2}
        noise={1}
        opacity={0.5}
        color={palette.rim}
        scale={[BAY_HALF_WIDTH * 2.4, ROOF_Y * 0.9, bays.length * BAY_SPACING + 2]}
        position={[0, ROOF_Y * 0.45, -((bays.length - 1) * BAY_SPACING) / 2]}
      />

      {/* A warm wall to one side plus a cool fill from the other — no HDRI, no network. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={4} color="#ffdca8" scale={[2, 10, 1]} position={[7, 3, -2]} />
        <Lightformer form="rect" intensity={1.8} color={palette.rim} scale={[3, 9, 1]} position={[-7, 3, -3]} />
        <Lightformer form="rect" intensity={1.4} color="#ffffff" scale={[8, 3, 1]} position={[0, 8, 2]} />
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.45}
          luminanceSmoothing={0.4}
          radius={0.6}
          mipmapBlur
        />
      </EffectComposer>
    </>
  );
}

const BAND_VERTEX_HEAD = /* glsl */ `
attribute vec3 aTint;
varying vec3 vTint;
`;

const BAND_VERTEX_BODY = /* glsl */ `
  vTint = aTint;
`;

const BAND_FRAGMENT_HEAD = /* glsl */ `
varying vec3 vTint;
`;

/**
 * The floor light pools, one instance per bay, tinted through a custom `aTint` attribute rather
 * than `instanceMesh.instanceColor` — matching `CityGrid`/`DataTowers`/`AudioWaves`: on the pinned
 * three version here, `instanceColor` alone is not reliably multiplied into the fragment.
 */
function createBandMaterial(): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({
    color: '#ffffff',
    transparent: true,
    opacity: 0.85,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
    side: THREE.DoubleSide,
  });

  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${BAND_VERTEX_HEAD}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${BAND_VERTEX_BODY}`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${BAND_FRAGMENT_HEAD}`)
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
  diffuseColor.rgb *= vTint;`,
      );
  };
  // Without a stable key three re-keys the program off the patched source on every compile.
  material.customProgramCacheKey = () => 'arch-structure-band-1';

  return material;
}

export interface ArchStructureProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Bay count, purlin count and dust density. Defaults to `'medium'`. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the stone/steel tint, the rake light and the floor pools. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the rake light and the dust run continuously. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the structure and the light, `accent` re-hues the
   * rake and the floor pools, `density` sets the bay and purlin count, `speed` sets the rake
   * sweep and dust drift rate, and `variant` picks what spans each bay: `'colonnade'` (default,
   * semicircular arches), `'truss'` (diagonal steel bracing, no arches) or `'dome'` (the bays
   * shrink and lower with depth, curving inward toward a close).
   */
  params?: SceneParams;
}

/**
 * **One building's structural frame, seen from close and inside.** A parametric colonnade of bays
 * marching away from the camera: two lathed classical columns per bay — a flared base, a plain
 * shaft, a flared capital — a spanning beam, and (by variant) a semicircular arch sprung between
 * the column tops or a pair of diagonal steel braces, under a lattice roof of longitudinal
 * purlins. Every repeated part is exactly one `InstancedMesh`, so however many bays the density
 * ladder loads, the whole structure costs five draw calls. A strong light rakes in from one side
 * and patrols slowly down the colonnade, throwing a travelling rhythm of warm floor pools between
 * the bays, with dust drifting through the beam in `<Sparkles>`.
 *
 * Entirely procedural: one lathe, a box, a tube on a sampled semicircle (or a pair of cylinders
 * for `truss`), more cylinders for the purlins, a floor. No model, no texture, no HDRI, no
 * network.
 *
 * Reduced motion parks every bay in its finished position, fully lit and completely still — the
 * layout effect that assembles it runs before the first paint either way.
 *
 * **Inside `<Scene3DStory>` the colonnade assembles.** Each bay rises from a compact resting
 * height to its full one on its own staggered window as progress climbs — the same diagonal-front
 * technique `DataTowers` uses for its field, staggered by depth instead — while the camera tracks
 * forward down the colonnade. Scroll back and every bay settles to exactly the compact frame it
 * opened on.
 *
 * Use it for architecture, construction, structural engineering, interiors and real-estate
 * developers.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <ArchStructure />
 * </section>
 *
 * @example
 * // Brand-tinted steel truss, denser, announced to screen readers.
 * <ArchStructure
 *   params={{ primary: '#0f172a', accent: '#f97316', density: 'dense', variant: 'truss' }}
 *   ariaLabel="A colonnade of steel-braced structural bays"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="ArchStructure" params={{ primary: '#94a3b8' }} className="h-[75vh]" />
 */
export function ArchStructure({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: ArchStructureProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#94a3b8' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(
    () => buildPalette(brand, accent, variant),
    [brand, accent, variant],
  );
  const frame = pickVariant(variant, FEATURE_VARIANTS);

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
        fov: 46,
        near: 0.1,
        far: 60,
      }}
    >
      <SceneBackground color={background} />
      <ArchStructureContents
        budget={budget}
        palette={palette}
        variant={frame}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default ArchStructure;
