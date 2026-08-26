'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { Environment, Float, Lightformer, MeshTransmissionMaterial } from '@react-three/drei';
import { Bloom, EffectComposer } from '@react-three/postprocessing';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { clampProgress, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import { resolveSceneParams, scaleMotion, type SceneParams } from '../scene-params';
import { SceneBackground, createSwatchFactory } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

/** Motion + cost budget. `subtle` is calm and cheap, `high` is showy and heavier. */
type SceneIntensity = 'subtle' | 'medium' | 'high';

interface Budget {
  readonly floatSpeed: number;
  readonly floatAmount: number;
  readonly spin: number;
  readonly samples: number;
  readonly distortion: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { floatSpeed: 0.7, floatAmount: 0.55, spin: 0.035, samples: 4, distortion: 0.06, bloom: 0.3 },
  medium: { floatSpeed: 1.1, floatAmount: 1.0, spin: 0.08, samples: 6, distortion: 0.16, bloom: 0.55 },
  high: { floatSpeed: 1.7, floatAmount: 1.6, spin: 0.15, samples: 8, distortion: 0.3, bloom: 0.9 },
};

/** Rate-like budget fields `params.speed` scales. Never `samples` — that is a cost, not a rate. */
const MOTION_KEYS = ['floatSpeed', 'spin'] as const;

/**
 * `params.variant` — the sculpture itself, not just its tint. `'organic'` is the original form;
 * every other name changes the icosahedron subdivision, the `blobRadius()` displacement, and/or
 * the orb cluster's arrangement — never just a recolour of the same shape.
 *
 * - `'organic'` (default) — the original smooth blob: full subdivision, the four-sine
 *   displacement unchanged, five orbs scattered around it.
 * - `'faceted'` — a cut-gem look: low icosahedron subdivision with the displacement amplitude
 *   nearly zeroed out, so the facets stay flat and crisp instead of smoothing into a bulge.
 * - `'twin'` — two smaller `'organic'`-tuned blobs side by side with a gap between them, both
 *   orbited by one shared cluster of three glow orbs sitting in that gap — a paired composition
 *   rather than one sculpture with satellites.
 * - `'shard'` — an asymmetric, crystalline silhouette: sharper, higher-frequency displacement
 *   terms, paired with a few large, separated orbs instead of five small scattered ones.
 */
type BlobVariant = 'organic' | 'faceted' | 'twin' | 'shard';
const BLOB_VARIANTS: readonly BlobVariant[] = ['organic', 'faceted', 'twin', 'shard'];

/**
 * The three shapes `blobRadius()`/`createBlobGeometry()` actually know how to build. `'twin'` has
 * no profile of its own — it renders two blobs built from the `'organic'` profile at a smaller
 * mesh scale, so the shape lookups below fall back to `'organic'` for it.
 */
type ShapeVariant = 'organic' | 'faceted' | 'shard';

/** `'twin'` reuses the `'organic'` shape/geometry for both of its smaller blobs. */
function shapeFor(variant: BlobVariant): ShapeVariant {
  return variant === 'twin' ? 'organic' : variant;
}

interface BlobProfile {
  /** Icosahedron subdivision — low leaves the base facets visible, high stays smooth. */
  readonly detail: number;
  /** Multiplies every `blobRadius()` sine term's amplitude. Near zero keeps facets flat. */
  readonly amplitudeScale: number;
  /** Multiplies every `blobRadius()` sine term's frequency. */
  readonly frequencyScale: number;
  /** Sign-preserving sharpening applied to each sine term — `1` leaves it untouched. */
  readonly sharpness: number;
}

/** Geometry tuning per shape. `organic`'s scales are all identity, so it reproduces the
 *  original four-sine `blobRadius()` sum bit for bit. */
const BLOB_PROFILE: Record<ShapeVariant, BlobProfile> = {
  organic: { detail: 12, amplitudeScale: 1, frequencyScale: 1, sharpness: 1 },
  faceted: { detail: 2, amplitudeScale: 0.12, frequencyScale: 1, sharpness: 1 },
  shard: { detail: 7, amplitudeScale: 1.6, frequencyScale: 1.55, sharpness: 1.8 },
};

/** Non-uniform mesh scale for the single-blob variants — the silhouette lever `blobRadius()`
 *  doesn't reach. `'twin'` uses `TWIN_SCALE` (uniform) instead, one per blob. */
const VARIANT_SCALE: Record<ShapeVariant, readonly [number, number, number]> = {
  organic: [1, 1, 1],
  faceted: [1.05, 0.92, 1.05],
  shard: [1, 1, 1],
};

/** Uniform scale applied to each of the two `'twin'` blobs. */
const TWIN_SCALE = 0.6;
/** Each `'twin'` blob sits at `±TWIN_OFFSET` on x, so the pair reads with a clean gap between them. */
const TWIN_OFFSET = 1.05;

/** Mean radius of the blob before the organic displacement is applied. */
const BLOB_RADIUS = 1.28;

/** Tangent step used for the analytic normal. Small enough to stay accurate, large enough to stay stable. */
const NORMAL_EPSILON = 0.02;

/** Resting Z of the orb cluster the glass refracts. */
const ORBIT_Z = -2.3;

/**
 * The scrub choreography — the value each channel reaches at progress 1. Everything is written
 * ABSOLUTELY from progress every frame rather than accumulated, so scrolling back up retraces
 * the morph instead of drifting somewhere new.
 */
/** Radians of yaw across the section: three quarters of a turn, so the silhouette fully reads. */
const SCRUB_YAW = Math.PI * 1.35;
/** Radians of pitch, tipping the blob over as it turns. */
const SCRUB_TILT = 0.55;
/** Extra rotation of the orb cluster inside the glass. */
const SCRUB_ORBIT_SPIN = 1.3;
/** Camera dolly, rise and lateral track — a slow arc around the sculpture. */
const SCRUB_DOLLY = 1.25;
const SCRUB_RISE = 1.05;
const SCRUB_TRACK = 0.95;

/**
 * Material morph: calm, clear glass at the start; dense, dispersive and molten at the end.
 *
 * Deliberately NOT `thickness`: drei's `MeshTransmissionMaterial` re-applies that one from its
 * own prop inside its own `useFrame`, so steering it from here would fight the library. `ior`
 * bends the refraction just as visibly and nothing else writes to it.
 */
const SCRUB_IOR = 0.32;
const SCRUB_DISTORTION = 0.5;
const SCRUB_DISTORTION_SCALE = 0.35;
const SCRUB_ABERRATION = 0.6;
const SCRUB_TEMPORAL = 0.24;
/** Attenuation shortens, so the colour deepens through the body of the glass. */
const SCRUB_ATTENUATION = 1.35;

/** Smoothstep. Eases the scrub so both ends of the section settle instead of jerking. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

/**
 * Push the scrub morph into one transmission material. A top-level function rather than a
 * closure declared inside `useFrame` — `'twin'` calls this twice a frame and per-frame closures
 * would churn the GC for no reason. `distortionBase` is `budget.distortion`, threaded through
 * rather than closed over so both blobs read the same intensity ladder.
 */
function applyGlassScrub(
  material: React.ElementRef<typeof MeshTransmissionMaterial> | null,
  eased: number,
  distortionBase: number,
): void {
  if (!material) return;
  material.ior = 1.42 + SCRUB_IOR * eased;
  material.distortion = distortionBase + SCRUB_DISTORTION * eased;
  material.distortionScale = 0.4 + SCRUB_DISTORTION_SCALE * eased;
  material.chromaticAberration = 0.3 + SCRUB_ABERRATION * eased;
  material.temporalDistortion = 0.16 + SCRUB_TEMPORAL * eased;
  material.attenuationDistance = 2.6 - SCRUB_ATTENUATION * eased;
}

/**
 * Sign-preserving power curve applied to one `blobRadius()` sine term. `exponent` `1` is the
 * identity (returns `value` untouched, bit for bit); above `1` it pushes the term toward its
 * extremes — spending less time near zero, more at the peaks — which is what reads as a
 * crystalline, pointed silhouette instead of a smooth sine bulge when several such terms sum.
 */
function sharpen(value: number, exponent: number): number {
  return exponent === 1 ? value : Math.sign(value) * Math.pow(Math.abs(value), 1 / exponent);
}

/**
 * Radius of the blob in a given unit direction. A sum of four three-dimensional sines, the same
 * shape for every variant; `profile` scales each term's amplitude and frequency and sharpens it,
 * which is what turns the same formula into a flat-faceted gem (`'faceted'`) or a jagged shard
 * (`'shard'`) without a second formula to keep in sync. At `BLOB_PROFILE.organic` every scale is
 * `1` and `sharpen()` is the identity, so this reproduces the original four-sine sum exactly.
 */
function blobRadius(x: number, y: number, z: number, profile: BlobProfile): number {
  const { amplitudeScale: a, frequencyScale: f, sharpness: s } = profile;
  return (
    BLOB_RADIUS +
    a * 0.115 * sharpen(Math.sin(f * 2.3 * x + f * 1.7 * y + 0.4), s) +
    a * 0.085 * sharpen(Math.sin(f * 3.1 * y - f * 2.2 * z + 1.9), s) +
    a * 0.065 * sharpen(Math.sin(f * 4.0 * z + f * 2.7 * x - 0.8), s) +
    a * 0.04 * sharpen(Math.sin(f * 5.3 * x - f * 4.1 * y + 2.6), s)
  );
}

/**
 * Build the glass body for `variant`.
 *
 * An icosahedron supplies evenly spread directions (no polar pinching, no UV seam), every
 * vertex is pushed out to `blobRadius()`, and the normal is derived analytically from two
 * tangent samples. Because the normal is a pure function of the direction, vertices that
 * share a position get an identical normal — the surface shades perfectly smoothly even
 * though the geometry is non-indexed.
 *
 * `variant` resolves (via `shapeFor()`/`BLOB_PROFILE`) to the icosahedron's subdivision level
 * and the `blobRadius()` tuning: high subdivision with the full displacement stays smooth
 * (`'organic'`), low subdivision with the displacement nearly zeroed leaves the base facets
 * visible — real flat-shaded planes, not a shader trick (`'faceted'`) — and a moderate
 * subdivision with sharper, higher-frequency displacement reads as jagged and crystalline
 * (`'shard'`). `'twin'` builds the same `'organic'`-profile geometry, reused for both blobs.
 */
function createBlobGeometry(variant: BlobVariant): THREE.BufferGeometry {
  const profile = BLOB_PROFILE[shapeFor(variant)];
  const source = new THREE.IcosahedronGeometry(1, profile.detail);
  const directions = source.getAttribute('position');
  const count = directions.count;

  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);

  const dir = new THREE.Vector3();
  const tangentA = new THREE.Vector3();
  const tangentB = new THREE.Vector3();
  const probe = new THREE.Vector3();
  const center = new THREE.Vector3();
  const sampleA = new THREE.Vector3();
  const sampleB = new THREE.Vector3();
  const edgeA = new THREE.Vector3();
  const edgeB = new THREE.Vector3();
  const normal = new THREE.Vector3();

  const project = (from: THREE.Vector3, out: THREE.Vector3): void => {
    out.copy(from).normalize();
    out.multiplyScalar(blobRadius(out.x, out.y, out.z, profile));
  };

  for (let i = 0; i < count; i += 1) {
    dir.fromBufferAttribute(directions, i).normalize();

    // Any vector that is not parallel to `dir` gives a usable tangent frame.
    tangentA.set(0, 1, 0);
    if (Math.abs(dir.y) > 0.9) tangentA.set(1, 0, 0);
    tangentA.cross(dir).normalize();
    tangentB.copy(dir).cross(tangentA).normalize();

    project(dir, center);
    probe.copy(dir).addScaledVector(tangentA, NORMAL_EPSILON);
    project(probe, sampleA);
    probe.copy(dir).addScaledVector(tangentB, NORMAL_EPSILON);
    project(probe, sampleB);

    edgeA.subVectors(sampleA, center);
    edgeB.subVectors(sampleB, center);
    normal.crossVectors(edgeA, edgeB).normalize();

    const offset = i * 3;
    positions[offset] = center.x;
    positions[offset + 1] = center.y;
    positions[offset + 2] = center.z;
    normals[offset] = normal.x;
    normals[offset + 1] = normal.y;
    normals[offset + 2] = normal.z;
  }

  source.dispose();

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

interface Palette {
  readonly glass: THREE.Color;
  readonly interior: THREE.Color;
  readonly attenuation: THREE.Color;
  readonly glowA: THREE.Color;
  readonly glowB: THREE.Color;
  readonly glowC: THREE.Color;
}

/**
 * Derive a coherent six-swatch palette from a single brand colour.
 *
 * `accent` and `variant` come straight from `SceneParams`: `createSwatchFactory` pulls the
 * hue-SHIFTED swatches (the two side glows) toward the accent hue and leaves the on-brand ones
 * alone, and applies the reserved tone variants. With neither supplied it reproduces the
 * hand-rolled `at()` this palette used to declare, bit for bit.
 */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    glass: at(0, hsl.s * 0.45 + 0.06, 0.9),
    interior: at(-0.03, hsl.s * 0.7 + 0.2, 0.07),
    attenuation: at(-0.05, hsl.s + 0.2, 0.42),
    glowA: at(0, hsl.s + 0.3, 0.62),
    glowB: at(-0.15, hsl.s + 0.25, 0.56),
    glowC: at(0.13, hsl.s + 0.28, 0.64),
  };
}

