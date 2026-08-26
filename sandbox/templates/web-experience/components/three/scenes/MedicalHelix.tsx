'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { ContactShadows, Environment, Lightformer } from '@react-three/drei';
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

/** Motion + cost budget. `subtle` is a slow, sparse strand; `high` is a dense, lively one. */
interface Budget {
  /** Base pairs (rungs) along the strand — the whole ladder is two instanced draw calls. */
  readonly pairs: number;
  /** Bonded satellites on the `'molecule'` variant's shell. */
  readonly satellites: number;
  /** Electrons carried by EACH orbit ring. */
  readonly electrons: number;
  /** Ambient rotation of the whole helix about its own axis, radians per second. */
  readonly turnRate: number;
  /** Electron orbital rate, radians per second, before each ring's own multiplier. */
  readonly electronRate: number;
  /** Speed of the travelling pulse wave (`'pulse'` variant only), cycles per second. */
  readonly pulseRate: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { pairs: 10, satellites: 6, electrons: 3, turnRate: 0.16, electronRate: 0.55, pulseRate: 0.45, bloom: 0.36 },
  medium: { pairs: 15, satellites: 10, electrons: 4, turnRate: 0.24, electronRate: 0.8, pulseRate: 0.65, bloom: 0.56 },
  high: { pairs: 20, satellites: 14, electrons: 6, turnRate: 0.34, electronRate: 1.05, pulseRate: 0.9, bloom: 0.82 },
};

/** Rate-like budget fields `speed` scales. Never a count — that is `density`'s job. */
const MOTION_KEYS = ['turnRate', 'electronRate', 'pulseRate'] as const;

/** What stands at the centre. `params.variant` selects it. */
type HelixVariant = 'dna' | 'molecule' | 'pulse';

const HELIX_VARIANTS: readonly HelixVariant[] = ['dna', 'molecule', 'pulse'];

/** Rotation axes reused every frame — never allocate a fresh `Vector3` inside `useFrame`. */
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);
/** Cylinders point +Y by default; every rung/bond is re-oriented off this. */
const UP = new THREE.Vector3(0, 1, 0);

// ── DNA / pulse geometry ────────────────────────────────────────────────────────────────────
/** Radians of twist between consecutive base pairs — a touch tighter than real B-DNA (36°). */
const ANGLE_STEP = 0.58;
/** World units of rise between consecutive base pairs at rest. */
const PITCH_STEP_REST = 0.09;
const PITCH_STEP_OPEN = 0.15;
const RADIUS_REST = 0.34;
const RADIUS_OPEN = 0.56;
const SPHERE_RADIUS = 0.052;
const RUNG_THICKNESS = 0.02;

// ── Molecule geometry ───────────────────────────────────────────────────────────────────────
const MOLECULE_BOND_RADIUS = 3.2 * SPHERE_RADIUS;
const NUCLEUS_RADIUS = 0.14;

// ── Electron orbit rings (shared by every variant) ─────────────────────────────────────────
const ELECTRON_RADIUS = [1.05, 1.4] as const;
const ELECTRON_INCLINATION = [Math.PI / 5, -Math.PI / 6.5] as const;
const ELECTRON_TUBE = 0.012;
const ELECTRON_SCALE = 0.055;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both ends of the scrub so nothing snaps at the top or bottom. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the strand is laid out identically on every render and machine. */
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
  const azimuth = lerp(0.5, -0.65, t);
  const radius = lerp(4.2, 3.1, t);
  position.set(Math.sin(azimuth) * radius, lerp(0.3, 1.5, t), Math.cos(azimuth) * radius);
  target.set(0, lerp(0, 0.7, t), 0);
}

/** Resolved once at module scope so the canvas preset and progress 0 are the same shot. */
const START_POSITION = new THREE.Vector3();
const START_TARGET = new THREE.Vector3();
sampleOrbit(0, START_POSITION, START_TARGET);

