'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { ContactShadows, Environment, Lightformer, Sparkles } from '@react-three/drei';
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

/** Motion + cost budget. `subtle` is a single seedling, `high` is a full, dense plant. */
interface Budget {
  /** Recursion depth of the branching structure — how many generations of splits from the root. */
  readonly depth: number;
  /** Children spawned at each branching node (2 or 3; fractional values round down at build time). */
  readonly spread: number;
  /** Leaves rendered per terminal (tip) segment. */
  readonly leaves: number;
  /** Wind sway rate, radians per second of the underlying oscillator. */
  readonly wind: number;
  /** How far the tips sway, in radians, at the strongest point of the compounding lean. */
  readonly sway: number;
  /** Pollen mote count drifting around the canopy. */
  readonly pollen: number;
}

/**
 * `depth` × `spread` is EXPONENTIAL — a branching tree of depth `d` and spread `s` is
 * (s^(d+1) − 1)/(s − 1) segments — so these two numbers are the whole cost of the scene and the
 * ladder is tuned against {@link MAX_SEGMENTS} rather than against how it reads:
 *
 * - subtle: 2^5 − 1 = 31 segments
 * - medium: 2^6 − 1 = 63 segments
 * - high:   (3^6 − 1)/2 = 364 segments  (depth 6 × spread 3 would have been 1093)
 */
const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { depth: 4, spread: 2, leaves: 1, wind: 0.5, sway: 0.05, pollen: 18 },
  medium: { depth: 5, spread: 2, leaves: 2, wind: 0.68, sway: 0.075, pollen: 34 },
  high: { depth: 5, spread: 3, leaves: 3, wind: 0.85, sway: 0.1, pollen: 56 },
};

/**
 * Hard ceiling on generated stem segments, enforced inside {@link growBranch}.
 *
 * The ladder above already lands under it (dense = 364), so this is the rail that stops a future
 * "one more level of depth" from silently multiplying into a four-figure instance count — each
 * one a matrix recomposed every single frame.
 */
const MAX_SEGMENTS = 600;

/** Rate-like budget fields `speed` scales. Never `depth`/`spread`/`leaves`/`pollen` — those are `density`'s job. */
const MOTION_KEYS = ['wind', 'sway'] as const;

/** Which growth habit the plant takes. `params.variant` selects it. */
type BloomVariant = 'sapling' | 'vine' | 'fern';

const BLOOM_VARIANTS: readonly BloomVariant[] = ['sapling', 'vine', 'fern'];

/** Ground height. The pot rim, the mound and every segment root are measured off it. */
const FLOOR_Y = -1.05;
/** Resting height of the plant's own base — a hair above the soil, inside the pot/mound lip. */
const BASE_Y = FLOOR_Y + 0.16;

/** The scrub, as absolute endpoints — progress 0 must reproduce the standalone framing exactly. */
const ORBIT = {
  azimuth: [0.32, -0.62] as const,
  radius: [5.4, 3.9] as const,
  height: [0.85, 1.85] as const,
  targetY: [BASE_Y + 0.55, BASE_Y + 1.05] as const,
};

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both ends of the scrub so nothing snaps at the top or bottom. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the plant is grown identically on every render and machine. */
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
  /** Mature stem/branch bark. */
  readonly bark: THREE.Color;
  /** Young, still-growing shoot tips — carries the accent, since new growth is what a brand wants to point at. */
  readonly shoot: THREE.Color;
  /** Young, unopened leaf colour — pale and a little yellow. */
  readonly leafYoung: THREE.Color;
  /** Mature, fully unfurled leaf colour — deep and saturated. */
  readonly leafMature: THREE.Color;
  /** Pot glaze / mound soil. */
  readonly pot: THREE.Color;
  /** Warm key-light tint, filtered through the canopy. */
  readonly warmth: THREE.Color;
  /** Rim light from the far side of the room. */
  readonly rim: THREE.Color;
  /** Drifting pollen motes. */
  readonly pollen: THREE.Color;
}

/** Derive the whole plant + pot from one brand colour (plus an optional accent and tone). */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    bark: at(-0.14, hsl.s * 0.32, 0.22),
    shoot: at(0.05, Math.min(1, hsl.s + 0.22), 0.44),
    leafYoung: at(0.09, Math.min(1, hsl.s * 0.65 + 0.15), 0.6),
    leafMature: at(0, Math.min(1, hsl.s + 0.1), 0.32),
    pot: at(-0.08, hsl.s * 0.25, 0.16),
    warmth: at(0.08, hsl.s * 0.4 + 0.1, 0.66),
    rim: at(-0.1, Math.min(1, hsl.s + 0.15), 0.55),
    pollen: at(0.12, Math.min(1, hsl.s + 0.3), 0.72),
  };
}

