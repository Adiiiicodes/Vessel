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

/** Motion + cost budget. `subtle` is two quiet orbits, `high` is a full curriculum. */
interface Budget {
  /** Orbit rings around the stack. Two at `subtle`, three from `medium` up. */
  readonly rings: number;
  /** Satellites carried by EACH ring — the whole field is one instanced draw call. */
  readonly satellites: number;
  /** Base orbital rate, radians per second, before each ring's own multiplier. */
  readonly orbitRate: number;
  /** Idea-core breathing rate, cycles per second. */
  readonly breathe: number;
  /** Ambient sway of the hero object (book stack / nucleus / mortarboard), radians per second. */
  readonly sway: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { rings: 2, satellites: 4, orbitRate: 0.22, breathe: 0.5, sway: 0.06, bloom: 0.34 },
  medium: { rings: 3, satellites: 6, orbitRate: 0.3, breathe: 0.65, sway: 0.09, bloom: 0.52 },
  high: { rings: 3, satellites: 9, orbitRate: 0.4, breathe: 0.85, sway: 0.13, bloom: 0.76 },
};

/** Rate-like budget fields `speed` scales. Never `rings`/`satellites` — that is `density`'s job. */
const MOTION_KEYS = ['orbitRate', 'breathe', 'sway'] as const;

/** Which hero object takes the centre. `params.variant` selects it. */
type OrbitVariant = 'library' | 'atom' | 'graduation';

const ORBIT_VARIANTS: readonly OrbitVariant[] = ['library', 'atom', 'graduation'];

/** Everything is measured off the centre of the stack. */
const CORE_Y = 0;
/** Radius of the small emissive "idea" core lighting the stack from within. */
const CORE_RADIUS = 0.1;

// ── Library variant: a stack of books with a hinged top cover ─────────────────────────────────
const BOOK_COUNT = 5;
const BOOK_WIDTH = 0.66;
const BOOK_DEPTH = 0.46;
const BOOK_THICKNESS = 0.085;
const BOOK_CORNER = 0.035;
const SPINE_WIDTH = 0.065;
const STACK_BASE_Y = CORE_Y - (BOOK_COUNT * BOOK_THICKNESS) / 2;
/** How far the top cover swings open at full scroll — a real hinge, not a fade. */
const HINGE_OPEN = Math.PI * 0.58;

// ── Atom variant: a nucleus of clustered spheres ───────────────────────────────────────────────
const NUCLEUS_COUNT = 7;
const NUCLEUS_REST_RADIUS = 0.09;
const NUCLEUS_OPEN_RADIUS = 0.26;

// ── Graduation variant: a mortarboard with a beaded tassel ────────────────────────────────────
const BOARD_SIZE = 0.58;
const BOARD_THICKNESS = 0.045;
const DOME_RADIUS = 0.2;
const BOARD_Y = CORE_Y + DOME_RADIUS * 0.55;
const BOARD_CORNER = (BOARD_SIZE / 2) * Math.SQRT2;
const BOARD_TILT_OPEN = Math.PI * 0.16;
const TASSEL_COUNT = 6;
const TASSEL_LENGTH = 0.4;
const TASSEL_BOW = 0.05;

/** Rotation axes reused every frame — never allocate a fresh `Vector3` inside `useFrame`. */
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Y = new THREE.Vector3(0, 1, 0);

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both ends of the scrub so nothing snaps at the top or bottom. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the orbit is laid out identically on every render and machine. */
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
  const azimuth = lerp(0.62, -0.18, t);
  const radius = lerp(5.6, 3.7, t);
  position.set(Math.sin(azimuth) * radius, lerp(2.0, 1.05, t), Math.cos(azimuth) * radius);
  target.set(0, lerp(0.05, 0.32, t), 0);
}

/** Resolved once at module scope so the canvas preset and progress 0 are the same shot. */
const START_POSITION = new THREE.Vector3();
const START_TARGET = new THREE.Vector3();
sampleOrbit(0, START_POSITION, START_TARGET);

