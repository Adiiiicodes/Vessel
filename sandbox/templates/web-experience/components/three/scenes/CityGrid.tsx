'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import {
  ContactShadows,
  Environment,
  Grid,
  Lightformer,
  MeshReflectorMaterial,
} from '@react-three/drei';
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
   * Lots per side of the block grid. ALWAYS EVEN: lot centres then land on half-units, which
   * puts every `<Grid>` hairline exactly down the middle of a street instead of through a
   * building. An odd count silently draws roads across the rooftops.
   */
  readonly lots: number;
  /** Mirror-pass resolution for the wet asphalt — the most expensive knob in this scene. */
  readonly reflector: number;
  /** Vehicles per avenue lane. */
  readonly traffic: number;
  readonly bloom: number;
  /** Radians per second the model turns when it stands alone. */
  readonly drift: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { lots: 12, reflector: 128, traffic: 5, bloom: 0.55, drift: 0.016 },
  medium: { lots: 14, reflector: 256, traffic: 8, bloom: 0.8, drift: 0.022 },
  high: { lots: 16, reflector: 512, traffic: 11, bloom: 1.05, drift: 0.028 },
};

/** Rate-like budget fields `params.speed` scales. Never a COUNT — that is `density`'s job. */
const MOTION_KEYS = ['drift'] as const;

/**
 * `params.variant` — the district itself, not just its tint. Each name reshapes the height
 * formula `createCity()` evaluates per lot (`CityTuning`'s `coreMultiplier`/`coreSharpness`/
 * `heightBase`/`heightCap` etc) and, for two of them, which lots get built at all — never just
 * a recoloured `'metropolis'`.
 *
 * - `'metropolis'` (default) — the original dense, peaked night skyline, unchanged.
 * - `'harbor'` — towers clustered on the far half of the grid; the near half is cleared
 *   outright, so the wet-asphalt mirror plane reads as open water.
 * - `'lowrise'` — a hard cap on every tower's height plus flatter, more uniform footprints: a
 *   wide, low skyline instead of a peaked one.
 * - `'megatower'` — most lots cleared and a razor-sharp height falloff, so only the one to
 *   three lots nearest the core survive as towering hero buildings.
 * - `'campus'` — a much higher plaza chance scatters gaps through the whole grid, combined
 *   with a low height cap and shrunken landmarks: sprawling low buildings with visible
 *   greenspace between them.
 */
type CityVariant = 'metropolis' | 'harbor' | 'lowrise' | 'megatower' | 'campus';
const CITY_VARIANTS: readonly CityVariant[] = ['metropolis', 'harbor', 'lowrise', 'megatower', 'campus'];

/** World units between lot centres. The street is whatever the footprint leaves over. */
const CELL = 1;
/** Storey height. Window bands are spaced by this and every roof is snapped to it. */
const FLOOR = 0.26;
/** Horizontal spacing of the window bays. */
const BAY = 0.145;
/** The avenue the camera flies down. Sits on a lot line, so a whole column of lots is street. */
const AVENUE_X = -0.5;
/** The cross street that meets it. */
const AVENUE_Z = 2.5;
/** Ground plane. The whole city is built upward from here. */
const GROUND_Y = 0;

/** Fog band at rest: the far blocks are already half-dissolved, which is what gives depth. */
const FOG_NEAR = 7;
const FOG_FAR = 30;
/** `<Grid>` fade distance at rest — kept in sync with the prop below. */
const GRID_FADE = 34;

/** Haze burns back across the section, so the scroll literally reveals the city's depth. */
const SCRUB_FOG_NEAR: readonly [number, number] = [FOG_NEAR, 13];
const SCRUB_FOG_FAR: readonly [number, number] = [FOG_FAR, 95];
const SCRUB_GRID_FADE: readonly [number, number] = [GRID_FADE, 90];

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases each leg of the flight so the camera settles instead of jerking. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the skyline is byte-identical on every render and machine. */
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
 * The camera flight, as absolute keyframes.
 *
 * Leg 1 drops from the establishing view into the street canyon; leg 2 climbs back out over the
 * rooftops. Every value is read from progress rather than accumulated, so scrolling back retraces
 * the flight exactly — and key 0 is also the standalone framing, so a `<Hero3D>` and the first
 * frame of a `<Scene3DStory>` are the same picture.
 */
interface FlightKey {
  readonly at: number;
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
}

const FLIGHT: readonly FlightKey[] = [
  { at: 0, position: [AVENUE_X, 3.1, 15.2], target: [AVENUE_X, 1.7, 0.5] },
  { at: 0.52, position: [AVENUE_X, 0.9, 4.2], target: [AVENUE_X, 2.1, -4.5] },
  { at: 1, position: [AVENUE_X - 0.4, 7.1, -3.2], target: [AVENUE_X, 0.4, -10.5] },
];

/** Writes the flight pose for `value` into the two scratch vectors. Allocates nothing. */
function sampleFlight(value: number, position: THREE.Vector3, target: THREE.Vector3): void {
  const p = clamp01(value);
  let index = FLIGHT.length - 2;
  for (let i = 0; i < FLIGHT.length - 1; i += 1) {
    if (p <= FLIGHT[i + 1].at) {
      index = i;
      break;
    }
  }
  const from = FLIGHT[index];
  const to = FLIGHT[index + 1];
  const t = smoothstep01(clamp01((p - from.at) / Math.max(to.at - from.at, 1e-4)));
  position.set(
    lerp(from.position[0], to.position[0], t),
    lerp(from.position[1], to.position[1], t),
    lerp(from.position[2], to.position[2], t),
  );
  target.set(
    lerp(from.target[0], to.target[0], t),
    lerp(from.target[1], to.target[1], t),
    lerp(from.target[2], to.target[2], t),
  );
}

interface Palette {
  readonly facadeDeep: THREE.Color;
  readonly facadeGlass: THREE.Color;
  readonly windowCool: THREE.Color;
  readonly windowWarm: THREE.Color;
  readonly fog: THREE.Color;
  readonly ground: THREE.Color;
  readonly street: THREE.Color;
  readonly avenue: THREE.Color;
  readonly sky: THREE.Color;
  readonly key: THREE.Color;
  readonly beacon: THREE.Color;
  readonly headlight: THREE.Color;
  readonly taillight: THREE.Color;
}