// ── Growth structure ────────────────────────────────────────────────────────────────────────

/** One grown segment: a tapered cylinder from `start` to `end`. */
interface Segment {
  readonly start: THREE.Vector3;
  readonly end: THREE.Vector3;
  readonly radius: number;
  /** Recursion depth this segment was spawned at — 0 is the root. */
  readonly depth: number;
  /** Build order across the WHOLE plant — used to stagger the grow-in front, root first. */
  readonly order: number;
  /** True at a branch's terminal segment — where a leaf attaches. */
  readonly isTip: boolean;
  /** Stable per-segment seed, used for wind phase and (on tips) leaf placement. */
  readonly seed: number;
}

/** A leaf blade placed at a tip. */
interface LeafPlacement {
  readonly position: THREE.Vector3;
  /** Outward direction the blade faces, already normalised. */
  readonly direction: THREE.Vector3;
  readonly scale: number;
  readonly order: number;
  readonly seed: number;
}

interface Growth {
  readonly segments: readonly Segment[];
  readonly leaves: readonly LeafPlacement[];
  /** Highest `order` value handed out — the grow-in stagger divides progress by this. */
  readonly maxOrder: number;
  /** Overall plant height, root to tallest tip — used to frame the camera and size the mound. */
  readonly height: number;
}

/**
 * Recursively branch from `origin` along `direction`, spawning 2–3 children per node with a
 * seeded angle spread, a length/radius taper and a slight upward gravity bias, until `depth`
 * is exhausted or {@link MAX_SEGMENTS} is reached. Every segment is appended to `segments` in
 * build order, so `order` doubles
 * as a topological sort the staggered grow-in can play back in sequence (borrowed from
 * `DataTowers`' staggered-front technique, but along a tree instead of a diagonal).
 */