interface Palette {
  /** Primary book / mortarboard cover colour. */
  readonly cover: THREE.Color;
  /** Alternate cover tone, so the stack is not one flat slab of colour. */
  readonly coverAlt: THREE.Color;
  /** The contrasting spine block / board edge — carries the accent. */
  readonly spine: THREE.Color;
  /** Page-edge cream, tinted just enough to belong to the palette. */
  readonly page: THREE.Color;
  /** The idea core and its light. */
  readonly core: THREE.Color;
  /** Orbit ring emissive tint. */
  readonly ring: THREE.Color;
  /** Satellite emissive tint — the accent-leaning swatch. */
  readonly satellite: THREE.Color;
  /** Floor and fog. */
  readonly floor: THREE.Color;
  readonly rim: THREE.Color;
}

/** Derive the whole scene — books, core, rings, satellites, floor — from one brand colour. */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    cover: at(0, Math.min(1, hsl.s + 0.08), 0.42),
    coverAlt: at(-0.07, hsl.s * 0.85, 0.3),
    spine: at(0.1, Math.min(1, hsl.s + 0.28), 0.58),
    page: at(-0.02, hsl.s * 0.12, 0.86),
    core: at(0.06, Math.min(1, hsl.s + 0.3), 0.68),
    ring: at(0.03, Math.min(1, hsl.s + 0.2), 0.6),
    satellite: at(0.1, Math.min(1, hsl.s + 0.3), 0.66),
    floor: at(-0.03, hsl.s * 0.3, 0.04),
    rim: at(-0.08, Math.min(1, hsl.s + 0.15), 0.5),
  };
}

// ── Geometry ─────────────────────────────────────────────────────────────────────────────────

/**
 * A book cover: a rounded-rectangle profile extruded into a thin slab, centred on its own
 * thickness so stacking is a plain `y = index * thickness` and the top cover pivots cleanly
 * about its own edge.
 */
function createBookGeometry(width: number, depth: number, thickness: number, radius: number): THREE.BufferGeometry {
  const halfW = width / 2;
  const halfD = depth / 2;
  const r = Math.min(radius, Math.min(halfW, halfD) * 0.6);
  const shape = new THREE.Shape();
  shape.moveTo(-halfW + r, -halfD);
  shape.lineTo(halfW - r, -halfD);
  shape.quadraticCurveTo(halfW, -halfD, halfW, -halfD + r);
  shape.lineTo(halfW, halfD - r);
  shape.quadraticCurveTo(halfW, halfD, halfW - r, halfD);
  shape.lineTo(-halfW + r, halfD);
  shape.quadraticCurveTo(-halfW, halfD, -halfW, halfD - r);
  shape.lineTo(-halfW, -halfD + r);
  shape.quadraticCurveTo(-halfW, -halfD, -halfW + r, -halfD);

  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: false,
    curveSegments: 6,
    steps: 1,
  });
  // Extrusion runs along +Z; stand it flat so +Y is the stacking axis, then centre it so a
  // book's own origin sits on its mid-thickness rather than its underside.
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(0, -thickness / 2, 0);
  geometry.computeVertexNormals();
  return geometry;
}

/** A satellite that reads as a tiny book or tablet: the same rounded slab, scaled right down. */
function createSatelliteBookGeometry(): THREE.BufferGeometry {
  return createBookGeometry(0.16, 0.11, 0.03, 0.018);
}

interface RingConfig {
  /** Resting and fully-open radius, in world units — the scrub lerps between them. */
  readonly radiusRest: number;
  readonly radiusOpen: number;
  /** Resting and fully-open tilt off horizontal, in radians. */
  readonly inclinationRest: number;
  readonly inclinationOpen: number;
  /** Static azimuthal offset, so rings don't all share one tilt axis. */
  readonly yaw: number;
  /** Relative orbital speed multiplier for this ring. */
  readonly rateMul: number;
  readonly phase: number;
}

