'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import {
  ContactShadows,
  Environment,
  Float,
  Instance,
  Instances,
  Lightformer,
  MeshReflectorMaterial,
} from '@react-three/drei';
import { RoundedBoxGeometry } from 'three-stdlib';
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
  readonly columns: number;
  readonly rows: number;
  readonly floatSpeed: number;
  readonly floatAmount: number;
  readonly drift: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { columns: 4, rows: 4, floatSpeed: 0.55, floatAmount: 0.55, drift: 0.012 },
  medium: { columns: 6, rows: 4, floatSpeed: 0.9, floatAmount: 1.0, drift: 0.03 },
  high: { columns: 7, rows: 5, floatSpeed: 1.4, floatAmount: 1.5, drift: 0.055 },
};

/**
 * Rate-like budget fields `params.speed` scales. Never `columns`/`rows` — those are counts,
 * `density`'s job.
 */
const MOTION_KEYS = ['floatSpeed', 'drift'] as const;

/**
 * `params.variant` — how the field is ARRANGED, not just how it is coloured. Every option below
 * feeds the same instanced rounded-box geometry and the same per-instance float/scrub logic;
 * only `createBlocks()`'s position generator changes, which is what makes each one read as a
 * genuinely different composition rather than a recoloured grid.
 *
 * - `'lattice'` (default) — the original flat, jittered grid, unchanged.
 * - `'towers'` — each grid cell stacks a variable number of small blocks into a column, tall in
 *   the middle and short at the edges: a bar-chart silhouette instead of a single flat layer.
 * - `'rings'` — blocks arranged in concentric rings around the centre instead of a rectangular
 *   grid, with more blocks on the outer rings than the inner ones.
 * - `'spiral'` — blocks climb a helical path, angle and height both increasing with index.
 * - `'scatter'` — a golden-angle, even-density disc fill with no grid at all and far more
 *   per-instance scale variance, reading as organic rather than gridded.
 */
type FloatingGridVariant = 'lattice' | 'towers' | 'rings' | 'spiral' | 'scatter';

const FLOATING_GRID_VARIANTS: readonly FloatingGridVariant[] = [
  'lattice',
  'towers',
  'rings',
  'spiral',
  'scatter',
];

/** Y of the reflective plane. Everything else is laid out relative to it. */
const FLOOR_Y = -1.45;

/**
 * The scrub choreography — the value each channel reaches at progress 1. Everything below is
 * written ABSOLUTELY from progress every frame rather than accumulated, which is what lets the
 * user scroll back up and land on exactly the frame they started from.
 */
/** Radians the whole field turns across the section, on top of its ambient drift. */
const SCRUB_FIELD_SWING = 0.62;
/**
 * World units the camera closes in by. Tuned to stop just short of the front row: any further
 * and a foreground block fills the frame instead of framing it.
 */
const SCRUB_DOLLY = 4.6;
/** How far the camera drops, from looking down on the field to standing among it. */
const SCRUB_DESCENT = 1.25;
/**
 * Degrees of extra field of view at the end. Widening while dollying in is the dolly-zoom
 * trick: the camera gets close enough to pass the front row without the formation falling
 * out of frame — the depth stretches instead.
 */
const SCRUB_FOV = 12;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases the scrub so both ends of the section settle instead of jerking. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

/** Mulberry32 — deterministic, so the grid is byte-identical on every render and every machine. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Palette {
  readonly cool: THREE.Color;
  readonly warm: THREE.Color;
  readonly accent: THREE.Color;
  readonly floor: THREE.Color;
}

/**
 * Derive the block gradient and the floor tint from a single brand colour.
 *
 * `accent` and `variant` come from `SceneParams`: `createSwatchFactory` pulls the hue-SHIFTED
 * swatches toward the accent hue and leaves the on-brand ones alone, and applies the reserved tone
 * variants. With neither supplied it reproduces the hand-rolled `at()` this palette used to
 * declare, bit for bit.
 */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    cool: at(-0.08, hsl.s * 0.8 + 0.1, 0.42),
    warm: at(0.09, hsl.s + 0.15, 0.68),
    accent: at(0.03, hsl.s + 0.3, 0.78),
    floor: at(-0.02, hsl.s * 0.5, 0.06),
  };
}

