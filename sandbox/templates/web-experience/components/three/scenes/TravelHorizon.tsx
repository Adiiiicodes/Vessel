'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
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

/** Motion + cost budget. `subtle` is a hazy two-ridge sketch, `high` is a full five-ridge range. */
interface Budget {
  /** Ridge lines between the camera and the sun. */
  readonly ridges: number;
  /** Horizontal segments per ridge — the silhouette's jaggedness. */
  readonly segments: number;
  /** How fast the haze breathes, cycles per second. */
  readonly hazeDrift: number;
  /** How fast the sun's halo breathes, cycles per second. */
  readonly haloBreath: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { ridges: 3, segments: 18, hazeDrift: 0.05, haloBreath: 0.35, bloom: 0.5 },
  medium: { ridges: 4, segments: 26, hazeDrift: 0.08, haloBreath: 0.5, bloom: 0.7 },
  high: { ridges: 5, segments: 36, hazeDrift: 0.12, haloBreath: 0.65, bloom: 0.95 },
};

/** Rate-like budget fields `speed` scales. Never `ridges`/`segments` — that is `density`'s job. */
const MOTION_KEYS = ['hazeDrift', 'haloBreath'] as const;

/** Which moment this is. `params.variant` selects it. */
type HorizonVariant = 'dawn' | 'dusk' | 'alpine';

const HORIZON_VARIANTS: readonly HorizonVariant[] = ['dawn', 'dusk', 'alpine'];

interface VariantConfig {
  /** Sun's horizontal position at progress 0 / 1, as a fraction of `ARC_X`. */
  readonly sunStartX: number;
  readonly sunEndX: number;
  /** Sun's height at progress 0 / 1, as a fraction of `ARC_Y`. */
  readonly sunStartY: number;
  readonly sunEndY: number;
  /** How strongly the ridges lean toward the haze colour at rest / at the far end of the scrub. */
  readonly hazeStart: number;
  readonly hazeEnd: number;
  /** How far the whole palette leans toward the sun's colour as the scrub plays out. */
  readonly warmBias: number;
  /** Ridge peak sharpness — the `pow()` exponent applied to the noise field. */
  readonly sharpness: number;
}

/** Three moments: a rising warm sun, a sinking one thickening the haze, and a high crisp one. */
const VARIANTS: Record<HorizonVariant, VariantConfig> = {
  dawn: { sunStartX: -0.4, sunEndX: 0.6, sunStartY: -0.1, sunEndY: 0.6, hazeStart: 0.55, hazeEnd: 0.25, warmBias: 0.6, sharpness: 1.4 },
  dusk: { sunStartX: 0.5, sunEndX: -0.5, sunStartY: 0.4, sunEndY: -0.1, hazeStart: 0.35, hazeEnd: 0.62, warmBias: 0.85, sharpness: 1.2 },
  alpine: { sunStartX: 0.1, sunEndX: -0.3, sunStartY: 0.7, sunEndY: 0.95, hazeStart: 0.2, hazeEnd: 0.1, warmBias: 0.2, sharpness: 2 },
};

/** Where the ridges' flat base and the ground plane sit. */
const HORIZON_Y = -1.1;
/** Where the sun sits when its arc fraction is 0. */
const SUN_HORIZON_Y = -0.1;
const ARC_X = 5.5;
const ARC_Y = 3.6;
/** Fixed depth, well behind the farthest possible ridge (5 ridges reach roughly z = -18). */
const SUN_Z = -30;

const RIDGE_WIDTH = 34;
const RIDGE_BASE_HEIGHT = 3.0;
const RIDGE_Z_START = -1.5;
const RIDGE_Z_STEP = 4.2;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases the flight path so neither end of the section snaps. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** The camera's flight path, as absolute endpoints — progress 0 must reproduce the standalone
 *  framing exactly. Not a literal orbit: this scene is a flight, so position and target both
 *  travel forward and down rather than swinging around a fixed pivot. */