/**
 * Derive the whole night palette — glass, glazing, haze, tarmac — from one brand colour.
 *
 * `accent` and `variant` come from `SceneParams`: `createSwatchFactory` pulls the hue-SHIFTED
 * swatches toward the accent hue and leaves the on-brand ones alone, and applies the reserved
 * tone variants. With neither supplied it reproduces the hand-rolled `at()` this palette used
 * to declare, bit for bit.
 */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    facadeDeep: at(-0.02, hsl.s * 0.5, 0.055),
    facadeGlass: at(0.02, hsl.s * 0.6, 0.165),
    windowCool: at(0.02, hsl.s * 0.6 + 0.18, 0.68),
    // Deliberately NOT brand-derived: office lamplight is amber everywhere on earth, and the
    // amber/brand pairing is what stops the glazing reading as a single tinted decal.
    windowWarm: new THREE.Color().setHSL(0.085, 0.6, 0.63),
    fog: at(-0.02, hsl.s * 0.45, 0.05),
    ground: at(-0.02, hsl.s * 0.3, 0.028),
    street: at(0.01, hsl.s * 0.45, 0.24),
    avenue: at(0.03, hsl.s * 0.7 + 0.1, 0.5),
    sky: at(0.02, hsl.s * 0.7, 0.28),
    // Moonlight, not brand paint: a nearly white key is the only thing that models the massing
    // once the facades are this dark, and a tinted one just muddies them.
    key: at(0.02, hsl.s * 0.3, 0.84),
    beacon: new THREE.Color().setHSL(0.02, 0.85, 0.6),
    headlight: new THREE.Color().setHSL(0.1, 0.35, 0.86),
    taillight: new THREE.Color().setHSL(0.015, 0.85, 0.55),
  };
}

/** One instanced part: a tower, a setback crown, a mast, a beacon. */
interface Placement {
  readonly position: readonly [number, number, number];
  readonly scale: readonly [number, number, number];
  readonly rotationY: number;
  readonly tint: THREE.Color;
  /** Shifts this building's window pattern, so no two towers glaze identically. */
  readonly seed: number;
}

/** One vehicle: a light streak running an avenue lane. */
interface Streak {
  /** 0 = runs along Z at `AVENUE_X`; 1 = runs along X at `AVENUE_Z`. */
  readonly axis: 0 | 1;
  /** Signed offset from the centre line — the lane. */
  readonly lane: number;
  readonly offset: number;
  /** World units per second, signed: the sign is the direction of travel. */
  readonly speed: number;
  readonly length: number;
}

interface CityLayout {
  readonly towers: readonly Placement[];
  readonly spires: readonly Placement[];
  readonly drums: readonly Placement[];
  readonly masts: readonly Placement[];
  readonly beacons: readonly Placement[];
  readonly headlights: readonly Streak[];
  readonly taillights: readonly Streak[];
  /** Half-extent of the built area, in world units. */
  readonly radius: number;
  /**
   * The spire/drum landmarks' actual heights for this variant — `spireGeometry`/`drumGeometry`
   * must be BUILT at these, not scaled to them (see the note by `spires`/`drums` above).
   */
  readonly spireHeight: number;
  readonly drumHeight: number;
}

/** The three hero buildings, placed in world units so they hold for every grid size. */
const LANDMARKS = {
  spire: { x: 2.4, z: -3, height: 7 },
  drum: { x: -3.4, z: -1.4, height: 5.9 },
  stepped: { x: 0.9, z: -5.2 },
} as const;

/** The stepped landmark's base geometry — three shrinking volumes, at `landmarkScale = 1`. */
const STEPPED_STEPS_BASE: readonly (readonly [number, number, number, number])[] = [
  [0, 3.4, 1.05, 1.05],
  [3.4, 1.9, 0.78, 0.78],
  [5.3, 1.1, 0.52, 0.52],
];

/**
 * Everything `createCity()` reads to shape a skyline: how sharply height peaks near the
 * downtown core, whether (and how easily) a tower earns a stepped crown, the footprint span
 * lots are drawn from, how tall the three landmarks stand, how many extra towers earn a mast,
 * how often a lot is left as a plaza, a hard ceiling on any tower's height, and — for `'harbor'`
 * — the world-Z line beyond which no ordinary lot is built at all.
 *
 * `'metropolis'` reproduces the historical hand-written formula exactly — every constant here
 * is that formula's own number, just named and moved into one place so the other four variants
 * can retune it without touching `createCity()`'s control flow.
 */
interface CityTuning {
  /** Multiplies the core exponential in the height formula — the peak's height at the centre. */
  readonly coreMultiplier: number;
  /** Exponent applied to squared distance-from-core — bigger falls off faster (a sharper peak). */
  readonly coreSharpness: number;
  /** Flat additive floor under every lot's raw height, before the core/random terms. */
  readonly heightBase: number;
  /** Multiplier on the per-lot random term — how much lot-to-lot height varies. */
  readonly heightLift: number;
  /** Hard clamp applied to the raw height before it is snapped to a storey — `Infinity` for no cap. */
  readonly heightCap: number;
  /** Base footprint fraction of `CELL` every lot's width/depth starts from. */
  readonly footprintBase: number;
  /** Random span added on top of `footprintBase`. */
  readonly footprintSpan: number;
  /** Whether a tall-enough tower may grow a stepped crown at all. */
  readonly crownsEnabled: boolean;
  /** Height a tower must clear before it is even eligible for a crown. */
  readonly crownMinHeight: number;
  /** `rCrown` must exceed this for the crown to form. */
  readonly crownChance: number;
  /** Height a crowned tower must clear before it is eligible for the second, smaller cap. */
  readonly capMinHeight: number;
  /** `rCrown` must exceed this for the cap to form. */
  readonly capChance: number;
  /** Scales the three landmarks' heights. `1` reproduces their historical heights exactly. */
  readonly landmarkScale: number;
  /** How many of the tallest ordinary towers (height > 3) get a mast + beacon, on top of
   *  whatever the three landmarks already have. */
  readonly mastCount: number;
  /**
   * The SAME per-lot `rPlaza` draw is compared against this instead of a hard-coded number, so
   * `'campus'`'s scattered gaps and `'megatower'`'s near-total clearing reuse the existing
   * random stream rather than drawing extra values (which would shift every OTHER variant's
   * skyline — see the note on `createCity()`).
   */
  readonly plazaChance: number;
  /**
   * Lots with `z` beyond this are skipped outright, regardless of `rPlaza` — a purely
   * positional gate, not a random one, so it costs nothing from the seeded stream. `Infinity`
   * for every variant except `'harbor'`, which clears the near half of the grid so the
   * wet-asphalt mirror reads as open water.
   */
  readonly waterBoundary: number;
}

