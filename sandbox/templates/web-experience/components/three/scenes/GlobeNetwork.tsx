'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { Environment, Instance, Instances, Lightformer } from '@react-three/drei';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { clampProgress, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import { resolveSceneParams, scaleMotion, type SceneParams } from '../scene-params';
import { SceneBackground, createSwatchFactory } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

/** Motion + cost budget. `subtle` is a quiet globe, `high` is a busy network. */
type SceneIntensity = 'subtle' | 'medium' | 'high';

interface Budget {
  /** Candidate directions tested against the landmass threshold. */
  readonly samples: number;
  /** Route arcs drawn between land points. */
  readonly arcs: number;
  /** Degrees between grid parallels and meridians. */
  readonly gridStep: number;
  /** Radians per second of ambient spin. */
  readonly spin: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { samples: 5200, arcs: 6, gridStep: 20, spin: 0.045 },
  medium: { samples: 9000, arcs: 8, gridStep: 15, spin: 0.055 },
  high: { samples: 14000, arcs: 10, gridStep: 15, spin: 0.07 },
};

/** Rate-like budget fields `params.speed` scales. Never a COUNT — that is `density`'s job. */
const MOTION_KEYS = ['spin'] as const;

/** What the globe represents. `params.variant` selects it. */
type GlobeVariant = 'network' | 'grid' | 'constellation' | 'climate';

const GLOBE_VARIANTS: readonly GlobeVariant[] = ['network', 'grid', 'constellation', 'climate'];

/** What each variant shows, and how the land dots are tinted. All rendering stays procedural —
 *  this only toggles which of the existing meshes mount and nudges existing shader uniforms. */
interface GlobeVariantConfig {
  /** Render the solid globe body mesh. */
  readonly showGlobe: boolean;
  /** Render the land dots. */
  readonly showLand: boolean;
  /** Render the lat/long grid cage. */
  readonly showGrid: boolean;
  /** Multiplier on the grid material's base opacity when shown — `'grid'` brightens it into the
   *  dominant shape once the solid body and the dots are gone. */
  readonly gridBoost: number;
  /** Multiplier on the atmosphere shell's strength uniform. */
  readonly atmosphereScale: number;
  /** Multiplier on the route count — `'climate'` reduces route emphasis slightly so the land
   *  bands read as the subject. */
  readonly routeCountScale: number;
  /** Tint the land dots by latitude band instead of by coastal/inland distance. */
  readonly climateTint: boolean;
}

/** `'network'` is the historical read, reproduced exactly — every other variant re-stages it. */
const GLOBE_VARIANT_CONFIG: Record<GlobeVariant, GlobeVariantConfig> = {
  network: {
    showGlobe: true,
    showLand: true,
    showGrid: true,
    gridBoost: 1,
    atmosphereScale: 1,
    routeCountScale: 1,
    climateTint: false,
  },
  grid: {
    // A minimal wireframe globe: the landmass dots drop out entirely and the cage brightens into
    // the dominant shape — routes and nodes keep the network read abstract rather than physical.
    showGlobe: false,
    showLand: false,
    showGrid: true,
    gridBoost: 2.4,
    atmosphereScale: 1,
    routeCountScale: 1,
    climateTint: false,
  },
  constellation: {
    // Sparser still: the cage drops too (`LAND_THRESHOLD` stays put — the dots are just never
    // drawn — so `land.points` keeps generating real coastal points for the routes to run
    // between), leaving mostly the glowing arcs and nodes floating over a nearly bare sphere.
    showGlobe: false,
    showLand: false,
    showGrid: false,
    gridBoost: 1,
    atmosphereScale: 0.7,
    routeCountScale: 1,
    climateTint: false,
  },
  climate: {
    // The dots stay, recoloured into latitude bands instead of by coastal distance, so the
    // continents read as climate zones; the route count backs off slightly to keep them the
    // subject.
    showGlobe: true,
    showLand: true,
    showGrid: true,
    gridBoost: 1,
    atmosphereScale: 1,
    routeCountScale: 0.7,
    climateTint: true,
  },
};