interface OrbLayoutItem {
  readonly id: string;
  readonly position: readonly [number, number, number];
  readonly radius: number;
  readonly color: THREE.Color;
  readonly opacity: number;
}

/**
 * The orb cluster's count, spread and arrangement for a variant — the other half of what makes
 * `'twin'` read as a shared cluster between two blobs and `'shard'` read as a few separated
 * glints instead of a scatter, not just a recoloured `'organic'`. Positions are closed-form
 * (hand-placed or angle/index maths), never `Math.random()`, so the composition is identical on
 * every render and every machine.
 */
function orbLayoutFor(blobVariant: BlobVariant, palette: Palette): readonly OrbLayoutItem[] {
  switch (blobVariant) {
    case 'twin':
      // Clustered in the gap between the two blobs rather than scattered around one -- a shared
      // cluster is what makes the pair read as one composition.
      return [
        { id: 'a', position: [0, 0.55, -0.4], radius: 0.34, color: palette.glowA, opacity: 0.85 },
        { id: 'b', position: [-0.32, -0.5, -0.9], radius: 0.4, color: palette.glowB, opacity: 0.82 },
        { id: 'c', position: [0.32, -0.35, 0.1], radius: 0.26, color: palette.glowC, opacity: 0.88 },
      ];
    case 'shard':
      // Fewer, larger, more separated -- the jagged silhouette carries the read on its own.
      return [
        { id: 'a', position: [-2.1, 1.1, -1.0], radius: 0.62, color: palette.glowA, opacity: 0.85 },
        { id: 'b', position: [2.2, -1.0, -1.6], radius: 0.7, color: palette.glowB, opacity: 0.8 },
        { id: 'c', position: [0.2, -1.9, -2.4], radius: 0.4, color: palette.glowC, opacity: 0.78 },
      ];
    case 'faceted':
    case 'organic':
    default:
      return [
        { id: 'a', position: [-1.9, 0.9, -0.6], radius: 0.5, color: palette.glowA, opacity: 0.85 },
        { id: 'b', position: [2.1, -0.7, -0.2], radius: 0.62, color: palette.glowB, opacity: 0.8 },
        { id: 'c', position: [0.4, 1.9, -1.4], radius: 0.34, color: palette.glowC, opacity: 0.9 },
        { id: 'd', position: [-1.1, -1.7, -1.1], radius: 0.26, color: palette.glowC, opacity: 0.75 },
        { id: 'e', position: [1.4, 1.5, -2.2], radius: 0.2, color: palette.glowA, opacity: 0.7 },
      ];
  }
}

