'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import {
  ContactShadows,
  Environment,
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

/** Motion + cost budget. `subtle` is a quiet product shot; `high` is a launch-film hero. */
type SceneIntensity = 'subtle' | 'medium' | 'high';

interface Budget {
  /** Vertical float amplitude, in world units. */
  readonly float: number;
  /** Ambient yaw amplitude, in radians. */
  readonly sway: number;
  /** Resting screen brightness multiplier. */
  readonly screen: number;
  /** Bloom strength on the emissive screen. */
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { float: 0.03, sway: 0.18, screen: 0.84, bloom: 0.28 },
  medium: { float: 0.045, sway: 0.3, screen: 0.94, bloom: 0.46 },
  high: { float: 0.062, sway: 0.42, screen: 1.04, bloom: 0.7 },
};

/**
 * This scene's rates are hard-coded inside `useFrame`; `float` and `sway` are the only motion
 * knobs on the budget, so `params.speed` scales their AMPLITUDE here rather than a rate.
 * `screen` and `bloom` are brightness, not motion — never a COUNT or a brightness field here.
 */
const MOTION_KEYS = ['float', 'sway'] as const;

/**
 * `params.variant` — which product this scene renders, not just its tint. Each name pairs its
 * own `ChassisSpec` (fed into the same extrude/bevel `createBodyGeometry()` every variant
 * shares) with its own camera framing, and `'laptop'` additionally adds a second, hinged panel
 * — never just a recoloured phone.
 *
 * - `'phone'` (default) — the original chassis, unchanged.
 * - `'tablet'` — a bigger, flatter panel: larger footprint, thinner slab, the camera pulled back.
 * - `'watch'` — a small, near-circular face on a short pedestal stand, an extreme close-up.
 * - `'laptop'` — two chassis panels: the familiar screen tilted back on a static hinge above a
 *   flat, glass-less keyboard-deck panel.
 * - `'earbuds'` — a tiny, thick, capsule-shaped case, the tightest close-up of the five.
 */
type DeviceVariant = 'phone' | 'tablet' | 'watch' | 'laptop' | 'earbuds';
const DEVICE_VARIANTS: readonly DeviceVariant[] = ['phone', 'tablet', 'watch', 'laptop', 'earbuds'];

// ── The slab ─────────────────────────────────────────────────────────────────────────────

/**
 * The ORIGINAL `'phone'` chassis, named exactly as they always were. Every other variant below
 * is just a different `ChassisSpec` — `'phone'` is built from these same numbers so the default
 * keeps its exact historical geometry.
 */
const DEVICE_WIDTH = 3.62;
const DEVICE_HEIGHT = 2.28;
const DEVICE_THICKNESS = 0.15;
/** Corner radius of the chassis. Generous, like every device made after 2015. */
const DEVICE_RADIUS = 0.17;
/** The chamfer that catches the light along the whole rim. */
const DEVICE_BEVEL = 0.02;
/** Black glass sheet inset: the bezel and the screen live under one pane. */
const GLASS_INSET = 0.045;
/** The lit area's inset. The bezel is what is left over between it and the glass. */
const SCREEN_INSET = 0.13;

/** Resting centre of the device. It floats. */
const DEVICE_Y = 0.06;
const FLOOR_Y = -1.85;
/** The camera preset. Progress 0 must equal this or the first scrubbed frame jumps. */
const CAMERA_START: [number, number, number] = [0, 0.5, 6.35];
const CAMERA_END: [number, number, number] = [0.35, 0.8, 4.7];

/**
 * Every dimension `createBodyGeometry()` and the screen/glass/lens layer stack need to build
 * one device. `'phone'` is built from the named constants above, byte for byte; every other
 * variant is just a different set of these same numbers.
 */
interface ChassisSpec {
  readonly width: number;
  readonly height: number;
  readonly thickness: number;
  readonly radius: number;
  readonly bevel: number;
  readonly glassInset: number;
  readonly screenInset: number;
  /** The screen shape's own corner radius — independent of the chassis radius. */
  readonly screenCorner: number;
  /** `0` skips the camera lens entirely — a watch face and an earbuds case have no front camera. */
  readonly lensRadius: number;
  /** Distance from the top edge to the lens centre. Unused when `lensRadius` is `0`. */
  readonly lensOffset: number;
}

