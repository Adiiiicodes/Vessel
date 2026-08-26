'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { Billboard, Environment, Instance, Instances, Lightformer } from '@react-three/drei';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { clampProgress, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import { resolveSceneParams, scaleMotion, type SceneParams } from '../scene-params';
import { SceneBackground, createSwatchFactory } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

/** Motion + cost budget. `subtle` is a calm hero, `high` is a full-thrust ascent. */
type SceneIntensity = 'subtle' | 'medium' | 'high';

interface Budget {
  /** Engine bells in the cluster: 4 (quad), 5 (quincunx) or 9 (octaweb + centre). */
  readonly engines: number;
  /** Ember count in the exhaust. Points are cheap; this is the only per-particle cost. */
  readonly sparks: number;
  /** World units the plume reaches at full thrust. */
  readonly plume: number;
  /** Radians per second of ambient roll. */
  readonly roll: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { engines: 4, sparks: 90, plume: 2.1, roll: 0.1 },
  medium: { engines: 9, sparks: 180, plume: 2.8, roll: 0.16 },
  high: { engines: 9, sparks: 320, plume: 3.4, roll: 0.26 },
};

/** Rate-like budget fields `params.speed` scales. Never a COUNT — that is `density`'s job. */
const MOTION_KEYS = ['roll'] as const;

/** Which launch vehicle configuration is on the pad. `params.variant` selects it. */
type VehicleVariant = 'orbital' | 'shuttle' | 'capsule' | 'heavy';

const VEHICLE_VARIANTS: readonly VehicleVariant[] = ['orbital', 'shuttle', 'capsule', 'heavy'];

// ---------------------------------------------------------------------------------------------
// Vehicle dimensions. Everything is measured from the engine mount plane (local y = 0), so the
// rocket's own origin is where the thrust comes from — which is what makes the plume, the ember
// field and the ground scorch line up without a single magic offset.
// ---------------------------------------------------------------------------------------------

/** Radius of the engine skirt — the widest part of the airframe. */
const SKIRT_RADIUS = 0.5;
/** Where the first stage ends and the interstage band begins. */
const INTERSTAGE_Y = 2.4;
/** Base of the nose cone. */
const NOSE_Y = 4.18;
/** Height of the ogive nose. Tip lands at NOSE_Y + NOSE_HEIGHT. */
const NOSE_HEIGHT = 1.15;
/** Nozzle exit plane. The plume and every ember start here. */
const NOZZLE_Y = -0.36;
/** Lifts the whole vehicle so its mass centre sits on the camera axis. */
const VEHICLE_OFFSET_Y = -2;
/** World height of the ground plane the vehicle climbs away from. */
const GROUND_Y = -5.4;

/** `'shuttle'`'s nose, as a fraction of `NOSE_HEIGHT` — stubbier, reading as a spaceplane's blunt
 *  radome rather than the orbital vehicle's fully drawn-out ogive. The body silhouette below the
 *  nose is untouched: only the tip height changes. */
const SHUTTLE_NOSE_SCALE = 0.5;

/** `'shuttle'`'s pair of delta wings: mounting radius (wider than the tail fins' `0.42`) and
 *  height (partway up the body, well clear of the skirt and the interstage). */
const WING_MOUNT_RADIUS = 0.6;
const WING_MOUNT_Y = 0.85;

/** `'capsule'`'s service module height and the capsule's own height, stacked directly on top of
 *  it starting at local y = 0 — the same engine-mount-plane-at-origin convention the tall
 *  airframe uses, so the plume/embers/ground-scorch line up under the short stack exactly as
 *  they do under the tall one. */
const SERVICE_MODULE_HEIGHT = 0.5;
const CAPSULE_HEIGHT = 0.95;
const CAPSULE_BASE_RADIUS = 0.56;

/** `'heavy'`'s two strapped-on boosters: uniform scale and X offset from the core axis. Clears
 *  the core skirt (radius `SKIRT_RADIUS`) plus a scaled booster's own skirt with a small gap. */
const BOOSTER_SCALE = 0.55;
const BOOSTER_OFFSET_X = 0.92;
/** Engines per booster — a small cluster, not the core's full count. */
const BOOSTER_ENGINE_COUNT = 3;
/** Ember count per booster, as a share of the core's — plenty at a third of the size. */
const BOOSTER_SPARK_SHARE = 0.35;

/** How far the vehicle climbs across a full scroll. */
const SCRUB_RISE = 6.6;
/**
 * Fraction of the climb the camera matches. Just under 1 so the vehicle still gains a little on
 * the lens — pushing this much lower throws the nose out of frame at the top of the climb.
 */
const SCRUB_FOLLOW = 0.97;
/** World units the camera falls back by, making room for the lengthening plume. */
const SCRUB_DOLLY = 2.6;
/** Radians the camera swings around the vehicle while tracking it. */
const SCRUB_ORBIT = 0.55;
/** Extra roll applied across the scroll, on top of the ambient rate. */
const SCRUB_ROLL = 1.35;
/** Thrust at rest and at the top of the climb. */
const IDLE_THRUST = 0.42;
const FULL_THRUST = 1;