interface Palette {
  /** Strand A / bond colour. */
  readonly strandA: THREE.Color;
  /** Strand B — a distinct swatch so the double helix reads as two strands, not one thick rope. */
  readonly strandB: THREE.Color;
  /** Rung colour A — the "coded" alternate. */
  readonly codeA: THREE.Color;
  /** Rung colour B. */
  readonly codeB: THREE.Color;
  /** What the ladder ramps toward as the scrub proceeds / the pulse passes. */
  readonly hot: THREE.Color;
  /** Electron / satellite emissive tint. */
  readonly electron: THREE.Color;
  /** Central atom, for the `'molecule'` variant. */
  readonly nucleus: THREE.Color;
  readonly rim: THREE.Color;
  readonly floor: THREE.Color;
}

/** Derive the whole readout — strands, rungs, electrons, floor — from one brand colour. */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    strandA: at(0, Math.min(1, hsl.s + 0.1), 0.56),
    strandB: at(-0.1, Math.min(1, hsl.s + 0.05), 0.62),
    codeA: at(0.04, Math.min(1, hsl.s + 0.2), 0.6),
    codeB: at(-0.16, Math.min(1, hsl.s + 0.1), 0.5),
    hot: at(0.5, Math.min(1, hsl.s + 0.3), 0.62),
    electron: at(0.12, Math.min(1, hsl.s + 0.3), 0.68),
    nucleus: at(0.02, Math.min(1, hsl.s + 0.25), 0.7),
    rim: at(-0.08, Math.min(1, hsl.s + 0.15), 0.5),
    floor: at(-0.02, hsl.s * 0.3, 0.035),
  };
}

// ── Layout ───────────────────────────────────────────────────────────────────────────────────

interface StrandLayout {
  /** Total base pairs. */
  readonly count: number;
}

/** Fibonacci-sphere directions — an even spread with no seeded randomness required. */
function fibonacciDirections(count: number): readonly THREE.Vector3[] {
  const golden = Math.PI * (3 - Math.sqrt(5));
  const points: THREE.Vector3[] = [];
  for (let i = 0; i < count; i += 1) {
    const y = count <= 1 ? 0 : 1 - (i / (count - 1)) * 2;
    const radius = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    points.push(new THREE.Vector3(Math.cos(theta) * radius, y, Math.sin(theta) * radius));
  }
  return points;
}

/** Per-electron layout: which ring, its angle and a small size jitter. */
interface ElectronSlot {
  readonly ring: number;
  readonly angle: number;
  readonly scale: number;
}