interface Block {
  readonly id: string;
  readonly position: readonly [number, number, number];
  readonly scale: readonly [number, number, number];
  readonly rotation: readonly [number, number, number];
  readonly color: THREE.Color;
  readonly floatSpeed: number;
  readonly floatIntensity: number;
  readonly rotationIntensity: number;
  /** How far this block rises by the end of a scrub. Staggered across the lattice. */
  readonly lift: number;
  /** Signed size change by the end of a scrub, so the field regrades instead of just growing. */
  readonly swell: number;
  /** Extra spin, in radians, applied across a scrub. */
  readonly spin: number;
}

/**
 * Lay the blocks out on a jittered flat lattice and stagger every float so nothing pulses in
 * unison. This is the `'lattice'` variant, and the original (and only) layout before the
 * variant axis existed — unchanged, byte-for-byte.
 */
function createLatticeBlocks(budget: Budget, palette: Palette): readonly Block[] {
  const { columns, rows } = budget;
  const jitter = 0.4;
  const heightMin = 0.8;
  const heightMax = 1.55;
  const random = createRandom(0x1b873593);
  // A SECOND, independent stream for the scrub values. Drawing them from `random` would shift
  // every later draw and silently rearrange the standalone hero's layout.
  const scrubRandom = createRandom(0x27d4eb2f);
  const blocks: Block[] = [];

  const gapX = 1.75;
  const gapZ = 1.7;
  const originX = -((columns - 1) * gapX) / 2;
  const originZ = -((rows - 1) * gapZ) / 2 - 0.6;

  for (let column = 0; column < columns; column += 1) {
    for (let row = 0; row < rows; row += 1) {
      const gradient = clamp01((column / Math.max(columns - 1, 1)) * 0.6 + (row / Math.max(rows - 1, 1)) * 0.4);
      const isAccent = random() > 0.82;
      const color = new THREE.Color().copy(palette.cool).lerp(palette.warm, gradient);
      if (isAccent) color.lerp(palette.accent, 0.65);

      const width = 0.52 + random() * 0.3;
      const height = width * (heightMin + random() * (heightMax - heightMin));

      // A standing wave over the lattice. Neighbours rise to different heights, so a scrub
      // reorganises the scatter into a legible formation rather than lifting one flat slab.
      // Kept strictly positive: the blocks lift AWAY from the mirror floor, never through it.
      const wave = Math.sin(column * 0.85 - row * 1.15);

      blocks.push({
        id: `${column}-${row}`,
        position: [
          originX + column * gapX + (random() - 0.5) * jitter,
          -0.35 + random() * 1.25,
          originZ + row * gapZ + (random() - 0.5) * jitter,
        ],
        scale: [width, height, width],
        rotation: [(random() - 0.5) * 0.5, random() * Math.PI, (random() - 0.5) * 0.5],
        color,
        floatSpeed: 0.6 + random() * 1.1,
        floatIntensity: 0.55 + random() * 0.85,
        rotationIntensity: 0.15 + random() * 0.45,
        lift: (wave * 0.5 + 0.62) * (0.85 + scrubRandom() * 0.55),
        swell: Math.sin(column * 1.3 + row * 0.7 + 0.6) * 0.5,
        spin: (0.55 + scrubRandom() * 1.05) * (scrubRandom() > 0.5 ? 1 : -1),
      });
    }
  }

  return blocks;
}

/**
 * `'towers'` — the same XZ grid `createLatticeBlocks` uses, but each cell stacks a variable
 * number of small cubes into a column instead of holding one scaled block. The stack height per
 * cell follows a radial falloff from the centre (`profile`), which is what produces the
 * bar-chart / skyline silhouette. The grid itself is shrunk before stacking so the total
 * instance count stays in the same order of magnitude as the flat lattice's budget.
 */
