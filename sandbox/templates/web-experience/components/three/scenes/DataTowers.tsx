'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { ContactShadows, Environment, Grid, Lightformer, MeshReflectorMaterial } from '@react-three/drei';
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
  /**
   * Columns per side. ALWAYS EVEN: centres then land on half-steps, which puts every `<Grid>`
   * hairline exactly between two columns instead of straight through one.
   */
  readonly columns: number;
  /** Mirror-pass resolution for the plate — the most expensive knob in this scene. */
  readonly reflector: number;
  readonly bloom: number;
  /** How far the columns breathe when the scene stands alone, as a fraction of their height. */
  readonly breath: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { columns: 12, reflector: 128, bloom: 0.6, breath: 0.035 },
  medium: { columns: 14, reflector: 256, bloom: 0.85, breath: 0.055 },
  high: { columns: 16, reflector: 512, bloom: 1.05, breath: 0.075 },
};

/**
 * `breath` is the only motion knob on the budget — an amplitude, not a rate — so `params.speed`
 * scales how far the resting field breathes. `columns` (a count) and `reflector` (a resolution)
 * must never be scaled here.
 */
const MOTION_KEYS = ['breath'] as const;

/**
 * `params.variant` — how the columns are ARRANGED in the plate's plane, not just their tint.
 * Every arrangement below still samples the SAME two-reading `sampleReading()` field at each
 * column's own `(x, z)` — only the POSITIONS a variant places columns at change (see
 * `placementsFor()`) — so the scroll morph between readings keeps making sense for every one of
 * them, not just the default.
 *
 * - `'field'` (default) — the original dense rectangular grid, unchanged.
 * - `'towers'` — far fewer, taller, thicker columns on a coarse grid: an architectural read
 *   instead of a data-field one.
 * - `'ring'` — three concentric rings instead of a rectangular grid.
 * - `'wave'` — three lanes of columns strung along a sine-wave path instead of a rectangle: a
 *   meandering river of data.
 * - `'core'` — spokes of columns radiating outward from one oversized central spike, in a
 *   starburst instead of a grid.
 */
type TowerVariant = 'field' | 'towers' | 'ring' | 'wave' | 'core';
const TOWER_VARIANTS: readonly TowerVariant[] = ['field', 'towers', 'ring', 'wave', 'core'];

/** World units between column centres. */
const SPACING = 0.62;
/** Footprint of one column. The remainder of `SPACING` is the gap between them. */
const FOOTPRINT = 0.42;
/** Shortest and tallest a column can get. Everything else is read against this band. */
const MIN_HEIGHT = 0.14;
const HEIGHT_RANGE = 2.35;
/** The plate every column stands on. */
const PLATE_Y = 0;
/** Height of the target plane — the "you are here" line a dashboard would draw. */
const THRESHOLD = 1.62;

/**
 * How much of the scroll is spent staggering the change across the field.
 *
 * 0 would flip every column at once, which reads as one object being scaled. At 0.45 the
 * change crosses the grid as a diagonal front — which is what makes it read as data arriving.
 */
const STAGGER_SPAN = 0.45;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both the orbit and every column's transition so nothing snaps. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the same numbers are plotted on every render and machine. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One reading of the field: a smooth 2D function sampled per column.
 *
 * Smooth on purpose — random heights read as noise, whereas a continuous surface reads as a
 * measurement with ridges, troughs and a shape you can follow across the grid.
 */
interface Distribution {
  readonly fx: number;
  readonly fz: number;
  readonly px: number;
  readonly pz: number;
  readonly fd: number;
  readonly pd: number;
  readonly fr: number;
  readonly pr: number;
}

/** Two readings far enough apart that the field visibly re-sorts between them. */
const READING_A: Distribution = { fx: 0.92, fz: 1.04, px: 0.4, pz: 1.9, fd: 0.74, pd: 0.2, fr: 1.15, pr: 0.9 };
const READING_B: Distribution = { fx: 1.38, fz: 0.7, px: 2.6, pz: 0.3, fd: 1.12, pd: 2.4, fr: 0.78, pr: 2.2 };

function sampleReading(x: number, z: number, reading: Distribution): number {
  return (
    Math.sin(x * reading.fx + reading.px) * Math.cos(z * reading.fz + reading.pz) * 0.55 +
    Math.sin((x * 0.7 + z * 0.9) * reading.fd + reading.pd) * 0.3 +
    Math.cos(Math.hypot(x, z) * reading.fr - reading.pr) * 0.34
  );
}