const CITY_TUNING: Record<CityVariant, CityTuning> = {
  // Unchanged from the scene's historical values — this is the exact skyline it has always drawn.
  metropolis: {
    coreMultiplier: 3.8,
    coreSharpness: 3.4,
    heightBase: 0.5,
    heightLift: 0.8,
    heightCap: Infinity,
    footprintBase: 0.5,
    footprintSpan: 0.16,
    crownsEnabled: true,
    crownMinHeight: 2.3,
    crownChance: 0.42,
    capMinHeight: 3.5,
    capChance: 0.72,
    landmarkScale: 1,
    mastCount: 5,
    plazaChance: 0.07,
    waterBoundary: Infinity,
  },
  // The same mixed-height skyline, but only across the far half of the grid: `waterBoundary`
  // clears every ordinary lot with `z` beyond it, and all three landmarks sit at negative `z`
  // (see `LANDMARKS`), so they stay safely on the built side — the near half is bare, reflective
  // ground, which the existing wet-asphalt mirror turns into open water for free.
  harbor: {
    coreMultiplier: 3.6,
    coreSharpness: 3.0,
    heightBase: 0.5,
    heightLift: 0.75,
    heightCap: Infinity,
    footprintBase: 0.5,
    footprintSpan: 0.16,
    crownsEnabled: true,
    crownMinHeight: 2.3,
    crownChance: 0.42,
    capMinHeight: 3.5,
    capChance: 0.72,
    landmarkScale: 1,
    mastCount: 5,
    plazaChance: 0.07,
    waterBoundary: 0.5,
  },
  // A hard `heightCap` guarantees a genuinely low skyline regardless of what the formula alone
  // would produce; flatter, more uniform footprints and crowns switched off keep the read wide
  // and even instead of peaked.
  lowrise: {
    coreMultiplier: 1.1,
    coreSharpness: 3.2,
    heightBase: 0.32,
    heightLift: 0.28,
    heightCap: 1.6,
    footprintBase: 0.58,
    footprintSpan: 0.12,
    crownsEnabled: false,
    crownMinHeight: 2.3,
    crownChance: 0.42,
    capMinHeight: 3.5,
    capChance: 0.72,
    landmarkScale: 0.55,
    mastCount: 2,
    plazaChance: 0.1,
    waterBoundary: Infinity,
  },
  // `plazaChance` reuses the SAME `rPlaza` draw to clear roughly three lots in four outright, and
  // a razor-sharp `coreSharpness` means only the one to three lots nearest the core still get a
  // tall raw height — everything else that survives the clearing stays near `heightBase`. The
  // landmarks are also scaled up, reinforcing the "a few towering heroes" read.
  megatower: {
    coreMultiplier: 7.5,
    coreSharpness: 9,
    heightBase: 0.4,
    heightLift: 0.3,
    heightCap: Infinity,
    footprintBase: 0.52,
    footprintSpan: 0.14,
    crownsEnabled: true,
    crownMinHeight: 2.3,
    crownChance: 0.3,
    capMinHeight: 3.2,
    capChance: 0.55,
    landmarkScale: 1.3,
    mastCount: 2,
    plazaChance: 0.78,
    waterBoundary: Infinity,
  },
  // A much higher `plazaChance` scatters gaps across the WHOLE grid instead of clearing one
  // region, `heightCap` keeps every survivor low, and the landmarks are shrunk to match — a
  // campus doesn't need skyscraper landmarks, and nothing here is tall enough to earn a mast.
  campus: {
    coreMultiplier: 0.35,
    coreSharpness: 4.5,
    heightBase: 0.28,
    heightLift: 0.22,
    heightCap: 1.1,
    footprintBase: 0.62,
    footprintSpan: 0.3,
    crownsEnabled: false,
    crownMinHeight: 2.3,
    crownChance: 0.42,
    capMinHeight: 3.5,
    capChance: 0.72,
    landmarkScale: 0.35,
    mastCount: 0,
    plazaChance: 0.42,
    waterBoundary: Infinity,
  },
};

/**
 * Lay out the city.
 *
 * A regular lot grid with two streets cut through it, heights falling away from a downtown core,
 * a scatter of empty plazas and three hand-placed landmarks. Everything comes off one seeded
 * stream and every lot draws the same number of values BEFORE any early exit, so cutting a lot
 * can never shift the rest of the skyline — true for every variant, since `variant` only ever
 * changes how the SAME drawn values are turned into a height/footprint/crown (via `plazaChance`
 * and `heightCap`) or adds a purely POSITIONAL gate (`waterBoundary`, which costs no random draw
 * at all), never how many values are drawn.
 */