function createTowerBlocks(budget: Budget, palette: Palette): readonly Block[] {
  const columns = Math.max(3, Math.round(budget.columns * 0.6));
  const rows = Math.max(3, Math.round(budget.rows * 0.6));
  const random = createRandom(0x9e3779b1);
  const scrubRandom = createRandom(0x27d4eb31);
  const blocks: Block[] = [];

  const gapX = 1.75;
  const gapZ = 1.7;
  const originX = -((columns - 1) * gapX) / 2;
  const originZ = -((rows - 1) * gapZ) / 2 - 0.6;
  const unit = 0.42;

  for (let column = 0; column < columns; column += 1) {
    for (let row = 0; row < rows; row += 1) {
      const cx = column / Math.max(columns - 1, 1) - 0.5;
      const cz = row / Math.max(rows - 1, 1) - 0.5;
      const profile = Math.max(0, 1 - Math.sqrt(cx * cx + cz * cz) * 1.5);
      const segments = 1 + Math.round(profile * 3 + random() * 0.4);

      const width = 0.46 + random() * 0.16;
      const gradient = clamp01((column / Math.max(columns - 1, 1)) * 0.6 + (row / Math.max(rows - 1, 1)) * 0.4);
      const baseX = originX + column * gapX;
      const baseZ = originZ + row * gapZ;

      for (let level = 0; level < segments; level += 1) {
        const color = new THREE.Color().copy(palette.cool).lerp(palette.warm, gradient);
        // The capstone of every tower gets an accent tint, so the silhouette reads as lit blocks
        // stacked into columns rather than one gradient-painted slab.
        if (level === segments - 1) color.lerp(palette.accent, 0.55);

        blocks.push({
          id: `tw${column}-${row}-${level}`,
          position: [baseX, -0.35 + unit * (level + 0.5), baseZ],
          scale: [width, unit * 0.92, width],
          rotation: [0, (random() - 0.5) * 0.08, 0],
          color,
          floatSpeed: 0.5 + random() * 0.6,
          floatIntensity: 0.2 + random() * 0.25,
          rotationIntensity: 0.05 + random() * 0.08,
          lift: 0.3 + scrubRandom() * 0.3,
          swell: Math.sin(column * 1.3 + row * 0.7 + level * 0.9) * 0.2,
          spin: (0.2 + scrubRandom() * 0.3) * (scrubRandom() > 0.5 ? 1 : -1),
        });
      }
    }
  }

  return blocks;
}

/**
 * `'rings'` — blocks placed on `ringCount` concentric circles instead of a rectangular grid.
 * Each ring gets more slots than the one inside it (a believable radial density), and every
 * block's yaw follows its angle so it reads as facing tangent to the ring rather than randomly
 * oriented. Total block count matches `columns * rows`, the same overall budget the flat lattice
 * uses.
 */
function createRingBlocks(budget: Budget, palette: Palette): readonly Block[] {
  const total = budget.columns * budget.rows;
  const random = createRandom(0x85ebca77);
  const scrubRandom = createRandom(0xc2b2ae3d);
  const blocks: Block[] = [];

  const ringCount = Math.max(2, Math.min(4, Math.round(budget.rows / 1.4)));
  const baseRadius = 1.7;
  const ringGap = 1.35;

  for (let ring = 0; ring < ringCount; ring += 1) {
    const radius = baseRadius + ring * ringGap;
    const itemsInRing = Math.max(4, Math.round((total / ringCount) * (0.7 + ring * 0.5)));

    for (let i = 0; i < itemsInRing; i += 1) {
      const angle = (i / itemsInRing) * Math.PI * 2 + ring * 0.35;
      const gradient = ring / Math.max(ringCount - 1, 1);
      const color = new THREE.Color().copy(palette.cool).lerp(palette.warm, gradient);
      if (random() > 0.82) color.lerp(palette.accent, 0.6);

      const width = 0.5 + random() * 0.28;
      const height = width * (0.9 + random() * 0.9);

      blocks.push({
        id: `rg${ring}-${i}`,
        position: [Math.cos(angle) * radius, -0.35 + random() * 0.9, Math.sin(angle) * radius],
        scale: [width, height, width],
        rotation: [(random() - 0.5) * 0.3, angle, (random() - 0.5) * 0.3],
        color,
        floatSpeed: 0.55 + random() * 0.9,
        floatIntensity: 0.4 + random() * 0.7,
        rotationIntensity: 0.12 + random() * 0.35,
        lift: 0.4 + scrubRandom() * 0.5,
        swell: Math.sin(ring * 1.4 + i * 0.5) * 0.35,
        spin: (0.4 + scrubRandom() * 0.8) * (scrubRandom() > 0.5 ? 1 : -1),
      });
    }
  }

  return blocks;
}

/**
 * `'spiral'` — blocks rise along a single helical path: angle and height both grow linearly
 * with index, radius grows more slowly. Count matches `columns * rows`, same as the flat
 * lattice.
 */
