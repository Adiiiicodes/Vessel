'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { ContactShadows, Environment, Instance, Instances, Lightformer } from '@react-three/drei';
import { RoundedBoxGeometry } from 'three-stdlib';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { clampProgress, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import { resolveSceneParams, scaleMotion, type SceneParams } from '../scene-params';
import { SceneBackground, createSwatchFactory } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

/** Motion budget. `subtle` barely types; `high` is a showroom unit under a demo loop. */
type SceneIntensity = 'subtle' | 'medium' | 'high';

interface Budget {
  /** How far a struck key travels, in world units. A real cap moves ~4 mm. */
  readonly travel: number;
  /** Share of the typing cycle a key spends down — keys × duty ≈ how many are down at once. */
  readonly duty: number;
  /** Amplitude of the ambient yaw sway, in radians. */
  readonly sway: number;
  /** Travel of the scroll-driven wave, which is deliberately deeper than a keystroke. */
  readonly rippleTravel: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { travel: 0.03, duty: 0.022, sway: 0.02, rippleTravel: 0.042 },
  medium: { travel: 0.042, duty: 0.038, sway: 0.038, rippleTravel: 0.058 },
  high: { travel: 0.052, duty: 0.062, sway: 0.058, rippleTravel: 0.074 },
};

/**
 * Rate-like budget fields `params.speed` scales. Never a COUNT — that is `density`'s job.
 * `travel` is a key-press DEPTH (a distance, not a rate), so it is deliberately left out.
 */
const MOTION_KEYS = ['duty', 'sway', 'rippleTravel'] as const;

/** Board size and layout. `params.variant` selects it. */
type KeyboardVariant = 'sixty' | 'tkl' | 'full' | 'compact';

const KEYBOARD_VARIANTS: readonly KeyboardVariant[] = ['sixty', 'tkl', 'full', 'compact'];

/** Seconds for the typing pattern to loop. Long enough that the repeat is never noticed. */
const TYPE_CYCLE = 7.5;

// ── Board geometry ───────────────────────────────────────────────────────────────────────
// Everything is measured in keyboard units (1u = one alpha key), exactly like a real layout,
// which is the whole reason the silhouette reads as a keyboard rather than a grid of cubes.

/** World units per 1u. */
const UNIT = 0.4;
/** Milled gap between neighbouring caps. */
const GAP = 0.058;
/** Height of a keycap. */
const CAP_HEIGHT = 0.15;
/** Corner fillet on a cap. Small: keycaps are crisp, not pebbles. */
const CAP_RADIUS = 0.026;
/** Top of the switch plate — the resting underside of every cap. */
const PLATE_TOP = 0.035;
/** Resting centre height of a cap. */
const CAP_REST_Y = PLATE_TOP + CAP_HEIGHT / 2;

/**
 * One row, as a sequence of slots: a POSITIVE entry is a real key (its width, in units); a
 * NEGATIVE entry is blank space of that magnitude — a gap between key groups (the function row's
 * F-key clusters, the column before a nav cluster, the blank row under it) with no key of its
 * own. `buildRowKeys` skips negative entries but still advances the cursor past them, so the
 * keys either side of a gap land exactly where a real board would put them.
 */
type RowSpec = readonly number[];

/** One variant's whole row table, plus where its Escape and Enter keys live for the accent tint. */
interface RowLayout {
  readonly rows: readonly RowSpec[];
  /** Sculpted profile per row — see `ROW_LIFT`/`ROW_TILT` below for what these numbers mean. */
  readonly rowLift: readonly number[];
  readonly rowTilt: readonly number[];
  /** Total width of the key field, in units. Every row's slots sum to this (gaps included). */
  readonly boardUnits: number;
  /** Row index whose first key is tinted as Escape. `-1` — `'compact'` — tints nothing: a 40%
   *  board has no dedicated Escape key at all. */
  readonly escapeRow: number;
  /** Row index whose LAST real key (skipping any trailing gap) is tinted as Enter. */
  readonly enterRow: number;
}

/**
 * The real ANSI 60% row map, in units: 15u wide, five rows, 61 keys, 2u backspace, 2.25u enter,
 * 2.75u right shift and a 6.25u spacebar. Faking these widths is what makes generated keyboards
 * look like spreadsheets, so they are spelled out. `'sixty'` — the default — reproduces this
 * exactly as the scene always has.
 */
const SIXTY_ROWS: readonly RowSpec[] = [
  [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2],
  [1.5, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1.5],
  [1.75, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2.25],
  [2.25, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2.75],
  [1.25, 1.25, 1.25, 6.25, 1.25, 1.25, 1.25, 1.25],
];

/**
 * Sculpted profile. Rows sit at different heights and angles so the key tops form a shallow
 * dish — the single detail that separates a modelled keyboard from a flat tile grid.
 * Index 0 is the topmost row (back), the last index the frontmost row.
 */
const SIXTY_ROW_LIFT: readonly number[] = [0.042, 0.02, 0.006, 0.014, 0.028];
/** Positive tilts the cap top toward the viewer; the dish converges above the home row. */
const SIXTY_ROW_TILT: readonly number[] = [0.15, 0.09, 0.0, -0.06, -0.1];
const SIXTY_BOARD_UNITS = 15;

/**
 * Tenkeyless: the 60% block plus a real function row (Esc, gapped F-key clusters, PrtScr/ScrLk/
 * Pause) above it and a navigation cluster (Ins/Home/PgUp, Del/End/PgDn, a lone Up arrow, Left/
 * Down/Right) beside it — 87 keys, the real count for this layout. `'full'` reuses this same
 * table for its own alpha block and widens `boardUnits` to make room for a numpad alongside it.
 */
const TKL_BOARD_UNITS = 18.5;
const TKL_ROWS: readonly RowSpec[] = [
  // Esc, gap, F1-F4, gap, F5-F8, gap, F9-F12, gap, PrtScr/ScrLk/Pause — aligned over the nav block.
  [1, -1, 1, 1, 1, 1, -0.5, 1, 1, 1, 1, -0.5, 1, 1, 1, 1, -0.5, 1, 1, 1],
  // Number row + backspace, gap, Ins/Home/PgUp.
  [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, -0.5, 1, 1, 1],
  // Tab row, gap, Del/End/PgDn.
  [1.5, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1.5, -0.5, 1, 1, 1],
  // Caps row + enter — the nav column is blank at this height on a real TKL.
  [1.75, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2.25, -3.5],
  // Shift row, gap, blank either side of a lone Up arrow.
  [2.25, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2.75, -0.5, -1, 1, -1],
  // Bottom row, gap, Left/Down/Right.
  [1.25, 1.25, 1.25, 6.25, 1.25, 1.25, 1.25, 1.25, -0.5, 1, 1, 1],
];
const TKL_ROW_LIFT: readonly number[] = [0.058, 0.042, 0.02, 0.006, 0.014, 0.028];
const TKL_ROW_TILT: readonly number[] = [0.19, 0.15, 0.09, 0.0, -0.06, -0.1];

/** `'full'`'s numpad block: a 4-column grid to the right of the TKL nav cluster, gapped off it. */
const NUMPAD_GAP = 0.5;
const NUMPAD_WIDTH = 4;
const FULL_BOARD_UNITS = TKL_BOARD_UNITS + NUMPAD_GAP + NUMPAD_WIDTH;

/**
 * A 40%-style ultra-compact board: no function row, no number row (both live on a held layer on
 * a real one), three full alpha rows and a shortened five-key bottom row in place of the usual
 * eight-key one.
 */
const COMPACT_BOARD_UNITS = 12;
const COMPACT_ROWS: readonly RowSpec[] = [
  // Tab, Q-P, a half-unit gap to round the row out.
  [1.5, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -0.5],
  // Caps, A-L, Enter.
  [1.75, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1.25],
  // Shift, Z-M, Shift.
  [2.25, 1, 1, 1, 1, 1, 1, 1, 2.75],
  // The shortened bottom row: Ctrl, Alt, Space, Alt, Ctrl — five keys, not eight.
  [1.25, 1.25, 6.5, 1.25, 1.75],
];
const COMPACT_ROW_LIFT: readonly number[] = [0.02, 0.006, 0.014, 0.028];
const COMPACT_ROW_TILT: readonly number[] = [0.09, 0.0, -0.06, -0.1];

/** One row table per variant. `'full'` shares `'tkl'`'s rows verbatim and only widens the board —
 *  the extra width opens up as blank space to the right of the nav cluster for the numpad to
 *  stand in, since every row's own slots still only sum to `TKL_BOARD_UNITS`. */
const LAYOUTS: Record<KeyboardVariant, RowLayout> = {
  sixty: {
    rows: SIXTY_ROWS,
    rowLift: SIXTY_ROW_LIFT,
    rowTilt: SIXTY_ROW_TILT,
    boardUnits: SIXTY_BOARD_UNITS,
    escapeRow: 0,
    enterRow: 2,
  },
  tkl: {
    rows: TKL_ROWS,
    rowLift: TKL_ROW_LIFT,
    rowTilt: TKL_ROW_TILT,
    boardUnits: TKL_BOARD_UNITS,
    escapeRow: 0,
    enterRow: 3,
  },
  full: {
    rows: TKL_ROWS,
    rowLift: TKL_ROW_LIFT,
    rowTilt: TKL_ROW_TILT,
    boardUnits: FULL_BOARD_UNITS,
    escapeRow: 0,
    enterRow: 3,
  },
  compact: {
    rows: COMPACT_ROWS,
    rowLift: COMPACT_ROW_LIFT,
    rowTilt: COMPACT_ROW_TILT,
    boardUnits: COMPACT_BOARD_UNITS,
    escapeRow: -1,
    enterRow: 1,
  },
};

const CASE_HEIGHT = 0.3;
/** Typing angle. The back of the case stands proud of the front, like every board ever made. */
const BOARD_TILT = 0.1;
/** Y of the underglow strip's centre — flush with the bottom of the case, 3 mm proud of it. */
const GLOW_Y = -CASE_HEIGHT + 0.0275;
/** The desk plane the contact shadow lands on. */
const DESK_Y = -CASE_HEIGHT - 0.012;

/**
 * The `<ContactShadows>` footprint per variant. Board area scales a great deal between `'compact'`
 * and `'full'`, and a fixed footprint sized for `'sixty'` would clip a wider board's shadow or
 * waste resolution on a narrower one. `'sixty'`'s value (`9.5`) is the scene's original constant,
 * reproduced exactly; the others are proportioned the same way from their own case size.
 */
const SHADOW_SCALE: Record<KeyboardVariant, number> = {
  sixty: 9.5,
  tkl: 11.6,
  full: 14.3,
  compact: 7.7,
};

// ── Scroll choreography ──────────────────────────────────────────────────────────────────
// Written ABSOLUTELY from progress every frame rather than accumulated, so scrolling back up
// lands on exactly the frame you started from. Unchanged by `variant`: every board size shares
// the same orbit, exactly like `FitnessRig`/`ArchStructure` share one camera across their own
// variants — only the fit-to-canvas scale (`useFitScale`) responds to what is actually on screen.

/** The camera orbit: a 3/4 hero shot at 0, a plan view of the whole layout at 1. */
const ORBIT = {
  azimuthFrom: 0.5,
  azimuthTo: 0.05,
  /** Stops short of 90°: at the pole `lookAt` degenerates against the up vector. */
  elevationFrom: 0.52,
  elevationTo: 1.36,
  radiusFrom: 6.9,
  radiusTo: 7.45,
} as const;

/** Spatial frequency of the scroll wave — about two crests across the board. */
const RIPPLE_FREQUENCY = 2.4;
/** How far the wave travels over one full scroll. */
const RIPPLE_SPEED = 18;

/**
 * Sentinel from the progress reader when there is no surrounding `<Scene3DStory>`. Real
 * progress is always 0..1, so a negative reading unambiguously means "standalone" — and it
 * lets the frame loop bail out before it ever touches the camera.
 */
const NO_STORY = -1;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep between two edges. `edge0 > edge1` is allowed and simply inverts the ramp. */
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** Framerate-independent approach toward a target. `lambda` is roughly "e-folds per second". */
function damp(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

/** Mulberry32 — deterministic, so the board is byte-identical on every render and machine. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function orbitPosition(p: number): [number, number, number] {
  const azimuth = ORBIT.azimuthFrom + (ORBIT.azimuthTo - ORBIT.azimuthFrom) * p;
  const elevation = ORBIT.elevationFrom + (ORBIT.elevationTo - ORBIT.elevationFrom) * p;
  const radius = ORBIT.radiusFrom + (ORBIT.radiusTo - ORBIT.radiusFrom) * p;
  const ground = Math.cos(elevation) * radius;
  return [ground * Math.sin(azimuth), Math.sin(elevation) * radius, ground * Math.cos(azimuth)];
}

/** The canvas camera preset. Derived from the orbit so progress 0 never jumps. */
const CAMERA_START = orbitPosition(0);

// ── Layout ───────────────────────────────────────────────────────────────────────────────

/** Which of the three keycap colours a key wears. */
type KeyTone = 'alpha' | 'mod' | 'accent';

interface KeyCap {
  readonly id: string;
  readonly widthUnits: number;
  /** Front-to-back footprint, in units. `1` for every key except the numpad's tall `+`/Enter. */
  readonly depthUnits: number;
  readonly x: number;
  readonly z: number;
  /** Resting centre height, including the row profile and its own hand-fitted variation. */
  readonly restY: number;
  readonly tilt: number;
  readonly tone: KeyTone;
  /** Where this key falls in the seeded typing loop. */
  readonly phase: number;
  /** Position along the wave axis, so the scroll ripple sweeps across the board diagonally. */
  readonly wave: number;
}

/** Index of a row's last REAL key — skipping any trailing gap — or `-1` if the row is empty. */
function lastKeyIndex(row: RowSpec): number {
  for (let i = row.length - 1; i >= 0; i -= 1) {
    if ((row[i] ?? 0) > 0) return i;
  }
  return -1;
}

/** Lay out one variant's row grid: the alpha block, the function row and the nav cluster all fall
 *  out of the same per-row cursor walk `'sixty'` always used — spacer slots just skip a key. */
function buildRowKeys(layout: RowLayout, random: () => number): readonly KeyCap[] {
  const keys: KeyCap[] = [];
  const rowCount = layout.rows.length;

  for (let row = 0; row < rowCount; row += 1) {
    const widths = layout.rows[row];
    if (!widths) continue;
    const z = (row - (rowCount - 1) / 2) * UNIT;
    const enterIndex = row === layout.enterRow ? lastKeyIndex(widths) : -1;
    let cursor = 0;

    for (let index = 0; index < widths.length; index += 1) {
      const widthUnits = widths[index] ?? 0;
      if (widthUnits < 0) {
        // A gap: no key, but the cursor still walks past it so whatever comes next lands where a
        // real board would put it.
        cursor += -widthUnits;
        continue;
      }

      const x = (-layout.boardUnits / 2 + cursor + widthUnits / 2) * UNIT;
      cursor += widthUnits;

      const isSpace = widthUnits >= 6;
      const isEscape = row === layout.escapeRow && index === 0;
      const isEnter = index === enterIndex;
      const tone: KeyTone = isEscape || isEnter ? 'accent' : widthUnits === 1 || isSpace ? 'alpha' : 'mod';

      keys.push({
        id: `${row}-${index}`,
        widthUnits,
        depthUnits: 1,
        x,
        z,
        // Per-key variation of a fraction of a millimetre: invisible as a number, but it stops
        // the light breaking across the top faces in one dead-flat sheet.
        restY: CAP_REST_Y + (layout.rowLift[row] ?? 0) + (random() - 0.5) * 0.012,
        tilt: layout.rowTilt[row] ?? 0,
        tone,
        phase: random(),
        wave: x + z * 0.3,
      });
    }
  }

  return keys;
}

/**
 * `'full'`'s 17-key numpad: a 4-column grid standing in the blank space `boardUnits` opens up to
 * the right of the TKL nav cluster. Column heights are borrowed from the SAME row table as the
 * alpha block (so a numpad row lines up with its alpha-row counterpart), and the `+`/Enter keys
 * are genuinely 2u TALL — they span two row heights rather than living in one row's horizontal
 * flow, which is why they are built here rather than as two more `RowSpec` slots.
 */
function buildNumpadKeys(layout: RowLayout, random: () => number): readonly KeyCap[] {
  const rowCount = layout.rows.length;
  const rowZ = (row: number): number => (row - (rowCount - 1) / 2) * UNIT;
  const rowLift = (row: number): number => layout.rowLift[row] ?? 0;
  const rowTilt = (row: number): number => layout.rowTilt[row] ?? 0;
  /** Left edge of the 4-wide numpad block, in board units from centre. */
  const numpadLeft = layout.boardUnits / 2 - NUMPAD_WIDTH;
  const colX = (col: number): number => (numpadLeft + col + 0.5) * UNIT;
  const jitter = (): number => (random() - 0.5) * 0.012;

  const single = (id: string, col: number, row: number, widthUnits: number, tone: KeyTone): KeyCap => {
    // The `0` key spans two columns (col 0-1); every other numpad key sits on one.
    const x = widthUnits >= 2 ? (colX(col) + colX(col + 1)) / 2 : colX(col);
    const z = rowZ(row);
    return {
      id,
      widthUnits,
      depthUnits: 1,
      x,
      z,
      restY: CAP_REST_Y + rowLift(row) + jitter(),
      tilt: rowTilt(row),
      tone,
      phase: random(),
      wave: x + z * 0.3,
    };
  };

  const tall = (id: string, col: number, rowA: number, rowB: number, tone: KeyTone): KeyCap => {
    const x = colX(col);
    const z = (rowZ(rowA) + rowZ(rowB)) / 2;
    return {
      id,
      widthUnits: 1,
      depthUnits: 2,
      x,
      z,
      restY: CAP_REST_Y + (rowLift(rowA) + rowLift(rowB)) / 2 + jitter(),
      tilt: (rowTilt(rowA) + rowTilt(rowB)) / 2,
      tone,
      phase: random(),
      wave: x + z * 0.3,
    };
  };

  // Row indices below are into `TKL_ROWS`: 1 = number row, 2 = tab row, 3 = caps row,
  // 4 = shift row, 5 = bottom row — the same rows `'full'` reuses for its alpha block.
  return [
    single('np-numlock', 0, 1, 1, 'mod'),
    single('np-div', 1, 1, 1, 'mod'),
    single('np-mul', 2, 1, 1, 'mod'),
    single('np-sub', 3, 1, 1, 'mod'),
    single('np-7', 0, 2, 1, 'alpha'),
    single('np-8', 1, 2, 1, 'alpha'),
    single('np-9', 2, 2, 1, 'alpha'),
    tall('np-plus', 3, 2, 3, 'accent'),
    single('np-4', 0, 3, 1, 'alpha'),
    single('np-5', 1, 3, 1, 'alpha'),
    single('np-6', 2, 3, 1, 'alpha'),
    single('np-1', 0, 4, 1, 'alpha'),
    single('np-2', 1, 4, 1, 'alpha'),
    single('np-3', 2, 4, 1, 'alpha'),
    tall('np-enter', 3, 4, 5, 'accent'),
    single('np-0', 0, 5, 2, 'alpha'),
    single('np-dot', 2, 5, 1, 'alpha'),
  ];
}

/**
 * Build one variant's whole key set. A single seeded `random()` stream runs across the row grid
 * and (for `'full'`) straight on into the numpad, so the board is deterministic top to bottom —
 * byte-identical on every render and machine, exactly like the original single-layout scene.
 */
function buildKeys(variant: KeyboardVariant): readonly KeyCap[] {
  const layout = LAYOUTS[variant];
  const random = createRandom(0x5eed1234);
  const rowKeys = buildRowKeys(layout, random);
  return variant === 'full' ? [...rowKeys, ...buildNumpadKeys(layout, random)] : rowKeys;
}

interface WidthGroup {
  readonly widthUnits: number;
  readonly depthUnits: number;
  /** Indices into the variant's key array, so one flat ref array can drive every group. */
  readonly indices: readonly number[];
}

/**
 * One `<Instances>` per distinct cap SHAPE — width and depth both, not just width. Every key was
 * 1 unit deep until `'full'`'s numpad added a 2u-tall `+`/Enter, so grouping by width alone would
 * have started stretching that shape's own 1-unit-deep geometry across two rows. Instancing them
 * all off one stretched geometry would smear a corner fillet into an ellipse, which is exactly
 * the tell that gives away a fake keyboard.
 */
function groupByShape(keys: readonly KeyCap[]): readonly WidthGroup[] {
  const buckets = new Map<string, { widthUnits: number; depthUnits: number; indices: number[] }>();
  keys.forEach((key, index) => {
    const shapeKey = `${key.widthUnits}x${key.depthUnits}`;
    const bucket = buckets.get(shapeKey);
    if (bucket) bucket.indices.push(index);
    else buckets.set(shapeKey, { widthUnits: key.widthUnits, depthUnits: key.depthUnits, indices: [index] });
  });
  return Array.from(buckets.values()).sort(
    (a, b) => a.widthUnits - b.widthUnits || a.depthUnits - b.depthUnits,
  );
}

/**
 * Bake the legend into the geometry as vertex colour.
 *
 * There is no font in this sandbox (and `<Text3D>` would need to fetch one), so the printed
 * legend is implied instead: the top face is a shade darker than the walls, with a soft dark
 * patch where the glyph would sit — centred on 1u caps, tucked left on the wide modifiers,
 * absent on the spacebar. Vertex colour multiplies with the per-instance colour in the shader,
 * so all sixty-one keys still share one material.
 */
function shadeCap(geometry: THREE.BufferGeometry, width: number, depth: number, widthUnits: number): void {
  const position = geometry.getAttribute('position');
  const normal = geometry.getAttribute('normal');
  const count = position.count;
  const colors = new Float32Array(count * 3);

  const legend: 'center' | 'left' | 'none' = widthUnits >= 6 ? 'none' : widthUnits >= 1.5 ? 'left' : 'center';
  const patchX = Math.min(width * 0.3, 0.085);
  const patchZ = depth * 0.3;
  const centerX = legend === 'left' ? -width / 2 + patchX + 0.05 : 0;
  const centerZ = -depth * 0.05;

  for (let i = 0; i < count; i += 1) {
    const ny = normal.getY(i);
    const top = smoothstep(0.5, 0.92, ny);

    // The printed top is a touch flatter and darker than the raw walls.
    let shade = 1 - 0.09 * top;

    if (legend !== 'none' && top > 0) {
      const dx = (position.getX(i) - centerX) / patchX;
      const dz = (position.getZ(i) - centerZ) / patchZ;
      const patch = 1 - smoothstep(0.3, 1, Math.sqrt(dx * dx + dz * dz));
      shade *= 1 - 0.32 * patch * top;
    }

    // The underside falls away into the switch housing.
    shade *= 1 - 0.3 * smoothstep(-0.4, -0.95, ny);

    colors[i * 3] = shade;
    colors[i * 3 + 1] = shade;
    colors[i * 3 + 2] = shade;
  }

  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
}

/** `depthUnits` defaults to `1` — every cap except the numpad's tall `+`/Enter. */
function createCapGeometry(widthUnits: number, depthUnits = 1): THREE.BufferGeometry {
  const width = widthUnits * UNIT - GAP;
  const depth = depthUnits * UNIT - GAP;
  const geometry = new RoundedBoxGeometry(width, CAP_HEIGHT, depth, 3, CAP_RADIUS);
  shadeCap(geometry, width, depth, widthUnits);
  return geometry;
}

// ── Palette ──────────────────────────────────────────────────────────────────────────────

interface Palette {
  readonly alpha: THREE.Color;
  readonly mod: THREE.Color;
  readonly accent: THREE.Color;
  readonly metal: THREE.Color;
  readonly plate: THREE.Color;
  readonly glow: THREE.Color;
}

/**
 * The classic enthusiast colourway, derived from one brand colour: light alphas, dark
 * modifiers, an accent escape and enter, an anodised case and a hint of underglow.
 * Values are stated in sRGB and converted, so "0.24" means what it looks like on screen.
 *
 * `accent` and `variant` come from `SceneParams`: `createSwatchFactory` pulls the hue-SHIFTED
 * swatches toward the accent hue and leaves the on-brand ones alone, and applies the reserved
 * tone variants. With neither supplied it reproduces the hand-rolled `at()` this palette used
 * to declare, bit for bit.
 */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant }, THREE.SRGBColorSpace);

  return {
    alpha: at(0.005, hsl.s * 0.1, 0.84),
    mod: at(0.005, hsl.s * 0.18, 0.26),
    accent: at(0, Math.min(1, hsl.s * 0.9 + 0.12), 0.56),
    metal: at(-0.01, hsl.s * 0.12, 0.62),
    plate: at(0, hsl.s * 0.3, 0.07),
    glow: at(0.01, Math.min(1, hsl.s + 0.18), 0.6),
  };
}