function createCity(budget: Budget, palette: Palette, variant: CityVariant): CityLayout {
  const config = CITY_TUNING[variant];
  const random = createRandom(0x2f6b4c11);
  const towers: Placement[] = [];
  const masts: Placement[] = [];
  const beacons: Placement[] = [];
  const tall: { x: number; z: number; top: number; seed: number }[] = [];

  const { lots } = budget;
  const half = (lots - 1) / 2;
  const radius = half * CELL + 0.6;

  const crownTint = palette.facadeDeep.clone().lerp(palette.facadeGlass, 0.25);

  for (let i = 0; i < lots; i += 1) {
    for (let j = 0; j < lots; j += 1) {
      const rHeight = random();
      const rWidth = random();
      const rDepth = random();
      const rTint = random();
      const rPlaza = random();
      const rCrown = random();
      const seed = random();

      const x = (i - half) * CELL;
      const z = (j - half) * CELL;

      // Streets first: a whole column and a whole row of lots are tarmac.
      if (Math.abs(x - AVENUE_X) < CELL * 0.5) continue;
      if (Math.abs(z - AVENUE_Z) < CELL * 0.5) continue;
      // Landmark plots are cleared so a hero tower never grows out of a neighbour.
      if (Math.hypot(x - LANDMARKS.spire.x, z - LANDMARKS.spire.z) < 1.3) continue;
      if (Math.hypot(x - LANDMARKS.drum.x, z - LANDMARKS.drum.z) < 1.2) continue;
      if (Math.hypot(x - LANDMARKS.stepped.x, z - LANDMARKS.stepped.z) < 1.3) continue;
      // `'harbor'` only: a purely positional clear, so it costs nothing from the seeded stream.
      if (z > config.waterBoundary) continue;
      // A few plazas, so the grid is a city rather than a spreadsheet — or, for `'campus'` and
      // `'megatower'`, a great many of them, reusing this SAME draw rather than a new one.
      if (rPlaza < config.plazaChance) continue;

      // Downtown sits a little up-street from the origin, which is what makes the skyline read
      // as a silhouette with a peak instead of a flat field of equal boxes.
      const falloff = Math.hypot(x, z + 1) / (radius + 1.6);
      const core = Math.exp(-falloff * falloff * config.coreSharpness);
      const raw =
        config.heightBase +
        core * config.coreMultiplier * (0.32 + 0.78 * rHeight * rHeight) +
        rHeight * config.heightLift;
      const capped = Math.min(raw, config.heightCap);
      // Snapped to whole storeys, so roof lines land where the window bands do.
      const height = Math.max(0.45, Math.round(capped / FLOOR) * FLOOR);

      const width = CELL * (config.footprintBase + rWidth * config.footprintSpan);
      const depth = CELL * (config.footprintBase + rDepth * config.footprintSpan);
      const tint = palette.facadeDeep
        .clone()
        .lerp(palette.facadeGlass, clamp01(0.2 + rTint * 0.45 + height * 0.07));

      towers.push({ position: [x, GROUND_Y, z], scale: [width, height, depth], rotationY: 0, tint, seed });

      // Setbacks break the silhouette: a plain extruded box field reads as packaging, and the
      // stepped crown is the single cheapest thing that makes it read as architecture. Skipped
      // outright for variants that top their buildings out flat instead (`'lowrise'`'s uniform
      // blocks, `'campus'`'s squat buildings).
      let top = height;
      if (config.crownsEnabled && height > config.crownMinHeight && rCrown > config.crownChance) {
        const crown = 0.2 + rCrown * 0.45;
        towers.push({
          position: [x, top, z],
          scale: [width * 0.7, crown, depth * 0.7],
          rotationY: 0,
          tint: crownTint,
          seed,
        });
        top += crown;
        if (height > config.capMinHeight && rCrown > config.capChance) {
          const cap = 0.16 + rCrown * 0.3;
          towers.push({
            position: [x, top, z],
            scale: [width * 0.44, cap, depth * 0.44],
            rotationY: 0,
            tint: crownTint,
            seed,
          });
          top += cap;
        }
      }

      if (height > 3) tall.push({ x, z, top, seed });
    }
  }

  // The stepped landmark: three shrinking volumes, built from the same tower geometry, scaled by
  // `landmarkScale` (`1` for `'metropolis'`/`'harbor'`, up for `'megatower'`, down for the other two).
  const stepTint = palette.facadeDeep.clone().lerp(palette.facadeGlass, 0.55);
  const steps = STEPPED_STEPS_BASE.map(
    ([base, tallness, width, depth]) =>
      [base * config.landmarkScale, tallness * config.landmarkScale, width, depth] as const,
  );
  let steppedTop = 0;
  steps.forEach(([base, tallness, width, depth], index) => {
    towers.push({
      position: [LANDMARKS.stepped.x, base, LANDMARKS.stepped.z],
      scale: [width, tallness, depth],
      rotationY: 0,
      tint: stepTint,
      seed: 0.17 + index * 0.11,
    });
    steppedTop = Math.max(steppedTop, base + tallness);
  });

  const spireHeight = LANDMARKS.spire.height * config.landmarkScale;
  const drumHeight = LANDMARKS.drum.height * config.landmarkScale;

  // Scale stays `[1, 1, 1]` deliberately: like `createSpireGeometry`/`createDrumGeometry` say,
  // these are tapered, non-axis-aligned shapes built AT `spireHeight`/`drumHeight` below, not
  // unit shapes stretched with an instance scale — three transforms instance normals with `mat3`
  // rather than the inverse transpose, so a scaled taper would light as if it faced the sky.
  const spires: Placement[] = [
    {
      position: [LANDMARKS.spire.x, GROUND_Y, LANDMARKS.spire.z],
      scale: [1, 1, 1],
      rotationY: 0,
      tint: palette.facadeDeep.clone().lerp(palette.facadeGlass, 0.7),
      seed: 0.61,
    },
  ];

  const drums: Placement[] = [
    {
      position: [LANDMARKS.drum.x, GROUND_Y, LANDMARKS.drum.z],
      scale: [1, 1, 1],
      rotationY: 0,
      tint: palette.facadeDeep.clone().lerp(palette.facadeGlass, 0.85),
      seed: 0.29,
    },
  ];

  // Masts + aircraft beacons crown the landmarks and, per `mastCount`, the tallest ordinary
  // towers. They cost almost nothing and they are most of what sells "skyline" at a glance.
  const mastTint = palette.facadeDeep.clone();
  const mastSites: { x: number; z: number; top: number; length: number; seed: number }[] = [
    { x: LANDMARKS.spire.x, z: LANDMARKS.spire.z, top: spireHeight, length: 0.85, seed: 0.61 },
    { x: LANDMARKS.stepped.x, z: LANDMARKS.stepped.z, top: steppedTop, length: 0.6, seed: 0.17 },
    { x: LANDMARKS.drum.x, z: LANDMARKS.drum.z, top: drumHeight, length: 0.42, seed: 0.29 },
  ];
  tall
    .slice()
    .sort((a, b) => b.top - a.top)
    .slice(0, config.mastCount)
    .forEach((site) => {
      mastSites.push({ x: site.x, z: site.z, top: site.top, length: 0.32 + site.seed * 0.4, seed: site.seed });
    });

  mastSites.forEach((site) => {
    masts.push({
      position: [site.x, site.top, site.z],
      scale: [1, site.length, 1],
      rotationY: 0,
      tint: mastTint,
      seed: site.seed,
    });
    beacons.push({
      position: [site.x, site.top + site.length, site.z],
      scale: [1, 1, 1],
      rotationY: 0,
      tint: palette.beacon,
      seed: site.seed,
    });
  });

  // Traffic. Two lanes per avenue running opposite ways: whites coming toward the camera,
  // reds heading away — the read every long-exposure city photograph trades on.
  const span = radius + 2.5;
  const axes: readonly (0 | 1)[] = [0, 1];
  const headlights: Streak[] = [];
  const taillights: Streak[] = [];
  for (let lane = 0; lane < budget.traffic; lane += 1) {
    for (let index = 0; index < axes.length; index += 1) {
      const axis = axes[index];
      headlights.push({
        axis,
        length: 0.34 + random() * 0.5,
        lane: -0.17,
        offset: random() * span * 2 - span,
        speed: 3.1 + random() * 2.4,
      });
      taillights.push({
        axis,
        length: 0.34 + random() * 0.5,
        lane: 0.17,
        offset: random() * span * 2 - span,
        speed: -(3.1 + random() * 2.4),
      });
    }
  }

  return { towers, spires, drums, masts, beacons, headlights, taillights, radius, spireHeight, drumHeight };
}