/** Map a raw sample onto the height band, biased so the tall columns stay a minority. */
function toHeight(sample: number, jitter: number): number {
  const normalised = clamp01(sample * 0.42 + 0.5);
  return MIN_HEIGHT + Math.pow(normalised, 1.3) * HEIGHT_RANGE + jitter;
}

interface Column {
  readonly x: number;
  readonly z: number;
  /** XZ instance-scale multiplier layered on top of the shared `FOOTPRINT` — `1` reproduces the
   *  original footprint exactly; `'towers'` and `'core'` use this to read as chunkier columns. */
  readonly footprint: number;
  /** Height under reading A / reading B. The scroll morphs between the two — both are the SAME
   *  `sampleReading()` field sampled at this column's own position, so the morph stays coherent
   *  under every arrangement, not just `'field'`. */
  readonly heightA: number;
  readonly heightB: number;
  /** 0..1 across the diagonal `(x + z)` — when this column's turn in the transition comes. */
  readonly stagger: number;
  /** Breathing phase, so the resting field ripples instead of pulsing as one slab. */
  readonly phase: number;
  readonly seed: number;
}

interface Field {
  readonly columns: readonly Column[];
  /** Half-width of the plotted area, in world units — whatever REALLY bounds this variant's
   *  positions, since the plate, the `<Grid>` and the threshold plane all size off it. */
  readonly extent: number;
}

/** Ring-to-ring angular spacing for `'ring'`, tuned close to `SPACING` so a ring-based field
 *  reads at roughly the same density as the square grid it replaces. */
const RING_ARC_SPACING = SPACING * 1.15;
/** Spokes radiating out for `'core'` — enough to read as a starburst without crowding at the
 *  innermost, thickest ring. */
const CORE_SPOKES = 8;
/** Radius step along each `'core'` spoke, wider than `SPACING` so the chunky inner columns (see
 *  `corePlacements()`) clear their neighbours on the adjacent spoke. */
const CORE_RADIUS_STEP = SPACING * 1.3;
/** Parallel lanes `'wave'` strings its columns along, either side of the centre line. */
const WAVE_LANE_OFFSETS: readonly number[] = [-1, 0, 1];

/** One column's target position plus the two scale multipliers layered on top of the shared
 *  height/footprint mapping — `1`/`1` reproduces the original mapping exactly. */
interface Placement {
  readonly x: number;
  readonly z: number;
  readonly footprint: number;
  readonly heightScale: number;
}

/** `'field'` (default): the original dense `(i, j)` grid, unchanged. */
function fieldPlacements(budget: Budget): readonly Placement[] {
  const half = (budget.columns - 1) / 2;
  const positions: Placement[] = [];
  for (let i = 0; i < budget.columns; i += 1) {
    for (let j = 0; j < budget.columns; j += 1) {
      positions.push({ x: (i - half) * SPACING, z: (j - half) * SPACING, footprint: 1, heightScale: 1 });
    }
  }
  return positions;
}

/** `'towers'`: a much coarser grid of far fewer columns, each scaled up thicker and taller — an
 *  architectural read instead of a data-field one. */
function towerPlacements(budget: Budget): readonly Placement[] {
  const count = Math.max(3, Math.round(budget.columns / 3));
  const spacing = SPACING * 2.7;
  const half = (count - 1) / 2;
  const positions: Placement[] = [];
  for (let i = 0; i < count; i += 1) {
    for (let j = 0; j < count; j += 1) {
      positions.push({
        x: (i - half) * spacing,
        z: (j - half) * spacing,
        footprint: 2.4,
        heightScale: 1.55,
      });
    }
  }
  return positions;
}

/** `'ring'`: three concentric rings instead of a rectangular grid, columns evenly spaced by
 *  angle around each. */
function ringPlacements(budget: Budget): readonly Placement[] {
  const baseRadius = ((budget.columns - 1) / 2) * SPACING;
  const rings = [0.36, 0.68, 1.0].map((factor) => baseRadius * factor);
  const positions: Placement[] = [];
  for (const radius of rings) {
    const count = Math.max(6, Math.round((2 * Math.PI * radius) / RING_ARC_SPACING));
    for (let k = 0; k < count; k += 1) {
      const angle = (k / count) * Math.PI * 2;
      positions.push({
        x: Math.cos(angle) * radius,
        z: Math.sin(angle) * radius,
        footprint: 1,
        heightScale: 1,
      });
    }
  }
  return positions;
}