/** Smoothstep — eases both ends of the scrub so the ascent settles instead of snapping. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

/** Mulberry32. Deterministic: the ember field is byte-identical on every machine and every render. */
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
  /** Near-white airframe metal, faintly tinted by the brand hue. */
  readonly hull: THREE.Color;
  /** Charcoal for the engine skirt, the interstage band and the bells. */
  readonly dark: THREE.Color;
  /** The brand colour itself: livery stripes, rim light, plume edge. */
  readonly accent: THREE.Color;
  /** Near-white-hot core of the flame. */
  readonly hot: THREE.Color;
  /** The ground far below. */
  readonly ground: THREE.Color;
}

/**
 * Derive the whole vehicle from one brand colour: white metal, tinted flame, tinted ground.
 *
 * `accent` and `variant` come from `SceneParams`: `createSwatchFactory` pulls the hue-SHIFTED
 * swatches toward the accent hue and leaves the on-brand ones alone, and applies the reserved
 * tone variants. With neither supplied it reproduces the hand-rolled `at()` this palette used
 * to declare, bit for bit.
 */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    hull: at(0, hsl.s * 0.14, 0.87),
    dark: at(0, hsl.s * 0.3, 0.11),
    accent: at(0, Math.min(hsl.s + 0.2, 1), 0.58),
    hot: at(0.015, hsl.s * 0.35, 0.93),
    ground: at(0, hsl.s * 0.45, 0.045),
  };
}

// ---------------------------------------------------------------------------------------------
// Airframe material — panel lines drawn by a shader, not a texture (the sandbox is offline).
// ---------------------------------------------------------------------------------------------

interface PanelMetalOptions {
  readonly color: THREE.Color;
  readonly dark: THREE.Color;
  readonly accent: THREE.Color;
  readonly metalness: number;
  readonly roughness: number;
  /** Spacing of the horizontal panel seams, in local units. */
  readonly ringPeriod: number;
  /** Number of vertical seams around the body. 0 disables them (flat parts like fins). */
  readonly seams: number;
  /** Interstage + livery banding. Body only — the y bands are airframe-specific. */
  readonly bands: boolean;
  readonly cacheKey: string;
}

/**
 * `MeshStandardMaterial` with procedural panel lines injected into its shader.
 *
 * Full PBR is kept (the hull still reflects the softboxes) — the injection only darkens the
 * seams and roughens them slightly, which is what stops a metal cylinder reading as a bare
 * primitive. Analytic `smoothstep` lines stay crisp at any distance, where vertex colours
 * would smear across the lathe segments.
 */
function createPanelMetal(options: PanelMetalOptions): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    color: options.color,
    metalness: options.metalness,
    roughness: options.roughness,
    envMapIntensity: 1.15,
  });

  const seamGlsl =
    options.seams > 0
      ? `
    // The epsilon and the radius gate keep atan(0, 0) — undefined in GLSL — off the nose tip and
    // the base cap centre, where a NaN would punch a hole straight through the hull.
    float seamAngle = atan(vPanelPos.z, vPanelPos.x + 1e-5);
    float seamGate = step(0.03, length(vPanelPos.xz));
    panelLine = max(panelLine, panelStripe(seamAngle, 6.2831853 / ${options.seams.toFixed(1)}, 0.026) * 0.85 * seamGate);`
      : '';

  const bandGlsl = options.bands
    ? `
    float skirt = 1.0 - smoothstep(0.16, 0.36, vPanelPos.y);
    float interstage = step(${INTERSTAGE_Y.toFixed(2)}, vPanelPos.y) - step(2.66, vPanelPos.y);
    diffuseColor.rgb = mix(diffuseColor.rgb, uPanelDark, clamp(skirt + interstage, 0.0, 1.0) * 0.9);
    float livery = (step(0.76, vPanelPos.y) - step(0.92, vPanelPos.y))
                 + (step(3.84, vPanelPos.y) - step(3.98, vPanelPos.y));
    diffuseColor.rgb = mix(diffuseColor.rgb, uPanelAccent, clamp(livery, 0.0, 1.0) * 0.92);`
    : '';

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uPanelDark = { value: options.dark };
    shader.uniforms.uPanelAccent = { value: options.accent };

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vPanelPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vPanelPos = position;');

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vPanelPos;
        uniform vec3 uPanelDark;
        uniform vec3 uPanelAccent;
        // Distance to the nearest multiple of \`period\`, shaped into a soft dark line.
        float panelStripe(float value, float period, float width) {
          float f = abs(fract(value / period + 0.5) - 0.5) * period;
          return 1.0 - smoothstep(width * 0.35, width, f);
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        float panelLine = panelStripe(vPanelPos.y, ${options.ringPeriod.toFixed(3)}, 0.013);${seamGlsl}${bandGlsl}
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * 0.4, panelLine);`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        roughnessFactor = mix(roughnessFactor, 0.66, panelLine * 0.85);`,
      );
  };

  // Without this every material sharing the standard program would collide in the cache.
  material.customProgramCacheKey = () => options.cacheKey;

  return material;
}

// ---------------------------------------------------------------------------------------------
// Procedural geometry
// ---------------------------------------------------------------------------------------------