/**
 * A column with softened vertical edges, standing on `y = 0` so an instance's Y scale is its
 * height in world units.
 *
 * Extruded rather than a `RoundedBoxGeometry` on purpose: only the profile is rounded, so a
 * tower stretched to eight units keeps the same crisp 4 cm arris a two-unit one has. A rounded
 * box would smear its corner radius up the building.
 */
function createTowerGeometry(radius: number): THREE.BufferGeometry {
  const half = 0.5;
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
    curveSegments: 2,
    steps: 1,
  });
  // Extrusion runs along +Z; stand it up so +Y is the height and the base sits on the ground.
  geometry.rotateX(-Math.PI / 2);
  return geometry;
}

/**
 * The tapered landmark, built at its FINAL height with an instance scale of 1.
 *
 * Deliberately not a unit shape scaled up: three transforms instance normals with `mat3` rather
 * than the inverse transpose, so a sloped facade stretched 7× in Y would light as if it faced
 * the sky. Axis-aligned faces survive that, tapered ones do not.
 */
function createSpireGeometry(height: number): THREE.BufferGeometry {
  const geometry = new THREE.CylinderGeometry(0.3, 0.52, height, 4, 1);
  geometry.rotateY(Math.PI / 4); // square the faces up with the street grid
  geometry.translate(0, height / 2, 0);
  return geometry;
}

/** The round glass landmark. Same rule as the spire: real height, no vertical scaling. */
function createDrumGeometry(height: number): THREE.BufferGeometry {
  const geometry = new THREE.CylinderGeometry(0.44, 0.5, height, 30, 1);
  geometry.translate(0, height / 2, 0);
  return geometry;
}

/** Facade uniforms, shared by every program the facade material compiles. */
interface FacadeUniforms {
  uTime: THREE.IUniform<number>;
  uWindowCool: THREE.IUniform<THREE.Color>;
  uWindowWarm: THREE.IUniform<THREE.Color>;
  uWindowStrength: THREE.IUniform<number>;
  uFloorHeight: THREE.IUniform<number>;
  uBayWidth: THREE.IUniform<number>;
}

const FACADE_VERTEX_HEAD = /* glsl */ `
attribute vec3 aTint;
attribute float aSeed;
varying vec3 vFacade;
varying vec3 vFacadeNormal;
varying vec3 vTint;
varying float vSeed;
`;

const FACADE_VERTEX_BODY = /* glsl */ `
  // Position within the CITY, not within the unit box: the instance matrix carries this
  // building's height and footprint, so the window grid keeps one constant real-world size
  // however tall or wide the tower it lands on is.
  vec3 facadePosition = position;
  #ifdef USE_INSTANCING
    facadePosition = (instanceMatrix * vec4(position, 1.0)).xyz;
  #endif
  vFacade = facadePosition;
  vFacadeNormal = normalize(normal);
  vTint = aTint;
  vSeed = aSeed;
`;

const FACADE_FRAGMENT_HEAD = /* glsl */ `
uniform float uTime;
uniform vec3 uWindowCool;
uniform vec3 uWindowWarm;
uniform float uWindowStrength;
uniform float uFloorHeight;
uniform float uBayWidth;
varying vec3 vFacade;
varying vec3 vFacadeNormal;
varying vec3 vTint;
varying float vSeed;

float cityHash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
`;

const FACADE_FRAGMENT_BODY = /* glsl */ `
  // Glazing belongs on the elevations only: roofs, setback tops and the arrises stay dark.
  float facing = 1.0 - smoothstep(0.30, 0.62, abs(vFacadeNormal.y));

  // Run along whichever elevation this fragment sits on, so bays never smear round a corner.
  float bay = mix(vFacade.x, vFacade.z, step(0.5, abs(vFacadeNormal.x)));

  float floorCoord = vFacade.y / uFloorHeight + vSeed * 3.1;
  float bayCoord = bay / uBayWidth + vSeed * 7.3;
  float floorAA = max(fwidth(floorCoord), 1e-4);
  float bayAA = max(fwidth(bayCoord), 1e-4);

  float bandY = 1.0 - smoothstep(0.19 - floorAA, 0.19 + floorAA, abs(fract(floorCoord) - 0.5));
  float bandX = 1.0 - smoothstep(0.30 - bayAA, 0.30 + bayAA, abs(fract(bayCoord) - 0.5));

  vec2 room = vec2(floor(bayCoord), floor(floorCoord));
  float occupancy = cityHash(room + vSeed * 37.0);
  // Roughly three rooms in five are lit, and they breathe out of phase — a static decal of
  // stripes reads as wallpaper, a drifting one reads as a building full of people.
  float lit = step(0.42, occupancy) * (0.66 + 0.34 * sin(uTime * 0.55 + occupancy * 43.0));

  // Once a bay is narrower than a pixel the stripes turn into moire; fade to their average
  // instead, which keeps the far blocks glowing without the shimmer.
  float detail = 1.0 - smoothstep(0.18, 0.6, max(floorAA, bayAA));
  float windows = facing * lit * mix(0.34, bandY * bandX, detail);

  // Street level is shopfront, not office: a warm band tying the towers to the tarmac.
  float plinth = (1.0 - smoothstep(0.0, 0.42, vFacade.y)) * facing;

  vec3 pane = mix(uWindowCool, uWindowWarm, cityHash(room.yx + vSeed * 11.0));
  totalEmissiveRadiance += pane * windows * uWindowStrength;
  totalEmissiveRadiance += uWindowWarm * plinth * uWindowStrength * 0.34;
`;

/**
 * One polished-glass material for every building in the city, with the glazing injected into
 * three's own standard shader — so the towers still take real lights, real environment
 * reflections and real fog, and the windows cost nothing but arithmetic. No texture is
 * involved anywhere, which is what makes it safe in an offline sandbox.
 */