function createElectrons(perRing: number): readonly ElectronSlot[] {
  const rng = makeRng(0x51de11);
  const slots: ElectronSlot[] = [];
  for (let ring = 0; ring < ELECTRON_RADIUS.length; ring += 1) {
    for (let i = 0; i < perRing; i += 1) {
      slots.push({ ring, angle: (i / perRing) * Math.PI * 2, scale: 0.75 + rng() * 0.5 });
    }
  }
  return slots;
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The environment probe and the contact shadow each need a real frame before they are correct,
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
  variant: HelixVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function MedicalHelixContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const strandRef = React.useRef<THREE.InstancedMesh>(null);
  const rungRef = React.useRef<THREE.InstancedMesh>(null);
  const bondRef = React.useRef<THREE.InstancedMesh>(null);
  const electronRef = React.useRef<THREE.InstancedMesh>(null);
  const ringRefs = React.useRef<Array<THREE.Mesh | null>>([]);
  const helixGroupRef = React.useRef<THREE.Group>(null);
  const nucleusRef = React.useRef<THREE.Mesh>(null);
  const nucleusLightRef = React.useRef<THREE.PointLight>(null);
  const clock = React.useRef(3.4);

  const camera = useThree((state) => state.camera);
  const layout = React.useMemo<StrandLayout>(() => ({ count: budget.pairs }), [budget.pairs]);
  const electrons = React.useMemo(() => createElectrons(budget.electrons), [budget.electrons]);
  // Sized off the density ladder like every other count in the scene — a hard-coded 10 here made
  // `'molecule'` the one variant that silently ignored `params.density`.
  const moleculeDirections = React.useMemo(
    () => fibonacciDirections(budget.satellites),
    [budget.satellites],
  );

  const sphereGeometry = React.useMemo(() => new THREE.IcosahedronGeometry(SPHERE_RADIUS, 2), []);
  const rungGeometry = React.useMemo(
    () => new THREE.CylinderGeometry(RUNG_THICKNESS, RUNG_THICKNESS, 1, 10, 1, true),
    [],
  );
  const nucleusGeometry = React.useMemo(() => new THREE.IcosahedronGeometry(NUCLEUS_RADIUS, 3), []);
  const bondGeometry = React.useMemo(
    () => new THREE.CylinderGeometry(MOLECULE_BOND_RADIUS, MOLECULE_BOND_RADIUS, 1, 8, 1, true),
    [],
  );
  const electronGeometry = React.useMemo(() => new THREE.IcosahedronGeometry(ELECTRON_SCALE, 1), []);
  const ringGeometry = React.useMemo(() => new THREE.TorusGeometry(1, ELECTRON_TUBE, 8, 56), []);
  const floorGeometry = React.useMemo(() => new THREE.CircleGeometry(3.6, 48), []);

  const strandMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.24,
        metalness: 0.3,
        emissiveIntensity: 0.28,
      }),
    [],
  );
  const rungMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.3,
        metalness: 0.15,
        emissiveIntensity: 0.55,
      }),
    [],
  );
  const nucleusMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.nucleus,
        roughness: 0.18,
        metalness: 0.15,
        emissive: palette.nucleus,
        emissiveIntensity: 1.05,
        toneMapped: false,
      }),
    [palette],
  );
  const bondMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.strandA,
        roughness: 0.3,
        metalness: 0.2,
        emissive: palette.strandA,
        emissiveIntensity: 0.2,
      }),
    [palette],
  );
  const electronMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.electron,
        roughness: 0.22,
        metalness: 0.35,
        emissive: palette.electron,
        emissiveIntensity: 0.85,
      }),
    [palette],
  );
  const ringMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.electron,
        roughness: 0.35,
        metalness: 0.4,
        emissive: palette.electron,
        emissiveIntensity: 0.42,
      }),
    [palette],
  );
  const floorMaterial = React.useMemo(
    () => new THREE.MeshStandardMaterial({ color: palette.floor, roughness: 0.95, metalness: 0.05 }),
    [palette],
  );

  React.useEffect(
    () => () => {
      [
        sphereGeometry,
        rungGeometry,
        nucleusGeometry,
        bondGeometry,
        electronGeometry,
        ringGeometry,
        floorGeometry,
      ].forEach((item) => item.dispose());
      [
        strandMaterial,
        rungMaterial,
        nucleusMaterial,
        bondMaterial,
        electronMaterial,
        ringMaterial,
        floorMaterial,
      ].forEach((item) => item.dispose());
    },
    [
      sphereGeometry,
      rungGeometry,
      nucleusGeometry,
      bondGeometry,
      electronGeometry,
      ringGeometry,
      floorGeometry,
      strandMaterial,
      rungMaterial,
      nucleusMaterial,
      bondMaterial,
      electronMaterial,
      ringMaterial,
      floorMaterial,
    ],
  );

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      qTilt: new THREE.Quaternion(),
      position: new THREE.Vector3(),
      positionA: new THREE.Vector3(),
      positionB: new THREE.Vector3(),
      direction: new THREE.Vector3(),
      point: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      color: new THREE.Color(),
      cameraPosition: new THREE.Vector3(),
      cameraTarget: new THREE.Vector3(),
    }),
    [],
  );

  // Per-instance colour arrays, rewritten every frame: the rung colour IS the read-out, so it
  // has to travel with the scrub and the pulse rather than being baked once.
  const strandColorArray = React.useMemo(() => new Float32Array(layout.count * 2 * 3), [layout.count]);
  const rungColorArray = React.useMemo(() => new Float32Array(layout.count * 3), [layout.count]);

  React.useLayoutEffect(() => {
    const strandMesh = strandRef.current;
    if (strandMesh) {
      strandMesh.instanceColor = new THREE.InstancedBufferAttribute(strandColorArray, 3);
      strandMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    }
    const rungMesh = rungRef.current;
    if (rungMesh) {
      rungMesh.instanceColor = new THREE.InstancedBufferAttribute(rungColorArray, 3);
      rungMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    }
  }, [strandColorArray, rungColorArray]);

  /**
   * Plot the double helix for one moment: `open` is the scrub (0 = resting pitch/radius, 1 =
   * fully unwound and extended) and `pulseY` is the travelling wave's current height, used only
   * by the `'pulse'` variant. Writes every strand sphere and every rung in place.
   */
  const plotHelix = React.useCallback(
    (time: number, open: number, pulseY: number) => {
      const strandMesh = strandRef.current;
      const rungMesh = rungRef.current;
      if (!strandMesh || !rungMesh) return;

      const pitch = lerp(PITCH_STEP_REST, PITCH_STEP_OPEN, open);
      const radius = lerp(RADIUS_REST, RADIUS_OPEN, open);
      const totalHeight = (layout.count - 1) * pitch;
      const twist = time * budget.turnRate;

      for (let i = 0; i < layout.count; i += 1) {
        const angle = i * ANGLE_STEP + twist;
        const y = i * pitch - totalHeight / 2;

        scratch.positionA.set(Math.cos(angle) * radius, y, Math.sin(angle) * radius);
        scratch.positionB.set(
          Math.cos(angle + Math.PI) * radius,
          y,
          Math.sin(angle + Math.PI) * radius,
        );

        scratch.scale.setScalar(1);
        scratch.matrix.compose(scratch.positionA, scratch.quaternion, scratch.scale);
        strandMesh.setMatrixAt(i * 2, scratch.matrix);
        scratch.matrix.compose(scratch.positionB, scratch.quaternion, scratch.scale);
        strandMesh.setMatrixAt(i * 2 + 1, scratch.matrix);

        scratch.color.copy(palette.strandA);
        strandColorArray[i * 6] = scratch.color.r;
        strandColorArray[i * 6 + 1] = scratch.color.g;
        strandColorArray[i * 6 + 2] = scratch.color.b;
        scratch.color.copy(palette.strandB);
        strandColorArray[i * 6 + 3] = scratch.color.r;
        strandColorArray[i * 6 + 4] = scratch.color.g;
        strandColorArray[i * 6 + 5] = scratch.color.b;

        // Orient the rung along the strand-to-strand direction, and scale its length to match.
        scratch.direction.subVectors(scratch.positionB, scratch.positionA);
        const span = Math.max(scratch.direction.length(), 1e-4);
        scratch.direction.multiplyScalar(1 / span);
        scratch.quaternion.setFromUnitVectors(UP, scratch.direction);
        scratch.position.addVectors(scratch.positionA, scratch.positionB).multiplyScalar(0.5);
        scratch.scale.set(1, span, 1);
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        rungMesh.setMatrixAt(i, scratch.matrix);

        // Coded ladder: alternating base colour, ramped toward `hot` by the scroll and, on the
        // `'pulse'` variant, by proximity to the travelling wave.
        const wave = variant === 'pulse' ? Math.exp(-Math.pow((y - pulseY) * 3.4, 2)) : 0;
        scratch.color.copy(i % 2 === 0 ? palette.codeA : palette.codeB);
        scratch.color.lerp(palette.hot, clamp01(open * 0.7 + wave));
        rungColorArray[i * 3] = scratch.color.r;
        rungColorArray[i * 3 + 1] = scratch.color.g;
        rungColorArray[i * 3 + 2] = scratch.color.b;
      }

      strandMesh.instanceMatrix.needsUpdate = true;
      rungMesh.instanceMatrix.needsUpdate = true;
      if (strandMesh.instanceColor) strandMesh.instanceColor.needsUpdate = true;
      if (rungMesh.instanceColor) rungMesh.instanceColor.needsUpdate = true;
    },
    [budget.turnRate, layout.count, palette, rungColorArray, scratch, strandColorArray, variant],
  );

  /** Plot the `'molecule'` variant: bonds from the centre atom to a fibonacci-sphere shell. */
  const plotMolecule = React.useCallback(
    (open: number) => {
      const bondMesh = bondRef.current;
      if (!bondMesh) return;

      const reach = lerp(0.55, 0.95, open);
      for (let i = 0; i < moleculeDirections.length; i += 1) {
        const direction = moleculeDirections[i];
        if (!direction) continue;
        scratch.positionB.copy(direction).multiplyScalar(reach);
        scratch.direction.copy(direction);
        scratch.quaternion.setFromUnitVectors(UP, scratch.direction);
        scratch.position.copy(scratch.positionB).multiplyScalar(0.5);
        scratch.scale.set(1, reach, 1);
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        bondMesh.setMatrixAt(i, scratch.matrix);
      }
      bondMesh.instanceMatrix.needsUpdate = true;
    },
    [moleculeDirections, scratch],
  );

  /**
   * Plot both electron rings for one moment `time`. Shared between the pre-paint layout effect
   * (so reduced motion freezes on a correctly oriented frame, not the JSX default) and every
   * `useFrame` tick, so there is exactly one place that computes this pose.
   */
  const plotElectrons = React.useCallback(
    (time: number) => {
      const electronMesh = electronRef.current;
      for (let ring = 0; ring < ELECTRON_RADIUS.length; ring += 1) {
        const radius = ELECTRON_RADIUS[ring] ?? 1;
        const inclination = ELECTRON_INCLINATION[ring] ?? 0;
        scratch.qTilt.setFromAxisAngle(AXIS_X, inclination);
        const yaw = time * budget.turnRate * (ring === 0 ? 0.22 : -0.16);
        scratch.quaternion.setFromAxisAngle(AXIS_Y, yaw).multiply(scratch.qTilt);

        const ringMesh = ringRefs.current[ring];
        if (ringMesh) {
          ringMesh.quaternion.copy(scratch.quaternion);
          ringMesh.scale.setScalar(radius);
        }

        if (electronMesh) {
          for (let e = 0; e < electrons.length; e += 1) {
            const slot = electrons[e];
            if (!slot || slot.ring !== ring) continue;
            const angle = slot.angle + time * budget.electronRate * (ring === 0 ? 1 : -0.72);
            scratch.point.set(Math.cos(angle), 0, Math.sin(angle)).multiplyScalar(radius);
            scratch.point.applyQuaternion(scratch.quaternion);
            scratch.scale.setScalar(slot.scale);
            scratch.matrix.compose(scratch.point, IDENTITY_QUATERNION, scratch.scale);
            electronMesh.setMatrixAt(e, scratch.matrix);
          }
        }
      }
      if (electronMesh) electronMesh.instanceMatrix.needsUpdate = true;
    },
    [budget.electronRate, budget.turnRate, electrons, scratch],
  );

  // Plot before the first paint, so there is never a frame of stacked unit spheres at the origin
  // and reduced motion freezes on a complete, correctly oriented pose.
  React.useLayoutEffect(() => {
    plotHelix(clock.current, 0, -10);
    plotMolecule(0);
    plotElectrons(clock.current);
  }, [plotHelix, plotMolecule, plotElectrons]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the helix would never
  // answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effects already plotted: resting pitch and
    // radius, no twist, fully lit and completely still.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const time = clock.current;
    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    if (variant === 'molecule') {
      plotMolecule(eased);
      const nucleus = nucleusRef.current;
      if (nucleus) nucleus.scale.setScalar(1 + Math.sin(time * budget.turnRate * 3) * 0.05);
    } else {
      // A slow patrol standing alone; a full traverse top-to-bottom while scrolling, so the
      // pulse reads as "still measuring" at rest and "the update sweeping through" on scroll.
      const totalHeight = (layout.count - 1) * lerp(PITCH_STEP_REST, PITCH_STEP_OPEN, eased);
      const patrol = ((time * budget.pulseRate * 0.6) % 1) * 2 - 1;
      const pulseY = progress
        ? lerp(totalHeight / 2 + 0.4, -totalHeight / 2 - 0.4, eased)
        : patrol * (totalHeight / 2 + 0.3);
      plotHelix(time, eased, pulseY);
    }

    const helixGroup = helixGroupRef.current;
    if (helixGroup) helixGroup.rotation.y = time * budget.turnRate * 0.15;

    const nucleusLight = nucleusLightRef.current;
    if (nucleusLight) nucleusLight.intensity = 2.2 + eased * 2.4;

    // Electron rings: two inclined tori that slowly precess about the vertical axis, each
    // carrying a handful of bright electrons riding the exact same orientation, so they never
    // drift off their track.
    plotElectrons(time);

    // Standalone hero: the ambient loop above is the whole performance, camera untouched.
    if (!progress) return;

    sampleOrbit(clampProgress(readProgress()), scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      {/* Just enough haze to sink the floor edge behind the helix. */}
      <fog attach="fog" args={[palette.floor, 5.5, 16]} />

      <ambientLight intensity={0.38} />
      <hemisphereLight intensity={0.42} color={palette.rim} groundColor={palette.floor} />
      <directionalLight position={[3, 5, 4]} intensity={1.15} />
      <directionalLight position={[-4, 3, -3]} intensity={0.5} color={palette.rim} />
      <pointLight
        ref={nucleusLightRef}
        position={[0, 0.4, 0]}
        intensity={2.2}
        distance={5}
        color={palette.nucleus}
      />

      <group ref={helixGroupRef}>
        {variant !== 'molecule' ? (
          <>
            {/* Both strands, phase-offset by π, in one instanced draw call. */}
            <instancedMesh
              ref={strandRef}
              args={[undefined, undefined, Math.max(layout.count * 2, 1)]}
              geometry={sphereGeometry}
              material={strandMaterial}
              frustumCulled={false}
            />
            {/* Every rung, oriented and scaled per pair, also one draw call. */}
            <instancedMesh
              ref={rungRef}
              args={[undefined, undefined, Math.max(layout.count, 1)]}
              geometry={rungGeometry}
              material={rungMaterial}
              frustumCulled={false}
            />
          </>
        ) : (
          <>
            <mesh ref={nucleusRef} geometry={nucleusGeometry} material={nucleusMaterial} />
            <instancedMesh
              ref={bondRef}
              args={[undefined, undefined, Math.max(moleculeDirections.length, 1)]}
              geometry={bondGeometry}
              material={bondMaterial}
              frustumCulled={false}
            />
            {moleculeDirections.map((direction, index) => (
              <mesh
                key={index}
                geometry={sphereGeometry}
                material={strandMaterial}
                position={[direction.x * 0.9, direction.y * 0.9, direction.z * 0.9]}
                scale={1.15}
              />
            ))}
          </>
        )}
      </group>

      {/* Electron orbit rings — inclined, slowly precessing; `plotElectrons` poses both meshes
          every frame so a ring and its electrons are always the same orientation. */}
      {ELECTRON_RADIUS.map((_, index) => (
        <mesh
          key={index}
          ref={(mesh) => {
            ringRefs.current[index] = mesh;
          }}
          geometry={ringGeometry}
          material={ringMaterial}
        />
      ))}
      <instancedMesh
        ref={electronRef}
        args={[undefined, undefined, Math.max(electrons.length, 1)]}
        geometry={electronGeometry}
        material={electronMaterial}
        frustumCulled={false}
      />

      <mesh geometry={floorGeometry} material={floorMaterial} position={[0, -1.05, 0]} rotation={[-Math.PI / 2, 0, 0]} />

      <ContactShadows
        position={[0, -1.04, 0]}
        scale={3.6}
        opacity={0.45}
        blur={2.4}
        far={2.6}
        resolution={256}
        color="#000000"
      />

      {/* Lab softboxes built from emissive planes — no HDRI, no network. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={4.2} color="#ffffff" scale={[7, 4, 1]} position={[0, 5, 4]} />
        <Lightformer form="rect" intensity={2.6} color={palette.electron} scale={[3, 6, 1]} position={[-4.5, 2, 1]} />
        <Lightformer form="rect" intensity={2} color={palette.hot} scale={[3, 6, 1]} position={[4.5, 2, -1]} />
        <Lightformer form="rect" intensity={1.1} color="#ffffff" scale={[5, 2, 1]} position={[0, -3, 3]} />
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.46}
          luminanceSmoothing={0.42}
          radius={0.7}
          mipmapBlur
        />
      </EffectComposer>
    </>
  );
}

/** A fixed identity — electrons carry no per-instance rotation, so this is never mutated. */
const IDENTITY_QUATERNION = new THREE.Quaternion();

export interface MedicalHelixProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Base-pair count, electron count and bloom. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the strands, the rungs, the electrons and the nucleus. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the helix turns and the electrons orbit. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the strands and rungs, `accent` re-hues the
   * electrons, `density` sets the base-pair, bonded-satellite and electron counts, `speed` sets the turn/orbit/pulse
   * rate, and `variant` picks the hero object: `'dna'` (default, a double helix), `'molecule'`
   * (a central atom with bonded satellites on a fibonacci sphere) or `'pulse'` (the helix plus a
   * travelling emissive wave, ECG-like).
   */
  params?: SceneParams;
}

/**
 * **A double helix, standing.** Two strands of instanced spheres on phase-offset helical paths,
 * bridged by instanced rungs oriented strand-to-strand with `Quaternion.setFromUnitVectors` — the
 * base pairs alternate between two palette swatches so the ladder reads as coded information, not
 * a plain twisted rope. Two inclined orbit rings carry a handful of bright electrons around it.
 * Both strands are one instanced draw call; every rung is another.
 *
 * Entirely procedural: instanced icosahedra and open-ended cylinders, oriented and scaled per
 * instance in `useFrame`. No model, no texture, no HDRI, no network.
 *
 * Reduced motion parks the helix at its resting pitch and radius, untwisted, fully lit and
 * completely still.
 *
 * **Inside `<Scene3DStory>` the scroll unwinds it.** Progress grows both the pitch and the
 * radius, so the ladder visibly stretches and opens, while the rung colours ramp from the coded
 * resting palette toward a hot accent and the camera dollies up the axis. Scroll back and it
 * re-winds to exactly the resting strand it started as.
 *
 * Use it for healthcare, clinics, biotech, pharma, labs, dental and wellness brands.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <MedicalHelix />
 * </section>
 *
 * @example
 * // Brand-tinted, densely coded, and announced to screen readers.
 * <MedicalHelix
 *   params={{ primary: '#06b6d4', density: 'dense', speed: 'energetic', variant: 'pulse' }}
 *   ariaLabel="A DNA helix with a travelling pulse of light"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="MedicalHelix" params={{ primary: '#06b6d4', variant: 'molecule' }} className="h-[75vh]" />
 */
export function MedicalHelix({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: MedicalHelixProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#06b6d4' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  const helixVariant = pickVariant(variant, HELIX_VARIANTS);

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
        far: 60,
      }}
    >
      <SceneBackground color={background} />
      <MedicalHelixContents
        budget={budget}
        palette={palette}
        variant={helixVariant}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default MedicalHelix;