interface Orb {
  readonly id: string;
  readonly position: readonly [number, number, number];
  readonly radius: number;
  /** Resting opacity, kept so a scrub can brighten from it and return to it exactly. */
  readonly opacity: number;
  readonly material: THREE.MeshBasicMaterial;
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The canvas runs on a demand frameloop, and transmission, the environment probe and the
 * bloom pass all need at least one real frame to fill their buffers. Under reduced motion
 * nothing else invalidates, so without this the scene could settle on an unfinished frame.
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
  variant: BlobVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands
   * alone in a `<Hero3D>`. It arrives as a plain prop because React context does not cross
   * the `<Canvas>` reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function GlassBlobContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  // Single-blob variants use `blobRef`/`materialRef`; `'twin'` uses the pair below instead —
  // only one of the two ever mounts, driven off the same `variant === 'twin'` check every time.
  const blobRef = React.useRef<THREE.Mesh>(null);
  const blobRefA = React.useRef<THREE.Mesh>(null);
  const blobRefB = React.useRef<THREE.Mesh>(null);
  const orbitRef = React.useRef<THREE.Group>(null);
  // The transmission material is steered by mutating its uniforms, never by re-rendering:
  // new props on every scroll frame would recompile far too often to stay smooth.
  const materialRef = React.useRef<React.ElementRef<typeof MeshTransmissionMaterial>>(null);
  const materialRefA = React.useRef<React.ElementRef<typeof MeshTransmissionMaterial>>(null);
  const materialRefB = React.useRef<React.ElementRef<typeof MeshTransmissionMaterial>>(null);
  /** Ambient spin, kept separately so the scrub rotation can be added to it absolutely. */
  const spin = React.useRef({ x: 0, y: 0, orbit: 0 });
  /** Captured on the first scrubbed frame so every camera move is measured from the preset. */
  const baseCamera = React.useRef<THREE.Vector3 | null>(null);