/** Radius of the solid globe. Everything else is measured off it. */
const GLOBE_RADIUS = 1.9;
/** Land dots float a hair above the surface so they are never z-fought by it. */
const LAND_RADIUS = GLOBE_RADIUS * 1.004;
/** The lat/long cage, just above the dots. */
const GRID_RADIUS = GLOBE_RADIUS * 1.007;
/** Outer shell that carries the atmospheric rim glow. */
const ATMOSPHERE_RADIUS = GLOBE_RADIUS * 1.14;
/** Value of the landmass field above which a sample becomes land. */
const LAND_THRESHOLD = 0.52;

/** Radians the globe turns across a full scroll — far enough to swing new arcs into view. */
const SCRUB_SPIN = 2.6;
/** Extra tilt across the scroll, tipping the northern routes toward the lens. */
const SCRUB_TILT = 0.2;
/** World units the camera closes in by. */
const SCRUB_DOLLY = 1.1;
/** Network brightness at rest and at the end of the scroll. */
const IDLE_BRIGHTNESS = 0.5;
const FULL_BRIGHTNESS = 1;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep — eases both ends of the scrub so the rotation settles instead of snapping. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

/** Mulberry32. Deterministic: the same continents and the same routes on every machine. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------
// Landmasses. A seeded 3D value-noise field thresholded on the sphere — no map, no texture, and
// identical on every render, which is what lets the routes be pinned to actual coastlines.
// ---------------------------------------------------------------------------------------------

/** Hash a lattice corner to 0..1. Integer maths only, so it is exactly reproducible. */
function hashLattice(x: number, y: number, z: number, seed: number): number {
  let h = (seed + Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 1274126177)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Trilinear value noise with a smoothstep fade — cheap, and blobby in exactly the right way. */
function valueNoise(x: number, y: number, z: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const zi = Math.floor(z);
  const xf = x - xi;
  const yf = y - yi;
  const zf = z - zi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const w = zf * zf * (3 - 2 * zf);

  const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

  const c000 = hashLattice(xi, yi, zi, seed);
  const c100 = hashLattice(xi + 1, yi, zi, seed);
  const c010 = hashLattice(xi, yi + 1, zi, seed);
  const c110 = hashLattice(xi + 1, yi + 1, zi, seed);
  const c001 = hashLattice(xi, yi, zi + 1, seed);
  const c101 = hashLattice(xi + 1, yi, zi + 1, seed);
  const c011 = hashLattice(xi, yi + 1, zi + 1, seed);
  const c111 = hashLattice(xi + 1, yi + 1, zi + 1, seed);

  return lerp(
    lerp(lerp(c000, c100, u), lerp(c010, c110, u), v),
    lerp(lerp(c001, c101, u), lerp(c011, c111, u), v),
    w,
  );
}

/** Three octaves: continents, then peninsulas, then a ragged coast. */
function landField(x: number, y: number, z: number): number {
  const seed = 0x2f9a1c3b;
  return (
    valueNoise(x * 1.7, y * 1.7, z * 1.7, seed) * 0.56 +
    valueNoise(x * 3.9, y * 3.9, z * 3.9, seed ^ 0x51) * 0.28 +
    valueNoise(x * 8.3, y * 8.3, z * 8.3, seed ^ 0x9e) * 0.16
  );
}

interface LandField {
  readonly geometry: THREE.BufferGeometry;
  /** Every land direction, unit length. Routes are drawn between these. */
  readonly points: readonly THREE.Vector3[];
}

/**
 * Fibonacci-sphere sampling, kept where the landmass field crosses its threshold.
 *
 * The even spiral means dot density is uniform everywhere — a lat/long sample would bunch at the
 * poles and give the globe two bald spots. Coastal dots are brighter than inland ones, which is
 * what makes the continents read as shapes rather than as a rash.
 */
function createLandField(samples: number): LandField {
  const golden = Math.PI * (3 - Math.sqrt(5));
  const positions: number[] = [];
  const sizes: number[] = [];
  const brights: number[] = [];
  // Absolute latitude, 0 at the equator to 1 at the poles — `'climate'` tints by this instead of
  // by coastal distance. Built for every variant (cheap, one float per point) so switching
  // `variant` at runtime never needs the field rebuilt.
  const lats: number[] = [];
  const points: THREE.Vector3[] = [];

  for (let i = 0; i < samples; i += 1) {
    const y = 1 - (i / Math.max(samples - 1, 1)) * 2;
    const ring = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = golden * i;
    const x = Math.cos(theta) * ring;
    const z = Math.sin(theta) * ring;

    const field = landField(x, y, z);
    if (field <= LAND_THRESHOLD) continue;

    // 1 right on the coast, easing down to 0.42 deep inland.
    const inland = clamp01((field - LAND_THRESHOLD) / 0.14);
    const bright = 1 - inland * 0.58;

    positions.push(x * LAND_RADIUS, y * LAND_RADIUS, z * LAND_RADIUS);
    sizes.push(0.016 + bright * 0.011);
    brights.push(bright);
    lats.push(Math.abs(y));
    points.push(new THREE.Vector3(x, y, z));
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('aSize', new THREE.Float32BufferAttribute(sizes, 1));
  geometry.setAttribute('aBright', new THREE.Float32BufferAttribute(brights, 1));
  geometry.setAttribute('aLat', new THREE.Float32BufferAttribute(lats, 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), LAND_RADIUS);

  return { geometry, points };
}

/** The lat/long cage as one `LineSegments` — parallels and meridians in a single draw call. */
function createGridGeometry(stepDegrees: number): THREE.BufferGeometry {
  const vertices: number[] = [];
  const segments = 96;
  const step = (stepDegrees * Math.PI) / 180;

  const push = (a: THREE.Vector3, b: THREE.Vector3): void => {
    vertices.push(a.x, a.y, a.z, b.x, b.y, b.z);
  };
  const at = (lat: number, lon: number): THREE.Vector3 =>
    new THREE.Vector3(
      Math.cos(lat) * Math.cos(lon) * GRID_RADIUS,
      Math.sin(lat) * GRID_RADIUS,
      Math.cos(lat) * Math.sin(lon) * GRID_RADIUS,
    );

  // Parallels — skipped at the poles, where a ring collapses to a dot.
  for (let lat = -Math.PI / 2 + step; lat < Math.PI / 2 - 1e-6; lat += step) {
    for (let i = 0; i < segments; i += 1) {
      push(at(lat, (i / segments) * Math.PI * 2), at(lat, ((i + 1) / segments) * Math.PI * 2));
    }
  }

  // Meridians — full great circles, so each one is drawn once from pole to pole.
  for (let lon = 0; lon < Math.PI - 1e-6; lon += step) {
    for (let i = 0; i < segments; i += 1) {
      const a = -Math.PI / 2 + (i / segments) * Math.PI;
      const b = -Math.PI / 2 + ((i + 1) / segments) * Math.PI;
      push(at(a, lon), at(b, lon));
      push(at(a, lon + Math.PI), at(b, lon + Math.PI));
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  return geometry;
}

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

/**
 * A route between two land points, lifted clear of the surface.
 *
 * A quadratic Bézier sags to roughly half its control point, so the control radius is solved
 * backwards from the apex we actually want — `peak = (R·cos(θ/2) + M) / 2`. Placing the control
 * point naively at `1.2 R` would sink long routes straight through the planet.
 */
function createRouteCurve(a: THREE.Vector3, b: THREE.Vector3): THREE.QuadraticBezierCurve3 {
  const theta = a.angleTo(b);
  const apex = 0.09 + 0.12 * (theta / Math.PI);
  const control = GLOBE_RADIUS * (2 + 2 * apex - Math.cos(theta / 2));
  const mid = new THREE.Vector3().addVectors(a, b).normalize().multiplyScalar(control);
  return new THREE.QuadraticBezierCurve3(
    a.clone().multiplyScalar(GLOBE_RADIUS * 1.002),
    mid,
    b.clone().multiplyScalar(GLOBE_RADIUS * 1.002),
  );
}

interface Route {
  readonly id: string;
  readonly geometry: THREE.BufferGeometry;
  readonly from: THREE.Vector3;
  readonly to: THREE.Vector3;
}

/**
 * Pick well-separated pairs of land points and tube a route between each.
 *
 * The separation window matters: near-neighbours produce stubs that read as noise, and antipodal
 * pairs produce arcs so tall they leave the frame.
 */
function createRoutes(points: readonly THREE.Vector3[], count: number): readonly Route[] {
  if (points.length < 2) return [];

  const random = createRandom(0x6b43a917);
  const routes: Route[] = [];
  let attempts = 0;

  while (routes.length < count && attempts < count * 60) {
    attempts += 1;
    const a = points[Math.floor(random() * points.length)];
    const b = points[Math.floor(random() * points.length)];
    if (!a || !b) continue;

    const theta = a.angleTo(b);
    if (theta < 0.75 || theta > 2.5) continue;
    // Keep routes from stacking on top of one another.
    if (routes.some((route) => route.from.angleTo(a) < 0.35 && route.to.angleTo(b) < 0.35)) continue;

    const geometry = new THREE.TubeGeometry(createRouteCurve(a, b), 76, 0.012, 6, false);
    // Constant per route: staggers each pulse so the network never blinks in unison.
    const phase = new Float32Array(geometry.attributes.position.count).fill(random());
    geometry.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));

    routes.push({ id: `route-${routes.length}`, geometry, from: a.clone(), to: b.clone() });
  }

  return routes;
}

// ---------------------------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------------------------

const LAND_VERTEX = /* glsl */ `
  attribute float aSize;
  attribute float aBright;
  attribute float aLat;
  uniform float uScale;
  uniform vec3 uLightDir;
  varying float vLandBright;
  varying float vLandLat;

  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = clamp(aSize * uScale / max(-mv.z, 0.1), 1.0, 24.0);
    // Cheap terminator: dots facing the key light are brighter than those on the night side.
    // Measured in WORLD space, so the lit hemisphere stays put while the planet turns under it —
    // an object-space dot would drag the daylight around with the spin.
    vec3 worldNormal = normalize((modelMatrix * vec4(normalize(position), 0.0)).xyz);
    float lit = 0.42 + 0.58 * clamp(dot(worldNormal, normalize(uLightDir)) * 0.5 + 0.5, 0.0, 1.0);
    vLandBright = aBright * lit;
    vLandLat = aLat;
  }
`;

const LAND_FRAGMENT = /* glsl */ `
  uniform vec3 uLand;
  uniform vec3 uCoast;
  uniform float uOpacity;
  uniform float uClimateMix;
  varying float vLandBright;
  varying float vLandLat;

  void main() {
    // Round dots without an alpha map — the sandbox has no textures to load.
    float d = length(gl_PointCoord - vec2(0.5));
    if (d > 0.5) discard;
    float mask = 1.0 - smoothstep(0.28, 0.5, d);
    // \`'climate'\` recolours the dots into latitude bands — warm/bright toward the equator,
    // cool/dark toward the poles — instead of by coastal distance. Quantised into five steps so
    // it reads as zones rather than a smooth gradient.
    float bands = 5.0;
    float bandIndex = min(floor(clamp(vLandLat, 0.0, 1.0) * bands), bands - 1.0);
    float latMix = 1.0 - bandIndex / (bands - 1.0);
    float mixFactor = mix(vLandBright, latMix, uClimateMix);
    vec3 color = mix(uLand, uCoast, clamp(mixFactor * 1.25, 0.0, 1.0));
    gl_FragColor = vec4(color, mask * vLandBright * uOpacity);

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const ROUTE_VERTEX = /* glsl */ `
  attribute float aPhase;
  uniform float uTime;
  uniform float uSpeed;
  uniform float uPulseWidth;
  uniform float uSwell;
  varying float vRoutePulse;
  varying float vRouteAlong;

  void main() {
    vRouteAlong = uv.x;
    float head = fract(uTime * uSpeed + aPhase);
    float d = uv.x - head;
    d -= floor(d + 0.5);                     // wrap into -0.5..0.5 so the pulse loops seamlessly
    float pulse = exp(-(d * d) / (uPulseWidth * uPulseWidth));
    vRoutePulse = pulse;
    // The tube swells where the packet is, so the pulse reads as a travelling body of light.
    vec3 displaced = position + normal * pulse * uSwell;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(displaced, 1.0);
  }
`;

const ROUTE_FRAGMENT = /* glsl */ `
  uniform vec3 uRoute;
  uniform vec3 uPulse;
  uniform float uBrightness;
  varying float vRoutePulse;
  varying float vRouteAlong;

  void main() {
    // Fade both ends so a route grows out of the surface instead of being stamped onto it.
    // \`max\` guards the pow: sin(PI) lands a hair below zero in float, and pow(negative, 0.65)
    // is NaN — which paints the tube ends as garbage.
    float ends = pow(max(sin(3.14159265 * clamp(vRouteAlong, 0.0, 1.0)), 0.0), 0.65);
    float alpha = ends * (0.22 + 0.78 * uBrightness) * (0.5 + vRoutePulse * 2.4);
    vec3 color = mix(uRoute, uPulse, clamp(vRoutePulse * 1.5, 0.0, 1.0));
    gl_FragColor = vec4(color * (1.0 + vRoutePulse * 2.0), clamp(alpha, 0.0, 1.0));

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const ATMOSPHERE_VERTEX = /* glsl */ `
  varying vec3 vAtmNormal;
  varying vec3 vAtmView;

  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    // \`mat3(mat4)\` is illegal in GLSL ES 1.00, and this material compiles as ES 1.00 — rotate
    // the normal with a w=0 vector instead. Correct here because the shell is uniformly scaled.
    vAtmNormal = normalize((modelMatrix * vec4(normal, 0.0)).xyz);
    vAtmView = normalize(cameraPosition - world.xyz);
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const ATMOSPHERE_FRAGMENT = /* glsl */ `
  uniform vec3 uGlow;
  uniform float uStrength;
  varying vec3 vAtmNormal;
  varying vec3 vAtmView;

  void main() {
    // Rendered back-side, so the shell is hidden by the planet except for the ring of sky
    // around its silhouette. \`abs\` keeps the fresnel correct without a flipped normal.
    float facing = clamp(abs(dot(normalize(vAtmNormal), normalize(vAtmView))), 0.0, 1.0);
    float fresnel = pow(1.0 - facing, 3.2);
    gl_FragColor = vec4(uGlow * uStrength, clamp(fresnel * uStrength, 0.0, 1.0));

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

interface Palette {
  /** The ocean/planet body. Almost black, so the network is the only bright thing. */
  readonly ocean: THREE.Color;
  /** Inland dots. */
  readonly land: THREE.Color;
  /** Coastal dots — brighter, so the continents keep an edge. */
  readonly coast: THREE.Color;
  /** The lat/long cage. */
  readonly grid: THREE.Color;
  /** Route bodies. */
  readonly route: THREE.Color;
  /** Travelling pulses and the endpoint nodes. */
  readonly pulse: THREE.Color;
  /** Atmospheric rim. */
  readonly glow: THREE.Color;
}

/**
 * Derive the whole planet from one brand colour.
 *
 * `accent` and `variant` come from `SceneParams`: `createSwatchFactory` pulls the hue-SHIFTED
 * swatches toward the accent hue and leaves the on-brand ones alone, and applies the reserved
 * tone variants. With neither supplied it reproduces the hand-rolled `at()` this palette used
 * to declare, bit for bit.
 */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    ocean: at(0, hsl.s * 0.55, 0.045),
    land: at(-0.02, hsl.s * 0.75, 0.34),
    coast: at(0.02, Math.min(hsl.s + 0.15, 1), 0.66),
    grid: at(0, hsl.s * 0.6, 0.42),
    route: at(0.01, Math.min(hsl.s + 0.2, 1), 0.58),
    pulse: at(0.03, hsl.s * 0.4, 0.9),
    glow: at(0, Math.min(hsl.s + 0.1, 1), 0.5),
  };
}

/**
 * Keep an on-demand canvas painting while the globe is turning.
 *
 * The scene defaults to `ambient`, so this is normally a no-op — but a caller may force
 * `ambient={false}`, and without it the globe would freeze on its first frame.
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
  variant: GlobeVariant;
  reduced: boolean;
  /** Scroll progress from a surrounding `<Scene3DStory>`, or `null` standalone. */
  progress: MotionValue<number> | null;
}

function GlobeNetworkContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const worldRef = React.useRef<THREE.Group>(null);
  const tiltRef = React.useRef<THREE.Group>(null);
  const clock = React.useRef(0);
  const spin = React.useRef(0);
  /** Captured on the first scrubbed frame so the dolly is measured from the preset. */
  const baseCamera = React.useRef<{ y: number; z: number } | null>(null);

  const config = GLOBE_VARIANT_CONFIG[variant];
  /** `'climate'` backs the route count off slightly so the recoloured land bands stay the subject. */
  const arcCount = Math.max(1, Math.round(budget.arcs * config.routeCountScale));

  // `land.points` is still built for every variant — `'constellation'` needs real coastal-like
  // points to route between even though it never renders the dots or the solid body.
  const land = React.useMemo(() => createLandField(budget.samples), [budget.samples]);
  const routes = React.useMemo(() => createRoutes(land.points, arcCount), [land, arcCount]);
  const gridGeometry = React.useMemo(() => createGridGeometry(budget.gridStep), [budget.gridStep]);
  const globeGeometry = React.useMemo(() => new THREE.SphereGeometry(GLOBE_RADIUS, 96, 64), []);
  const atmosphereGeometry = React.useMemo(
    () => new THREE.SphereGeometry(ATMOSPHERE_RADIUS, 64, 48),
    [],
  );
  const nodeGeometry = React.useMemo(() => new THREE.SphereGeometry(0.028, 12, 8), []);

  /** Every route endpoint, as a glowing node on the surface. */
  const nodes = React.useMemo(() => {
    const list: { id: string; position: [number, number, number] }[] = [];
    routes.forEach((route, index) => {
      const from = route.from.clone().multiplyScalar(GLOBE_RADIUS * 1.006);
      const to = route.to.clone().multiplyScalar(GLOBE_RADIUS * 1.006);
      list.push({ id: `node-${index}-a`, position: [from.x, from.y, from.z] });
      list.push({ id: `node-${index}-b`, position: [to.x, to.y, to.z] });
    });
    return list;
  }, [routes]);

  const globeMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.ocean,
        roughness: 0.62,
        metalness: 0.32,
        envMapIntensity: 0.85,
      }),
    [palette],
  );

  const gridMaterial = React.useMemo(
    () =>
      new THREE.LineBasicMaterial({
        color: palette.grid,
        transparent: true,
        opacity: 0.16,
        depthWrite: false,
      }),
    [palette],
  );

  const landMaterial = React.useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: LAND_VERTEX,
        fragmentShader: LAND_FRAGMENT,
        uniforms: {
          uScale: { value: 600 },
          uLightDir: { value: new THREE.Vector3(0.6, 0.45, 1).normalize() },
          uLand: { value: palette.land },
          uCoast: { value: palette.coast },
          uOpacity: { value: 0.9 },
          uClimateMix: { value: config.climateTint ? 1 : 0 },
        },
        transparent: true,
        depthWrite: false, // depth TEST stays on, so the planet still hides its far side
        toneMapped: false,
      }),
    [palette, config.climateTint],
  );

  const routeMaterial = React.useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: ROUTE_VERTEX,
        fragmentShader: ROUTE_FRAGMENT,
        uniforms: {
          uTime: { value: 2 },
          uSpeed: { value: 0.14 },
          uPulseWidth: { value: 0.05 },
          uSwell: { value: 0.02 },
          uRoute: { value: palette.route },
          uPulse: { value: palette.pulse },
          uBrightness: { value: IDLE_BRIGHTNESS },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    [palette],
  );

  const nodeMaterial = React.useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: palette.pulse,
        transparent: true,
        opacity: 0.85,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    [palette],
  );

  const atmosphereMaterial = React.useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: ATMOSPHERE_VERTEX,
        fragmentShader: ATMOSPHERE_FRAGMENT,
        uniforms: { uGlow: { value: palette.glow }, uStrength: { value: 0.75 } },
        transparent: true,
        depthWrite: false,
        side: THREE.BackSide,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    [palette],
  );

  React.useEffect(
    () => () => {
      land.geometry.dispose();
      routes.forEach((route) => route.geometry.dispose());
      gridGeometry.dispose();
      globeGeometry.dispose();
      atmosphereGeometry.dispose();
      nodeGeometry.dispose();
      globeMaterial.dispose();
      gridMaterial.dispose();
      landMaterial.dispose();
      routeMaterial.dispose();
      nodeMaterial.dispose();
      atmosphereMaterial.dispose();
    },
    [
      land,
      routes,
      gridGeometry,
      globeGeometry,
      atmosphereGeometry,
      nodeGeometry,
      globeMaterial,
      gridMaterial,
      landMaterial,
      routeMaterial,
      nodeMaterial,
      atmosphereMaterial,
    ],
  );

  const readProgress = useProgressReader(progress);
  useInvalidateOnProgress(progress);
  useSelfInvalidate(!reduced);

  useFrame((state, delta) => {
    // `gl_PointSize` is in device pixels, so the world->pixel scale has to track canvas height,
    // DPR *and* the lens. `projectionMatrix.elements[5]` is 1/tan(fov/2) — without it the dots
    // come out several times too small and the continents vanish.
    const focal =
      state.camera instanceof THREE.PerspectiveCamera
        ? state.camera.projectionMatrix.elements[5]
        : 2;
    landMaterial.uniforms.uScale.value =
      state.size.height * state.gl.getPixelRatio() * 0.5 * focal;

    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    if (!reduced) {
      const step = Math.min(delta, 0.05);
      clock.current += step;
      spin.current += step * budget.spin;
    }

    const brightness = reduced
      ? 0.75
      : IDLE_BRIGHTNESS + (FULL_BRIGHTNESS - IDLE_BRIGHTNESS) * eased;

    routeMaterial.uniforms.uTime.value = clock.current;
    routeMaterial.uniforms.uBrightness.value = brightness;
    // Traffic picks up as the story advances.
    routeMaterial.uniforms.uSpeed.value = 0.12 + 0.22 * eased;
    routeMaterial.uniforms.uSwell.value = 0.018 + 0.016 * eased;
    nodeMaterial.opacity = 0.55 + 0.45 * brightness;
    gridMaterial.opacity = (0.13 + 0.09 * eased) * config.gridBoost;
    landMaterial.uniforms.uOpacity.value = 0.82 + 0.18 * brightness;
    atmosphereMaterial.uniforms.uStrength.value = (0.62 + 0.38 * brightness) * config.atmosphereScale;

    // Spin and tilt live on DIFFERENT groups on purpose: a tilt written onto the same Euler as
    // the spin would be re-applied in the spun frame every frame and make the globe wobble.
    const world = worldRef.current;
    if (world) world.rotation.y = spin.current + eased * SCRUB_SPIN;

    const tilt = tiltRef.current;
    if (tilt) tilt.rotation.x = -0.05 + eased * SCRUB_TILT;

    // Standalone hero: the spin above is the whole performance, camera untouched.
    if (!progress) return;

    const camera = state.camera;
    if (!baseCamera.current) {
      baseCamera.current = { y: camera.position.y, z: camera.position.z };
    }
    const base = baseCamera.current;
    camera.position.y = base.y + 0.35 * eased;
    camera.position.z = base.z - SCRUB_DOLLY * eased;
    camera.lookAt(0, 0, 0);
  });

  return (
    <>
      <ambientLight intensity={0.28} />
      <directionalLight position={[5, 4, 7]} intensity={1.5} color="#ffffff" />
      <pointLight position={[-6, 2, -5]} intensity={26} distance={22} color={palette.glow} />

      {/* Axial tilt, then the spin — so the globe turns about its own axis, not the world's. */}
      <group ref={tiltRef} rotation={[-0.05, 0, 0.41]}>
        <group ref={worldRef}>
          {config.showGlobe ? <mesh geometry={globeGeometry} material={globeMaterial} /> : null}
          {config.showLand ? <points geometry={land.geometry} material={landMaterial} /> : null}
          {config.showGrid ? <lineSegments geometry={gridGeometry} material={gridMaterial} /> : null}

          {routes.map((route) => (
            <mesh key={route.id} geometry={route.geometry} material={routeMaterial} />
          ))}

          <Instances
            geometry={nodeGeometry}
            material={nodeMaterial}
            limit={Math.max(nodes.length, 1)}
            range={nodes.length}
            frustumCulled={false}
          >
            {nodes.map((node) => (
              <Instance key={node.id} position={node.position} />
            ))}
          </Instances>
        </group>

        <mesh geometry={atmosphereGeometry} material={atmosphereMaterial} />
      </group>

      {/* Studio softboxes built from emissive planes — no HDRI, no network. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={4} color="#ffffff" scale={[10, 10, 1]} position={[-8, 4, 8]} />
        <Lightformer form="rect" intensity={2.2} color={palette.glow} scale={[8, 8, 1]} position={[8, -2, -4]} />
        <Lightformer form="rect" intensity={1.4} color="#ffffff" scale={[14, 3, 1]} position={[0, 9, -6]} />
      </Environment>
    </>
  );
}

export interface GlobeNetworkProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Dot density, route count and spin rate. Defaults to `'medium'` (eight routes); `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the continents, the routes, the pulses and the atmosphere. */
  color?: string;
  /** Force the frameloop. Defaults to `true` — the globe is always turning. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without
   * it the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` becomes the continents, the routes and the atmosphere,
   * `accent` re-hues the pulses and the coastal dots, `density` moves the sample count and route
   * count, `speed` scales the ambient spin, and `background` sets the canvas clear colour.
   * `variant` picks what the globe represents: `'network'` (default, the solid globe with land
   * dots, grid, routes and atmosphere), `'grid'` (a minimal wireframe globe — the solid body and
   * land dots dropped, the grid brightened into the dominant shape), `'constellation'` (globe and
   * land dropped entirely — just routes and glowing nodes tracing a sphere in space, over a
   * fainter atmosphere) or `'climate'` (the land dots stay, recoloured into latitude bands
   * instead of by coastal distance, with the route count backed off slightly). All optional —
   * omit `params` and the scene renders exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * A dark planet wrapped in a live network. The continents are a seeded 3D noise field
 * thresholded over an evenly spaced point sphere — coastal dots brighter than inland ones — under
 * a lat/long cage drawn as a single `LineSegments`. Routes are quadratic Béziers tubed between
 * real land points, each carrying a packet of light that travels its length and swells the tube
 * as it passes, with glowing nodes at both ends and an atmospheric rim around the silhouette.
 * The far side is correctly hidden by the planet, which is what makes it read as a globe and not
 * a ball of wire. Entirely procedural: no map, no texture, no network.
 *
 * Reduced motion holds a lit frame with the network at rest.
 *
 * **`params.variant` re-stages what the globe represents, not just its colour.** `'network'` is
 * this globe exactly as described above. `'grid'` drops the solid body and the land dots and
 * brightens the cage into the dominant shape — a cage-dominant, more abstract data-network read.
 * `'constellation'` drops the globe and the dots entirely, leaving only the route tubes and
 * glowing nodes — still generated from real land points internally, just never drawn — floating
 * in space over a fainter atmosphere, so the sphere is implied by the routes alone. `'climate'`
 * keeps the land dots but recolours them into latitude bands instead of by coastal distance —
 * bright near the equator, dark toward the poles — suggesting climate zones, with the route count
 * backed off slightly so the bands stay the subject.
 *
 * **Inside `<Scene3DStory>` the scroll turns the world.** Progress spins the globe most of a
 * half-turn and tips it toward the lens, bringing new routes over the horizon, while traffic
 * accelerates, routes and nodes brighten and the camera closes in. Scroll back and it settles
 * exactly where it started. Standalone in a `<Hero3D>` there is no progress to read, and it
 * holds a slow rotation.
 *
 * Use it for logistics, SaaS, fintech, telecom, travel — anything with a global network.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <GlobeNetwork />
 * </section>
 *
 * @example
 * // Busier network, announced to screen readers.
 * <GlobeNetwork color="#34d399" intensity="high" ariaLabel="Globe with glowing network routes" />
 *
 * @example
 * // A latitude-banded climate read for a platform brand.
 * <GlobeNetwork params={{ variant: 'climate', primary: '#6d5efc' }} />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="GlobeNetwork" className="h-[70vh]" />
 */
export function GlobeNetwork({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: GlobeNetworkProps) {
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
  const globe = pickVariant(variant, GLOBE_VARIANTS);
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
      camera={{ position: [0, 1, 9.4], fov: 30 }}
    >
      <SceneBackground color={background} />
      <GlobeNetworkContents
        budget={budget}
        palette={palette}
        variant={globe}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default GlobeNetwork;