/** Lay out the orbit rings. Deterministic — only the phase and rate vary per ring, never the count. */
function createRings(count: number): readonly RingConfig[] {
  const rng = makeRng(0x0e5c1a);
  const rings: RingConfig[] = [];
  for (let i = 0; i < count; i += 1) {
    const radiusRest = 1.05 + i * 0.34;
    rings.push({
      radiusRest,
      radiusOpen: radiusRest + 0.58 + i * 0.14,
      inclinationRest: Math.PI / 9 + i * 0.16 + rng() * 0.05,
      inclinationOpen: Math.PI / 9 + i * 0.16 + 0.46 + rng() * 0.08,
      yaw: (i * Math.PI) / 2.6 + rng() * 0.4,
      rateMul: 0.72 + i * 0.24 + rng() * 0.1,
      phase: rng() * Math.PI * 2,
    });
  }
  return rings;
}

interface SatelliteSlot {
  readonly ring: number;
  readonly angle: number;
  readonly scale: number;
  readonly spinRate: number;
  readonly spinPhase: number;
}

/** Yaw jitter for every book but the top one — deterministic, so the stack never reshuffles. */
function createBookYaws(count: number): readonly number[] {
  const rng = makeRng(0x9911);
  return Array.from({ length: count }, () => (rng() - 0.5) * 0.4);
}

/** Even angles per ring, with only size and tumble-phase jittered. */
function createSatellites(ringCount: number, perRing: number): readonly SatelliteSlot[] {
  const rng = makeRng(0x3c9f21);
  const slots: SatelliteSlot[] = [];
  for (let r = 0; r < ringCount; r += 1) {
    for (let s = 0; s < perRing; s += 1) {
      slots.push({
        ring: r,
        angle: (s / perRing) * Math.PI * 2,
        scale: 0.72 + rng() * 0.5,
        spinRate: 0.8 + rng() * 1.1,
        spinPhase: rng() * Math.PI * 2,
      });
    }
  }
  return slots;
}

interface NucleusSlot {
  readonly direction: THREE.Vector3;
  readonly scale: number;
  readonly phase: number;
}

/** A tight cluster of nucleons, jittered off a unit sphere so no two overlap exactly. */
function createNucleus(count: number): readonly NucleusSlot[] {
  const rng = makeRng(0x77aa10);
  const slots: NucleusSlot[] = [];
  for (let i = 0; i < count; i += 1) {
    const direction = new THREE.Vector3(rng() - 0.5, rng() - 0.5, rng() - 0.5);
    if (direction.lengthSq() < 1e-6) direction.set(0, 1, 0);
    direction.normalize();
    slots.push({ direction, scale: 0.55 + rng() * 0.4, phase: rng() * Math.PI * 2 });
  }
  return slots;
}