/** `'wave'`: columns strung along a sine-wave path across three parallel lanes instead of
 *  filling a rectangle — a meandering river of data instead of a field of it. */
function wavePlacements(budget: Budget): readonly Placement[] {
  const extent = ((budget.columns - 1) / 2) * SPACING;
  const amplitude = extent * 0.42;
  const along = Math.max(8, Math.round(budget.columns * 1.1));
  const laneOffset = SPACING * 1.3;
  const positions: Placement[] = [];
  for (const lane of WAVE_LANE_OFFSETS) {
    for (let i = 0; i < along; i += 1) {
      const t = along === 1 ? 0 : i / (along - 1);
      const x = -extent + t * extent * 2;
      const z = amplitude * Math.sin(t * Math.PI * 4) + lane * laneOffset;
      positions.push({ x, z, footprint: 1, heightScale: 1 });
    }
  }
  return positions;
}

/** `'core'`: spokes radiating outward from one deliberately oversized central column, in a
 *  starburst instead of a grid — a lit spike bleeding outward rather than a field. */
function corePlacements(budget: Budget): readonly Placement[] {
  const steps = Math.max(4, Math.round(budget.columns * 0.5));
  const positions: Placement[] = [{ x: 0, z: 0, footprint: 1.4, heightScale: 2.0 }];
  for (let s = 0; s < CORE_SPOKES; s += 1) {
    const angle = (s / CORE_SPOKES) * Math.PI * 2;
    for (let step = 1; step <= steps; step += 1) {
      const radius = step * CORE_RADIUS_STEP;
      const t = step / steps;
      positions.push({
        x: Math.cos(angle) * radius,
        z: Math.sin(angle) * radius,
        // Thicker and taller near the centre, tapering out toward the rim — the "radiating
        // outward from a spike" read.
        footprint: lerp(1.3, 0.85, t),
        heightScale: lerp(1.5, 0.55, t),
      });
    }
  }
  return positions;
}

/**
 * Every arrangement's positions, plus the extent that REALLY bounds them — the plate, the
 * `<Grid>` and the threshold plane all size off this, not off `budget.columns` directly.
 *
 * `'field'` reproduces the historical `half * SPACING + FOOTPRINT * 0.5` formula exactly; every
 * other arrangement derives its margin from each placement's OWN footprint, so a chunkier column
 * (`'towers'`, `'core'`'s centre spike) still clears whatever it stands on.
 */
function placementsFor(
  budget: Budget,
  variant: TowerVariant,
): { positions: readonly Placement[]; extent: number } {
  if (variant === 'field') {
    const half = (budget.columns - 1) / 2;
    return { positions: fieldPlacements(budget), extent: half * SPACING + FOOTPRINT * 0.5 };
  }

  const positions =
    variant === 'towers'
      ? towerPlacements(budget)
      : variant === 'ring'
        ? ringPlacements(budget)
        : variant === 'wave'
          ? wavePlacements(budget)
          : corePlacements(budget);

  let reach = FOOTPRINT * 0.5;
  for (const placement of positions) {
    const half = (FOOTPRINT * placement.footprint) / 2;
    reach = Math.max(reach, Math.abs(placement.x) + half, Math.abs(placement.z) + half);
  }
  return { positions, extent: reach };
}

/**
 * Lay out the field and plot both readings onto it.
 *
 * `'field'` is the historical square `(i, j)` footprint, unchanged. The other four variants only
 * change WHERE a column's `(x, z)` sits (`placementsFor()`) and how much its footprint/height are
 * scaled on top of the mapping; `sampleReading()` itself is reused untouched for every variant,
 * since it only ever reads world `x`/`z` — so the scroll morph between readings stays coherent
 * under every arrangement, not just the default. Every draw comes off one seeded stream in the
 * SAME order (jitter, seed, phase) regardless of variant, so `'field'` stays byte-identical to
 * its historical output.
 */
function createField(budget: Budget, variant: TowerVariant): Field {
  const random = createRandom(0x51ab7d3);
  const { positions, extent } = placementsFor(budget, variant);

  const columns: Column[] = positions.map((placement) => {
    const { x, z, footprint, heightScale } = placement;
    // A small fixed jitter shared by both readings: individual columns keep their character
    // while the DISTRIBUTION is what changes.
    const jitter = random() * 0.14;
    const seed = random();

    return {
      x,
      z,
      footprint,
      heightA: toHeight(sampleReading(x, z, READING_A), jitter) * heightScale,
      heightB: toHeight(sampleReading(x, z, READING_B), jitter) * heightScale,
      stagger: clamp01(((x + z) / (2 * Math.max(extent, 1e-3))) * 0.5 + 0.5),
      phase: random() * Math.PI * 2,
      seed,
    };
  });

  return { columns, extent };
}