/**
 * The whole airframe as ONE lathe: skirt, tapered first stage, interstage lip, second stage and
 * an elliptical ogive nose in a single continuous silhouette. A stack of separate cylinders
 * always reads as a stack of cylinders; a lathed profile reads as a vehicle.
 *
 * `noseHeightScale` shortens just the ogive, toward `'shuttle'`'s blunter spaceplane nose — the
 * body silhouette below `NOSE_Y` never moves. It defaults to `1`, which reproduces `'orbital'`'s
 * original points exactly: multiplying a float by the literal `1` never changes its bits.
 */
function createBodyGeometry(noseHeightScale = 1): THREE.LatheGeometry {
  const points: THREE.Vector2[] = [
    new THREE.Vector2(0, 0),
    new THREE.Vector2(0.32, 0),
    new THREE.Vector2(SKIRT_RADIUS, 0.03),
    new THREE.Vector2(SKIRT_RADIUS, 0.2),
    new THREE.Vector2(0.458, 0.36),
    new THREE.Vector2(0.45, INTERSTAGE_Y),
    new THREE.Vector2(0.465, INTERSTAGE_Y + 0.05),
    new THREE.Vector2(0.465, 2.64),
    new THREE.Vector2(0.412, 2.76),
    new THREE.Vector2(0.4, NOSE_Y),
  ];

  // Elliptical ogive: r = R * sqrt(1 - t^2). Closes to a true point at t = 1.
  const noseHeight = NOSE_HEIGHT * noseHeightScale;
  const noseSteps = 14;
  for (let i = 1; i <= noseSteps; i += 1) {
    const t = i / noseSteps;
    points.push(new THREE.Vector2(0.4 * Math.sqrt(Math.max(0, 1 - t * t)), NOSE_Y + noseHeight * t));
  }

  return new THREE.LatheGeometry(points, 72);
}

/** A flared bell — lathed, because a plain cone reads as a party hat. */
function createBellGeometry(): THREE.LatheGeometry {
  const points: THREE.Vector2[] = [];
  const steps = 10;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    points.push(new THREE.Vector2(0.05 + 0.115 * Math.pow(t, 1.75), -0.34 * t));
  }
  return new THREE.LatheGeometry(points, 28);
}

/**
 * Swept-back fin with a chamfered edge, extruded from a profile.
 *
 * `delta = true` swaps in a broader, more swept planform — `'shuttle'`'s pair of delta wings —
 * off the same extrusion machinery as the tail fin, just a longer, shallower `Shape`. `delta =
 * false` (the default) reproduces the original fin's points and depth exactly.
 */
function createFinGeometry(delta = false): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  if (delta) {
    shape.moveTo(0, 0.62);
    shape.lineTo(1.05, 0.08);
    shape.lineTo(1.1, -0.3);
    shape.lineTo(0, -0.1);
  } else {
    shape.moveTo(0, 0.9);
    shape.lineTo(0.58, 0.14);
    shape.lineTo(0.6, -0.14);
    shape.lineTo(0, -0.04);
  }
  shape.closePath();

  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: delta ? 0.09 : 0.07,
    bevelEnabled: true,
    bevelSize: 0.018,
    bevelThickness: 0.018,
    bevelSegments: 2,
    curveSegments: 2,
  });
  geometry.translate(0, 0, delta ? -0.045 : -0.035); // extrusion runs 0..depth, so re-centre it on the fin plane
  return geometry;
}

/**
 * `'capsule'`'s hero object: a short, blunt lathe — flared base, tapering to a rounded tip —
 * standing in for the tall airframe. Built on the same engine-mount-plane-at-origin convention as
 * `createBodyGeometry`: local y = 0 is the base, so whatever the capsule stack stands on (here,
 * the service module) keeps the plume/embers/ground-scorch lined up exactly as the tall body does.
 */
function createCapsuleGeometry(): THREE.LatheGeometry {
  const points: THREE.Vector2[] = [
    new THREE.Vector2(0, 0),
    new THREE.Vector2(CAPSULE_BASE_RADIUS, 0),
    new THREE.Vector2(CAPSULE_BASE_RADIUS, 0.05),
    new THREE.Vector2(CAPSULE_BASE_RADIUS * 0.94, 0.32),
    new THREE.Vector2(CAPSULE_BASE_RADIUS * 0.6, 0.64),
    new THREE.Vector2(CAPSULE_BASE_RADIUS * 0.22, 0.86),
    new THREE.Vector2(0, CAPSULE_HEIGHT),
  ];
  return new THREE.LatheGeometry(points, 48);
}

/**
 * `'capsule'`'s service module: a short tapered lathe the capsule stands on, filling the tall
 * airframe's structural role at a fraction of the height. Its own base sits at local y = 0 — the
 * engine mount plane — so the cluster below it never needs a special case.
 */
function createServiceModuleGeometry(): THREE.LatheGeometry {
  const points: THREE.Vector2[] = [
    new THREE.Vector2(0, 0),
    new THREE.Vector2(0.44, 0),
    new THREE.Vector2(0.44, 0.05),
    new THREE.Vector2(0.4, SERVICE_MODULE_HEIGHT * 0.6),
    new THREE.Vector2(0.4, SERVICE_MODULE_HEIGHT),
  ];
  return new THREE.LatheGeometry(points, 36);
}