function createSpiralBlocks(budget: Budget, palette: Palette): readonly Block[] {
  const total = budget.columns * budget.rows;
  const random = createRandom(0x27220a95);
  const scrubRandom = createRandom(0x9e6b3a3d);
  const blocks: Block[] = [];

  const turns = 2.4;
  const radiusStart = 1.1;
  const radiusGrowth = 2.1;
  const heightSpan = 4.6;

  for (let i = 0; i < total; i += 1) {
    const t = total > 1 ? i / (total - 1) : 0;
    const angle = t * turns * Math.PI * 2;
    const radius = radiusStart + t * radiusGrowth;
    const color = new THREE.Color().copy(palette.cool).lerp(palette.warm, t);
    if (random() > 0.85) color.lerp(palette.accent, 0.6);

    const width = 0.46 + random() * 0.26;
    const height = width * (0.85 + random() * 0.8);

    blocks.push({
      id: `sp${i}`,
      position: [Math.cos(angle) * radius, -0.9 + t * heightSpan, Math.sin(angle) * radius],
      scale: [width, height, width],
      rotation: [(random() - 0.5) * 0.25, angle, (random() - 0.5) * 0.25],
      color,
      floatSpeed: 0.5 + random() * 0.8,
      floatIntensity: 0.35 + random() * 0.6,
      rotationIntensity: 0.1 + random() * 0.3,
      lift: 0.35 + scrubRandom() * 0.45,
      swell: Math.sin(i * 0.6) * 0.3,
      spin: (0.35 + scrubRandom() * 0.7) * (scrubRandom() > 0.5 ? 1 : -1),
    });
  }

  return blocks;
}

/**
 * `'scatter'` — a golden-angle disc fill (the same even-density technique GlassBlob's `'cluster'`
 * orb layout uses) instead of a grid, with far more per-instance scale variance than any other
 * variant. That variance, not just the non-grid placement, is what reads as organic rather than
 * gridded. Count matches `columns * rows`.
 */
function createScatterBlocks(budget: Budget, palette: Palette): readonly Block[] {
  const total = budget.columns * budget.rows;
  const random = createRandom(0x51ed270b);
  const scrubRandom = createRandom(0x1b56c4f5);
  const blocks: Block[] = [];

  const goldenAngle = 2.399963;
  const maxRadius = Math.sqrt(total) * 0.95;

  for (let i = 0; i < total; i += 1) {
    const angle = i * goldenAngle;
    // sqrt spacing keeps the scatter's AREA density even instead of bunching at the centre.
    const radius = Math.sqrt(i / total) * maxRadius;
    const gradient = clamp01(radius / maxRadius);
    const color = new THREE.Color().copy(palette.cool).lerp(palette.warm, gradient);
    if (random() > 0.8) color.lerp(palette.accent, 0.6);

    const width = 0.32 + random() * 0.62;
    const height = width * (0.7 + random() * 1.7);

    blocks.push({
      id: `sc${i}`,
      position: [Math.cos(angle) * radius, -0.35 + random() * 1.4, Math.sin(angle) * radius],
      scale: [width, height, width],
      rotation: [(random() - 0.5) * 0.6, random() * Math.PI * 2, (random() - 0.5) * 0.6],
      color,
      floatSpeed: 0.5 + random() * 1.2,
      floatIntensity: 0.5 + random() * 0.9,
      rotationIntensity: 0.15 + random() * 0.5,
      lift: 0.4 + scrubRandom() * 0.6,
      swell: Math.sin(i * 0.83) * 0.4,
      spin: (0.4 + scrubRandom() * 1.0) * (scrubRandom() > 0.5 ? 1 : -1),
    });
  }

  return blocks;
}