interface Palette {
  readonly low: THREE.Color;
  readonly high: THREE.Color;
  readonly peak: THREE.Color;
  readonly scan: THREE.Color;
  readonly plate: THREE.Color;
  readonly gridCell: THREE.Color;
  readonly gridSection: THREE.Color;
  readonly fog: THREE.Color;
  readonly threshold: THREE.Color;
}

/**
 * Derive the whole readout — value ramp, plate, grid, sweep — from one brand colour.
 *
 * `accent` and `variant` come from `SceneParams`: `createSwatchFactory` pulls the hue-SHIFTED
 * swatches toward the accent hue and leaves the on-brand ones alone, and applies the reserved
 * tone variants. With neither supplied it reproduces the hand-rolled `at()` this palette used
 * to declare, bit for bit.
 */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    // A real value ramp: cool and dim at the bottom of the scale, hot and bright at the top.
    low: at(-0.06, hsl.s * 0.7 + 0.1, 0.34),
    high: at(0.02, hsl.s * 0.8 + 0.2, 0.6),
    peak: at(0.09, hsl.s + 0.3, 0.78),
    scan: at(0.05, hsl.s * 0.5 + 0.25, 0.82),
    plate: at(-0.02, hsl.s * 0.35, 0.03),
    gridCell: at(0, hsl.s * 0.5, 0.2),
    gridSection: at(0.03, hsl.s * 0.7, 0.42),
    fog: at(-0.02, hsl.s * 0.4, 0.035),
    threshold: at(0.06, hsl.s * 0.6 + 0.2, 0.62),
  };
}

/**
 * The orbit, as absolute endpoints. Both ends are composed shots: the section opens on a
 * three-quarter view of the whole field and closes higher and further round, looking along the
 * ridges the new reading has built.
 */
const ORBIT = {
  azimuth: [-0.34, 0.88] as const,
  radius: [7.9, 6.6] as const,
  height: [3.2, 4.7] as const,
  targetY: [0.85, 1.1] as const,
};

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

/**
 * A column with softened vertical edges, standing on `y = 0` with a height of exactly 1.
 *
 * Extruded rather than a rounded box on purpose: only the profile carries the radius, so a
 * column is scaled in Y alone and its corner arris stays identical whether it plots 0.2 or 2.4.
 * A rounded box would smear its radius up the tall ones — and, because three transforms
 * instance normals with `mat3` rather than the inverse transpose, non-axis-aligned faces under
 * a 10× stretch would light as if they faced the sky.
 */
function createColumnGeometry(size: number, radius: number): THREE.BufferGeometry {
  const half = size / 2;
  const r = Math.min(radius, half * 0.9);
  const shape = new THREE.Shape();
  shape.moveTo(-half + r, -half);
  shape.lineTo(half - r, -half);
  shape.quadraticCurveTo(half, -half, half, -half + r);
  shape.lineTo(half, half - r);
  shape.quadraticCurveTo(half, half, half - r, half);
  shape.lineTo(-half + r, half);
  shape.quadraticCurveTo(-half, half, -half, half - r);
  shape.lineTo(-half, -half + r);
  shape.quadraticCurveTo(-half, -half, -half + r, -half);

  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: 1,
    bevelEnabled: false,
    curveSegments: 3,
    steps: 1,
  });
  // Extrusion runs along +Z; stand it up so +Y is the value and the base sits on the plate.
  geometry.rotateX(-Math.PI / 2);
  return geometry;
}

interface ColumnUniforms {
  uExtent: THREE.IUniform<number>;
  uScan: THREE.IUniform<number>;
  uScanColor: THREE.IUniform<THREE.Color>;
  uGlow: THREE.IUniform<number>;
  uBody: THREE.IUniform<number>;
}

const COLUMN_VERTEX_HEAD = /* glsl */ `
attribute vec3 aTint;
attribute float aSeed;
uniform float uExtent;
varying vec3 vBar;
varying vec3 vBarNormal;
varying vec3 vTint;
varying float vSeed;
varying float vBarHeight;
varying float vWave;
`;