/** Engine cluster layout: quad, quincunx, or an octaweb with a centre engine. */
function createEngineLayout(count: number): readonly [number, number][] {
  const positions: [number, number][] = [];
  if (count >= 5) positions.push([0, 0]);
  const ring = count >= 5 ? count - 1 : count;
  const radius = count >= 9 ? 0.27 : 0.24;
  for (let i = 0; i < ring; i += 1) {
    const angle = (i / ring) * Math.PI * 2 + Math.PI / 4;
    positions.push([Math.cos(angle) * radius, Math.sin(angle) * radius]);
  }
  return positions;
}

// ---------------------------------------------------------------------------------------------
// Exhaust
// ---------------------------------------------------------------------------------------------

const PLUME_VERTEX = /* glsl */ `
  varying vec2 vPlumeUv;
  void main() {
    vPlumeUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/**
 * Flame gradient with shock diamonds. `uv.y` runs 1 at the nozzle to 0 at the tail on a
 * cylinder, so `along` is simply distance downstream.
 */
const PLUME_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uThrust;
  uniform vec3 uCore;
  uniform vec3 uEdge;
  varying vec2 vPlumeUv;

  void main() {
    float along = clamp(1.0 - vPlumeUv.y, 0.0, 1.0);
    float body = pow(1.0 - along, 1.4);
    float diamonds = 0.5 + 0.5 * sin(along * 30.0 - uTime * 8.0);
    float shock = diamonds * exp(-along * 5.5) * 0.6;
    float flicker = 0.88 + 0.12 * sin(uTime * 26.0 + along * 14.0);
    float alpha = (body * 0.9 + shock) * uThrust * flicker;
    alpha *= smoothstep(1.0, 0.62, along);
    vec3 color = mix(uCore, uEdge, clamp(along * 1.35, 0.0, 1.0));
    gl_FragColor = vec4(color * (0.75 + shock * 1.7), clamp(alpha, 0.0, 1.0));

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const SPARK_VERTEX = /* glsl */ `
  attribute float aSeed;
  uniform float uTime;
  uniform float uThrust;
  uniform float uLength;
  uniform float uScale;
  varying float vSparkFade;

  void main() {
    // \`position\` carries the ember's seeded radial offset; the fall is computed here so no
    // typed array is touched per frame.
    float life = fract(aSeed + uTime * (0.3 + aSeed * 0.45) * (0.45 + uThrust));
    float spread = 0.3 + life * 1.05;
    vec3 offset = vec3(position.x * spread, -life * uLength * (0.45 + uThrust * 0.85), position.z * spread);
    vec4 mv = modelViewMatrix * vec4(offset, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = clamp((0.055 * (1.0 - life * 0.65)) * uScale / max(-mv.z, 0.1), 1.0, 40.0);
    vSparkFade = (1.0 - life) * uThrust;
  }
`;

const SPARK_FRAGMENT = /* glsl */ `
  uniform vec3 uCore;
  uniform vec3 uEdge;
  varying float vSparkFade;

  void main() {
    float d = length(gl_PointCoord - vec2(0.5));
    if (d > 0.5) discard;
    float mask = 1.0 - smoothstep(0.15, 0.5, d);
    vec3 color = mix(uEdge, uCore, clamp(vSparkFade * 1.6, 0.0, 1.0));
    gl_FragColor = vec4(color, mask * clamp(vSparkFade, 0.0, 1.0) * 0.85);

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const HALO_VERTEX = /* glsl */ `
  varying vec2 vHaloUv;
  void main() {
    vHaloUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const HALO_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uThrust;
  varying vec2 vHaloUv;

  void main() {
    float d = length(vHaloUv - vec2(0.5)) * 2.0;
    float glow = pow(clamp(1.0 - d, 0.0, 1.0), 2.6);
    gl_FragColor = vec4(uColor, glow * uThrust * 0.85);

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const GROUND_VERTEX = /* glsl */ `
  varying vec2 vGroundUv;
  void main() {
    vGroundUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/** Concentric range rings that fade to nothing at the rim — no hard disc edge, no texture. */
const GROUND_FRAGMENT = /* glsl */ `
  uniform vec3 uGround;
  uniform vec3 uAccent;
  uniform float uScorch;
  varying vec2 vGroundUv;

  void main() {
    vec2 p = (vGroundUv - vec2(0.5)) * 2.0;
    float r = length(p);
    float fade = 1.0 - smoothstep(0.28, 0.92, r);
    float rings = (0.5 + 0.5 * sin(r * 52.0)) * smoothstep(0.85, 0.16, r) * 0.2;
    // Broad enough to reach the part of the plain the camera can actually see: ground zero
    // itself sits below the bottom of the frame.
    float scorch = exp(-r * 7.0) * uScorch;
    vec3 color = uGround + uAccent * rings * 0.5 + uAccent * scorch * 2.4;
    gl_FragColor = vec4(color, clamp(fade * (0.9 + scorch), 0.0, 1.0));

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

/** Seeded ring of ember offsets, packed straight into a `position` attribute. */
function createSparkGeometry(count: number): THREE.BufferGeometry {
  const random = createRandom(0x5f356495);
  const positions = new Float32Array(count * 3);
  const seeds = new Float32Array(count);

  for (let i = 0; i < count; i += 1) {
    const angle = random() * Math.PI * 2;
    const radius = 0.06 + Math.sqrt(random()) * 0.26;
    positions[i * 3] = Math.cos(angle) * radius;
    positions[i * 3 + 1] = 0;
    positions[i * 3 + 2] = Math.sin(angle) * radius;
    seeds[i] = random();
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, -2, 0), 6);
  return geometry;
}

/**
 * Keep an on-demand canvas painting while the vehicle is in motion.
 *
 * The scene defaults to `ambient`, so this is normally a no-op — but a caller may force
 * `ambient={false}`, and without it the rocket would freeze on its first frame.
 */
function useSelfInvalidate(active: boolean): void {
  const invalidate = useThree((state) => state.invalidate);
  useFrame(() => {
    if (active) invalidate();
  });
}

interface ContentsProps {
  budget: Budget;
  palette: Palette;
  variant: VehicleVariant;
  reduced: boolean;
  /** Scroll progress from a surrounding `<Scene3DStory>`, or `null` standalone. */
  progress: MotionValue<number> | null;
}

function RocketVehicleContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const vehicleRef = React.useRef<THREE.Group>(null);
  const rollRef = React.useRef<THREE.Group>(null);
  const plumeRef = React.useRef<THREE.Group>(null);
  /** `'heavy'`'s two booster plume groups — length-animated in lockstep with the core's. */
  const boosterPlumeRefLeft = React.useRef<THREE.Group>(null);
  const boosterPlumeRefRight = React.useRef<THREE.Group>(null);
  const clock = React.useRef(0);
  const roll = React.useRef(0);
  /** Captured on the first scrubbed frame so every camera move is measured from the preset. */
  const baseCamera = React.useRef<{ radius: number; angle: number; y: number } | null>(null);

  // `bodyGeometry` is only unused for `'capsule'` (its own lathe stack takes over) — cheap enough
  // to always build regardless, which keeps every hook call unconditional.
  const bodyGeometry = React.useMemo(
    () => createBodyGeometry(variant === 'shuttle' ? SHUTTLE_NOSE_SCALE : 1),
    [variant],
  );
  const bellGeometry = React.useMemo(() => createBellGeometry(), []);
  const finGeometry = React.useMemo(() => createFinGeometry(false), []);
  const wingGeometry = React.useMemo(() => createFinGeometry(true), []);
  const capsuleGeometry = React.useMemo(() => createCapsuleGeometry(), []);
  const serviceModuleGeometry = React.useMemo(() => createServiceModuleGeometry(), []);
  const engines = React.useMemo(() => createEngineLayout(budget.engines), [budget.engines]);
  const boosterEngines = React.useMemo(() => createEngineLayout(BOOSTER_ENGINE_COUNT), []);
  const sparkGeometry = React.useMemo(() => createSparkGeometry(budget.sparks), [budget.sparks]);
  const boosterSparkGeometry = React.useMemo(
    () => createSparkGeometry(Math.max(24, Math.round(budget.sparks * BOOSTER_SPARK_SHARE))),
    [budget.sparks],
  );

  const hullMaterial = React.useMemo(
    () =>
      createPanelMetal({
        color: palette.hull,
        dark: palette.dark,
        accent: palette.accent,
        metalness: 0.92,
        roughness: 0.26,
        ringPeriod: 0.44,
        seams: 4,
        bands: true,
        cacheKey: 'rocket-hull',
      }),
    [palette],
  );

  const finMaterial = React.useMemo(
    () =>
      createPanelMetal({
        color: palette.hull,
        dark: palette.dark,
        accent: palette.accent,
        metalness: 0.88,
        roughness: 0.34,
        ringPeriod: 0.3,
        seams: 0,
        bands: false,
        cacheKey: 'rocket-fin',
      }),
    [palette],
  );

  const bellMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.dark,
        metalness: 0.95,
        roughness: 0.42,
        side: THREE.DoubleSide, // the bell interiors are visible from below
        envMapIntensity: 0.9,
      }),
    [palette],
  );

  const nozzleGlowMaterial = React.useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: palette.hot,
        transparent: true,
        opacity: 0.8,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    [palette],
  );

  const plumeMaterial = React.useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: PLUME_VERTEX,
        fragmentShader: PLUME_FRAGMENT,
        uniforms: {
          uTime: { value: 0.8 },
          uThrust: { value: IDLE_THRUST },
          uCore: { value: palette.hot },
          uEdge: { value: palette.accent },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        toneMapped: false,
      }),
    [palette],
  );

  const sparkMaterial = React.useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: SPARK_VERTEX,
        fragmentShader: SPARK_FRAGMENT,
        uniforms: {
          uTime: { value: 0.8 },
          uThrust: { value: IDLE_THRUST },
          uLength: { value: budget.plume },
          uScale: { value: 600 },
          uCore: { value: palette.hot },
          uEdge: { value: palette.accent },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    [budget.plume, palette],
  );

  const haloMaterial = React.useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: HALO_VERTEX,
        fragmentShader: HALO_FRAGMENT,
        uniforms: { uColor: { value: palette.hot }, uThrust: { value: IDLE_THRUST } },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    [palette],
  );

  const groundMaterial = React.useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: GROUND_VERTEX,
        fragmentShader: GROUND_FRAGMENT,
        uniforms: {
          uGround: { value: palette.ground },
          uAccent: { value: palette.accent },
          uScorch: { value: 0.5 },
        },
        transparent: true,
        depthWrite: false,
      }),
    [palette],
  );

  const haloGeometry = React.useMemo(() => new THREE.PlaneGeometry(2.6, 2.6), []);
  const glowGeometry = React.useMemo(() => new THREE.SphereGeometry(0.12, 12, 8), []);
  const plumeOuter = React.useMemo(
    () => new THREE.CylinderGeometry(0.3, 0.62, 1, 28, 1, true),
    [],
  );
  const plumeInner = React.useMemo(
    () => new THREE.CylinderGeometry(0.16, 0.3, 1, 24, 1, true),
    [],
  );
  const groundGeometry = React.useMemo(() => new THREE.CircleGeometry(26, 96), []);

  React.useEffect(
    () => () => {
      bodyGeometry.dispose();
      bellGeometry.dispose();
      finGeometry.dispose();
      wingGeometry.dispose();
      capsuleGeometry.dispose();
      serviceModuleGeometry.dispose();
      sparkGeometry.dispose();
      boosterSparkGeometry.dispose();
      haloGeometry.dispose();
      glowGeometry.dispose();
      plumeOuter.dispose();
      plumeInner.dispose();
      groundGeometry.dispose();
      hullMaterial.dispose();
      finMaterial.dispose();
      bellMaterial.dispose();
      nozzleGlowMaterial.dispose();
      plumeMaterial.dispose();
      sparkMaterial.dispose();
      haloMaterial.dispose();
      groundMaterial.dispose();
    },
    [
      bodyGeometry,
      bellGeometry,
      finGeometry,
      wingGeometry,
      capsuleGeometry,
      serviceModuleGeometry,
      sparkGeometry,
      boosterSparkGeometry,
      haloGeometry,
      glowGeometry,
      plumeOuter,
      plumeInner,
      groundGeometry,
      hullMaterial,
      finMaterial,
      bellMaterial,
      nozzleGlowMaterial,
      plumeMaterial,
      sparkMaterial,
      haloMaterial,
      groundMaterial,
    ],
  );

  const readProgress = useProgressReader(progress);
  useInvalidateOnProgress(progress);
  useSelfInvalidate(!reduced);

  useFrame((state, delta) => {
    // `gl_PointSize` is in device pixels, so the world->pixel scale has to track canvas height,
    // DPR *and* the lens. `projectionMatrix.elements[5]` is 1/tan(fov/2) — without it the embers
    // come out several times too small.
    const focal =
      state.camera instanceof THREE.PerspectiveCamera
        ? state.camera.projectionMatrix.elements[5]
        : 2;
    sparkMaterial.uniforms.uScale.value =
      state.size.height * state.gl.getPixelRatio() * 0.5 * focal;

    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;
    const rise = eased * SCRUB_RISE;
    const thrust = reduced
      ? IDLE_THRUST + 0.2
      : IDLE_THRUST + (FULL_THRUST - IDLE_THRUST) * eased;

    if (!reduced) {
      const step = Math.min(delta, 0.05);
      clock.current += step;
      roll.current += step * budget.roll;
    }

    plumeMaterial.uniforms.uTime.value = clock.current;
    plumeMaterial.uniforms.uThrust.value = thrust;
    sparkMaterial.uniforms.uTime.value = clock.current;
    sparkMaterial.uniforms.uThrust.value = thrust;
    haloMaterial.uniforms.uThrust.value = thrust;
    nozzleGlowMaterial.opacity = 0.5 + 0.5 * thrust;
    // The scorch under the vehicle dies away as it climbs — the cheapest possible altitude cue.
    groundMaterial.uniforms.uScorch.value = (1 - eased) * (0.35 + thrust * 0.5);

    // Climb and lean on the outer group, roll on the inner one. Both on the same Euler would
    // apply the lean *inside* the spinning frame, and the vehicle would cone instead of roll.
    const vehicle = vehicleRef.current;
    if (vehicle) {
      vehicle.position.y = VEHICLE_OFFSET_Y + rise;
      // A touch of gravity-turn lean, so the ascent reads as flight rather than an elevator.
      vehicle.rotation.z = -0.05 * eased;
    }

    const airframe = rollRef.current;
    if (airframe) airframe.rotation.y = roll.current + eased * SCRUB_ROLL;

    const length = budget.plume * (0.3 + 0.7 * thrust);
    const plume = plumeRef.current;
    if (plume) {
      plume.scale.set(1, length, 1);
      plume.position.y = NOZZLE_Y - length * 0.5;
    }

    // The booster plumes share the core's thrust curve — same `length`, scaled down — so all
    // three throttle up and down in lockstep.
    if (variant === 'heavy') {
      const boosterLength = length * BOOSTER_SCALE;
      const left = boosterPlumeRefLeft.current;
      if (left) {
        left.scale.set(BOOSTER_SCALE, boosterLength, BOOSTER_SCALE);
        left.position.y = NOZZLE_Y - boosterLength * 0.5;
      }
      const right = boosterPlumeRefRight.current;
      if (right) {
        right.scale.set(BOOSTER_SCALE, boosterLength, BOOSTER_SCALE);
        right.position.y = NOZZLE_Y - boosterLength * 0.5;
      }
    }

    // Standalone hero: the roll above is the whole performance, camera untouched.
    if (!progress) return;

    const camera = state.camera;
    if (!baseCamera.current) {
      const { x, y, z } = camera.position;
      baseCamera.current = { radius: Math.hypot(x, z), angle: Math.atan2(x, z), y };
    }
    const base = baseCamera.current;
    const angle = base.angle + SCRUB_ORBIT * eased;
    const radius = base.radius + SCRUB_DOLLY * eased;
    camera.position.set(
      Math.sin(angle) * radius,
      base.y + rise * SCRUB_FOLLOW,
      Math.cos(angle) * radius,
    );
    // Aim slightly under the vehicle so the lengthening plume stays in shot. Kept small: the
    // start frame has ~0.25 units of headroom above the nose, and this eats into it.
    camera.lookAt(0, rise * SCRUB_FOLLOW - 0.25 * eased, 0);
  });

  return (
    <>
      <ambientLight intensity={0.34} />
      <directionalLight position={[6, 9, 6]} intensity={2.1} color="#ffffff" />
      <directionalLight position={[-7, 3, -5]} intensity={0.9} color={palette.accent} />

      <group ref={vehicleRef} position={[0, VEHICLE_OFFSET_Y, 0]}>
        <group ref={rollRef}>
          {variant === 'capsule' ? (
            <>
              <mesh geometry={serviceModuleGeometry} material={hullMaterial} />
              <mesh
                geometry={capsuleGeometry}
                material={hullMaterial}
                position={[0, SERVICE_MODULE_HEIGHT, 0]}
              />
            </>
          ) : (
            <mesh geometry={bodyGeometry} material={hullMaterial} />
          )}

          {variant === 'orbital' || variant === 'heavy'
            ? [0, 1, 2, 3].map((index) => (
                <group key={`fin-${index}`} rotation={[0, (index / 4) * Math.PI * 2 + Math.PI / 4, 0]}>
                  <mesh geometry={finGeometry} material={finMaterial} position={[0.42, 0.06, 0]} />
                </group>
              ))
            : null}

          {variant === 'shuttle'
            ? [0, 1].map((index) => (
                <group key={`wing-${index}`} rotation={[0, index === 0 ? Math.PI / 2 : -Math.PI / 2, 0]}>
                  <mesh
                    geometry={wingGeometry}
                    material={finMaterial}
                    position={[WING_MOUNT_RADIUS, WING_MOUNT_Y, 0]}
                  />
                </group>
              ))
            : null}

          <Instances
            geometry={bellGeometry}
            material={bellMaterial}
            limit={engines.length}
            range={engines.length}
            frustumCulled={false}
          >
            {engines.map(([x, z], index) => (
              <Instance key={`bell-${index}`} position={[x, -0.02, z]} />
            ))}
          </Instances>

          <Instances
            geometry={glowGeometry}
            material={nozzleGlowMaterial}
            limit={engines.length}
            range={engines.length}
            frustumCulled={false}
          >
            {engines.map(([x, z], index) => (
              <Instance key={`glow-${index}`} position={[x, -0.3, z]} scale={[1, 0.65, 1]} />
            ))}
          </Instances>

          {variant === 'heavy'
            ? [-1, 1].map((side) => (
                <group key={`booster-${side}`} position={[side * BOOSTER_OFFSET_X, 0, 0]}>
                  {/* Reuses the core's own hull geometry and material at a smaller scale rather
                      than building a second lathe — half the draw-call cost of a bespoke one. */}
                  <mesh geometry={bodyGeometry} material={hullMaterial} scale={BOOSTER_SCALE} />

                  <Instances
                    geometry={bellGeometry}
                    material={bellMaterial}
                    limit={boosterEngines.length}
                    range={boosterEngines.length}
                    frustumCulled={false}
                  >
                    {boosterEngines.map(([x, z], index) => (
                      <Instance
                        key={`bbell-${side}-${index}`}
                        position={[x * BOOSTER_SCALE, -0.02 * BOOSTER_SCALE, z * BOOSTER_SCALE]}
                        scale={BOOSTER_SCALE}
                      />
                    ))}
                  </Instances>

                  <Instances
                    geometry={glowGeometry}
                    material={nozzleGlowMaterial}
                    limit={boosterEngines.length}
                    range={boosterEngines.length}
                    frustumCulled={false}
                  >
                    {boosterEngines.map(([x, z], index) => (
                      <Instance
                        key={`bglow-${side}-${index}`}
                        position={[x * BOOSTER_SCALE, -0.3 * BOOSTER_SCALE, z * BOOSTER_SCALE]}
                        scale={[BOOSTER_SCALE, BOOSTER_SCALE * 0.65, BOOSTER_SCALE]}
                      />
                    ))}
                  </Instances>

                  {/* Same plume/spark/halo MATERIALS as the core (shared, never duplicated) —
                      just extra mesh instances at the booster's own nozzle. */}
                  <group ref={side === -1 ? boosterPlumeRefLeft : boosterPlumeRefRight}>
                    <mesh geometry={plumeOuter} material={plumeMaterial} />
                    <mesh geometry={plumeInner} material={plumeMaterial} scale={[1, 0.72, 1]} />
                  </group>

                  <points
                    geometry={boosterSparkGeometry}
                    material={sparkMaterial}
                    position={[0, NOZZLE_Y, 0]}
                    scale={BOOSTER_SCALE}
                    frustumCulled={false}
                  />

                  <Billboard position={[0, NOZZLE_Y - 0.15 * BOOSTER_SCALE, 0]}>
                    <mesh geometry={haloGeometry} material={haloMaterial} scale={BOOSTER_SCALE} />
                  </Billboard>
                </group>
              ))
            : null}
        </group>

        {/* Bounce from the flame itself — the only warm light on the underside of the vehicle. */}
        <pointLight position={[0, NOZZLE_Y - 0.2, 0]} intensity={9} distance={5} color={palette.hot} />

        {/* Radially symmetric, so the exhaust sits OUTSIDE the roll group and never spins. */}
        <group ref={plumeRef} position={[0, NOZZLE_Y - 0.5, 0]}>
          <mesh geometry={plumeOuter} material={plumeMaterial} />
          <mesh geometry={plumeInner} material={plumeMaterial} scale={[1, 0.72, 1]} />
        </group>

        <points
          geometry={sparkGeometry}
          material={sparkMaterial}
          position={[0, NOZZLE_Y, 0]}
          frustumCulled={false}
        />

        <Billboard position={[0, NOZZLE_Y - 0.15, 0]}>
          <mesh geometry={haloGeometry} material={haloMaterial} />
        </Billboard>
      </group>

      <mesh
        geometry={groundGeometry}
        material={groundMaterial}
        position={[0, GROUND_Y, 0]}
        rotation={[-Math.PI / 2, 0, 0]}
        renderOrder={-1}
      />

      {/* Studio softboxes built from emissive planes — no HDRI, no network. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={7} color="#ffffff" scale={[8, 14, 1]} position={[-6, 4, 6]} />
        <Lightformer form="rect" intensity={3} color={palette.accent} scale={[6, 12, 1]} position={[7, 2, -3]} />
        <Lightformer form="rect" intensity={2.2} color="#ffffff" scale={[14, 4, 1]} position={[0, 10, -6]} />
        <Lightformer form="rect" intensity={1.4} color={palette.hot} scale={[8, 3, 1]} position={[0, -6, 3]} />
      </Environment>
    </>
  );
}

export interface RocketVehicleProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Engine count, ember count and thrust. Defaults to `'medium'` (nine engines); `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the livery, the rim light, the flame and the ground. */
  color?: string;
  /** Force the frameloop. Defaults to `true` — the vehicle is always in motion. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without
   * it the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` becomes the livery, the flame tint and the ground glow,
   * `accent` re-hues the rim light and the plume edge, `density` moves the engine and ember
   * count, `speed` scales the ambient roll, `background` sets the canvas clear colour, and
   * `variant` picks the launch vehicle configuration: `'orbital'` (default, the tall two-stage
   * vehicle with four fins and a nine-engine cluster), `'shuttle'` (a pair of swept delta wings
   * and a stubbier nose, reading as a winged spaceplane), `'capsule'` (a short crew capsule and
   * service module in place of the airframe, no fins) or `'heavy'` (the default core vehicle
   * plus two smaller strapped-on boosters, each with its own engine cluster). All optional —
   * omit `params` and the scene renders exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * A launch vehicle under power: lathed airframe with an ogive nose, four swept fins, a cluster
 * of flared engine bells and a live exhaust — shock diamonds in the plume, embers streaming out
 * behind it, a scorch of light on the ground below. The hull's panel lines are injected into the
 * standard PBR shader, so the metal still reflects the softboxes while reading as built rather
 * than extruded. Everything is code: one lathe, one extrusion, two frustums and a point cloud —
 * no textures, no models, no network.
 *
 * Reduced motion holds it at a lit, full-thrust frame instead of hiding it.
 *
 * **Inside `<Scene3DStory>` the scroll launches it.** Progress lifts the vehicle nearly seven
 * units, throttles the engines from idle to full — plume lengthening, embers accelerating, the
 * ground scorch dying away beneath it — and swings the camera around and up to track the climb,
 * always aiming a little low so the flame stays in shot. Scroll back and it settles exactly
 * where it started. Standalone in a `<Hero3D>` there is no progress to read, and it holds a slow
 * roll on idle thrust.
 *
 * Use it for aerospace, launch, drone and defence products.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <RocketVehicle />
 * </section>
 *
 * @example
 * // Full thrust, announced to screen readers.
 * <RocketVehicle color="#ff8a3d" intensity="high" ariaLabel="Launch vehicle climbing under power" />
 *
 * @example
 * // A strapped-on heavy-lift configuration.
 * <RocketVehicle params={{ variant: 'heavy' }} />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="RocketVehicle" className="h-[70vh]" />
 */
export function RocketVehicle({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: RocketVehicleProps) {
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
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#7fb2ff' });
  // `scaleMotion` returns the ORIGINAL budget object when speed is 1, so the unparameterised
  // scene keeps the identity its contents used to receive and rebuilds nothing.
  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  const resolved = pickVariant(variant, VEHICLE_VARIANTS);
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
      camera={{ position: [2.6, 0.7, 11.6], fov: 34 }}
    >
      <SceneBackground color={background} />
      <RocketVehicleContents
        budget={budget}
        palette={palette}
        variant={resolved}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default RocketVehicle;