function createFacadeMaterial(uniforms: FacadeUniforms): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    color: '#ffffff', // the real colour arrives per instance through aTint
    roughness: 0.26,
    metalness: 0.66,
    envMapIntensity: 1.15,
  });

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uWindowCool = uniforms.uWindowCool;
    shader.uniforms.uWindowWarm = uniforms.uWindowWarm;
    shader.uniforms.uWindowStrength = uniforms.uWindowStrength;
    shader.uniforms.uFloorHeight = uniforms.uFloorHeight;
    shader.uniforms.uBayWidth = uniforms.uBayWidth;

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${FACADE_VERTEX_HEAD}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${FACADE_VERTEX_BODY}`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FACADE_FRAGMENT_HEAD}`)
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
  diffuseColor.rgb *= vTint;
  // Concrete canyons are darker at the bottom. Cheap, and it stops the field looking flat.
  diffuseColor.rgb *= mix(0.5, 1.0, clamp(vFacade.y / 4.0, 0.0, 1.0));`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>\n${FACADE_FRAGMENT_BODY}`,
      );
  };
  // Without a stable key three re-keys the program off the patched source on every compile.
  material.customProgramCacheKey = () => 'city-grid-facade-1';

  return material;
}

interface InstancedClusterProps {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  items: readonly Placement[];
  /** Beacons only: blink the instance scale instead of holding it. */
  pulse?: boolean;
  reduced?: boolean;
}

/**
 * A batch of identical parts drawn in ONE call, carrying its own per-instance tint and seed.
 *
 * The tint travels on a custom `aTint` attribute rather than three's `instanceColor`: as of
 * r170 `instanceColor` is only multiplied into the fragment when `USE_COLOR` is also defined,
 * which needs a per-vertex colour attribute this geometry has no reason to own.
 */
function InstancedCluster({ geometry, material, items, pulse = false, reduced = false }: InstancedClusterProps) {
  const meshRef = React.useRef<THREE.InstancedMesh>(null);
  const elapsed = React.useRef(0);

  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      euler: new THREE.Euler(),
      position: new THREE.Vector3(),
      scale: new THREE.Vector3(),
    }),
    [],
  );

  const write = React.useCallback(
    (time: number) => {
      const mesh = meshRef.current;
      if (!mesh) return;

      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        // A sharp, slow blink — `pow` on a clipped sine spends most of the cycle dark.
        const blink = pulse
          ? 0.35 + 0.65 * Math.pow(Math.max(0, Math.sin(time * 1.7 + item.seed * 6.283)), 6)
          : 1;
        scratch.euler.set(0, item.rotationY, 0);
        scratch.quaternion.setFromEuler(scratch.euler);
        scratch.position.set(item.position[0], item.position[1], item.position[2]);
        scratch.scale.set(item.scale[0] * blink, item.scale[1] * blink, item.scale[2] * blink);
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        mesh.setMatrixAt(index, scratch.matrix);
      }

      mesh.instanceMatrix.needsUpdate = true;
    },
    [items, pulse, scratch],
  );

  React.useLayoutEffect(() => {
    const mesh = meshRef.current;
    if (!mesh) return;

    const tint = new Float32Array(items.length * 3);
    const seed = new Float32Array(items.length);
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      tint[index * 3] = item.tint.r;
      tint[index * 3 + 1] = item.tint.g;
      tint[index * 3 + 2] = item.tint.b;
      seed[index] = item.seed;
    }
    geometry.setAttribute('aTint', new THREE.InstancedBufferAttribute(tint, 3));
    geometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seed, 1));

    if (pulse) mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    write(0);
  }, [geometry, items, pulse, write]);

  useFrame((_, delta) => {
    if (!pulse || reduced) return;
    elapsed.current += Math.min(delta, 0.05);
    write(elapsed.current);
  });

  if (items.length === 0) return null;

  return (
    <instancedMesh
      ref={meshRef}
      args={[undefined, undefined, items.length]}
      geometry={geometry}
      material={material}
      frustumCulled={false}
    />
  );
}

interface TrafficProps {
  streaks: readonly Streak[];
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  span: number;
  reduced: boolean;
}