const DEVICE_CHASSIS: Record<DeviceVariant, ChassisSpec> = {
  phone: {
    width: DEVICE_WIDTH,
    height: DEVICE_HEIGHT,
    thickness: DEVICE_THICKNESS,
    radius: DEVICE_RADIUS,
    bevel: DEVICE_BEVEL,
    glassInset: GLASS_INSET,
    screenInset: SCREEN_INSET,
    screenCorner: 0.075,
    lensRadius: 0.017,
    lensOffset: 0.072,
  },
  // Larger footprint, thinner slab: the same construction, stretched wide and flattened.
  tablet: {
    width: 5.15,
    height: 3.55,
    thickness: 0.105,
    radius: 0.13,
    bevel: 0.017,
    glassInset: 0.05,
    screenInset: 0.12,
    screenCorner: 0.09,
    lensRadius: 0.017,
    lensOffset: 0.085,
  },
  // Radius requested close to half the footprint: `roundedRect()` clamps it, so this reads as a
  // near-circular watch face rather than a scaled-down phone.
  watch: {
    width: 1.05,
    height: 1.18,
    thickness: 0.2,
    radius: 0.48,
    bevel: 0.022,
    glassInset: 0.035,
    screenInset: 0.09,
    screenCorner: 0.34,
    lensRadius: 0,
    lensOffset: 0,
  },
  // The display half of the hinged pair — see `LAPTOP_BASE_SPEC` for the keyboard deck.
  laptop: {
    width: 3.35,
    height: 2.15,
    thickness: 0.085,
    radius: 0.1,
    bevel: 0.014,
    glassInset: 0.042,
    screenInset: 0.115,
    screenCorner: 0.07,
    lensRadius: 0.014,
    lensOffset: 0.055,
  },
  // Radius requested equal to the half-height: `roundedRect()` clamps it there, so the short
  // sides become full semicircles — a capsule, not a rounded box.
  earbuds: {
    width: 0.62,
    height: 0.46,
    thickness: 0.36,
    radius: 0.23,
    bevel: 0.02,
    glassInset: 0.03,
    screenInset: 0.07,
    screenCorner: 0.14,
    lensRadius: 0,
    lensOffset: 0,
  },
};

/**
 * The keyboard deck — the laptop's second panel. Not a `ChassisSpec`: it never carries glass,
 * a screen or a lens, only the bare extruded body. `depth` is what `width`/`height` mean on the
 * OTHER variants; the field is named for what it becomes once `-90°` about X lays it flat (see
 * the `'laptop'` branch in `DeviceShowcaseContents`).
 */
const LAPTOP_BASE_SPEC = {
  width: 3.35,
  depth: 2.3,
  thickness: 0.1,
  radius: 0.09,
  bevel: 0.014,
};

/**
 * Where the camera and the device float for one variant — the other half of what makes each
 * one read as a different product instead of a recoloured phone.
 */
interface DeviceLayout {
  readonly deviceY: number;
  readonly cameraStart: readonly [number, number, number];
  readonly cameraEnd: readonly [number, number, number];
  readonly fov: number;
  /** Radius of the `ContactShadows` disc — a phone-sized shadow under a watch reads as a stain. */
  readonly shadowScale: number;
  /** Renders a short pedestal under the device — only `'watch'` uses one. */
  readonly stand: boolean;
  /** Renders a second, hinged keyboard-deck panel alongside the usual chassis — `'laptop'` only. */
  readonly compound: boolean;
}

const DEVICE_LAYOUT: Record<DeviceVariant, DeviceLayout> = {
  phone: {
    deviceY: DEVICE_Y,
    cameraStart: CAMERA_START,
    cameraEnd: CAMERA_END,
    fov: 32,
    shadowScale: 11,
    stand: false,
    compound: false,
  },
  tablet: {
    deviceY: 0.1,
    cameraStart: [0, 0.55, 8.7],
    cameraEnd: [0.4, 0.85, 6.7],
    fov: 34,
    shadowScale: 15,
    stand: false,
    compound: false,
  },
  watch: {
    deviceY: -1.05,
    cameraStart: [0, -0.55, 2.7],
    cameraEnd: [0.15, -0.4, 2.05],
    fov: 26,
    shadowScale: 3,
    stand: true,
    compound: false,
  },
  laptop: {
    deviceY: 0.02,
    cameraStart: [0, 0.8, 7.5],
    cameraEnd: [0.4, 1.1, 5.7],
    fov: 34,
    shadowScale: 15,
    stand: false,
    compound: true,
  },
  earbuds: {
    deviceY: -1.35,
    cameraStart: [0, -0.85, 2.05],
    cameraEnd: [0.12, -0.72, 1.55],
    fov: 24,
    shadowScale: 2.2,
    stand: false,
    compound: false,
  },
};

// ── Laptop hinge (only meaningful when `layout.compound` is true) ──────────────────────────
// Both groups below share this pivot: the screen panel rotates back onto it, the keyboard deck
// lies flat from it. Offsetting each panel's content by half its OWN size before applying the
// group's rotation puts the rotation axis exactly on that panel's edge — the hinge line — rather
// than through its centre.

/** Local Y of the hinge line, relative to `deviceRef`'s own origin. */
const LAPTOP_HINGE_Y = -0.08;
/** Local Z of the hinge line — pulled slightly back so the open screen clears the deck. */
const LAPTOP_HINGE_Z = -0.12;
/** Radians the screen leans back from vertical — a real open-laptop angle, not fully upright. */
const LAPTOP_SCREEN_TILT = -0.34;