/** Dispatch to the variant-specific layout. See {@link FloatingGridVariant} for what each does. */
function createBlocks(budget: Budget, palette: Palette, variant: FloatingGridVariant): readonly Block[] {
  switch (variant) {
    case 'towers':
      return createTowerBlocks(budget, palette);
    case 'rings':
      return createRingBlocks(budget, palette);
    case 'spiral':
      return createSpiralBlocks(budget, palette);
    case 'scatter':
      return createScatterBlocks(budget, palette);
    case 'lattice':
    default:
      return createLatticeBlocks(budget, palette);
  }
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The canvas runs on a demand frameloop, and the instance matrices, the mirror pass and the
 * contact shadows each need a real frame before they are correct. Under reduced motion nothing
 * else invalidates, so without this the scene could settle on an unfinished frame.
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
  variant: FloatingGridVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands
   * alone in a `<Hero3D>`. It arrives as a plain prop because React context does not cross
   * the `<Canvas>` reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function FloatingGridContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const fieldRef = React.useRef<THREE.Group>(null);
  /** The ambient drift, kept separately so the scrub can be added to it absolutely. */
  const drift = React.useRef(0);
  /** Captured on the first scrubbed frame so every camera move is measured from the preset. */
  const baseCamera = React.useRef<{ y: number; z: number; fov: number } | null>(null);

  const blocks = React.useMemo(() => createBlocks(budget, palette, variant), [budget, palette, variant]);

  // One ref per instance, created once per layout. Scrolling re-poses the field by mutating
  // these objects — re-rendering two dozen instances on every scroll frame would stutter.
  const instanceRefs = React.useMemo(
    () => blocks.map(() => React.createRef<THREE.Object3D>()),
    [blocks],
  );

  // `Instances` takes one geometry for the whole batch. Every variant here differs in
  // ARRANGEMENT, not per-instance shape, so one rounded box serves all of them — `blocks`'
  // per-instance `scale` is what gives `towers`' segments and `scatter`'s loose sizing their
  // distinct silhouettes.
  const blockGeometry = React.useMemo(() => new RoundedBoxGeometry(1, 1, 1, 4, 0.16), []);
  const blockMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        roughness: 0.22,
        metalness: 0.72,
        envMapIntensity: 1.25,
      }),
    [],
  );
  const floorGeometry = React.useMemo(() => new THREE.PlaneGeometry(70, 70), []);

  React.useEffect(() => () => blockGeometry.dispose(), [blockGeometry]);
  React.useEffect(() => () => blockMaterial.dispose(), [blockMaterial]);
  React.useEffect(() => () => floorGeometry.dispose(), [floorGeometry]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas would paint once and sleep; without this the field would
  // never respond to the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    if (reduced) return;

    // Ambient drift keeps running underneath the scrub — the two blend rather than replace.
    drift.current += Math.min(delta, 0.05) * budget.drift;

    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    const field = fieldRef.current;
    if (field) field.rotation.y = drift.current + eased * SCRUB_FIELD_SWING;

    // Standalone hero: the drift above is the whole scene, exactly as before.
    if (!progress) return;

    const camera = state.camera;
    if (!baseCamera.current) {
      baseCamera.current = {
        y: camera.position.y,
        z: camera.position.z,
        fov: camera instanceof THREE.PerspectiveCamera ? camera.fov : 0,
      };
    }
    const base = baseCamera.current;
    camera.position.y = base.y - SCRUB_DESCENT * eased;
    camera.position.z = base.z - SCRUB_DOLLY * eased;
    if (camera instanceof THREE.PerspectiveCamera) {
      const fov = base.fov + SCRUB_FOV * eased;
      // Only when it actually moved: `updateProjectionMatrix` is not free, and at rest
      // (progress pinned at either end) this runs every frame.
      if (camera.fov !== fov) {
        camera.fov = fov;
        camera.updateProjectionMatrix();
      }
    }

    // Re-pose every instance from its own base. `Float` drives the wrapper group above each
    // one, so these local writes ADD to the drifting rather than fighting it.
    for (let index = 0; index < blocks.length; index += 1) {
      const node = instanceRefs[index]?.current;
      if (!node) continue;
      const block = blocks[index];
      const swell = 1 + block.swell * eased;
      node.position.set(
        block.position[0],
        block.position[1] + block.lift * eased,
        block.position[2],
      );
      node.scale.set(block.scale[0] * swell, block.scale[1] * swell, block.scale[2] * swell);
      node.rotation.set(
        block.rotation[0],
        block.rotation[1] + block.spin * eased,
        block.rotation[2],
      );
    }
  });

  return (
    <>
      <ambientLight intensity={0.35} />
      <directionalLight position={[6, 9, 5]} intensity={1.5} />
      <pointLight position={[-6, 3, -4]} intensity={22} distance={20} color={palette.accent} />
      <pointLight position={[6, 1.5, 4]} intensity={14} distance={18} color={palette.warm} />

      <group ref={fieldRef}>
        <Instances
          geometry={blockGeometry}
          material={blockMaterial}
          limit={blocks.length}
          range={blocks.length}
          frustumCulled={false}
        >
          {blocks.map((block, index) => (
            <Float
              key={block.id}
              enabled={!reduced}
              autoInvalidate
              speed={block.floatSpeed * budget.floatSpeed}
              rotationIntensity={block.rotationIntensity * budget.floatAmount}
              floatIntensity={block.floatIntensity * budget.floatAmount}
              floatingRange={[-0.22, 0.22]}
            >
              <Instance
                ref={instanceRefs[index]}
                position={[block.position[0], block.position[1], block.position[2]]}
                scale={[block.scale[0], block.scale[1], block.scale[2]]}
                rotation={[block.rotation[0], block.rotation[1], block.rotation[2]]}
                color={block.color}
              />
            </Float>
          ))}
        </Instances>
      </group>

      <mesh geometry={floorGeometry} position={[0, FLOOR_Y, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <MeshReflectorMaterial
          mirror={0.62}
          resolution={512}
          blur={[260, 80]}
          mixBlur={1.1}
          mixStrength={38}
          mixContrast={1.05}
          depthScale={1.15}
          minDepthThreshold={0.35}
          maxDepthThreshold={1.4}
          roughness={0.92}
          metalness={0.55}
          color={palette.floor}
        />
      </mesh>

      <ContactShadows
        position={[0, FLOOR_Y + 0.01, 0]}
        scale={26}
        opacity={0.55}
        blur={2.6}
        far={5}
        resolution={256}
        color="#000000"
      />

      {/* Studio softboxes built from emissive planes — no HDRI, no network. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={6} color="#ffffff" scale={[12, 4, 1]} position={[0, 8, -6]} />
        <Lightformer form="rect" intensity={3.2} color={palette.accent} scale={[5, 8, 1]} position={[-9, 2, 3]} />
        <Lightformer form="rect" intensity={2.6} color={palette.cool} scale={[5, 8, 1]} position={[9, 2, -2]} />
        <Lightformer form="rect" intensity={1.8} color="#ffffff" scale={[10, 3, 1]} position={[0, -6, 4]} />
      </Environment>
    </>
  );
}

export interface FloatingGridProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** How many blocks and how much they move. Defaults to `'medium'` (24 blocks); `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the block gradient, the accent lights and the floor tint. */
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
   * Brand + theme parameters. `primary` drives the block gradient and the floor tint, `accent`
   * re-hues the accent-lit blocks and lights, `density` moves the column/row ladder, `speed`
   * scales the float and drift, `background` sets the canvas clear colour, and `variant` picks
   * how the field is arranged — `'lattice'` (default) | `'towers'` | `'rings'` | `'spiral'` |
   * `'scatter'` — see {@link FloatingGridVariant}. All optional — omit `params` and the scene
   * renders exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * A lattice of polished rounded blocks drifting above a mirror floor under studio softboxes.
 * Every block is a GPU instance of one geometry, so up to thirty-five of them cost a single
 * draw call; each gets its own float speed, phase and colour, which is what stops the field
 * from pulsing in unison. Lighting comes from `<Lightformer>` planes inside an `<Environment>`,
 * so the reflections are entirely procedural — no HDRI, no textures, no network.
 *
 * Reduced motion holds the blocks at their resting positions, still lit and still reflected.
 *
 * **Inside `<Scene3DStory>` the scroll flies you into it.** Progress dollies the camera down
 * and forward into the lattice — widening the lens as it closes in so the formation never
 * falls out of frame — turns the whole field, and staggers every block's height, size and
 * spin along a standing wave, so the scatter reorganises into a formation lifting off the
 * mirror. Scroll back and it settles exactly where it started. Standalone in a `<Hero3D>`
 * there is no progress to read, and it drifts as it always has.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <FloatingGrid />
 * </section>
 *
 * @example
 * // Denser and more energetic, announced to screen readers.
 * <FloatingGrid color="#38bdf8" intensity="high" ariaLabel="Floating grid of polished blocks" />
 *
 * @example
 * // Blocks stacked into a bar-chart skyline instead of a flat grid.
 * <FloatingGrid color="#38bdf8" params={{ variant: 'towers' }} />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="FloatingGrid" className="h-[70vh]" />
 */
export function FloatingGrid({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = false,
  poster,
  onReady,
  params,
}: FloatingGridProps) {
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
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#5b8cff' });
  // `scaleMotion` returns the ORIGINAL budget object when speed is 1, so the unparameterised
  // scene keeps the identity its contents used to receive and rebuilds nothing.
  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  // `variant` doubles as the reserved tone name (consumed above, by buildPalette) OR one of this
  // scene's own arrangements — never both at once. Unrecognised or absent (including the tone
  // names themselves) resolves to 'lattice', the original flat grid, unchanged.
  const resolved = React.useMemo(() => pickVariant(variant, FLOATING_GRID_VARIANTS), [variant]);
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
      camera={{ position: [0, 2.9, 8.6], fov: 38 }}
    >
      <SceneBackground color={background} />
      <FloatingGridContents
        budget={budget}
        variant={resolved}
        palette={palette}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default FloatingGrid;