// ── Scene ────────────────────────────────────────────────────────────────────────────────

/**
 * Ask the renderer for a few frames after mount. On a demand frameloop the instance matrices
 * and the contact shadow each need a real frame before they are correct, and under reduced
 * motion nothing else ever invalidates.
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

/** Shrink the board on a narrow canvas so the story column never crops its ends. */
function useFitScale(): number {
  const aspect = useThree((state) => state.size.width / Math.max(1, state.size.height));
  return Math.min(1, Math.max(0.52, aspect / 1.7));
}

interface ContentsProps {
  budget: Budget;
  palette: Palette;
  variant: KeyboardVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the board stands alone
   * in a `<Hero3D>`. It arrives as a plain prop because React context does not cross the
   * `<Canvas>` reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function KeyboardArrayContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const boardRef = React.useRef<THREE.Group>(null);
  const elapsed = React.useRef(0);
  /** Damped copy of the scroll position — raw wheel deltas are steppy, this is silk. */
  const scrub = React.useRef(0);

  const fit = useFitScale();

  // The whole layout is a function of `variant` — row grid, board size, everything downstream of
  // it — so it lives here, memoized, instead of the single module-level table the scene used to
  // build once for the (only) 60% layout.
  const keys = React.useMemo(() => buildKeys(variant), [variant]);
  const widthGroups = React.useMemo(() => groupByShape(keys), [keys]);
  const boardUnits = LAYOUTS[variant].boardUnits;
  const rowCount = LAYOUTS[variant].rows.length;
  const fieldWidth = boardUnits * UNIT;
  const fieldDepth = rowCount * UNIT;
  const caseWidth = fieldWidth + 0.34;
  const caseDepth = fieldDepth + 0.34;
  /** Lift that puts the tilted front edge back down on the (shadow) desk. */
  const tiltLift = Math.sin(BOARD_TILT) * (caseDepth / 2);