const ORBIT = {
  x: [0, 0.6] as const,
  y: [2.6, 0.68] as const,
  z: [9.5, 3.2] as const,
  targetY: [1.05, 0.35] as const,
  targetZ: [0, -7] as const,
};

/** Writes the flight pose for `value` into the two scratch vectors. Allocates nothing. */
function sampleOrbit(value: number, position: THREE.Vector3, target: THREE.Vector3): void {
  const t = smoothstep01(clamp01(value));
  position.set(lerp(ORBIT.x[0], ORBIT.x[1], t), lerp(ORBIT.y[0], ORBIT.y[1], t), lerp(ORBIT.z[0], ORBIT.z[1], t));
  target.set(0, lerp(ORBIT.targetY[0], ORBIT.targetY[1], t), lerp(ORBIT.targetZ[0], ORBIT.targetZ[1], t));
}

/** Resolved once at module scope so the canvas preset and progress 0 are the same shot. */
const START_POSITION = new THREE.Vector3();
const START_TARGET = new THREE.Vector3();
sampleOrbit(0, START_POSITION, START_TARGET);

interface Palette {
  /** Nearest ridge — the most saturated, least hazy tone. */
  readonly ridgeNear: THREE.Color;
  /** The tone every ridge recedes toward — the haze itself. */
  readonly ridgeFar: THREE.Color;
  /** Sky colour near the horizon band. */
  readonly sky: THREE.Color;
  /** Sky colour at the top of the frame. */
  readonly zenith: THREE.Color;
  readonly sun: THREE.Color;
  readonly halo: THREE.Color;
  readonly haze: THREE.Color;
  readonly rim: THREE.Color;
}

/** Derive the whole vista — ridges, sky, sun, haze — from one brand colour. */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    ridgeNear: at(-0.04, Math.min(1, hsl.s + 0.1), 0.22),
    ridgeFar: at(0.08, hsl.s * 0.5 + 0.15, 0.5),
    sky: at(0.05, Math.min(1, hsl.s * 0.7 + 0.2), 0.62),
    zenith: at(-0.14, Math.min(1, hsl.s * 0.6 + 0.15), 0.28),
    sun: at(0.02, Math.min(1, hsl.s + 0.3), 0.72),
    halo: at(0.06, Math.min(1, hsl.s + 0.25), 0.6),
    haze: at(0.1, hsl.s * 0.4 + 0.1, 0.58),
    rim: at(-0.08, hsl.s * 0.4, 0.4),
  };
}

// ── Ridges: solid, flat-shaded, CPU-displaced ───────────────────────────────────────────────

/** A single deterministic hash — the seed for the value noise below. No `Math.random()`. */
function hash1(n: number): number {
  const s = Math.sin(n) * 43758.5453123;
  return s - Math.floor(s);
}

/** 1D value noise: hashed lattice values, smoothstep-interpolated between them. */
function valueNoise1D(x: number, seed: number): number {
  const xi = Math.floor(x);
  const xf = x - xi;
  const a = hash1(xi * 12.9898 + seed);
  const b = hash1((xi + 1) * 12.9898 + seed);
  const t = xf * xf * (3 - 2 * xf);
  return a + (b - a) * t;
}

/**
 * Fold value noise into ridges — `1 - abs(n * 2 - 1)` turns smooth bumps into pointed peaks — and
 * sum a few octaves so the skyline has both a broad shape and small secondary teeth.
 */
function ridgeNoise(x: number, seed: number, octaves: number): number {
  let amplitude = 0.5;
  let frequency = 1;
  let sum = 0;
  let norm = 0;
  for (let o = 0; o < octaves; o += 1) {
    const n = valueNoise1D(x * frequency, seed + o * 17.13);
    const ridged = 1 - Math.abs(n * 2 - 1);
    sum += ridged * amplitude;
    norm += amplitude;
    amplitude *= 0.5;
    frequency *= 2.15;
  }
  return sum / Math.max(norm, 1e-6);
}