/** Points along the tassel's hanging curve — a slight bow, not a straight drop. */
function createTasselPoints(count: number, length: number, bow: number): readonly THREE.Vector3[] {
  const points: THREE.Vector3[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = count <= 1 ? 1 : i / (count - 1);
    points.push(new THREE.Vector3(Math.sin(t * Math.PI) * bow, -t * length, 0));
  }
  return points;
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
  variant: OrbitVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function EduOrbitContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const coreRef = React.useRef<THREE.Mesh>(null);
  const coreLightRef = React.useRef<THREE.PointLight>(null);
  const satellitesRef = React.useRef<THREE.InstancedMesh>(null);
  const ringRefs = React.useRef<Array<THREE.Mesh | null>>([]);
  const hingeRef = React.useRef<THREE.Group>(null);
  const nucleusRefs = React.useRef<Array<THREE.Mesh | null>>([]);
  const boardGroupRef = React.useRef<THREE.Group>(null);
  const tasselRef = React.useRef<THREE.Group>(null);
  const clock = React.useRef(1.6);

  const camera = useThree((state) => state.camera);
  const rings = React.useMemo(() => createRings(budget.rings), [budget.rings]);
  const satellites = React.useMemo(
    () => createSatellites(budget.rings, budget.satellites),
    [budget.rings, budget.satellites],
  );
  const nucleus = React.useMemo(() => createNucleus(NUCLEUS_COUNT), []);
  const tasselPoints = React.useMemo(
    () => createTasselPoints(TASSEL_COUNT, TASSEL_LENGTH, TASSEL_BOW),
    [],
  );
  const bookYaws = React.useMemo(() => createBookYaws(BOOK_COUNT - 1), []);
  // One persistent ring-orientation quaternion per ring, built in `useMemo` (not an effect) so
  // it exists before the very first `useFrame` call — no mount-order race to worry about.
  const ringQuaternions = React.useMemo(() => rings.map(() => new THREE.Quaternion()), [rings]);

  const bookGeometry = React.useMemo(
    () => createBookGeometry(BOOK_WIDTH, BOOK_DEPTH, BOOK_THICKNESS, BOOK_CORNER),
    [],
  );
  const spineGeometry = React.useMemo(
    () => new THREE.BoxGeometry(SPINE_WIDTH, BOOK_THICKNESS * 1.06, BOOK_DEPTH),
    [],
  );
  const coreGeometry = React.useMemo(() => new THREE.IcosahedronGeometry(CORE_RADIUS, 1), []);
  const ringGeometry = React.useMemo(() => new THREE.TorusGeometry(1, 0.045, 10, 56), []);
  const satelliteGeometry = React.useMemo(
    () => (variant === 'atom' ? new THREE.IcosahedronGeometry(0.075, 1) : createSatelliteBookGeometry()),
    [variant],
  );
  const nucleusGeometry = React.useMemo(() => new THREE.IcosahedronGeometry(0.062, 1), []);
  const domeGeometry = React.useMemo(
    () => new THREE.SphereGeometry(DOME_RADIUS, 24, 16, 0, Math.PI * 2, 0, Math.PI / 2),
    [],
  );
  const boardGeometry = React.useMemo(
    () => new THREE.BoxGeometry(BOARD_SIZE, BOARD_THICKNESS, BOARD_SIZE),
    [],
  );
  const buttonGeometry = React.useMemo(() => new THREE.SphereGeometry(0.035, 12, 10), []);
  /** The page block, inset from the fore-edge — the detail that reads "book" and not "slab". */
  const pageGeometry = React.useMemo(
    () => new THREE.BoxGeometry(BOOK_WIDTH * 0.14, BOOK_THICKNESS * 0.86, BOOK_DEPTH * 0.9),
    [],
  );
  const beadGeometry = React.useMemo(() => new THREE.IcosahedronGeometry(0.028, 0), []);
  const tuftGeometry = React.useMemo(() => new THREE.ConeGeometry(0.05, 0.09, 10), []);
  const floorGeometry = React.useMemo(() => new THREE.CircleGeometry(4.4, 48), []);

  const coverMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({ color: palette.cover, roughness: 0.5, metalness: 0.08 }),
    [palette],
  );
  const coverAltMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({ color: palette.coverAlt, roughness: 0.52, metalness: 0.08 }),
    [palette],
  );
  const spineMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.spine,
        roughness: 0.36,
        metalness: 0.22,
        emissive: palette.spine,
        emissiveIntensity: 0.12,
      }),
    [palette],
  );
  const pageMaterial = React.useMemo(
    () => new THREE.MeshStandardMaterial({ color: palette.page, roughness: 0.85, metalness: 0 }),
    [palette],
  );
  /** The core: the one surface in the scene whose brightness is driven every frame. */
  const coreMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.core,
        roughness: 0.2,
        metalness: 0.1,
        emissive: palette.core,
        emissiveIntensity: 1.1,
        toneMapped: false,
      }),
    [palette],
  );
  const ringMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.ring,
        roughness: 0.3,
        metalness: 0.4,
        emissive: palette.ring,
        emissiveIntensity: 0.55,
      }),
    [palette],
  );
  const satelliteMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.satellite,
        roughness: 0.28,
        metalness: 0.3,
        emissive: palette.satellite,
        emissiveIntensity: 0.75,
      }),
    [palette],
  );
  const domeMaterial = React.useMemo(
    () => new THREE.MeshStandardMaterial({ color: palette.coverAlt, roughness: 0.45, metalness: 0.15 }),
    [palette],
  );
  const buttonMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.spine,
        roughness: 0.3,
        metalness: 0.5,
        emissive: palette.spine,
        emissiveIntensity: 0.4,
      }),
    [palette],
  );
  const tasselMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.spine,
        roughness: 0.4,
        metalness: 0.3,
        emissive: palette.spine,
        emissiveIntensity: 0.3,
      }),
    [palette],
  );
  const floorMaterial = React.useMemo(
    () => new THREE.MeshStandardMaterial({ color: palette.floor, roughness: 0.96, metalness: 0.04 }),
    [palette],
  );

  React.useEffect(
    () => () => {
      [
        bookGeometry,
        spineGeometry,
        coreGeometry,
        ringGeometry,
        satelliteGeometry,
        nucleusGeometry,
        domeGeometry,
        boardGeometry,
        buttonGeometry,
        pageGeometry,
        beadGeometry,
        tuftGeometry,
        floorGeometry,
      ].forEach((item) => item.dispose());
      [
        coverMaterial,
        coverAltMaterial,
        spineMaterial,
        pageMaterial,
        coreMaterial,
        ringMaterial,
        satelliteMaterial,
        domeMaterial,
        buttonMaterial,
        tasselMaterial,
        floorMaterial,
      ].forEach((item) => item.dispose());
    },
    [
      bookGeometry,
      spineGeometry,
      coreGeometry,
      ringGeometry,
      satelliteGeometry,
      nucleusGeometry,
      domeGeometry,
      boardGeometry,
      buttonGeometry,
      pageGeometry,
      beadGeometry,
      tuftGeometry,
      floorGeometry,
      coverMaterial,
      coverAltMaterial,
      spineMaterial,
      pageMaterial,
      coreMaterial,
      ringMaterial,
      satelliteMaterial,
      domeMaterial,
      buttonMaterial,
      tasselMaterial,
      floorMaterial,
    ],
  );

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      spin: new THREE.Quaternion(),
      position: new THREE.Vector3(),
      point: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      qTilt: new THREE.Quaternion(),
      qYaw: new THREE.Quaternion(),
      cameraPosition: new THREE.Vector3(),
      cameraTarget: new THREE.Vector3(),
    }),
    [],
  );

  /**
   * Pose the rings, the satellites and the hero object for one moment: `time` drives the orbital
   * angles and the ambient sway, `eased` is the scrub (0 = nested and closed, 1 = spread open).
   *
   * Shared between the pre-paint layout effect and every `useFrame` tick, so there is exactly one
   * place that computes this pose — and so REDUCED MOTION freezes on a complete one. Without the
   * layout effect the ring meshes carry no JSX transform, `setMatrixAt` is never called and the
   * satellites' instance matrices stay as three.js allocated them (ZERO-filled, not identity: an
   * unwritten instance collapses to a point at the origin), and the atom's nucleons sit stacked
   * at the centre. The scene rendered visibly broken for exactly the users who asked for less.
   */
  const pose = React.useCallback(
    (time: number, eased: number): void => {
      const satelliteMesh = satellitesRef.current;

      for (let r = 0; r < rings.length; r += 1) {
        const ring = rings[r];
        if (!ring) continue;
        const radius = lerp(ring.radiusRest, ring.radiusOpen, eased);
        const inclination = lerp(ring.inclinationRest, ring.inclinationOpen, eased);
        scratch.qTilt.setFromAxisAngle(AXIS_X, inclination);
        scratch.qYaw.setFromAxisAngle(AXIS_Y, ring.yaw);
        const qRing = ringQuaternions[r];
        if (!qRing) continue;
        qRing.multiplyQuaternions(scratch.qYaw, scratch.qTilt);

        const ringMesh = ringRefs.current[r];
        if (ringMesh) {
          ringMesh.position.set(0, CORE_Y, 0);
          ringMesh.quaternion.copy(qRing);
          ringMesh.scale.setScalar(radius);
        }

        if (satelliteMesh) {
          for (let s = 0; s < satellites.length; s += 1) {
            const slot = satellites[s];
            if (!slot || slot.ring !== r) continue;
            const angle = slot.angle + time * budget.orbitRate * ring.rateMul + ring.phase;
            scratch.point.set(Math.cos(angle), 0, Math.sin(angle)).multiplyScalar(radius);
            scratch.point.applyQuaternion(qRing);
            scratch.position.set(scratch.point.x, CORE_Y + scratch.point.y, scratch.point.z);
            scratch.spin.setFromAxisAngle(AXIS_Y, time * slot.spinRate + slot.spinPhase);
            scratch.quaternion.multiplyQuaternions(qRing, scratch.spin);
            scratch.scale.setScalar(slot.scale);
            scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
            satelliteMesh.setMatrixAt(s, scratch.matrix);
          }
        }
      }
      if (satelliteMesh) satelliteMesh.instanceMatrix.needsUpdate = true;

      // The hero object: which one poses depends on the variant.
      if (variant === 'library') {
        const hinge = hingeRef.current;
        if (hinge) {
          const ambientSway = Math.sin(time * budget.sway * 2) * 0.045;
          hinge.rotation.z = ambientSway - eased * HINGE_OPEN;
        }
      } else if (variant === 'atom') {
        for (let i = 0; i < nucleus.length; i += 1) {
          const mesh = nucleusRefs.current[i];
          const slot = nucleus[i];
          if (!mesh || !slot) continue;
          const dist = lerp(NUCLEUS_REST_RADIUS, NUCLEUS_OPEN_RADIUS, eased);
          const bob = 1 + 0.06 * Math.sin(time * budget.sway * 3 + slot.phase);
          mesh.position.copy(slot.direction).multiplyScalar(dist * bob);
        }
      } else {
        const board = boardGroupRef.current;
        if (board) {
          const ambientSway = Math.sin(time * budget.sway * 1.6) * 0.03;
          board.rotation.x = ambientSway + eased * BOARD_TILT_OPEN;
          board.rotation.y = time * budget.sway * 0.4;
        }
        const tassel = tasselRef.current;
        if (tassel) {
          tassel.rotation.z = Math.sin(time * budget.sway * 1.4) * (0.12 + eased * 0.22);
        }
      }
    },
    [budget.orbitRate, budget.sway, nucleus, ringQuaternions, rings, satellites, scratch, variant],
  );

  // Pose before the first paint, so there is never a frame of zero-filled instance matrices and
  // reduced motion freezes on a complete, resting arrangement. When reduced motion is OFF this
  // costs one pose that `useFrame` immediately supersedes on its first tick — the same pattern
  // every other scene in the set uses.
  React.useLayoutEffect(() => {
    const satelliteMesh = satellitesRef.current;
    if (satelliteMesh) satelliteMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    pose(clock.current, 0);
  }, [pose]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the orbit would never
  // answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effect already posed: rings nested at their
    // resting radius, satellites parked on them, the stack closed, fully lit and completely still.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const time = clock.current;
    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    // The idea core breathes forever, and glows harder as the scrub proceeds.
    const breath = 0.5 + 0.5 * Math.sin(time * budget.breathe * Math.PI * 2);
    const core = coreRef.current;
    if (core) core.scale.setScalar(1 + breath * 0.08);
    coreMaterial.emissiveIntensity = 1.0 + breath * 0.35 + eased * 1.3;
    const coreLight = coreLightRef.current;
    if (coreLight) coreLight.intensity = 2.4 + breath * 0.8 + eased * 3.2;

    // Rings open out (radius + inclination spread), satellites ride them at even angles, and the
    // hero object opens with the scrub — all of it in the one shared pose function.
    pose(time, eased);

    // Standalone hero: the ambient loop above is the whole performance, camera untouched.
    if (!progress) return;

    sampleOrbit(clampProgress(readProgress()), scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      {/* Just enough haze to sink the floor edge behind the orbit. */}
      <fog attach="fog" args={[palette.floor, 6.5, 18]} />

      <ambientLight intensity={0.36} />
      <hemisphereLight intensity={0.42} color={palette.rim} groundColor={palette.floor} />
      <directionalLight position={[3.5, 6, 4]} intensity={1.2} />
      <directionalLight position={[-5, 3, -4]} intensity={0.5} color={palette.rim} />
      <pointLight
        ref={coreLightRef}
        position={[0, CORE_Y, 0]}
        intensity={2.4}
        distance={5}
        color={palette.core}
      />

      {/* The idea core — an emissive light source, not just a lit mesh. */}
      <mesh ref={coreRef} geometry={coreGeometry} material={coreMaterial} position={[0, CORE_Y, 0]} />

      {variant === 'library' ? (
        <group>
          {/* The resting stack — every book but the top one, jittered off each other's yaw. */}
          {bookYaws.map((yaw, index) => {
            const y = STACK_BASE_Y + index * BOOK_THICKNESS + BOOK_THICKNESS / 2;
            return (
              <group key={index} position={[0, y, 0]} rotation={[0, yaw, 0]}>
                <mesh
                  geometry={bookGeometry}
                  material={index % 2 === 0 ? coverMaterial : coverAltMaterial}
                />
                <mesh
                  geometry={spineGeometry}
                  material={spineMaterial}
                  position={[-BOOK_WIDTH / 2 + SPINE_WIDTH / 2, 0, 0]}
                />
                <mesh
                  geometry={pageGeometry}
                  material={pageMaterial}
                  position={[BOOK_WIDTH / 2 - (BOOK_WIDTH * 0.14) / 2 - 0.01, 0, 0]}
                />
              </group>
            );
          })}

          {/* The top book: a real hinge at the spine, opened by scroll. The spine and the page
              block stay put — only the cover pivots, exactly like a real binding. */}
          <group
            ref={hingeRef}
            position={[-BOOK_WIDTH / 2, STACK_BASE_Y + (BOOK_COUNT - 1) * BOOK_THICKNESS + BOOK_THICKNESS / 2, 0]}
          >
            <mesh geometry={bookGeometry} material={coverMaterial} position={[BOOK_WIDTH / 2, 0, 0]} />
          </group>
          <mesh
            geometry={spineGeometry}
            material={spineMaterial}
            position={[
              -BOOK_WIDTH / 2 + SPINE_WIDTH / 2,
              STACK_BASE_Y + (BOOK_COUNT - 1) * BOOK_THICKNESS + BOOK_THICKNESS / 2,
              0,
            ]}
          />
          <mesh
            geometry={pageGeometry}
            material={pageMaterial}
            position={[
              BOOK_WIDTH / 2 - (BOOK_WIDTH * 0.14) / 2 - 0.01,
              STACK_BASE_Y + (BOOK_COUNT - 1) * BOOK_THICKNESS + BOOK_THICKNESS / 2,
              0,
            ]}
          />
        </group>
      ) : null}

      {variant === 'atom' ? (
        <group>
          {nucleus.map((slot, index) => (
            <mesh
              key={index}
              ref={(mesh) => {
                nucleusRefs.current[index] = mesh;
              }}
              geometry={nucleusGeometry}
              material={coreMaterial}
              scale={slot.scale}
            />
          ))}
        </group>
      ) : null}

      {variant === 'graduation' ? (
        <group>
          <mesh geometry={domeGeometry} material={domeMaterial} position={[0, CORE_Y, 0]} />
          <group ref={boardGroupRef} position={[0, BOARD_Y, 0]}>
            <mesh geometry={boardGeometry} material={coverMaterial} rotation={[0, Math.PI / 4, 0]} />
            <mesh geometry={buttonGeometry} material={buttonMaterial} position={[0, BOARD_THICKNESS / 2 + 0.02, 0]} />
            <group ref={tasselRef} position={[BOARD_CORNER, -0.02, 0]}>
              {tasselPoints.map((point, index) => (
                <mesh key={index} geometry={beadGeometry} material={tasselMaterial} position={point} />
              ))}
              <mesh
                geometry={tuftGeometry}
                material={tasselMaterial}
                position={[TASSEL_BOW * Math.sin(Math.PI), -TASSEL_LENGTH - 0.05, 0]}
              />
            </group>
          </group>
        </group>
      ) : null}

      {/* Orbit rings. Only two or three meshes, so plain refs beat the ceremony of instancing. */}
      {rings.map((_, index) => (
        <mesh
          key={index}
          ref={(mesh) => {
            ringRefs.current[index] = mesh;
          }}
          geometry={ringGeometry}
          material={ringMaterial}
        />
      ))}

      {/* Satellites — every ring's, in one instanced draw call whatever the density. */}
      <instancedMesh
        ref={satellitesRef}
        args={[undefined, undefined, Math.max(satellites.length, 1)]}
        geometry={satelliteGeometry}
        material={satelliteMaterial}
        frustumCulled={false}
      />

      <mesh geometry={floorGeometry} material={floorMaterial} position={[0, STACK_BASE_Y - 0.3, 0]} rotation={[-Math.PI / 2, 0, 0]} />

      <ContactShadows
        position={[0, STACK_BASE_Y - 0.29, 0]}
        scale={4.6}
        opacity={0.5}
        blur={2.2}
        far={3}
        resolution={256}
        color="#000000"
      />

      {/* Reading-room softboxes built from emissive planes — no HDRI, no network. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={4.5} color="#ffffff" scale={[8, 4, 1]} position={[0, 6, 4]} />
        <Lightformer form="rect" intensity={2.4} color={palette.core} scale={[3, 6, 1]} position={[-5, 2, 1]} />
        <Lightformer form="rect" intensity={2} color={palette.ring} scale={[3, 6, 1]} position={[5, 2, -1]} />
        <Lightformer form="rect" intensity={1.2} color="#ffffff" scale={[6, 2, 1]} position={[0, -3, 3]} />
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.48}
          luminanceSmoothing={0.4}
          radius={0.68}
          mipmapBlur
        />
      </EffectComposer>
    </>
  );
}

export interface EduOrbitProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Ring/satellite count and glow. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the books, the core, the rings and the satellites. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the core breathes and the orbits turn. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the books/core/rings, `accent` re-hues the
   * satellites and spine, `density` sets ring + satellite count, `speed` sets the orbital and
   * breathing rate, and `variant` picks the hero object: `'library'` (default, a hinged book
   * stack), `'atom'` (a nucleus of clustered spheres with electron rings) or `'graduation'` (a
   * mortarboard with a beaded tassel).
   */
  params?: SceneParams;
}

/**
 * **A stack of knowledge, orbited.** A short stack of hardcover books — real rounded-rectangle
 * covers cut with `ExtrudeGeometry`, each with a thin contrasting spine — lit from within by a
 * small emissive "idea" core, with two or three inclined rings of smaller books and tablets
 * circling it like planets. Every satellite is one instance of one geometry, so the whole orbit
 * costs a single draw call however many rings are loaded.
 *
 * Entirely procedural: extruded slabs, an icosahedron core, torus rings, a hemisphere and a
 * handful of beads. No model, no texture, no HDRI, no network.
 *
 * Reduced motion parks it with the rings nested at their resting radius, every satellite posed on
 * its ring and the top book closed — fully lit and completely still. That pose is written by a
 * layout effect before the first paint, so nothing depends on a frame ever running.
 *
 * **Inside `<Scene3DStory>` the scroll opens the class up.** Progress spreads the orbit rings'
 * radius and inclination outward, lifts and opens the top book on a real hinge at its spine, and
 * arcs the camera from a three-quarter view down to a lower, closer one as the idea core glows
 * brighter. Scroll back and it closes the book and re-nests the orbits exactly where they began.
 *
 * Use it for schools, universities, online courses, coding bootcamps, libraries and e-learning.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <EduOrbit />
 * </section>
 *
 * @example
 * // Brand-tinted, densely orbited, and announced to screen readers.
 * <EduOrbit
 *   params={{ primary: '#3b82f6', density: 'dense', speed: 'energetic', variant: 'graduation' }}
 *   ariaLabel="A mortarboard orbited by rings of glowing satellites"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="EduOrbit" params={{ primary: '#3b82f6', variant: 'atom' }} className="h-[75vh]" />
 */
export function EduOrbit({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: EduOrbitProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#3b82f6' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  const orbitVariant = pickVariant(variant, ORBIT_VARIANTS);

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
        far: 70,
      }}
    >
      <SceneBackground color={background} />
      <EduOrbitContents
        budget={budget}
        palette={palette}
        variant={orbitVariant}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default EduOrbit;