  // One geometry regardless of variant: `'twin'` renders it from two `<mesh>` positions rather
  // than building a second copy, so there is exactly one buffer to dispose either way.
  const geometry = React.useMemo(() => createBlobGeometry(variant), [variant]);
  const orbGeometry = React.useMemo(() => new THREE.SphereGeometry(1, 24, 20), []);

  const orbs = React.useMemo<readonly Orb[]>(() => {
    const layout = orbLayoutFor(variant, palette);

    return layout.map((item) => ({
      id: item.id,
      position: item.position,
      radius: item.radius,
      opacity: item.opacity,
      material: new THREE.MeshBasicMaterial({
        color: item.color,
        toneMapped: false,
        transparent: true,
        opacity: item.opacity,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    }));
  }, [variant, palette]);

  React.useEffect(() => () => geometry.dispose(), [geometry]);
  React.useEffect(() => () => orbGeometry.dispose(), [orbGeometry]);
  React.useEffect(
    () => () => {
      orbs.forEach((orb) => orb.material.dispose());
    },
    [orbs],
  );

  useWarmFrames(4);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas would paint once and sleep; without this the blob would
  // never respond to the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    if (reduced) return;
    const step = Math.min(delta, 0.05);

    // The ambient drift keeps running underneath the scrub — the two blend rather than replace.
    spin.current.y += step * budget.spin;
    spin.current.x += step * budget.spin * 0.35;
    spin.current.orbit -= step * budget.spin * 0.55;

    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    if (variant === 'twin') {
      // Mirrored yaw, shared tilt: the pair turns as one composition rather than two unrelated
      // blobs. Both start from the same spin/eased state, so there is no seam at progress 0.
      const blobA = blobRefA.current;
      if (blobA) {
        blobA.rotation.y = spin.current.y + eased * SCRUB_YAW;
        blobA.rotation.x = spin.current.x + eased * SCRUB_TILT;
      }
      const blobB = blobRefB.current;
      if (blobB) {
        blobB.rotation.y = -(spin.current.y + eased * SCRUB_YAW);
        blobB.rotation.x = spin.current.x + eased * SCRUB_TILT;
      }
    } else {
      const blob = blobRef.current;
      if (blob) {
        blob.rotation.y = spin.current.y + eased * SCRUB_YAW;
        blob.rotation.x = spin.current.x + eased * SCRUB_TILT;
      }
    }

    const orbit = orbitRef.current;
    if (orbit) {
      orbit.rotation.z = spin.current.orbit - eased * SCRUB_ORBIT_SPIN;
      // The cluster swells and drifts toward the glass, so there is more to refract at the end.
      orbit.position.z = ORBIT_Z + 0.85 * eased;
      orbit.scale.setScalar(1 + 0.3 * eased);
    }

    // Standalone hero: the drift above is the whole scene, exactly as before.
    if (!progress) return;

    // A slow arc: the camera rises, tracks left and closes in, always framing the sculpture.
    const camera = state.camera;
    if (!baseCamera.current) baseCamera.current = camera.position.clone();
    const base = baseCamera.current;
    camera.position.set(
      base.x - SCRUB_TRACK * eased,
      base.y + SCRUB_RISE * eased,
      base.z - SCRUB_DOLLY * eased,
    );
    camera.lookAt(0, 0, 0);

    // Calm clear glass -> dense, dispersive and molten. At progress 0 every one of these
    // evaluates to the declarative value below, so the hero is never altered. `'twin'` pushes
    // the same morph into both blobs' materials, so the pair changes as one glass, not two.
    if (variant === 'twin') {
      applyGlassScrub(materialRefA.current, eased, budget.distortion);
      applyGlassScrub(materialRefB.current, eased, budget.distortion);
    } else {
      applyGlassScrub(materialRef.current, eased, budget.distortion);
    }

    // Brighter cores feed the bloom pass, so the whole frame gains energy with the morph.
    for (let index = 0; index < orbs.length; index += 1) {
      const orb = orbs[index];
      orb.material.opacity = Math.min(1, orb.opacity * (1 + 0.4 * eased));
    }
  });