function growBranch(
  rng: () => number,
  origin: THREE.Vector3,
  direction: THREE.Vector3,
  length: number,
  radius: number,
  depth: number,
  maxDepth: number,
  spreadCount: number,
  order: { value: number },
  segments: Segment[],
  leaves: LeafPlacement[],
): void {
  const end = origin.clone().addScaledVector(direction, length);
  // Over budget ends the branch HERE rather than skipping it: the node still becomes a tip and
  // still gets its leaves, so a capped plant is shorter, never a bald stub.
  const isTip = depth >= maxDepth || segments.length >= MAX_SEGMENTS;
  const thisOrder = order.value;
  order.value += 1;

  segments.push({
    start: origin.clone(),
    end,
    radius,
    depth,
    order: thisOrder,
    isTip,
    seed: rng(),
  });

  if (isTip) {
    // Terminal segment — a small burst of leaves fans out from the tip.
    const leafCount = 1 + Math.floor(rng() * 2);
    for (let i = 0; i < leafCount; i += 1) {
      const outward = new THREE.Vector3(rng() - 0.5, rng() * 0.3, rng() - 0.5);
      if (outward.lengthSq() < 1e-6) outward.set(1, 0, 0);
      outward.normalize().lerp(direction, 0.25).normalize();
      leaves.push({
        position: end.clone().addScaledVector(outward, 0.05),
        direction: outward,
        scale: 0.75 + rng() * 0.5,
        order: thisOrder,
        seed: rng(),
      });
    }
    return;
  }

  const children = Math.max(2, Math.min(3, Math.round(spreadCount)));
  const baseAngle = rng() * Math.PI * 2;

  for (let i = 0; i < children; i += 1) {
    // Angle spread around the parent direction, plus a slight upward gravity bias so the
    // whole structure leans skyward rather than sprawling flat.
    const azimuth = baseAngle + (i / children) * Math.PI * 2 + (rng() - 0.5) * 0.6;
    const tilt = 0.35 + rng() * 0.4;

    // Build an orthonormal frame around `direction` so the child can tilt away from it.
    const arbitrary = Math.abs(direction.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
    const tangentA = new THREE.Vector3().crossVectors(direction, arbitrary).normalize();
    const tangentB = new THREE.Vector3().crossVectors(direction, tangentA).normalize();

    const childDir = direction
      .clone()
      .multiplyScalar(Math.cos(tilt))
      .addScaledVector(tangentA, Math.sin(tilt) * Math.cos(azimuth))
      .addScaledVector(tangentB, Math.sin(tilt) * Math.sin(azimuth));
    // Gravity bias: nudge back toward "up" so deep branches don't droop, then renormalise.
    childDir.y += 0.18;
    childDir.normalize();

    const taper = 0.68 + rng() * 0.1;
    growBranch(
      rng,
      end,
      childDir,
      length * taper,
      radius * taper,
      depth + 1,
      maxDepth,
      spreadCount,
      order,
      segments,
      leaves,
    );
  }
}

/**
 * Build a long curling stem with leaves along its whole length rather than a branching tree —
 * the `'vine'` variant. One continuous chain of short segments, each nudged by a smooth seeded
 * curl, with a leaf sprouting from most of them.
 */
interface GrowthBuild {
  readonly segments: Segment[];
  readonly leaves: LeafPlacement[];
}

function growVine(rng: () => number, segmentCount: number, out: GrowthBuild): void {
  let position = new THREE.Vector3(0, 0, 0);
  let direction = new THREE.Vector3(0, 1, 0);
  const curlFreq = 0.9 + rng() * 0.4;
  const curlPhase = rng() * Math.PI * 2;
  let radius = 0.05;
  let order = 0;

  for (let i = 0; i < segmentCount; i += 1) {
    const t = i / segmentCount;
    const length = 0.22 - t * 0.08;
    const curl = Math.sin(t * Math.PI * 4 * curlFreq + curlPhase) * 0.35;
    direction = new THREE.Vector3(Math.sin(curl), 0.92, Math.cos(curl) * 0.4).normalize();
    const end = position.clone().addScaledVector(direction, Math.max(0.06, length));

    out.segments.push({
      start: position.clone(),
      end,
      radius: Math.max(0.012, radius),
      depth: 0,
      order,
      isTip: i === segmentCount - 1,
      seed: rng(),
    });

    // A leaf off most nodes, alternating sides, so the vine reads as foliage along its length.
    if (i % 2 === 1 || i === segmentCount - 1) {
      const side = i % 4 < 2 ? 1 : -1;
      const outward = new THREE.Vector3(side, 0.15, rng() * 0.3 - 0.15).normalize();
      out.leaves.push({
        position: end.clone().addScaledVector(outward, 0.04),
        direction: outward,
        scale: 0.65 + rng() * 0.4,
        order,
        seed: rng(),
      });
    }

    position = end;
    radius *= 0.985;
    order += 1;
  }
}

/**
 * Build a rosette of arching fronds from a single base — the `'fern'` variant. Each frond is a
 * curved chain of short segments radiating from the crown, arcing up then out under its own
 * gravity, with small leaflets along its length.
 */
function growFern(rng: () => number, frondCount: number, segmentsPerFrond: number, out: GrowthBuild): void {
  let order = 0;

  for (let f = 0; f < frondCount; f += 1) {
    const azimuth = (f / frondCount) * Math.PI * 2 + rng() * 0.4;
    const archStrength = 0.55 + rng() * 0.3;
    let position = new THREE.Vector3(0, 0, 0);
    let radius = 0.032;

    for (let i = 0; i < segmentsPerFrond; i += 1) {
      const t = i / segmentsPerFrond;
      // Rises steeply near the crown, then arcs outward and down as it extends — a fern frond's
      // signature curve.
      const rise = Math.cos(t * Math.PI * 0.5);
      const out2 = Math.sin(t * Math.PI * 0.5) * archStrength;
      const direction = new THREE.Vector3(Math.cos(azimuth) * out2, rise, Math.sin(azimuth) * out2).normalize();
      const length = 0.16 - t * 0.09;
      const end = position.clone().addScaledVector(direction, Math.max(0.05, length));

      out.segments.push({
        start: position.clone(),
        end,
        radius: Math.max(0.01, radius),
        depth: 0,
        order,
        isTip: i === segmentsPerFrond - 1,
        seed: rng(),
      });

      // Small leaflets down both sides of the frond.
      if (i > 1) {
        const side = new THREE.Vector3(-direction.z, 0.1, direction.x).normalize();
        out.leaves.push({
          position: end.clone(),
          direction: side,
          scale: 0.32 + rng() * 0.18,
          order,
          seed: rng(),
        });
        out.leaves.push({
          position: end.clone(),
          direction: side.clone().negate(),
          scale: 0.32 + rng() * 0.18,
          order,
          seed: rng(),
        });
      }

      position = end;
      radius *= 0.97;
      order += 1;
    }
  }
}

/**
 * Grow the whole plant once, deterministically, for the given variant and density budget.
 * Every segment and leaf carries an `order` used to stagger the grow-in front, and the whole
 * structure is measured so the camera and mound can be sized against its real height.
 */
function createGrowth(variant: BloomVariant, budget: Budget): Growth {
  const rng = makeRng(0x8f2e1c53 ^ (variant === 'vine' ? 0x1 : variant === 'fern' ? 0x2 : 0x0));
  const segments: Segment[] = [];
  const leaves: LeafPlacement[] = [];

  if (variant === 'vine') {
    growVine(rng, 12 + budget.depth * 3, { segments, leaves });
  } else if (variant === 'fern') {
    growFern(rng, Math.max(3, budget.spread + 2), 7 + budget.depth, { segments, leaves });
  } else {
    growBranch(
      rng,
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 1, 0),
      0.62,
      0.05,
      0,
      budget.depth,
      budget.spread,
      { value: 0 },
      segments,
      leaves,
    );
  }

  let maxOrder = 0;
  let height = 0.1;
  for (const segment of segments) {
    if (segment.order > maxOrder) maxOrder = segment.order;
    if (segment.end.y > height) height = segment.end.y;
  }
  for (const leaf of leaves) {
    if (leaf.order > maxOrder) maxOrder = leaf.order;
  }

  return { segments, leaves, maxOrder: Math.max(1, maxOrder), height };
}