const COLUMN_VERTEX_BODY = /* glsl */ `
  // Position within the FIELD, not within the unit column: the instance matrix carries this
  // column's value, so the cap glow and the value ring stay glued to the top of the bar
  // however far it grows.
  vec3 barPosition = position;
  float barHeight = 1.0;
  float wave = 0.5;
  #ifdef USE_INSTANCING
    barPosition = (instanceMatrix * vec4(position, 1.0)).xyz;
    barHeight = length(instanceMatrix[1].xyz);
    vec3 barOrigin = instanceMatrix[3].xyz;
    // 0 at the near corner, 1 at the far one: the axis the update sweeps along.
    wave = clamp(((barOrigin.x + barOrigin.z) / (2.0 * uExtent)) * 0.5 + 0.5, 0.0, 1.0);
  #endif
  vBar = barPosition;
  vBarNormal = normalize(normal);
  vTint = aTint;
  vSeed = aSeed;
  vBarHeight = max(barHeight, 1e-3);
  vWave = wave;
`;

const COLUMN_FRAGMENT_HEAD = /* glsl */ `
uniform float uScan;
uniform vec3 uScanColor;
uniform float uGlow;
uniform float uBody;
varying vec3 vBar;
varying vec3 vBarNormal;
varying vec3 vTint;
varying float vSeed;
varying float vBarHeight;
varying float vWave;
`;

const COLUMN_FRAGMENT_BODY = /* glsl */ `
  // The cap is the reading: the one face that is fully lit.
  float cap = smoothstep(0.72, 0.97, vBarNormal.y);
  float climb = clamp(vBar.y / vBarHeight, 0.0, 1.0);

  // Light climbs the column and pools under the cap — a readout, not a painted box.
  float body = pow(climb, 4.0);
  // The hairline a chart would draw at the value.
  float ringAA = fwidth(climb) * 1.5 + 0.008;
  float ring = 1.0 - smoothstep(0.0, ringAA + 0.012, abs(climb - 0.94));
  // Fresnel edge — what makes an opaque solid read as glass rather than plastic.
  float fresnel = pow(1.0 - abs(dot(normalize(vViewPosition), normal)), 3.0);
  // The sweep crossing the field: at rest it loops, under scroll it IS the update front.
  float sweep = exp(-pow((vWave - uScan) * 7.0, 2.0));

  vec3 readout = vTint * (body * 0.9 + ring * 1.7 + cap * 2.4 + fresnel * 0.5);
  readout += uScanColor * sweep * (0.3 + cap * 1.3 + ring * 0.8);
  totalEmissiveRadiance += readout * uGlow * (0.86 + 0.28 * vSeed);
`;

/**
 * One glass material for the whole field, with the readout injected into three's own standard
 * shader — so the columns still take real lights, real environment reflections and real fog
 * while the value glow costs nothing but arithmetic. No texture is involved anywhere, which is
 * what makes it safe in an offline sandbox.
 *
 * Deliberately opaque: 200-odd transparent instances cannot be depth-sorted against each other,
 * so real transmission would flicker as the camera orbits. A dark tinted body plus a fresnel
 * edge and an emissive cap gives the glass read without the sorting.
 */