/** One lane direction of light streaks, wrapped end-to-end so the avenues never empty out. */
function Traffic({ streaks, geometry, material, span, reduced }: TrafficProps) {
  const meshRef = React.useRef<THREE.InstancedMesh>(null);
  const elapsed = React.useRef(0);

  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      euler: new THREE.Euler(),
      position: new THREE.Vector3(),
      scale: new THREE.Vector3(),
    }),
    [],
  );

  const write = React.useCallback(
    (time: number) => {
      const mesh = meshRef.current;
      if (!mesh) return;
      const loop = span * 2;

      for (let index = 0; index < streaks.length; index += 1) {
        const streak = streaks[index];
        // Wrapped with two mods so a negative speed stays inside the band as well.
        const travelled = (((streak.offset + time * streak.speed + span) % loop) + loop) % loop;
        const along = travelled - span;

        if (streak.axis === 0) {
          scratch.position.set(AVENUE_X + streak.lane, 0.045, along);
          scratch.euler.set(0, 0, 0);
        } else {
          scratch.position.set(along, 0.045, AVENUE_Z + streak.lane);
          scratch.euler.set(0, Math.PI / 2, 0);
        }
        scratch.quaternion.setFromEuler(scratch.euler);
        scratch.scale.set(0.05, 0.02, streak.length);
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        mesh.setMatrixAt(index, scratch.matrix);
      }

      mesh.instanceMatrix.needsUpdate = true;
    },
    [scratch, span, streaks],
  );

  React.useLayoutEffect(() => {
    const mesh = meshRef.current;
    if (!mesh) return;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    write(0);
  }, [write]);

  useFrame((_, delta) => {
    if (reduced) return;
    elapsed.current += Math.min(delta, 0.05);
    write(elapsed.current);
  });

  if (streaks.length === 0) return null;

  return (
    <instancedMesh
      ref={meshRef}
      args={[undefined, undefined, streaks.length]}
      geometry={geometry}
      material={material}
      frustumCulled={false}
    />
  );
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
  variant: CityVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone
   * in a `<Hero3D>`. It arrives as a plain prop because React context does not cross the
   * `<Canvas>` reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function CityGridContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const cityRef = React.useRef<THREE.Group>(null);
  const fogRef = React.useRef<THREE.Fog>(null);
  const gridRef = React.useRef<THREE.Mesh>(null);
  /** Turntable drift, accumulated apart from the scroll so the scroll term stays absolute. */
  const drift = React.useRef(0);
  const clock = React.useRef(6.5);

  const camera = useThree((state) => state.camera);
  const layout = React.useMemo(() => createCity(budget, palette, variant), [budget, palette, variant]);

  const uniforms = React.useMemo<FacadeUniforms>(
    () => ({
      uTime: { value: 6.5 },
      uWindowCool: { value: palette.windowCool.clone() },
      uWindowWarm: { value: palette.windowWarm.clone() },
      uWindowStrength: { value: 1.9 },
      uFloorHeight: { value: FLOOR },
      uBayWidth: { value: BAY },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  React.useEffect(() => {
    uniforms.uWindowCool.value.copy(palette.windowCool);
    uniforms.uWindowWarm.value.copy(palette.windowWarm);
  }, [uniforms, palette]);

  const facadeMaterial = React.useMemo(() => createFacadeMaterial(uniforms), [uniforms]);
  const mastMaterial = React.useMemo(
    () => new THREE.MeshStandardMaterial({ color: palette.facadeDeep, roughness: 0.4, metalness: 0.8 }),
    [palette],
  );
  const beaconMaterial = React.useMemo(
    () => new THREE.MeshBasicMaterial({ color: palette.beacon, toneMapped: false }),
    [palette],
  );
  const headlightMaterial = React.useMemo(
    () => new THREE.MeshBasicMaterial({ color: palette.headlight, toneMapped: false }),
    [palette],
  );
  const taillightMaterial = React.useMemo(
    () => new THREE.MeshBasicMaterial({ color: palette.taillight, toneMapped: false }),
    [palette],
  );

  const towerGeometry = React.useMemo(() => createTowerGeometry(0.045), []);
  // Built AT the variant's actual landmark height — never a unit shape instance-scaled to it,
  // per the note on `createSpireGeometry`/`createDrumGeometry` and on `spires`/`drums` above.
  const spireGeometry = React.useMemo(() => createSpireGeometry(layout.spireHeight), [layout.spireHeight]);
  const drumGeometry = React.useMemo(() => createDrumGeometry(layout.drumHeight), [layout.drumHeight]);
  const mastGeometry = React.useMemo(() => {
    const geometry = new THREE.CylinderGeometry(0.012, 0.026, 1, 6);
    geometry.translate(0, 0.5, 0);
    return geometry;
  }, []);
  const beaconGeometry = React.useMemo(() => new THREE.SphereGeometry(0.05, 10, 8), []);
  const headlightGeometry = React.useMemo(() => new THREE.BoxGeometry(1, 1, 1), []);
  const taillightGeometry = React.useMemo(() => new THREE.BoxGeometry(1, 1, 1), []);
  const groundGeometry = React.useMemo(() => new THREE.PlaneGeometry(160, 160), []);

  React.useEffect(
    () => () => {
      [
        towerGeometry,
        spireGeometry,
        drumGeometry,
        mastGeometry,
        beaconGeometry,
        headlightGeometry,
        taillightGeometry,
        groundGeometry,
      ].forEach((geometry) => geometry.dispose());
      [facadeMaterial, mastMaterial, beaconMaterial, headlightMaterial, taillightMaterial].forEach(
        (material) => material.dispose(),
      );
    },
    [
      towerGeometry,
      spireGeometry,
      drumGeometry,
      mastGeometry,
      beaconGeometry,
      headlightGeometry,
      taillightGeometry,
      groundGeometry,
      facadeMaterial,
      mastMaterial,
      beaconMaterial,
      headlightMaterial,
      taillightMaterial,
    ],
  );

  // Scratch vectors for the flight — allocating inside useFrame would churn the GC.
  const flight = React.useMemo(() => ({ position: new THREE.Vector3(), target: new THREE.Vector3() }), []);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this, so
  // opening a `<Scene3DStory>` shows the same picture a `<Hero3D>` does.
  React.useLayoutEffect(() => {
    sampleFlight(0, flight.position, flight.target);
    camera.position.copy(flight.position);
    camera.lookAt(flight.target);
  }, [camera, flight]);

  useWarmFrames(10);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the flight would
  // never move, however far you scrolled.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the establishing frame the layout effect already posed: lit,
    // glazed, reflected and completely still — including under a scroll.
    if (reduced) return;

    const step = Math.min(delta, 0.05);
    clock.current += step;
    uniforms.uTime.value = clock.current;
    drift.current += step * budget.drift;

    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    // The turntable is the standalone scene's whole motion — and it unwinds to nothing as the
    // flight starts, because a city that rotates while you fly down its avenue is nauseating.
    const city = cityRef.current;
    if (city) city.rotation.y = drift.current * (1 - eased);

    if (!progress) return;

    sampleFlight(eased, flight.position, flight.target);
    state.camera.position.copy(flight.position);
    state.camera.lookAt(flight.target);

    const fog = fogRef.current;
    if (fog) {
      fog.near = lerp(SCRUB_FOG_NEAR[0], SCRUB_FOG_NEAR[1], eased);
      fog.far = lerp(SCRUB_FOG_FAR[0], SCRUB_FOG_FAR[1], eased);
    }

    // drei's `<Grid>` fades its hairlines in its own shader; pushing that distance out as the
    // haze lifts is what turns "less fog" into visible depth. Written defensively — an
    // unexpected material simply leaves the streets as authored.
    const grid = gridRef.current;
    if (grid) {
      const material = grid.material as THREE.ShaderMaterial;
      const fade = material.uniforms?.fadeDistance;
      if (fade) fade.value = lerp(SCRUB_GRID_FADE[0], SCRUB_GRID_FADE[1], eased);
    }
  });

  return (
    <>
      <fog ref={fogRef} attach="fog" args={[palette.fog, FOG_NEAR, FOG_FAR]} />

      {/* Night lighting: a cold moon key that models the massing, a hemisphere to keep the
          shadow sides readable, and a warm downtown glow rising off the streets. */}
      <ambientLight intensity={0.2} />
      <hemisphereLight intensity={0.55} color={palette.sky} groundColor={palette.fog} />
      <directionalLight position={[9, 13, 7]} intensity={1.6} color={palette.key} />
      <directionalLight position={[-7, 5, -6]} intensity={0.45} color={palette.windowCool} />
      <pointLight position={[0, 0.8, -1]} intensity={16} distance={13} color={palette.windowWarm} />

      <group ref={cityRef}>
        <InstancedCluster geometry={towerGeometry} material={facadeMaterial} items={layout.towers} />
        <InstancedCluster geometry={spireGeometry} material={facadeMaterial} items={layout.spires} />
        <InstancedCluster geometry={drumGeometry} material={facadeMaterial} items={layout.drums} />
        <InstancedCluster geometry={mastGeometry} material={mastMaterial} items={layout.masts} />
        <InstancedCluster
          geometry={beaconGeometry}
          material={beaconMaterial}
          items={layout.beacons}
          pulse
          reduced={reduced}
        />

        <Traffic
          streaks={layout.headlights}
          geometry={headlightGeometry}
          material={headlightMaterial}
          span={layout.radius + 2.5}
          reduced={reduced}
        />
        <Traffic
          streaks={layout.taillights}
          geometry={taillightGeometry}
          material={taillightMaterial}
          span={layout.radius + 2.5}
          reduced={reduced}
        />

        {/* Street network. Cell lines land exactly between lot centres, so the hairlines read
            as the roads the blocks stand on rather than a rug under them. */}
        <Grid
          ref={gridRef}
          position={[0, GROUND_Y + 0.008, 0]}
          args={[layout.radius * 2, layout.radius * 2]}
          infiniteGrid
          cellSize={CELL}
          cellThickness={0.6}
          cellColor={palette.street}
          sectionSize={CELL * 5}
          sectionThickness={1.1}
          sectionColor={palette.avenue}
          fadeDistance={GRID_FADE}
          fadeStrength={1.5}
          fadeFrom={1}
          side={THREE.DoubleSide}
        />
      </group>

      {/* Wet asphalt: the mirror is what makes the window lights and the traffic bleed down
          into the ground instead of stopping dead at the kerb. For `'harbor'` this is also the
          whole trick: nothing built stands on the cleared half, so the mirror alone reads as
          open water. */}
      <mesh geometry={groundGeometry} position={[0, GROUND_Y, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <MeshReflectorMaterial
          mirror={0.42}
          resolution={budget.reflector}
          blur={[320, 110]}
          mixBlur={1.5}
          mixStrength={22}
          mixContrast={1.1}
          depthScale={1.2}
          minDepthThreshold={0.3}
          maxDepthThreshold={1.5}
          roughness={0.85}
          metalness={0.5}
          color={palette.ground}
        />
      </mesh>

      <ContactShadows
        position={[0, GROUND_Y + 0.014, 0]}
        scale={layout.radius * 3}
        opacity={0.55}
        blur={2.4}
        far={7}
        resolution={256}
        color="#000000"
      />

      {/* Studio softboxes standing in for a night sky — no HDRI, no network. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={4.5} color={palette.key} scale={[24, 8, 1]} position={[0, 14, -22]} />
        <Lightformer form="rect" intensity={2.8} color={palette.windowCool} scale={[8, 12, 1]} position={[-18, 5, 4]} />
        <Lightformer form="rect" intensity={2.2} color={palette.windowWarm} scale={[8, 12, 1]} position={[18, 4, -4]} />
        <Lightformer form="rect" intensity={1.4} color={palette.avenue} scale={[20, 5, 1]} position={[0, -6, 8]} />
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.3}
          luminanceSmoothing={0.5}
          radius={0.68}
          mipmapBlur
        />
      </EffectComposer>
    </>
  );
}

export interface CityGridProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Block count, mirror resolution and traffic density. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the glass, the glazing, the haze and the street lines. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the traffic and the glazing run continuously. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` becomes the glass, the glazing, the haze and the street
   * lines, `accent` re-hues the cooler glazing and the moonlight key, `density` moves the block
   * count and mirror resolution, `speed` scales the ambient turntable drift, and `background`
   * sets the canvas clear colour. `variant` picks the district — `'metropolis'` (default) |
   * `'harbor'` | `'lowrise'` | `'megatower'` | `'campus'` — see {@link CityVariant}. All
   * optional — omit `params` and the scene renders exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * A city at night, built entirely from code.
 *
 * A seeded block grid of extruded towers falling away from a downtown core, cut through by a
 * lit avenue and a cross street, with three hand-placed landmarks — a tapered spire, a round
 * glass drum and a stepped tower — masts and blinking aircraft beacons on the tallest roofs,
 * traffic running the avenues as white and red light streaks, and the whole thing standing on
 * wet reflective asphalt under thinning haze.
 *
 * The glazing is a shader stripe injected into three's standard material, not a texture: window
 * bands are spaced in real world units, so every tower is glazed at the same storey height
 * however tall it is, roughly three rooms in five are lit, and the pattern fades to its own
 * average once a bay is narrower than a pixel instead of shimmering. Nothing here loads an
 * asset — no HDRI, no map, no font — so it is safe in an offline sandbox.
 *
 * Standing alone in a `<Hero3D>` it is an architectural model: the city turns slowly on its
 * turntable while the traffic flows and the beacons blink.
 *
 * **Inside `<Scene3DStory>` the scroll flies you through it.** The turntable unwinds and the
 * camera drops out of the establishing shot into the avenue at street level, then climbs back
 * out over the rooftops, while the haze burns back and the street grid holds its hairlines out
 * to the horizon — so the section ends on an aerial that is as composed as the opening frame.
 * Scroll back and it retraces exactly.
 *
 * Reduced motion parks the traffic, the turntable and the glazing on a still, fully lit frame.
 *
 * Use it for real estate, construction, urban tech, infrastructure and fintech.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <CityGrid />
 * </section>
 *
 * @example
 * // Brand-tinted and denser, announced to screen readers.
 * <CityGrid color="#38bdf8" intensity="high" ariaLabel="Aerial view of a city at night" />
 *
 * @example
 * // Towers on one side of the frame, open water — just the mirrored ground — on the other.
 * <CityGrid params={{ primary: '#38bdf8', variant: 'harbor' }} />
 *
 * @example
 * // Scroll-scrubbed: one chapter per beat of the flight.
 * <Scene3DStory
 *   scene="CityGrid"
 *   title="Building the skyline"
 *   steps={[
 *     { title: 'Site', description: 'One block, one permit.' },
 *     { title: 'Structure', description: 'Forty floors in eleven months.' },
 *     { title: 'District', description: 'A neighbourhood that pays for itself.' },
 *   ]}
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="CityGrid" className="h-[70vh]" />
 */
export function CityGrid({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: CityGridProps) {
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
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#4f8dff' });
  // `scaleMotion` returns the ORIGINAL budget object when speed is 1, so the unparameterised
  // scene keeps the identity its contents used to receive and rebuilds nothing.
  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  // `variant` doubles as the reserved tone name (consumed above, by buildPalette) OR one of this
  // scene's own districts — never both. Unrecognised or absent (including the tone names
  // themselves) resolves to 'metropolis', the original skyline, unchanged.
  const skyline = React.useMemo(() => pickVariant(variant, CITY_VARIANTS), [variant]);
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
        position: [FLIGHT[0].position[0], FLIGHT[0].position[1], FLIGHT[0].position[2]],
        fov: 42,
        near: 0.1,
        far: 160,
      }}
    >
      <SceneBackground color={background} />
      <CityGridContents
        budget={budget}
        palette={palette}
        variant={skyline}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default CityGrid;