/**
 * A leaf blade: a small flattened, slightly curved surface — one `THREE.Shape` extruded to a
 * hair of depth, cheaper than a lathe and reads correctly from every angle since it is placed
 * with a full quaternion rather than assumed billboard-facing. Built once and instanced.
 */
function createLeafGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.quadraticCurveTo(0.05, 0.05, 0.09, 0.16);
  shape.quadraticCurveTo(0.115, 0.28, 0.07, 0.4);
  shape.quadraticCurveTo(0.03, 0.46, 0, 0.5);
  shape.quadraticCurveTo(-0.03, 0.46, -0.07, 0.4);
  shape.quadraticCurveTo(-0.115, 0.28, -0.09, 0.16);
  shape.quadraticCurveTo(-0.05, 0.05, 0, 0);

  const geometry = new THREE.ShapeGeometry(shape, 6);
  geometry.computeVertexNormals();
  return geometry;
}

/** A tapered branch segment: unit-length cylinder, base radius 1, tip radius 0.62 — scaled per instance. */
function createSegmentGeometry(): THREE.BufferGeometry {
  const geometry = new THREE.CylinderGeometry(0.62, 1, 1, 7, 1);
  geometry.translate(0, 0.5, 0);
  geometry.computeVertexNormals();
  return geometry;
}

/** A shallow earth mound the plant emerges from, sitting inside/around the pot rim. */
function createMoundGeometry(): THREE.BufferGeometry {
  const geometry = new THREE.SphereGeometry(0.5, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.5);
  return geometry;
}