/** Vertical gap left between the watch and its stand, so it still floats the way every other
 * device in this scene does rather than sitting flush on top of it. */
const STAND_TOP_GAP = 0.12;

// ── Scroll choreography ──────────────────────────────────────────────────────────────────
// Every channel is written ABSOLUTELY from progress, so scrolling back up lands on exactly
// the frame you started from.

/** Face-on at 0, a 3/4 press shot at 1. Shared by every variant. */
const SCRUB_YAW = -0.62;
const SCRUB_PITCH = 0.09;
const SCRUB_RISE = 0.16;
/** The screen comes up from standby to full output across the section. */
const SCREEN_FROM = 0.72;
const SCREEN_TO = 1.2;

/**
 * Sentinel from the progress reader when there is no surrounding `<Scene3DStory>`. Real
 * progress is always 0..1, so a negative reading unambiguously means "standalone" — and it
 * lets the frame loop bail out before it ever touches the camera.
 */
const NO_STORY = -1;

/** A pleasing non-zero start time, so the reduced-motion still frame is already alive. */
const STATIC_TIME = 4.2;

/** Framerate-independent approach toward a target. `lambda` is roughly "e-folds per second". */
function damp(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

const mix = (from: number, to: number, t: number): number => from + (to - from) * t;

/** A rounded rectangle, the profile every part of the device is cut from. */
function roundedRect(width: number, height: number, radius: number): THREE.Shape {
  const w = width / 2;
  const h = height / 2;
  const r = Math.max(0, Math.min(radius, w, h));
  const shape = new THREE.Shape();
  shape.moveTo(-w + r, -h);
  shape.lineTo(w - r, -h);
  shape.quadraticCurveTo(w, -h, w, -h + r);
  shape.lineTo(w, h - r);
  shape.quadraticCurveTo(w, h, w - r, h);
  shape.lineTo(-w + r, h);
  shape.quadraticCurveTo(-w, h, -w, h - r);
  shape.lineTo(-w, -h + r);
  shape.quadraticCurveTo(-w, -h, -w + r, -h);
  return shape;
}

/**
 * The chassis. `RoundedBoxGeometry` cannot do this: it clamps its radius to half the shortest
 * side, so on a thin slab the corners would collapse to a much smaller fillet than requested.
 * Extruding a rounded profile keeps a generous corner radius AND a thin, chamfered edge —
 * whatever `width`/`height`/`thickness` this particular variant asks for.
 */
function createBodyGeometry(
  width: number,
  height: number,
  thickness: number,
  radius: number,
  bevel: number,
): THREE.BufferGeometry {
  const geometry = new THREE.ExtrudeGeometry(roundedRect(width, height, radius), {
    curveSegments: 14,
    steps: 1,
    depth: Math.max(0.001, thickness - bevel * 2),
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelOffset: 0,
    bevelSegments: 3,
  });
  geometry.center();
  return geometry;
}

interface DerivedGeometry {
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly screenAspect: number;
  readonly glassZ: number;
  readonly screenZ: number;
  readonly sheenZ: number;
}

/**
 * Everything downstream of a `ChassisSpec` that used to be flat module constants: the screen's
 * own width/height/aspect and the three Z offsets stacked forward off the chassis front face.
 * One function so every variant derives them exactly the way `'phone'` always did.
 */
function deriveGeometry(spec: ChassisSpec): DerivedGeometry {
  const screenWidth = spec.width - spec.screenInset * 2;
  const screenHeight = spec.height - spec.screenInset * 2;
  const frontZ = spec.thickness / 2;
  return {
    screenWidth,
    screenHeight,
    screenAspect: screenWidth / screenHeight,
    glassZ: frontZ + 0.0015,
    screenZ: frontZ + 0.0035,
    sheenZ: frontZ + 0.0055,
  };
}

// ── Screen shader ────────────────────────────────────────────────────────────────────────

const SCREEN_VERTEX = /* glsl */ `
uniform vec2 uHalf;
varying vec2 vUv;

void main() {
  // Derived from the geometry itself rather than from ShapeGeometry's raw UVs, which are in
  // shape units and would change with every size tweak.
  vUv = position.xy / uHalf * 0.5 + 0.5;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const SCREEN_FRAGMENT = /* glsl */ `
uniform float uTime;
uniform float uBrightness;
uniform float uAspect;
uniform vec3 uBase;
uniform vec3 uGlow;
uniform vec3 uInk;

varying vec2 vUv;

/** Signed-distance rounded panel: 1 inside, feathering to 0 across \`soft\`. */
float panel(vec2 uv, vec2 center, vec2 halfSize, float soft) {
  vec2 d = abs(uv - center) - halfSize;
  float dist = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
  return 1.0 - smoothstep(-soft, soft, dist);
}

void main() {
  vec2 uv = vUv;

  // Base wash — a dark product UI lit from the top left.
  float wash = pow(clamp(1.25 - (uv.y * 0.5 + uv.x * 0.4), 0.0, 1.0), 1.4);
  vec3 color = mix(uBase, uGlow, wash * 0.5);

  // A slow aurora crawling behind the interface: alive, never busy.
  float aurora = 0.5 + 0.5 * sin(uv.x * 3.1 + uv.y * 1.7 - uTime * 0.35);
  color += uGlow * aurora * 0.09;

  // Implied interface. No text — chrome, a rail, metric cards, a chart and an activity
  // strip, all soft rectangles, which is exactly what a real screenshot looks like from
  // across a room. \`ui\` is the neutral furniture, \`data\` is the branded, live part.
  float ui = 0.0;
  float data = 0.0;

  ui += panel(uv, vec2(0.5, 0.945), vec2(0.465, 0.026), 0.004) * 0.30;
  for (int i = 0; i < 3; i++) {
    float dotX = 0.062 + float(i) * 0.026;
    ui += panel(uv, vec2(dotX, 0.945), vec2(0.0075, 0.0075 * uAspect), 0.004) * 0.85;
  }

  ui += panel(uv, vec2(0.105, 0.44), vec2(0.068, 0.40), 0.005) * 0.22;
  for (int i = 0; i < 5; i++) {
    float itemY = 0.79 - float(i) * 0.072;
    if (i == 0) {
      data += panel(uv, vec2(0.105, itemY), vec2(0.045, 0.0085), 0.004) * 0.95;
    } else {
      ui += panel(uv, vec2(0.105, itemY), vec2(0.045, 0.0085), 0.004) * 0.45;
    }
  }

  for (int i = 0; i < 3; i++) {
    float cardX = 0.3208 + float(i) * 0.2617;
    ui += panel(uv, vec2(cardX, 0.745), vec2(0.1208, 0.062), 0.005) * 0.26;
    ui += panel(uv, vec2(cardX - 0.055, 0.776), vec2(0.052, 0.011), 0.004) * 0.90;
    ui += panel(uv, vec2(cardX - 0.072, 0.716), vec2(0.035, 0.007), 0.004) * 0.40;
  }

  ui += panel(uv, vec2(0.5825, 0.435), vec2(0.3825, 0.185), 0.005) * 0.24;
  for (int i = 0; i < 8; i++) {
    float fi = float(i);
    float seed = fract(sin(fi * 17.13 + 1.7) * 43758.5453);
    float bar = 0.028 + 0.10 * seed + 0.012 * sin(uTime * 0.9 + fi * 1.25);
    data += panel(uv, vec2(0.235 + fi * 0.0993, 0.29 + bar), vec2(0.028, bar), 0.004) * 0.95;
  }

  ui += panel(uv, vec2(0.5825, 0.145), vec2(0.3825, 0.075), 0.005) * 0.22;
  ui += panel(uv, vec2(0.300, 0.175), vec2(0.090, 0.0075), 0.004) * 0.55;
  ui += panel(uv, vec2(0.255, 0.118), vec2(0.045, 0.0075), 0.004) * 0.35;

  color += uInk * ui * (0.45 + 0.75 * uBrightness);
  color += uGlow * data * (0.60 + 1.00 * uBrightness);

  // Faint scanlines: the texture that separates "a display" from "a painted rectangle".
  color *= 1.0 - 0.05 * (0.5 + 0.5 * sin(uv.y * 150.0));

  // Edge falloff, so the panel sits under glass instead of glowing off its own border.
  vec2 edge = abs(uv - 0.5) * 2.0;
  color *= 1.0 - 0.26 * pow(max(edge.x, edge.y), 3.0);

  gl_FragColor = vec4(color * uBrightness, 1.0);

  #include <colorspace_fragment>
}
`;

const SHEEN_VERTEX = SCREEN_VERTEX;

const SHEEN_FRAGMENT = /* glsl */ `
uniform float uSweep;
uniform float uStrength;
uniform vec3 uTint;

varying vec2 vUv;

void main() {
  // One broad and one hard highlight raked across the pane. Their position is driven by the
  // device's own yaw, so the reflection slides as it turns — the tell that it is glass.
  // Inverted deliberately with 1.0 - smoothstep: passing edge0 > edge1 is undefined in GLSL
  // ES and some drivers do take it literally.
  float axis = vUv.x * 0.72 + vUv.y * 0.55;
  float broad = 1.0 - smoothstep(0.0, 0.26, abs(axis - uSweep));
  float tight = 1.0 - smoothstep(0.0, 0.10, abs(axis - uSweep + 0.22));

  // Fade at the pane's own edge so the highlight never ends in a hard line.
  float inset = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
  float edge = smoothstep(0.0, 0.10, inset);

  float alpha = (broad * 0.55 + tight * 0.45) * uStrength * mix(0.25, 1.0, edge);
  gl_FragColor = vec4(uTint * alpha, 1.0);

  #include <colorspace_fragment>
}
`;

type ScreenUniforms = {
  uTime: THREE.IUniform<number>;
  uBrightness: THREE.IUniform<number>;
  uAspect: THREE.IUniform<number>;
  uHalf: THREE.IUniform<THREE.Vector2>;
  uBase: THREE.IUniform<THREE.Color>;
  uGlow: THREE.IUniform<THREE.Color>;
  uInk: THREE.IUniform<THREE.Color>;
};

type SheenUniforms = {
  uSweep: THREE.IUniform<number>;
  uStrength: THREE.IUniform<number>;
  uHalf: THREE.IUniform<THREE.Vector2>;
  uTint: THREE.IUniform<THREE.Color>;
};

// ── Palette ──────────────────────────────────────────────────────────────────────────────

interface Palette {
  readonly metal: THREE.Color;
  readonly glass: THREE.Color;
  readonly base: THREE.Color;
  readonly glow: THREE.Color;
  readonly ink: THREE.Color;
  readonly floor: THREE.Color;
}

/**
 * One brand colour becomes the whole product: a light anodised chassis, black glass, a dark
 * branded UI, a bright accent for the live data and a near-white for the furniture.
 * Values are stated in sRGB and converted, so "0.72" means what it looks like on screen.
 *
 * `accent` and `variant` come from `SceneParams`: `createSwatchFactory` pulls the hue-SHIFTED
 * swatches toward the accent hue and leaves the on-brand ones alone, and applies the reserved
 * tone variants. With neither supplied it reproduces the hand-rolled `at()` this palette used
 * to declare, bit for bit.
 */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant }, THREE.SRGBColorSpace);

  return {
    metal: at(-0.01, hsl.s * 0.12, 0.72),
    glass: at(0, hsl.s * 0.3, 0.05),
    base: at(0.02, Math.min(1, hsl.s * 0.7 + 0.05), 0.09),
    glow: at(0, Math.min(1, hsl.s + 0.15), 0.6),
    ink: at(0.01, hsl.s * 0.2, 0.95),
    floor: at(-0.02, hsl.s * 0.45, 0.06),
  };
}

// ── Scene ────────────────────────────────────────────────────────────────────────────────

/**
 * Ask the renderer for a few frames after mount. On a demand frameloop the mirror pass, the
 * contact shadow and the bloom each need a real frame before they are correct, and under
 * reduced motion nothing else ever invalidates.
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

/** Shrink the device on a narrow canvas so the story column never crops its edges. */
function useFitScale(): number {
  const aspect = useThree((state) => state.size.width / Math.max(1, state.size.height));
  return Math.min(1, Math.max(0.62, aspect / 1.35));
}

interface ContentsProps {
  budget: Budget;
  palette: Palette;
  spec: ChassisSpec;
  layout: DeviceLayout;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the device stands
   * alone in a `<Hero3D>`. It arrives as a plain prop because React context does not cross
   * the `<Canvas>` reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function DeviceShowcaseContents({ budget, palette, spec, layout, reduced, progress }: ContentsProps) {
  const deviceRef = React.useRef<THREE.Group>(null);
  const elapsed = React.useRef(0);
  /** Damped copy of the scroll position — raw wheel deltas are steppy, this is silk. */
  const scrub = React.useRef(0);

  const fit = useFitScale();
  const derived = React.useMemo(() => deriveGeometry(spec), [spec]);

  // The watch's short pedestal — spans from the floor up to just under the device, so it still
  // floats the way every other variant in this scene does rather than sitting flush on top.
  const standTop = layout.deviceY - STAND_TOP_GAP;
  const standHeight = Math.max(0.1, standTop - FLOOR_Y);
  const standCenterY = (FLOOR_Y + standTop) / 2;

  const bodyGeometry = React.useMemo(
    () => createBodyGeometry(spec.width, spec.height, spec.thickness, spec.radius, spec.bevel),
    [spec],
  );
  const glassGeometry = React.useMemo(
    () =>
      new THREE.ShapeGeometry(
        roundedRect(
          spec.width - spec.glassInset * 2,
          spec.height - spec.glassInset * 2,
          spec.radius - spec.glassInset,
        ),
        14,
      ),
    [spec],
  );
  const screenGeometry = React.useMemo(
    () => new THREE.ShapeGeometry(roundedRect(derived.screenWidth, derived.screenHeight, spec.screenCorner), 12),
    [derived, spec.screenCorner],
  );
  const lensGeometry = React.useMemo(
    () => new THREE.CircleGeometry(Math.max(spec.lensRadius, 0.001), 20),
    [spec.lensRadius],
  );
  const floorGeometry = React.useMemo(() => new THREE.PlaneGeometry(120, 120), []);
  // The keyboard deck. Built once from the fixed `LAPTOP_BASE_SPEC` — cheap enough to always
  // have ready, only ever mounted when `layout.compound` is true.
  const baseGeometry = React.useMemo(
    () =>
      createBodyGeometry(
        LAPTOP_BASE_SPEC.width,
        LAPTOP_BASE_SPEC.depth,
        LAPTOP_BASE_SPEC.thickness,
        LAPTOP_BASE_SPEC.radius,
        LAPTOP_BASE_SPEC.bevel,
      ),
    [],
  );

  const bodyMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.metal,
        metalness: 0.95,
        roughness: 0.22,
        envMapIntensity: 1.35,
      }),
    [palette],
  );
  const glassMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.glass,
        metalness: 0.4,
        roughness: 0.08,
        envMapIntensity: 1.1,
      }),
    [palette],
  );
  const lensMaterial = React.useMemo(
    () => new THREE.MeshStandardMaterial({ color: palette.glass, metalness: 0.7, roughness: 0.22 }),
    [palette],
  );

  const screenUniforms = React.useMemo<ScreenUniforms>(
    () => ({
      uTime: { value: STATIC_TIME },
      uBrightness: { value: budget.screen },
      uAspect: { value: derived.screenAspect },
      uHalf: { value: new THREE.Vector2(derived.screenWidth / 2, derived.screenHeight / 2) },
      uBase: { value: palette.base.clone() },
      uGlow: { value: palette.glow.clone() },
      uInk: { value: palette.ink.clone() },
    }),
    // Deliberately just `derived`: uBase/uGlow/uInk are re-synced from `palette` by the effect
    // below and uBrightness from `budget` by the one after, so this object only rebuilds when
    // the geometry itself changes (a new `variant`) — not on every palette or budget tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [derived],
  );

  const sheenUniforms = React.useMemo<SheenUniforms>(
    () => ({
      uSweep: { value: 0.52 },
      // Deliberately restrained: additive over a black bezel it reads as a hard highlight,
      // and anything stronger fogs the screen it also covers.
      uStrength: { value: 0.3 },
      uHalf: {
        value: new THREE.Vector2(
          (spec.width - spec.glassInset * 2) / 2,
          (spec.height - spec.glassInset * 2) / 2,
        ),
      },
      uTint: { value: new THREE.Color('#ffffff') },
    }),
    [spec],
  );

  React.useEffect(() => {
    screenUniforms.uBase.value.copy(palette.base);
    screenUniforms.uGlow.value.copy(palette.glow);
    screenUniforms.uInk.value.copy(palette.ink);
  }, [screenUniforms, palette]);

  React.useEffect(() => {
    screenUniforms.uBrightness.value = budget.screen;
  }, [screenUniforms, budget]);

  React.useEffect(() => () => bodyGeometry.dispose(), [bodyGeometry]);
  React.useEffect(() => () => glassGeometry.dispose(), [glassGeometry]);
  React.useEffect(() => () => screenGeometry.dispose(), [screenGeometry]);
  React.useEffect(() => () => lensGeometry.dispose(), [lensGeometry]);
  React.useEffect(() => () => floorGeometry.dispose(), [floorGeometry]);
  React.useEffect(() => () => baseGeometry.dispose(), [baseGeometry]);
  React.useEffect(() => () => bodyMaterial.dispose(), [bodyMaterial]);
  React.useEffect(() => () => glassMaterial.dispose(), [glassMaterial]);
  React.useEffect(() => () => lensMaterial.dispose(), [lensMaterial]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress, NO_STORY);
  // On a demand frameloop the canvas paints once and sleeps; without this the device would
  // never respond to the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    if (reduced) return; // The declared pose IS the reduced-motion frame: face-on, screen lit.

    const dt = Math.min(delta, 0.05);
    elapsed.current += dt;
    screenUniforms.uTime.value = elapsed.current + STATIC_TIME;

    const raw = readProgress();
    const story = raw >= 0;
    const goal = story ? clampProgress(raw) : 0;
    if (story) scrub.current = damp(scrub.current, goal, 9, dt);
    const p = story ? scrub.current : 0;
    const eased = p * p * (3 - 2 * p);

    // The float never stops — it just gets out of the way once the scroll is driving.
    const bob = Math.sin(elapsed.current * 0.55) * budget.float;
    const yaw = story
      ? SCRUB_YAW * eased + Math.sin(elapsed.current * 0.34) * budget.sway * (1 - eased)
      : Math.sin(elapsed.current * 0.34) * budget.sway;

    const device = deviceRef.current;
    if (device) {
      device.position.y = layout.deviceY + SCRUB_RISE * eased + bob * (1 - eased * 0.5);
      device.rotation.y = yaw;
      device.rotation.x = SCRUB_PITCH * eased + Math.sin(elapsed.current * 0.47) * 0.035 * (1 - eased);
    }

    // The highlight tracks the pane's own angle, which is what makes it read as a reflection
    // rather than an animated gradient.
    sheenUniforms.uSweep.value = 0.52 - yaw * 0.85;
    screenUniforms.uBrightness.value = story
      ? mix(SCREEN_FROM, SCREEN_TO, eased) * budget.screen
      : budget.screen * (0.97 + 0.03 * Math.sin(elapsed.current * 0.7));

    if (story) {
      state.camera.position.set(
        mix(layout.cameraStart[0], layout.cameraEnd[0], eased),
        mix(layout.cameraStart[1], layout.cameraEnd[1], eased),
        mix(layout.cameraStart[2], layout.cameraEnd[2], eased),
      );
      // Lerped from dead centre, which is where the canvas preset already points, so the
      // first scrubbed frame cannot jump.
      state.camera.lookAt(0, (layout.deviceY + SCRUB_RISE) * eased, 0);
    }

    // The damper would stall a hair short of its target the moment the scroll stops.
    if (story && Math.abs(goal - scrub.current) > 1e-4) state.invalidate();
  });

  // The chassis+glass+screen+sheen+lens stack every variant shares. Rendered once, untilted,
  // for every variant except `'laptop'`, which mounts it tilted back on a hinge (see below) and
  // adds a second, glass-less panel for the keyboard deck.
  const panelContent = (
    <>
      {/* Machined chassis — the only metal thing in the scene, so it owns the specular. */}
      <mesh geometry={bodyGeometry} material={bodyMaterial} />
      {/* One black glass pane over bezel and screen alike. */}
      <mesh geometry={glassGeometry} material={glassMaterial} position={[0, 0, derived.glassZ]} />
      {/* The display: a procedural product UI, emissive, no texture and no text. */}
      <mesh geometry={screenGeometry} position={[0, 0, derived.screenZ]}>
        <shaderMaterial
          uniforms={screenUniforms}
          vertexShader={SCREEN_VERTEX}
          fragmentShader={SCREEN_FRAGMENT}
          toneMapped={false}
        />
      </mesh>
      {/* Raked reflection across the pane. */}
      <mesh geometry={glassGeometry} position={[0, 0, derived.sheenZ]}>
        <shaderMaterial
          uniforms={sheenUniforms}
          vertexShader={SHEEN_VERTEX}
          fragmentShader={SHEEN_FRAGMENT}
          transparent
          depthWrite={false}
          blending={THREE.AdditiveBlending}
          toneMapped={false}
        />
      </mesh>
      {/* Camera pinhole in the top bezel: two millimetres of detail that make the whole slab
          read as a device instead of a slab. Skipped where `spec.lensRadius` is `0` — a watch
          face and an earbuds case have no front camera. */}
      {spec.lensRadius > 0 && (
        <mesh
          geometry={lensGeometry}
          material={lensMaterial}
          position={[0, spec.height / 2 - spec.lensOffset, derived.glassZ + 0.001]}
        />
      )}
    </>
  );

  return (
    <>
      <ambientLight intensity={0.45} />
      <directionalLight position={[4, 5.5, 6]} intensity={1.1} />
      <directionalLight position={[-6, 2.5, 3.5]} intensity={0.5} color={palette.glow} />

      <group scale={fit}>
        <group ref={deviceRef} position={[0, layout.deviceY, 0]}>
          {layout.compound ? (
            <>
              {/* The display half: the same chassis+glass+screen+sheen stack every other
                  variant uses, tilted back on a static hinge so it reads as an open laptop
                  screen. Offsetting the content up by half its own height before the group
                  rotates puts the rotation axis exactly on the panel's bottom edge. */}
              <group position={[0, LAPTOP_HINGE_Y, LAPTOP_HINGE_Z]} rotation={[LAPTOP_SCREEN_TILT, 0, 0]}>
                <group position={[0, spec.height / 2, 0]}>{panelContent}</group>
              </group>
              {/* The keyboard deck: a second, glass-less chassis panel laid flat at the same
                  hinge line, extending toward the camera. */}
              <group position={[0, LAPTOP_HINGE_Y, LAPTOP_HINGE_Z]} rotation={[-Math.PI / 2, 0, 0]}>
                <group position={[0, -LAPTOP_BASE_SPEC.depth / 2, 0]}>
                  <mesh geometry={baseGeometry} material={bodyMaterial} />
                </group>
              </group>
            </>
          ) : (
            panelContent
          )}
        </group>

        {/* A short charging-dock stand for the watch. Every other variant floats unsupported,
            exactly as this scene always has. */}
        {layout.stand && (
          <mesh position={[0, standCenterY, 0]}>
            <cylinderGeometry args={[0.16, 0.22, standHeight, 24]} />
            <meshStandardMaterial color={palette.metal} metalness={0.9} roughness={0.32} />
          </mesh>
        )}
      </group>

      {/* Polished studio surface. The device is not standing on it — the reflection and the
          contact shadow are all that tie it to the ground, which is what makes it float. */}
      <mesh geometry={floorGeometry} position={[0, FLOOR_Y, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <MeshReflectorMaterial
          mirror={0.58}
          resolution={512}
          blur={[280, 90]}
          mixBlur={1.2}
          mixStrength={32}
          mixContrast={1.05}
          depthScale={1.2}
          minDepthThreshold={0.3}
          maxDepthThreshold={1.4}
          roughness={0.92}
          metalness={0.5}
          color={palette.floor}
        />
      </mesh>

      <ContactShadows
        position={[0, FLOOR_Y + 0.008, 0]}
        scale={layout.shadowScale}
        opacity={0.42}
        blur={3.2}
        far={4}
        resolution={256}
        color="#000000"
      />

      {/* Softboxes built from emissive planes — no HDRI, no network. The tall side pair is
          what draws the two bright rails down the chassis chamfer. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={5} color="#ffffff" scale={[10, 4, 1]} position={[0, 7, 4]} />
        <Lightformer form="rect" intensity={3} color="#ffffff" scale={[2, 8, 1]} position={[-6, 1, 4]} />
        <Lightformer form="rect" intensity={2.2} color={palette.glow} scale={[2, 8, 1]} position={[6, 1, 3]} />
        <Lightformer form="rect" intensity={1.6} color="#ffffff" scale={[10, 3, 1]} position={[0, -4, 3]} />
      </Environment>

      {/* Multisampling matters here: the composer bypasses the canvas's own antialiasing and
          this scene is nothing but long straight edges. */}
      <EffectComposer multisampling={4} frameBufferType={THREE.HalfFloatType}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.72}
          luminanceSmoothing={0.4}
          mipmapBlur
          radius={0.62}
        />
      </EffectComposer>
    </>
  );
}

export interface DeviceShowcaseProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Float, sway, screen output and bloom. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the UI on the screen, the accent light and the floor tint. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the device floats and the screen is live. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without
   * it the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` becomes the screen UI, the rim light and the floor tint,
   * `accent` re-hues the modifier swatches, `density` moves the intensity ladder, `speed` scales
   * the float and sway amplitude, and `background` sets the canvas clear colour. `variant` picks
   * the product itself — `'phone'` (default) | `'tablet'` | `'watch'` | `'laptop'` | `'earbuds'`
   * — see {@link DeviceVariant}. All optional — omit `params` and the scene renders exactly the
   * frame it always has.
   */
  params?: SceneParams;
}