/**
 * One ridge line: a `PlaneGeometry` whose TOP edge is pushed up by `ridgeNoise`, while the bottom
 * edge stays put — so the base seats flat against the ground and only the skyline is jagged.
 * `flatShading` is left to the material; this only needs to move the vertices, not fake facets.
 */
function createRidgeGeometry(width: number, height: number, segments: number, seed: number, sharpness: number): THREE.BufferGeometry {
  const geometry = new THREE.PlaneGeometry(width, height, segments, 1);
  const position = geometry.attributes.position;
  if (position) {
    for (let i = 0; i < position.count; i += 1) {
      const x = position.getX(i);
      const y = position.getY(i);
      const topWeight = clamp01(y / height + 0.5);
      const n = ridgeNoise((x / width) * 5.5 + seed * 0.37, seed, 4);
      const peak = Math.pow(n, sharpness);
      position.setY(i, y + peak * topWeight * height * 0.85);
      // A little relief in Z too, so flat shading has real facets rather than one flat card.
      position.setZ(i, (n - 0.5) * topWeight * 0.4);
    }
    position.needsUpdate = true;
  }
  geometry.computeVertexNormals();
  return geometry;
}

interface RidgeSpec {
  readonly z: number;
  readonly height: number;
}

/** Nearer ridges are taller and closer; each step back is 72% the height of the one before it. */
function createRidgeSpecs(count: number): readonly RidgeSpec[] {
  const specs: RidgeSpec[] = [];
  for (let i = 0; i < count; i += 1) {
    specs.push({ z: RIDGE_Z_START - i * RIDGE_Z_STEP, height: RIDGE_BASE_HEIGHT * Math.pow(0.72, i) });
  }
  return specs;
}

// ── Sky ──────────────────────────────────────────────────────────────────────────────────────

const SKY_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const SKY_FRAGMENT = /* glsl */ `
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uBand;
uniform float uBandStrength;
varying vec2 vUv;

void main() {
  float h = vUv.y;
  vec3 color = mix(uHorizon, uZenith, smoothstep(0.0, 0.85, h));
  // The warm band hugging the horizon -- the sunrise/sunset glow bleeding up into the sky.
  float band = smoothstep(0.34, 0.0, h);
  color += uBand * band * uBandStrength;
  gl_FragColor = vec4(color, 1.0);
}
`;

interface SkyUniforms {
  // Matches `ShaderMaterialParameters['uniforms']` structurally, which is what lets this
  // strongly-typed record be handed straight to `new THREE.ShaderMaterial({ uniforms })`.
  [uniform: string]: THREE.IUniform<any>;
  uZenith: THREE.IUniform<THREE.Color>;
  uHorizon: THREE.IUniform<THREE.Color>;
  uBand: THREE.IUniform<THREE.Color>;
  uBandStrength: THREE.IUniform<number>;
}

const HALO_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const HALO_FRAGMENT = /* glsl */ `
uniform vec3 uColor;
uniform float uIntensity;
varying vec2 vUv;

void main() {
  vec2 c = vUv - 0.5;
  float d = length(c) * 2.0;
  float glow = pow(smoothstep(1.0, 0.0, d), 1.6);
  gl_FragColor = vec4(uColor * glow * uIntensity, glow);
}
`;

interface HaloUniforms {
  // Matches `ShaderMaterialParameters['uniforms']` structurally, which is what lets this
  // strongly-typed record be handed straight to `new THREE.ShaderMaterial({ uniforms })`.
  [uniform: string]: THREE.IUniform<any>;
  uColor: THREE.IUniform<THREE.Color>;
  uIntensity: THREE.IUniform<number>;
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The bloom pass needs a real frame before it is correct, and under reduced motion nothing else
 * ever invalidates.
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
  variant: HorizonVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function TravelHorizonContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const fogRef = React.useRef<THREE.Fog>(null);
  const sunGroupRef = React.useRef<THREE.Group>(null);
  const sunLightRef = React.useRef<THREE.DirectionalLight>(null);
  const haloRef = React.useRef<THREE.Mesh>(null);
  const clock = React.useRef(6.2);