  return (
    <>
      <ambientLight intensity={0.45} />
      <directionalLight position={[5, 6, 4]} intensity={1.15} />
      <directionalLight position={[-6, -2, -4]} intensity={0.5} color={palette.glowB} />

      {/* Refraction subjects: the glass has something worth bending. */}
      <group ref={orbitRef} position={[0, 0, ORBIT_Z]}>
        {orbs.map((orb) => (
          <mesh
            key={orb.id}
            geometry={orbGeometry}
            material={orb.material}
            position={[orb.position[0], orb.position[1], orb.position[2]]}
            scale={orb.radius}
          />
        ))}
      </group>

      <Float
        enabled={!reduced}
        autoInvalidate
        speed={budget.floatSpeed}
        rotationIntensity={budget.floatAmount * 0.5}
        floatIntensity={budget.floatAmount}
        floatingRange={[-0.18, 0.18]}
      >
        {variant === 'twin' ? (
          // Two smaller blobs sharing the gap's orb cluster, rather than one sculpture with
          // satellites — same geometry buffer, same material recipe, mirrored positions.
          <>
            <mesh ref={blobRefA} geometry={geometry} scale={TWIN_SCALE} position={[-TWIN_OFFSET, 0, 0]}>
              <MeshTransmissionMaterial
                ref={materialRefA}
                samples={budget.samples}
                resolution={192}
                thickness={1.15}
                roughness={0.06}
                ior={1.42}
                chromaticAberration={0.3}
                anisotropicBlur={0.4}
                distortion={budget.distortion}
                distortionScale={0.4}
                temporalDistortion={reduced ? 0 : 0.16}
                color={palette.glass}
                background={palette.interior}
                attenuationDistance={2.6}
                attenuationColor={palette.attenuation}
              />
            </mesh>
            <mesh ref={blobRefB} geometry={geometry} scale={TWIN_SCALE} position={[TWIN_OFFSET, 0, 0]}>
              <MeshTransmissionMaterial
                ref={materialRefB}
                samples={budget.samples}
                resolution={192}
                thickness={1.15}
                roughness={0.06}
                ior={1.42}
                chromaticAberration={0.3}
                anisotropicBlur={0.4}
                distortion={budget.distortion}
                distortionScale={0.4}
                temporalDistortion={reduced ? 0 : 0.16}
                color={palette.glass}
                background={palette.interior}
                attenuationDistance={2.6}
                attenuationColor={palette.attenuation}
              />
            </mesh>
          </>
        ) : (
          <mesh ref={blobRef} geometry={geometry} scale={VARIANT_SCALE[variant]}>
            <MeshTransmissionMaterial
              ref={materialRef}
              samples={budget.samples}
              resolution={192}
              thickness={1.15}
              roughness={0.06}
              ior={1.42}
              chromaticAberration={0.3}
              anisotropicBlur={0.4}
              distortion={budget.distortion}
              distortionScale={0.4}
              temporalDistortion={reduced ? 0 : 0.16}
              color={palette.glass}
              background={palette.interior}
              attenuationDistance={2.6}
              attenuationColor={palette.attenuation}
            />
          </mesh>
        )}
      </Float>

      {/* Studio reflections built from emissive planes — no HDRI, no network. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={5} color="#ffffff" scale={[9, 3, 1]} position={[0, 6, -7]} />
        <Lightformer form="rect" intensity={3} color={palette.glowA} scale={[4, 6, 1]} position={[-7, 1, 2]} />
        <Lightformer form="rect" intensity={2.4} color={palette.glowB} scale={[4, 6, 1]} position={[7, -1, 1]} />
        <Lightformer form="circle" intensity={4} color={palette.glowC} scale={4} position={[2, -6, 3]} />
        <Lightformer form="ring" intensity={2} color="#ffffff" scale={7} position={[0, 0, -9]} />
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.22}
          luminanceSmoothing={0.45}
          radius={0.72}
          mipmapBlur
        />
      </EffectComposer>
    </>
  );
}

export interface GlassBlobProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Motion and cost budget. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. The whole palette — glass tint, glow orbs, studio lights — is derived from it. */
  color?: string;
  /** Force the frameloop. Omit: the scene stays on demand and drives its own frames while floating. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without
   * it the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` becomes the glass tint and the studio lights, `accent`
   * re-hues the side glows, `density` moves the intensity ladder, `speed` scales the float and
   * spin, and `background` sets the canvas clear colour. `variant` picks the sculpture itself —
   * `'organic'` (default) | `'faceted'` | `'twin'` | `'shard'` — see {@link BlobVariant}. All
   * optional — omit `params` and the scene renders exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * A hand-sculpted blob of thick glass drifting in a lightformer studio, refracting a cluster
 * of coloured glow orbs. Everything is procedural — the silhouette is a sum of sines evaluated
 * per vertex, the reflections come from emissive planes inside an `<Environment>`, and a single
 * subtle bloom pass lifts the highlights. No textures, no HDRIs, no network.
 *
 * Reduced motion holds the blob still on a fully lit, fully visible frame.
 *
 * `params.variant` swaps the sculpture itself, not just its colour — `'faceted'` is a low-poly
 * cut-gem with the displacement nearly flattened out, `'twin'` is two smaller blobs sharing one
 * orb cluster in the gap between them, and `'shard'` is an asymmetric, crystalline form with a
 * few large, separated orbs; `'organic'`, the default, is the original smooth form untouched.
 * See {@link BlobVariant}.
 *
 * **Inside `<Scene3DStory>` the scroll sculpts it.** Progress turns the blob through most of
 * a revolution while the camera arcs up and in, and at the same time the glass itself morphs —
 * denser, more distorted, more dispersive, its colour deepening — as the orb cluster inside
 * swells, brightens and drifts toward the surface. Calm at the top, molten at the bottom, and
 * exactly reversible. Standalone in a `<Hero3D>` there is no progress to read, and it drifts
 * as it always has.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <GlassBlob />
 * </section>
 *
 * @example
 * // Art-directed, and announced to screen readers.
 * <GlassBlob color="#22d3ee" intensity="high" ariaLabel="Floating glass sculpture" />
 *
 * @example
 * // Two smaller blobs sharing one cluster of orbs in the gap between them, instead of one
 * // sculpture with five satellites.
 * <GlassBlob color="#22d3ee" params={{ variant: 'twin' }} />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="GlassBlob" eager className="h-[85vh]" />
 */
export function GlassBlob({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = false,
  poster,
  onReady,
  params,
}: GlassBlobProps) {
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
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#6d5efc' });
  // `scaleMotion` returns the ORIGINAL budget object when speed is 1, so the unparameterised
  // scene keeps the identity `<GlassBlobContents>` used to receive and rebuilds nothing.
  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(
    () => buildPalette(brand, accent, variant),
    [brand, accent, variant],
  );
  // `variant` doubles as the reserved tone name (consumed above, by buildPalette) OR one of this
  // scene's own sculpture forms — never both. Unrecognised or absent (including the tone names
  // themselves) resolves to 'organic', the original form, unchanged.
  const sculptureVariant = pickVariant(variant, BLOB_VARIANTS);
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
      camera={{ position: [0, 0, 5.4], fov: 42 }}
    >
      <SceneBackground color={background} />
      <GlassBlobContents
        budget={budget}
        palette={palette}
        variant={sculptureVariant}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default GlassBlob;