/** The pot: a lathed profile — a flared rim, straight walls, a slight taper to the base. */
function createPotGeometry(): THREE.BufferGeometry {
  const profile: THREE.Vector2[] = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.42, 0.0),
    new THREE.Vector2(0.46, 0.02),
    new THREE.Vector2(0.5, 0.08),
    new THREE.Vector2(0.5, 0.42),
    new THREE.Vector2(0.53, 0.46),
    new THREE.Vector2(0.56, 0.5),
  ];
  const geometry = new THREE.LatheGeometry(profile, 28);
  geometry.computeVertexNormals();
  return geometry;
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
  variant: BloomVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function EcoBloomContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const stemRef = React.useRef<THREE.InstancedMesh>(null);
  const leafRef = React.useRef<THREE.InstancedMesh>(null);
  const clock = React.useRef(1.6);

  const camera = useThree((state) => state.camera);
  // Keyed on the two fields `createGrowth` actually reads, NOT on `budget`: `scaleMotion` mints a
  // new budget object whenever `speed` is not `'normal'`, and re-growing a recursive tree (and
  // re-sizing both instanced meshes) because the wind got faster is pure waste.
  const growth = React.useMemo(
    () => createGrowth(variant, budget),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [variant, budget.depth, budget.spread],
  );

  const segmentGeometry = React.useMemo(() => createSegmentGeometry(), []);
  const leafGeometry = React.useMemo(() => createLeafGeometry(), []);
  const potGeometry = React.useMemo(() => createPotGeometry(), []);
  const moundGeometry = React.useMemo(() => createMoundGeometry(), []);

  const barkMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.bark,
        roughness: 0.82,
        metalness: 0.02,
        envMapIntensity: 0.5,
      }),
    [palette],
  );
  const potMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.pot,
        roughness: 0.38,
        metalness: 0.08,
        envMapIntensity: 0.9,
      }),
    [palette],
  );
  const moundMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.bark,
        roughness: 0.96,
        metalness: 0,
        envMapIntensity: 0.2,
      }),
    [palette],
  );
  /**
   * One material for every leaf instance. Colour is per-instance (young->mature ramp), so the
   * base colour here is white and `instanceColor` tints it — the same trick as a vertex-colour
   * gradient, without needing a custom shader.
   */
  const leafMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        roughness: 0.42,
        metalness: 0,
        side: THREE.DoubleSide,
        envMapIntensity: 0.6,
      }),
    [],
  );

  React.useEffect(
    () => () => {
      [segmentGeometry, leafGeometry, potGeometry, moundGeometry].forEach((item) => item.dispose());
      [barkMaterial, potMaterial, moundMaterial, leafMaterial].forEach((item) => item.dispose());
    },
    [segmentGeometry, leafGeometry, potGeometry, moundGeometry, barkMaterial, potMaterial, moundMaterial, leafMaterial],
  );

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      windQuat: new THREE.Quaternion(),
      position: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      up: new THREE.Vector3(0, 1, 0),
      dir: new THREE.Vector3(),
      /** The per-segment sway axis. A scratch, because it is rewritten once PER SEGMENT PER FRAME. */
      windAxis: new THREE.Vector3(),
      leafDir: new THREE.Vector3(),
      leafQuat: new THREE.Quaternion(),
      lookMatrix: new THREE.Matrix4(),
      color: new THREE.Color(),
      cameraPosition: new THREE.Vector3(),
      cameraTarget: new THREE.Vector3(),
    }),
    [],
  );

  /**
   * Plant the whole structure. `grow` is the scrub (0..1): each segment scales in along its own
   * staggered window ordered by `order` (root first), and each leaf unfurls and shifts colour
   * from young to mature in step with its parent tip. `windTime` drives the ambient sway, which
   * keeps running underneath the grow-in rather than pausing for it.
   */
  const plant = React.useCallback(
    (windTime: number, grow: number) => {
      const stems = stemRef.current;
      const leafMesh = leafRef.current;
      if (!stems || !leafMesh) return;

      const staggerSpan = 0.55;

      for (let index = 0; index < growth.segments.length; index += 1) {
        const segment = growth.segments[index];
        const windowStart = (segment.order / growth.maxOrder) * (1 - staggerSpan);
        const local = clamp01((grow - windowStart) / staggerSpan);
        const eased = smoothstep01(local);
        // Nothing to draw until this segment's turn arrives — collapse it to zero scale rather
        // than skip the matrix, so the instance buffer stays fully written every frame.
        const visible = eased > 1e-4;

        scratch.dir.subVectors(segment.end, segment.start);
        const length = Math.max(1e-4, scratch.dir.length());
        scratch.dir.normalize();

        // Wind: compounds toward the tips (higher depth AND higher along Y) so the whole plant
        // sways as one body but the tips travel furthest — what reads as a living stem, not a
        // rigid rod. Each segment also gets its own phase so the sway ripples rather than snaps.
        const heightFactor = 0.3 + segment.start.y * 0.6 + segment.depth * 0.12;
        const windAngle = visible
          ? Math.sin(windTime * budget.wind + segment.seed * 6.28) * budget.sway * heightFactor
          : 0;
        // Sway about a horizontal axis derived from the segment's own seed, so different
        // branches lean in slightly different compass directions rather than all rocking in X.
        // The axis is a SCRATCH vector: a fresh `new THREE.Vector3` here is one allocation per
        // segment per frame — ~360 at dense, ~22k a second — and pure GC pressure.
        const swayAxis = scratch.dir.x + scratch.dir.z > 0 ? 1 : -1;
        scratch.windAxis.set(Math.cos(segment.seed * 6.28), 0, Math.sin(segment.seed * 6.28));
        scratch.windQuat.setFromAxisAngle(scratch.windAxis, windAngle * swayAxis);

        scratch.quaternion.setFromUnitVectors(scratch.up, scratch.dir);
        scratch.quaternion.premultiply(scratch.windQuat);

        scratch.position.copy(segment.start);
        scratch.position.y += BASE_Y;

        const radiusScale = 0.045 * (1 + segment.radius * 6);
        scratch.scale.set(radiusScale, visible ? length * eased : 0.0001, radiusScale);
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        stems.setMatrixAt(index, scratch.matrix);
      }
      stems.instanceMatrix.needsUpdate = true;

      for (let index = 0; index < growth.leaves.length; index += 1) {
        const leaf = growth.leaves[index];
        const windowStart = (leaf.order / growth.maxOrder) * (1 - staggerSpan);
        const local = clamp01((grow - windowStart) / staggerSpan);
        const eased = smoothstep01(local);
        const unfurl = Math.pow(eased, 0.6);

        scratch.leafDir.copy(leaf.direction);
        const sway = eased > 1e-4
          ? Math.sin(windTime * budget.wind * 1.3 + leaf.seed * 6.28) * budget.sway * 1.4
          : 0;
        scratch.leafQuat.setFromUnitVectors(scratch.up, scratch.leafDir);
        scratch.windQuat.setFromAxisAngle(scratch.up, sway);
        scratch.leafQuat.premultiply(scratch.windQuat);

        scratch.position.copy(leaf.position);
        scratch.position.y += BASE_Y;
        scratch.scale.setScalar(leaf.scale * unfurl);
        scratch.matrix.compose(scratch.position, scratch.leafQuat, scratch.scale);
        leafMesh.setMatrixAt(index, scratch.matrix);

        scratch.color.copy(palette.leafYoung).lerp(palette.leafMature, eased);
        leafMesh.setColorAt(index, scratch.color);
      }
      leafMesh.instanceMatrix.needsUpdate = true;
      if (leafMesh.instanceColor) leafMesh.instanceColor.needsUpdate = true;
    },
    [budget.wind, budget.sway, growth, palette, scratch],
  );

  // Plant the structure before the first paint, at full growth, so there is never a frame of a
  // stacked pile of unit cylinders — the standalone hero shows a fully grown plant.
  React.useLayoutEffect(() => {
    const stems = stemRef.current;
    const leafMesh = leafRef.current;
    if (!stems || !leafMesh) return;
    stems.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    leafMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    plant(clock.current, 1);
  }, [plant]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the plant would never
  // answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effect already planted: fully grown, fully lit
    // and completely still.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const time = clock.current;
    // Standing alone the plant is always fully grown (grow = 1) and only sways; scrolling a
    // story replays the growth from bare ground.
    const grow = progress ? smoothstep01(clampProgress(readProgress())) : 1;

    plant(time, grow);

    if (!progress) return;

    sampleOrbit(clampProgress(readProgress()), scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      {/* Just enough haze to sink the room behind the plant. */}
      <fog attach="fog" args={[palette.pot, 6, 20]} />

      <ambientLight intensity={0.4} />
      <hemisphereLight intensity={0.5} color={palette.warmth} groundColor={palette.pot} />
      {/* Warm key, filtered as if through leaves — a soft, slightly gold key rather than a flat white one. */}
      <directionalLight position={[3.5, 6, 4]} intensity={1.3} color={palette.warmth} />
      <directionalLight position={[-5, 3, -3]} intensity={0.5} color={palette.rim} />

      <mesh geometry={potGeometry} material={potMaterial} position={[0, FLOOR_Y, 0]} />
      <mesh
        geometry={moundGeometry}
        material={moundMaterial}
        position={[0, FLOOR_Y + 0.42, 0]}
        scale={[0.72, 0.5, 0.72]}
      />

      {/* Every branch/stem segment, whatever the variant, from one instanced tapered cylinder. */}
      <instancedMesh
        ref={stemRef}
        args={[undefined, undefined, Math.max(growth.segments.length, 1)]}
        geometry={segmentGeometry}
        material={barkMaterial}
        frustumCulled={false}
      />
      {/* Every leaf, from one instanced blade — coloured per-instance along the young->mature ramp. */}
      <instancedMesh
        ref={leafRef}
        args={[undefined, undefined, Math.max(growth.leaves.length, 1)]}
        geometry={leafGeometry}
        material={leafMaterial}
        frustumCulled={false}
      />

      <Sparkles
        count={budget.pollen}
        scale={[2.2, growth.height + 1, 2.2]}
        position={[0, BASE_Y + growth.height * 0.4, 0]}
        size={1.6}
        speed={reduced ? 0 : 0.3}
        opacity={0.55}
        noise={1}
        color={palette.pollen}
      />

      <ContactShadows
        position={[0, FLOOR_Y + 0.002, 0]}
        scale={5}
        opacity={0.5}
        blur={2.2}
        far={3}
        resolution={256}
        color="#000000"
      />

      {/* A greenhouse-soft studio — no HDRI, no network. Warm above, cool fill below, so the
          leaves catch a gold edge on top and a cooler bounce underneath. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={4} color={palette.warmth} scale={[8, 4, 1]} position={[2, 6, 3]} />
        <Lightformer form="rect" intensity={2} color={palette.rim} scale={[3, 7, 1]} position={[-6, 1, -2]} />
        <Lightformer form="circle" intensity={1.6} color="#ffffff" scale={3} position={[0, -3, 4]} />
      </Environment>
    </>
  );
}

export interface EcoBloomProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Recursion depth, sway and pollen count. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the mature leaves, the pot glaze and the warm key light. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the plant is always swaying. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the mature foliage and light, `accent` re-hues
   * the shoot tips and pollen, `density` sets branching depth/leaf count, `speed` sets the sway
   * rate, and `variant` picks the growth habit: `'sapling'` (default, upright branching
   * structure), `'vine'` (a long curling stem with leaves along its whole length) or `'fern'`
   * (a rosette of arching fronds from a single base).
   */
  params?: SceneParams;
}

/**
 * **A potted plant, grown.** A deterministic recursive branching structure — root, split,
 * taper, split again — computed once and rendered from a single instanced tapered cylinder for
 * every stem segment, plus a second instanced mesh of curved leaf blades at the tips, coloured
 * along a young-to-mature ramp. It stands in a lathed pot on a soft earth mound, lit warm as if
 * through a greenhouse roof, with pollen motes drifting through the canopy and a contact shadow
 * grounding it.
 *
 * Entirely procedural: cylinders, a lathed pot profile, a hemisphere mound, small shaped leaf
 * blades. No model, no texture, no HDRI, no network.
 *
 * The ambient loop sways the whole plant: each segment rotates a little about its own base by a
 * wind function of (time, height, depth), and because a child segment's transform compounds on
 * top of its parent's, the sway visibly amplifies toward the tips — the detail that makes it
 * read as a living plant rather than a rigid toy tree.
 *
 * Reduced motion holds the plant fully grown, fully lit and still.
 *
 * **Inside `<Scene3DStory>` the scroll GROWS it.** Progress replays the growth from bare ground:
 * every segment scales in along its own staggered window ordered by build depth (root first,
 * tips last — the same staggered-front technique `DataTowers` uses along a diagonal, applied
 * here along a tree), leaves unfurl and shift from a pale young colour to a deep mature one,
 * and the camera rises and pulls back to reveal the finished plant. Scroll back and it retreats
 * to a seedling exactly where it started. The ambient sway keeps running underneath the whole
 * time — the growth blends with it rather than replacing it.
 *
 * Use it for plants, gardening, sustainability, organic food, skincare, wellness and green
 * energy brands.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <EcoBloom />
 * </section>
 *
 * @example
 * // Brand-tinted, denser canopy, and announced to screen readers.
 * <EcoBloom
 *   params={{ primary: '#15803d', accent: '#facc15', density: 'dense', speed: 'calm', variant: 'fern' }}
 *   ariaLabel="A fern unfurling in a terracotta pot"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="EcoBloom" params={{ primary: '#22c55e', variant: 'vine' }} className="h-[75vh]" />
 */
export function EcoBloom({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: EcoBloomProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#22c55e' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(
    () => buildPalette(brand, accent, variant),
    [brand, accent, variant],
  );
  const bloom = pickVariant(variant, BLOOM_VARIANTS);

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
      <EcoBloomContents
        budget={budget}
        palette={palette}
        variant={bloom}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default EcoBloom;