  const camera = useThree((state) => state.camera);
  const variantConfig = VARIANTS[variant];

  const ridgeSpecs = React.useMemo(() => createRidgeSpecs(budget.ridges), [budget.ridges]);
  const ridgeGeometries = React.useMemo(
    () =>
      ridgeSpecs.map((spec, index) =>
        createRidgeGeometry(RIDGE_WIDTH, spec.height, budget.segments, 1000 + index * 173, variantConfig.sharpness),
      ),
    [ridgeSpecs, budget.segments, variantConfig.sharpness],
  );
  /** Each ridge's resting tint — how far it leans into the haze before the scrub touches it. */
  const ridgeBaseColors = React.useMemo(
    () =>
      ridgeSpecs.map((_, index) => {
        const recede = Math.pow(index / Math.max(ridgeSpecs.length - 1, 1), 0.7);
        const blend = clamp01(recede * (0.55 + variantConfig.hazeStart));
        return palette.ridgeNear.clone().lerp(palette.ridgeFar, blend);
      }),
    [ridgeSpecs, palette, variantConfig.hazeStart],
  );
  const ridgeMaterials = React.useMemo(
    () =>
      ridgeSpecs.map(
        () => new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true, roughness: 0.92, metalness: 0.02 }),
      ),
    [ridgeSpecs],
  );

  const skyGeometry = React.useMemo(() => new THREE.PlaneGeometry(140, 70), []);
  const groundGeometry = React.useMemo(() => new THREE.PlaneGeometry(80, 80), []);
  const groundMaterial = React.useMemo(
    () => new THREE.MeshStandardMaterial({ color: palette.ridgeNear, roughness: 0.95, metalness: 0.02 }),
    [palette],
  );
  const sunGeometry = React.useMemo(() => new THREE.CircleGeometry(0.85, 40), []);
  const sunMaterial = React.useMemo(() => new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false }), []);
  const haloGeometry = React.useMemo(() => new THREE.PlaneGeometry(3.4, 3.4), []);

  const skyUniforms = React.useMemo<SkyUniforms>(
    () => ({
      uZenith: { value: palette.zenith.clone() },
      uHorizon: { value: palette.sky.clone() },
      uBand: { value: palette.sun.clone() },
      uBandStrength: { value: 0.45 },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const skyMaterial = React.useMemo(
    () =>
      new THREE.ShaderMaterial({
        uniforms: skyUniforms,
        vertexShader: SKY_VERTEX,
        fragmentShader: SKY_FRAGMENT,
        depthWrite: false,
        toneMapped: false,
      }),
    [skyUniforms],
  );

  const haloUniforms = React.useMemo<HaloUniforms>(
    () => ({ uColor: { value: palette.halo.clone() }, uIntensity: { value: 0.75 } }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const haloMaterial = React.useMemo(
    () =>
      new THREE.ShaderMaterial({
        uniforms: haloUniforms,
        vertexShader: HALO_VERTEX,
        fragmentShader: HALO_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    [haloUniforms],
  );

  React.useEffect(() => {
    sunMaterial.color.copy(palette.sun);
    haloUniforms.uColor.value.copy(palette.halo);
  }, [sunMaterial, haloUniforms, palette]);

  React.useEffect(
    () => () => {
      ridgeGeometries.forEach((item) => item.dispose());
      ridgeMaterials.forEach((item) => item.dispose());
      [skyGeometry, groundGeometry, sunGeometry, haloGeometry].forEach((item) => item.dispose());
      [groundMaterial, sunMaterial, skyMaterial, haloMaterial].forEach((item) => item.dispose());
    },
    [ridgeGeometries, ridgeMaterials, skyGeometry, groundGeometry, sunGeometry, haloGeometry, groundMaterial, sunMaterial, skyMaterial, haloMaterial],
  );

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({ color: new THREE.Color(), cameraPosition: new THREE.Vector3(), cameraTarget: new THREE.Vector3() }),
    [],
  );

  /**
   * Push every colour in the vista to its state for `eased`. Called both from a layout effect
   * (so reduced motion, which never runs `useFrame`, still shows a complete, correctly warmed
   * frame) and from `useFrame` every tick — always written ABSOLUTELY from `time`/`eased`, never
   * accumulated, so scrolling back retraces it exactly.
   */
  const applyState = React.useCallback(
    (time: number, eased: number) => {
      const hazeBreath = 0.5 + 0.5 * Math.sin(time * budget.hazeDrift * Math.PI * 2);
      const warm = eased * variantConfig.warmBias;
      const hazeDelta = variantConfig.hazeEnd - variantConfig.hazeStart;
      const hazeT = clamp01(eased * Math.abs(hazeDelta) * 2);
      const hazeTarget = hazeDelta >= 0 ? palette.ridgeFar : palette.ridgeNear;

      for (let i = 0; i < ridgeMaterials.length; i += 1) {
        const material = ridgeMaterials[i];
        const base = ridgeBaseColors[i];
        if (!material || !base) continue;
        material.color.copy(base).lerp(palette.sun, warm);
        material.color.lerp(hazeTarget, hazeT);
      }

      skyUniforms.uZenith.value.copy(palette.zenith).lerp(palette.sun, warm * 0.4);
      skyUniforms.uHorizon.value.copy(palette.sky).lerp(palette.sun, warm * 0.7);
      skyUniforms.uBandStrength.value = 0.4 + warm * 0.35 + hazeBreath * 0.08;

      const sx = lerp(variantConfig.sunStartX, variantConfig.sunEndX, eased) * ARC_X;
      const sy = SUN_HORIZON_Y + lerp(variantConfig.sunStartY, variantConfig.sunEndY, eased) * ARC_Y;
      const group = sunGroupRef.current;
      if (group) group.position.set(sx, sy, SUN_Z);
      const light = sunLightRef.current;
      if (light) light.position.set(sx * 0.4, sy * 0.6 + 3, SUN_Z * 0.1 + 4);

      const halo = haloRef.current;
      if (halo) halo.scale.setScalar(1 + 0.08 * Math.sin(time * budget.haloBreath * Math.PI * 2));
      haloUniforms.uIntensity.value = 0.7 + warm * 0.55 + hazeBreath * 0.12;

      const fog = fogRef.current;
      if (fog) {
        scratch.color.copy(palette.haze).lerp(palette.sun, warm * 0.5 + hazeBreath * 0.05);
        fog.color.copy(scratch.color);
      }
    },
    [budget.hazeDrift, budget.haloBreath, variantConfig, palette, ridgeMaterials, ridgeBaseColors, skyUniforms, haloUniforms, scratch],
  );

  // Paint the vista before the first frame, so reduced motion never shows an unlit or unwarmed scene.
  React.useLayoutEffect(() => {
    applyState(clock.current, 0);
  }, [applyState]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(6);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the horizon would
  // never answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effect already painted: the ridges lit, the sun
    // resting, the sky graded, and completely still.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    applyState(clock.current, eased);

    // Standalone hero: the ambient haze and halo above are the whole performance, camera untouched.
    if (!progress) return;

    sampleOrbit(clampProgress(readProgress()), scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      {/* The haze itself — what sinks the far ridges and makes the whole scene breathe. */}
      <fog ref={fogRef} attach="fog" args={[palette.haze, 8, 34]} />

      <ambientLight intensity={0.5} />
      <hemisphereLight intensity={0.55} color={palette.zenith} groundColor={palette.ridgeNear} />
      <directionalLight ref={sunLightRef} intensity={1.4} color={palette.sun} />
      <directionalLight position={[-6, 4, 6]} intensity={0.3} color={palette.rim} />

      <mesh geometry={skyGeometry} material={skyMaterial} position={[0, 2.4, SUN_Z - 5]} />

      <group ref={sunGroupRef}>
        <mesh ref={haloRef} geometry={haloGeometry} material={haloMaterial} position={[0, 0, -0.5]} />
        <mesh geometry={sunGeometry} material={sunMaterial} />
      </group>

      {ridgeGeometries.map((geometry, index) => {
        const spec = ridgeSpecs[index];
        const material = ridgeMaterials[index];
        if (!spec || !material) return null;
        return <mesh key={index} geometry={geometry} material={material} position={[0, HORIZON_Y + spec.height / 2, spec.z]} />;
      })}

      <mesh geometry={groundGeometry} material={groundMaterial} position={[0, HORIZON_Y - 0.02, 0]} rotation={[-Math.PI / 2, 0, 0]} />

      <EffectComposer multisampling={4}>
        <Bloom intensity={budget.bloom} luminanceThreshold={0.55} luminanceSmoothing={0.4} radius={0.72} mipmapBlur />
      </EffectComposer>
    </>
  );
}

export interface TravelHorizonProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Ridge count/segments and how fast the haze and halo breathe. Defaults to `'medium'`. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the sun, the halo and the warm band in the sky. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the haze drifts and the halo breathes continuously. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the sun and the sky's warm band, `accent`
   * re-hues the ridges and haze, `density` sets the ridge count and their jaggedness, `speed`
   * sets the haze/halo breathing rate, and `variant` picks the moment: `'dawn'` (default, a
   * rising sun warming a light haze), `'dusk'` (a sinking sun thickening the haze) or `'alpine'`
   * (a high, crisp sun over sharp, thin-hazed peaks).
   */
  params?: SceneParams;
}

/**
 * **A mountain horizon, modelled solid.** Three to five ridge lines — each a `PlaneGeometry`
 * displaced on the CPU by a seeded value-noise ridge function, `flatShading` on, so every
 * triangle reads as a real facet — recede toward a haze colour, tallest and most saturated up
 * front, shortest and mistiest at the back. Behind them a sun sits on the horizon: a disc plus a
 * soft additive halo. Above, a graded sky shifts from a warm horizon band to a cool zenith in a
 * hand-written vertical-gradient shader.
 *
 * A genuinely different object from `WireframeTerrain`: this is solid and flat-shaded, not a
 * glowing wireframe, and it is a receding skyline rather than an undulating ground plane.
 *
 * Entirely procedural: displaced planes, a circle and two shader-driven quads. No heightmap, no
 * texture, no HDRI, no network.
 *
 * Reduced motion parks it on one fully lit, fully warmed still frame.
 *
 * **Inside `<Scene3DStory>` it becomes a flight over the range.** Progress flies the camera
 * forward and down toward the peaks while the sun tracks along its arc and the ridges, the sky
 * and the haze all lean warmer (or cooler, by variant) to match it — a genuine palette-wide
 * change, not just a camera move. Scroll back and the light retraces exactly where it started.
 *
 * Use it for travel, tourism, hotels, outdoor gear and adventure brands.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[85vh]">
 *   <TravelHorizon />
 * </section>
 *
 * @example
 * // A denser, brand-tinted dusk, announced to screen readers.
 * <TravelHorizon
 *   params={{ primary: '#f97316', accent: '#7c3aed', density: 'dense', variant: 'dusk' }}
 *   ariaLabel="Mountain ridges receding into a warm sunset haze"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="TravelHorizon" params={{ primary: '#f59e0b', variant: 'alpine' }} className="h-[75vh]" />
 */
export function TravelHorizon({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: TravelHorizonProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#f59e0b' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  const horizon = pickVariant(variant, HORIZON_VARIANTS);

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
        fov: 52,
        near: 0.1,
        far: 120,
      }}
    >
      <SceneBackground color={background} />
      <TravelHorizonContents budget={budget} palette={palette} variant={horizon} reduced={reduced} progress={progress} />
    </R3FCanvas>
  );
}

export default TravelHorizon;