/**
 * **Your product, on a device.** A machined slab — extruded rounded profile, chamfered rim,
 * black glass pane, camera pinhole — floating above a polished studio floor that reflects it.
 * The screen is a live procedural interface: chrome, a navigation rail, metric cards, a chart
 * whose bars actually move and an activity strip, drawn entirely with signed-distance
 * rectangles in the fragment shader. No text, no screenshot, no texture, no network — and the
 * brand colour runs through the accent data, the rim light and the floor.
 *
 * A raked highlight tracks the pane's own angle as it turns, which is what reads as glass
 * rather than a painted gradient, and a subtle bloom lets the display glow like a display.
 * Reduced motion holds it face-on with the screen lit.
 *
 * **Inside `<Scene3DStory>` the scroll presents it.** The device turns from face-on into a
 * 3/4 press shot and rises while the camera dollies in and the screen comes up from standby
 * to full output — so the frame you land on is the shot the launch page wanted. Scroll back
 * and it returns exactly where it started.
 *
 * Reach for it for SaaS, apps, dashboards, developer tools and product launches.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <DeviceShowcase />
 * </section>
 *
 * @example
 * // Brand-tinted and announced to screen readers.
 * <DeviceShowcase color="#22d3ee" ariaLabel="The dashboard running on a tablet" />
 *
 * @example
 * // Scroll-driven: the device turns into the press shot as the story is told.
 * <Scene3DStory
 *   scene="DeviceShowcase"
 *   title="Everything, on one screen"
 *   steps={[
 *     { title: 'Connect', description: 'Point it at the data you already have.' },
 *     { title: 'Watch', description: 'Every number, live, in one place.' },
 *     { title: 'Ship', description: 'Decide in the morning, deploy by lunch.' },
 *   ]}
 * />
 *
 * @example
 * // A laptop instead of the default handset — two chassis panels, hinged and open.
 * <DeviceShowcase color="#22d3ee" params={{ variant: 'laptop' }} />
 */
export function DeviceShowcase({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: DeviceShowcaseProps) {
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
  // scene's own products — never both. Unrecognised or absent (including the tone names
  // themselves) resolves to 'phone', the original chassis, unchanged.
  const deviceVariant = React.useMemo(() => pickVariant(variant, DEVICE_VARIANTS), [variant]);
  const spec = DEVICE_CHASSIS[deviceVariant];
  const layout = DEVICE_LAYOUT[deviceVariant];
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
      camera={{ position: layout.cameraStart, fov: layout.fov, near: 0.1, far: 200 }}
    >
      <SceneBackground color={background} />
      <DeviceShowcaseContents
        budget={budget}
        palette={palette}
        spec={spec}
        layout={layout}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default DeviceShowcase;