  const capGeometries = React.useMemo(
    () => widthGroups.map((group) => createCapGeometry(group.widthUnits, group.depthUnits)),
    [widthGroups],
  );
  const caseGeometry = React.useMemo(
    () => new RoundedBoxGeometry(caseWidth, CASE_HEIGHT, caseDepth, 4, 0.06),
    [caseWidth, caseDepth],
  );
  const plateGeometry = React.useMemo(
    () => new RoundedBoxGeometry(fieldWidth + 0.08, 0.07, fieldDepth + 0.08, 2, 0.02),
    [fieldWidth, fieldDepth],
  );
  const glowGeometry = React.useMemo(
    () => new RoundedBoxGeometry(caseWidth + 0.06, 0.045, caseDepth + 0.06, 2, 0.02),
    [caseWidth, caseDepth],
  );

  const capMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        // Matte moulded plastic: the caps must NOT compete with the case for specular.
        vertexColors: true,
        roughness: 0.58,
        metalness: 0.04,
        envMapIntensity: 0.6,
      }),
    [],
  );
  const caseMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.metal,
        metalness: 0.94,
        roughness: 0.28,
        envMapIntensity: 1.2,
      }),
    [palette],
  );
  const plateMaterial = React.useMemo(
    () => new THREE.MeshStandardMaterial({ color: palette.plate, metalness: 0.45, roughness: 0.7 }),
    [palette],
  );
  const glowMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.plate,
        emissive: palette.glow,
        emissiveIntensity: 1.3,
        metalness: 0.2,
        roughness: 0.5,
      }),
    [palette],
  );

  React.useEffect(() => () => capGeometries.forEach((geometry) => geometry.dispose()), [capGeometries]);
  React.useEffect(() => () => caseGeometry.dispose(), [caseGeometry]);
  React.useEffect(() => () => plateGeometry.dispose(), [plateGeometry]);
  React.useEffect(() => () => glowGeometry.dispose(), [glowGeometry]);
  React.useEffect(() => () => capMaterial.dispose(), [capMaterial]);
  React.useEffect(() => () => caseMaterial.dispose(), [caseMaterial]);
  React.useEffect(() => () => plateMaterial.dispose(), [plateMaterial]);
  React.useEffect(() => () => glowMaterial.dispose(), [glowMaterial]);

  // One ref per key, rebuilt whenever the key set does. Typing and the scroll wave re-pose the
  // caps by mutating these objects — re-rendering every instance per frame would stutter.
  const capRefs = React.useMemo(() => keys.map(() => React.createRef<THREE.Object3D>()), [keys]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress, NO_STORY);
  // On a demand frameloop the canvas paints once and sleeps; without this the board would
  // never respond to the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    if (reduced) return; // The declared rest pose IS the reduced-motion frame.

    const dt = Math.min(delta, 0.05);
    elapsed.current += dt;

    const raw = readProgress();
    const story = raw >= 0;
    const goal = story ? clampProgress(raw) : 0;
    if (story) scrub.current = damp(scrub.current, goal, 9, dt);
    const p = story ? scrub.current : 0;
    const eased = p * p * (3 - 2 * p);

    const board = boardRef.current;
    if (board) {
      // The sway is the standalone board's whole life; it fades out as the scroll takes over
      // so the plan view at the end settles dead square.
      board.rotation.y = Math.sin(elapsed.current * 0.32) * budget.sway * (1 - eased * 0.85);
    }

    if (story) {
      const [x, y, z] = orbitPosition(eased);
      state.camera.position.set(x, y, z);
      state.camera.lookAt(0, 0, 0);
    }

    // A bell: the wave rolls through the middle of the section and has left the board by the
    // time you land on the plan view. Typing takes over again at both ends, so neither end of
    // the scrub is a frozen prop — it is a keyboard someone is still using.
    const rippleAmount = story ? Math.sin(Math.PI * clamp01(p)) : 0;
    const rippleWave = eased * RIPPLE_SPEED;
    const typing = 1 - rippleAmount;

    for (let index = 0; index < keys.length; index += 1) {
      const node = capRefs[index]?.current;
      if (!node) continue;
      const key = keys[index];
      if (!key) continue;

      // Seeded typing: each key owns a slot in the loop, so a couple of caps are always down
      // somewhere on the board and the pattern never visibly repeats.
      const local = (elapsed.current / TYPE_CYCLE + key.phase) % 1;
      const stroke = local < budget.duty ? Math.sin((local / budget.duty) * Math.PI) * budget.travel : 0;
      let press = stroke * typing;

      if (story) {
        const crest = Math.sin(key.wave * RIPPLE_FREQUENCY - rippleWave);
        press += (crest > 0 ? crest * crest : 0) * budget.rippleTravel * rippleAmount;
      }

      node.position.set(key.x, key.restY - press, key.z);
    }

    // The damper would stall a hair short of its target the moment the scroll stops, and the
    // instanced matrices are always one frame behind the refs. Pull frames until it arrives.
    if (story && Math.abs(goal - scrub.current) > 1e-4) state.invalidate();
  });

  return (
    <>
      <ambientLight intensity={0.5} />
      <directionalLight position={[3.4, 6.4, 4.2]} intensity={1.25} />
      <directionalLight position={[-5.2, 3.4, -3.6]} intensity={0.45} color={palette.glow} />

      <group scale={fit}>
        <group ref={boardRef}>
          <group position={[0, tiltLift, 0]} rotation={[BOARD_TILT, 0, 0]}>
            {/* Anodised case: one chamfered slab, the only truly metal thing in the scene. */}
            <mesh
              geometry={caseGeometry}
              material={caseMaterial}
              position={[0, -CASE_HEIGHT / 2, 0]}
            />
            {/* The dark switch plate the caps stand on — visible only as the shadow gap
                between them, which is exactly how a real board reads. */}
            <mesh geometry={plateGeometry} material={plateMaterial} />
            {/* Underglow: a hairline of accent leaking out from beneath the case. */}
            <mesh geometry={glowGeometry} material={glowMaterial} position={[0, GLOW_Y, 0]} />

            {widthGroups.map((group, groupIndex) => (
              <Instances
                key={`${group.widthUnits}x${group.depthUnits}`}
                geometry={capGeometries[groupIndex]}
                material={capMaterial}
                limit={group.indices.length}
                range={group.indices.length}
                frustumCulled={false}
              >
                {group.indices.map((index) => {
                  const key = keys[index];
                  if (!key) return null;
                  return (
                    <Instance
                      key={key.id}
                      ref={capRefs[index]}
                      position={[key.x, key.restY, key.z]}
                      rotation={[key.tilt, 0, 0]}
                      color={palette[key.tone]}
                    />
                  );
                })}
              </Instances>
            ))}
          </group>
        </group>

        <ContactShadows
          position={[0, DESK_Y, 0]}
          scale={SHADOW_SCALE[variant]}
          opacity={0.62}
          blur={2.3}
          far={1.1}
          resolution={512}
          color="#000000"
        />
      </group>

      {/* Studio softboxes built from emissive planes — no HDRI, no network. The long front
          strip is what draws the specular line across the case chamfer. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={5} color="#ffffff" scale={[12, 5, 1]} position={[0, 8, 1]} />
        <Lightformer form="rect" intensity={2.4} color={palette.glow} scale={[4, 7, 1]} position={[-9, 3, 3]} />
        <Lightformer form="rect" intensity={2} color="#ffffff" scale={[4, 7, 1]} position={[9, 3, -2]} />
        <Lightformer form="rect" intensity={2.6} color="#ffffff" scale={[14, 1.6, 1]} position={[0, 1.4, 9]} />
      </Environment>
    </>
  );
}

export interface KeyboardArrayProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Typing rate, key travel and sway. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the accent caps, the anodised case and the underglow. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the board is always quietly being typed on. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without
   * it the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` becomes the accent caps, the anodised case and the
   * underglow, `accent` re-hues the modifier keys and the metal, `density` moves the intensity
   * ladder, `speed` scales the typing rate, the ambient sway and the scroll ripple, `background`
   * sets the canvas clear colour, and `variant` picks the board size and layout: `'sixty'`
   * (default, the real ANSI 60% — 61 keys), `'tkl'` (tenkeyless — adds a function row and a
   * navigation cluster, 87 keys), `'full'` (tenkeyless plus a 17-key numpad) or `'compact'` (a
   * 40%-style board with the function and number rows dropped and a shortened five-key bottom
   * row). All optional — omit `params` and the scene renders exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * **A mechanical keyboard, modelled.** A real ANSI 60% layout — 61 keys, 2u backspace, 2.25u
 * enter, 6.25u spacebar — on a sculpted row profile, seated in a chamfered anodised case with
 * a hairline of underglow beneath it. Light alphas, dark modifiers and an accent escape and
 * enter give it the enthusiast colourway; the legends are implied by a soft dark patch baked
 * into the top face of each cap, because there is no font in this sandbox and none is needed.
 *
 * Everything is procedural: rounded-box caps instanced one draw call per distinct cap SHAPE,
 * vertex-shaded tops, `<Lightformer>` softboxes inside an `<Environment>` for the metal to
 * reflect, and a contact shadow for the desk. No textures, no HDRI, no network.
 *
 * **`params.variant` picks the board size, not just its colour.** `'sixty'` is this board exactly
 * as described above. `'tkl'` adds a real function row and a navigation cluster for 87 keys.
 * `'full'` adds a 17-key numpad — including a genuinely 2u-tall `+` and Enter — to the tenkeyless
 * layout. `'compact'` drops the function AND number rows entirely and shortens the bottom row to
 * five keys, for a minimalist 40%-style board. Every variant shares the same case construction,
 * typing animation and scroll choreography; only the row grid, board size and key count change.
 *
 * Standing alone it is quietly being used: keys depress and release across the board in a
 * seeded pattern that never visibly repeats, while the case sways just enough to walk the
 * specular line along the chamfer. Reduced motion holds the whole board at rest, still lit.
 *
 * **Inside `<Scene3DStory>` the scroll takes it apart and shows you the layout.** The camera
 * orbits up and around from the 3/4 hero shot to a plan view of the whole board, a wave rolls
 * across the keys and back out again, and the sway squares up so the frame you land on is a
 * clean top-down product shot. Scroll back and it returns exactly where it started.
 *
 * Reach for it for hardware, peripherals, design tools, developer products and anything made
 * by hand in small batches.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <KeyboardArray />
 * </section>
 *
 * @example
 * // Brand-tinted and announced to screen readers.
 * <KeyboardArray color="#f59e0b" ariaLabel="A mechanical keyboard being typed on" />
 *
 * @example
 * // A full-size board with a numpad.
 * <KeyboardArray params={{ variant: 'full' }} />
 *
 * @example
 * // Scroll-driven: the board turns over to show the layout.
 * <Scene3DStory
 *   scene="KeyboardArray"
 *   title="Built one switch at a time"
 *   steps={[
 *     { title: 'The case', description: 'Milled from a single billet, anodised in house.' },
 *     { title: 'The switches', description: 'Hand-lubed, filmed, and tested twice.' },
 *     { title: 'The layout', description: 'Sixty-one keys. Nothing you will not use.' },
 *   ]}
 * />
 */
export function KeyboardArray({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: KeyboardArrayProps) {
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
  const board = pickVariant(variant, KEYBOARD_VARIANTS);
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
      camera={{ position: CAMERA_START, fov: 34, near: 0.1, far: 60 }}
    >
      <SceneBackground color={background} />
      <KeyboardArrayContents
        budget={budget}
        palette={palette}
        variant={board}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default KeyboardArray;