function createColumnMaterial(uniforms: ColumnUniforms): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    color: '#ffffff', // the real colour arrives per instance through aTint
    roughness: 0.14,
    metalness: 0.35,
    envMapIntensity: 1.5,
  });

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uExtent = uniforms.uExtent;
    shader.uniforms.uScan = uniforms.uScan;
    shader.uniforms.uScanColor = uniforms.uScanColor;
    shader.uniforms.uGlow = uniforms.uGlow;
    shader.uniforms.uBody = uniforms.uBody;

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${COLUMN_VERTEX_HEAD}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${COLUMN_VERTEX_BODY}`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${COLUMN_FRAGMENT_HEAD}`)
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
  diffuseColor.rgb *= vTint * uBody + 0.012;`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>\n${COLUMN_FRAGMENT_BODY}`,
      );
  };
  // Without a stable key three re-keys the program off the patched source on every compile.
  material.customProgramCacheKey = () => 'data-towers-column-1';

  return material;
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The mirror pass, the contact shadows and the environment probe each need a real frame before
 * they are correct. Under reduced motion nothing else invalidates, so without this the scene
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
  variant: TowerVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone
   * in a `<Hero3D>`. It arrives as a plain prop because React context does not cross the
   * `<Canvas>` reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function DataTowersContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const meshRef = React.useRef<THREE.InstancedMesh>(null);
  const thresholdRef = React.useRef<THREE.Group>(null);
  const clock = React.useRef(4.2);

  const camera = useThree((state) => state.camera);
  const field = React.useMemo(() => createField(budget, variant), [budget, variant]);

  const geometry = React.useMemo(() => createColumnGeometry(FOOTPRINT, 0.07), []);
  const plateGeometry = React.useMemo(() => new THREE.PlaneGeometry(90, 90), []);
  const thresholdGeometry = React.useMemo(
    () => new THREE.PlaneGeometry(field.extent * 2.1, field.extent * 2.1),
    [field.extent],
  );
  const thresholdEdges = React.useMemo(
    () => new THREE.EdgesGeometry(thresholdGeometry),
    [thresholdGeometry],
  );

  const uniforms = React.useMemo<ColumnUniforms>(
    () => ({
      uExtent: { value: field.extent },
      uScan: { value: 0.42 },
      uScanColor: { value: palette.scan.clone() },
      uGlow: { value: 1.15 },
      uBody: { value: 0.26 },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  React.useEffect(() => {
    uniforms.uExtent.value = field.extent;
    uniforms.uScanColor.value.copy(palette.scan);
  }, [uniforms, field, palette]);

  const material = React.useMemo(() => createColumnMaterial(uniforms), [uniforms]);

  // Per-instance channels. The tint is rewritten every frame — a column's colour IS its value,
  // so it has to travel with the height rather than being baked once.
  const attributes = React.useMemo(() => {
    const tint = new THREE.InstancedBufferAttribute(new Float32Array(field.columns.length * 3), 3);
    tint.setUsage(THREE.DynamicDrawUsage);
    const seed = new THREE.InstancedBufferAttribute(new Float32Array(field.columns.length), 1);
    for (let index = 0; index < field.columns.length; index += 1) {
      seed.setX(index, field.columns[index].seed);
    }
    return { tint, seed };
  }, [field]);

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      position: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      color: new THREE.Color(),
      cameraPosition: new THREE.Vector3(),
      cameraTarget: new THREE.Vector3(),
    }),
    [],
  );

  React.useEffect(
    () => () => {
      [geometry, plateGeometry, thresholdGeometry, thresholdEdges].forEach((item) => item.dispose());
      material.dispose();
    },
    [geometry, plateGeometry, thresholdGeometry, thresholdEdges, material],
  );

  /**
   * Plot the field.
   *
   * `morph` is the scrub: at 0 every column shows reading A exactly (which is what a standalone
   * hero must show), and it crosses to reading B as a diagonal front — each column eased on its
   * own window, with a brief overshoot as its turn passes, so the field re-sorts the way a live
   * chart does rather than scaling as one lump.
   */
  const plot = React.useCallback(
    (time: number, morph: number) => {
      const mesh = meshRef.current;
      if (!mesh) return;

      const array = attributes.tint.array as Float32Array;

      for (let index = 0; index < field.columns.length; index += 1) {
        const column = field.columns[index];
        const start = column.stagger * STAGGER_SPAN;
        const local = clamp01((morph - start) / (1 - STAGGER_SPAN));
        const eased = smoothstep01(local);
        // A half-sine bump: the column overshoots exactly while its own transition is passing.
        const overshoot = 1 + Math.sin(local * Math.PI) * 0.16;
        const breath = 1 + budget.breath * Math.sin(time * 0.75 + column.phase);
        const height = Math.max(
          0.06,
          lerp(column.heightA, column.heightB, eased) * breath * overshoot,
        );

        scratch.position.set(column.x, PLATE_Y, column.z);
        scratch.scale.set(column.footprint, height, column.footprint);
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        mesh.setMatrixAt(index, scratch.matrix);

        // Colour is the value: the ramp re-sorts with the heights, so the whole field recolours
        // as it updates instead of staying a fixed rainbow.
        const value = clamp01((height - MIN_HEIGHT) / HEIGHT_RANGE);
        scratch.color.copy(palette.low).lerp(palette.high, Math.pow(value, 0.8));
        scratch.color.lerp(palette.peak, clamp01((value - 0.58) / 0.42) * 0.75);
        array[index * 3] = scratch.color.r;
        array[index * 3 + 1] = scratch.color.g;
        array[index * 3 + 2] = scratch.color.b;
      }

      mesh.instanceMatrix.needsUpdate = true;
      attributes.tint.needsUpdate = true;
    },
    [attributes, budget.breath, field, palette, scratch],
  );

  // Plot before the first paint, so there is never a frame of stacked unit cubes.
  React.useLayoutEffect(() => {
    const mesh = meshRef.current;
    if (!mesh) return;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aTint', attributes.tint);
    geometry.setAttribute('aSeed', attributes.seed);
    plot(clock.current, 0);
  }, [attributes, geometry, plot]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this, so
  // opening a `<Scene3DStory>` shows the same picture a `<Hero3D>` does.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(10);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the field would never
  // answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effect already plotted: the first reading,
    // fully lit and reflected, and completely still — including under a scroll.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);

    const morph = progress ? clampProgress(readProgress()) : 0;
    const eased = smoothstep01(morph);

    plot(clock.current, morph);

    // The sweep is the update front while scrolling, and a slow patrol across the field when
    // the scene stands alone — the tell that something is still being measured.
    uniforms.uScan.value = progress
      ? lerp(-0.15, 1.15, morph)
      : ((clock.current * 0.11) % 1.3) - 0.15;

    // The target line lifts a little as the new reading comes in, so the columns that clear it
    // are genuinely the ones that grew.
    const threshold = thresholdRef.current;
    if (threshold) threshold.position.y = THRESHOLD + eased * 0.22;

    if (!progress) return;

    sampleOrbit(morph, scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      {/* Just enough haze to put the far rows behind the near ones. */}
      <fog attach="fog" args={[palette.fog, 6, 24]} />

      <ambientLight intensity={0.35} />
      <hemisphereLight intensity={0.5} color={palette.high} groundColor={palette.fog} />
      <directionalLight position={[5, 9, 4]} intensity={1.25} />
      <directionalLight position={[-6, 4, -5]} intensity={0.5} color={palette.low} />

      <instancedMesh
        ref={meshRef}
        args={[undefined, undefined, field.columns.length]}
        geometry={geometry}
        material={material}
        frustumCulled={false}
      />

      {/* The target line: a faint plane plus its outline, exactly what a dashboard draws when
          it wants you to see which readings cleared the bar. */}
      <group ref={thresholdRef} position={[0, THRESHOLD, 0]}>
        <mesh geometry={thresholdGeometry} rotation={[-Math.PI / 2, 0, 0]}>
          <meshBasicMaterial
            color={palette.threshold}
            transparent
            opacity={0.07}
            blending={THREE.AdditiveBlending}
            depthWrite={false}
            side={THREE.DoubleSide}
            toneMapped={false}
          />
        </mesh>
        <lineSegments geometry={thresholdEdges} rotation={[-Math.PI / 2, 0, 0]}>
          <lineBasicMaterial
            color={palette.threshold}
            transparent
            opacity={0.55}
            depthWrite={false}
            toneMapped={false}
          />
        </lineSegments>
      </group>

      {/* Chart grid. Cell lines land exactly between column centres, so they read as the plot's
          own gridlines rather than a rug underneath it. */}
      <Grid
        position={[0, PLATE_Y + 0.006, 0]}
        args={[field.extent * 2, field.extent * 2]}
        infiniteGrid
        cellSize={SPACING}
        cellThickness={0.55}
        cellColor={palette.gridCell}
        sectionSize={SPACING * 4}
        sectionThickness={1.1}
        sectionColor={palette.gridSection}
        fadeDistance={26}
        fadeStrength={1.4}
        fadeFrom={1}
        side={THREE.DoubleSide}
      />

      {/* The plate. Its mirror is what doubles the readout downward and stops the columns
          looking like they are floating in a void. */}
      <mesh geometry={plateGeometry} position={[0, PLATE_Y, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <MeshReflectorMaterial
          mirror={0.55}
          resolution={budget.reflector}
          blur={[280, 90]}
          mixBlur={1.2}
          mixStrength={30}
          mixContrast={1.05}
          depthScale={1.1}
          minDepthThreshold={0.3}
          maxDepthThreshold={1.4}
          roughness={0.88}
          metalness={0.55}
          color={palette.plate}
        />
      </mesh>

      <ContactShadows
        position={[0, PLATE_Y + 0.012, 0]}
        scale={field.extent * 3}
        opacity={0.5}
        blur={2.2}
        far={5}
        resolution={256}
        color="#000000"
      />

      {/* Studio softboxes built from emissive planes — no HDRI, no network. They are the whole
          reason the columns read as polished glass. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={5} color="#ffffff" scale={[14, 5, 1]} position={[0, 9, -7]} />
        <Lightformer form="rect" intensity={3} color={palette.high} scale={[5, 9, 1]} position={[-10, 3, 4]} />
        <Lightformer form="rect" intensity={2.4} color={palette.peak} scale={[5, 9, 1]} position={[10, 3, -3]} />
        <Lightformer form="rect" intensity={1.6} color={palette.scan} scale={[12, 3, 1]} position={[0, -5, 5]} />
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.32}
          luminanceSmoothing={0.5}
          radius={0.7}
          mipmapBlur
        />
      </EffectComposer>
    </>
  );
}

export interface DataTowersProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Column count, mirror resolution and how much the field breathes. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the value ramp, the sweep, the grid and the plate. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the field breathes and the sweep patrols. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` becomes the value ramp, the sweep, the grid and the
   * plate, `accent` re-hues the higher end of the ramp, `density` moves the column count and
   * mirror resolution, `speed` scales how far the resting field breathes, `background` sets the
   * canvas clear colour, and `variant` picks how the columns are ARRANGED — `'field'` (default) |
   * `'towers'` | `'ring'` | `'wave'` | `'core'` — see {@link TowerVariant}. All optional — omit
   * `params` and the scene renders exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * A field of data, plotted in glass.
 *
 * Instanced columns whose heights follow a smooth seeded function — ridges, troughs and a shape
 * you can read across the plot, never noise — standing on a mirrored plate under its own
 * gridlines, with a target line floating at the value that matters. Each column is dark tinted
 * glass with a fresnel edge, a lit cap, a hairline value ring just below it and a colour taken
 * from its own height, so the field is a legend as well as a chart. One draw call plots the lot.
 *
 * `variant` chooses how the columns are ARRANGED — a dense rectangular field, a coarse grid of
 * architectural towers, concentric rings, a sine-wave river or a starburst radiating from a
 * central spike — while the readings plotted onto them are the same smooth seeded function every
 * time: only the `(x, z)` a column's index maps to changes, so the scroll morph between readings
 * keeps making sense under every arrangement.
 *
 * The readout is a shader injected into three's standard material, not a texture, so the
 * columns still take real lights, real environment reflections and real fog. Nothing here loads
 * an asset — no HDRI, no map, no font — so it is safe in an offline sandbox.
 *
 * Standing alone in a `<Hero3D>` the readings breathe out of phase and a soft sweep patrols the
 * field: something is still being measured.
 *
 * **Inside `<Scene3DStory>` the numbers change.** Progress morphs the field from one
 * distribution to another as a diagonal front — every column eased on its own window, with a
 * brief overshoot as its turn passes and its colour re-sorting with its height — while the
 * sweep rides the front, the target line lifts and the camera orbits round and up to look along
 * the ridges the new reading has built. Scroll back and it re-sorts to exactly where it began.
 *
 * Reduced motion parks the field on a still, fully lit frame of the first reading.
 *
 * Use it for analytics, dashboards, fintech, AI and B2B data products.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <DataTowers />
 * </section>
 *
 * @example
 * // Denser and brand-tinted, announced to screen readers.
 * <DataTowers color="#22d3ee" intensity="high" ariaLabel="A landscape of live metrics" />
 *
 * @example
 * // Concentric rings instead of the default rectangular field.
 * <DataTowers params={{ primary: '#22d3ee', variant: 'ring' }} />
 *
 * @example
 * // Scroll-scrubbed: one chapter per beat of the update.
 * <Scene3DStory
 *   scene="DataTowers"
 *   title="Every number, live"
 *   steps={[
 *     { title: 'Collect', description: 'Every event, from every surface.' },
 *     { title: 'Model', description: 'Shaped the moment it lands.' },
 *     { title: 'Decide', description: 'The answer before the meeting.' },
 *   ]}
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="DataTowers" className="h-[70vh]" />
 */
export function DataTowers({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: DataTowersProps) {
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
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#4f7dff' });
  // `scaleMotion` returns the ORIGINAL budget object when speed is 1, so the unparameterised
  // scene keeps the identity its contents used to receive and rebuilds nothing.
  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  // `variant` doubles as the reserved tone name (consumed above, by buildPalette) OR one of this
  // scene's own arrangements — never both. Unrecognised or absent (including the tone names
  // themselves) resolves to 'field', the original layout, unchanged.
  const topology = React.useMemo(() => pickVariant(variant, TOWER_VARIANTS), [variant]);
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
        fov: 40,
        near: 0.1,
        far: 90,
      }}
    >
      <SceneBackground color={background} />
      <DataTowersContents
        budget={budget}
        palette={palette}
        variant={topology}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default DataTowers;
