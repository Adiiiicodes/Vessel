'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { Sparkles, Stars } from '@react-three/drei';
import { Bloom, EffectComposer } from '@react-three/postprocessing';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import { clampProgress, progressTo, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { resolveSceneParams, scaleMotion, type SceneParams } from '../scene-params';
import { SceneBackground, createSwatchFactory } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

/** Motion + cost budget. `subtle` is calm and cheap, `high` is showy and heavier. */
type SceneIntensity = 'subtle' | 'medium' | 'high';

interface Budget {
  readonly count: number;
  readonly branches: number;
  readonly spin: number;
  readonly rotation: number;
  readonly sparkles: number;
  readonly stars: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { count: 7000, branches: 3, spin: 0.85, rotation: 0.018, sparkles: 30, stars: 900, bloom: 0.4 },
  medium: { count: 12000, branches: 4, spin: 1.05, rotation: 0.035, sparkles: 55, stars: 1400, bloom: 0.7 },
  high: { count: 16000, branches: 5, spin: 1.25, rotation: 0.06, sparkles: 90, stars: 2000, bloom: 1.05 },
};

/**
 * Rate-like budget field `params.speed` scales. `spin` is the spiral-arm TWIST baked into the
 * geometry at build time — it shapes the layout, it is never a per-frame rate, so it must NOT
 * be here.
 */
const MOTION_KEYS = ['rotation'] as const;

/**
 * `params.variant` — the galaxy's own STRUCTURE, not just its tint. Each option changes how
 * `createGalaxy()` distributes its points in space; the point shader, the palette-by-distance
 * gradient and the bloom pass are shared by every one of them, so the difference reads as a
 * genuinely different formation rather than a recolour of the same disc.
 *
 * - `'spiral'` (default) — the original logarithmic-arm disc, unchanged.
 * - `'cluster'` — a dense globular cluster: a gaussian-ish scatter around the centre, no arms.
 * - `'ring'` — a flat accretion ring: points concentrated in a thin torus band at a fixed radius.
 * - `'nebula'` — a loose, non-spiral volumetric cloud filling an ellipsoid.
 * - `'binary'` — the population is split by parity into two smaller spiral cores, offset apart
 *   and spun in opposite directions, reading as two interacting galaxies rather than one.
 */
type GalaxyVariant = 'spiral' | 'cluster' | 'ring' | 'nebula' | 'binary';
const GALAXY_VARIANTS: readonly GalaxyVariant[] = ['spiral', 'cluster', 'ring', 'nebula', 'binary'];

/** Radius of the outermost arm, in world units. */
const GALAXY_RADIUS = 5.4;

/** Point-sprite size and opacity at rest — the standalone hero never leaves these. */
const BASE_POINT_SIZE = 16;
const BASE_OPACITY = 0.92;

/**
 * The scroll-driven flight, expressed as `[start, end]` bands.
 *
 * Progress 0 reproduces the standalone framing exactly (camera on the default
 * `[0, 3.4, 8.6]`, no wind, ambient spin only); progress 1 is the end of the story — the
 * camera has dived from high above the disc down to the plane of the arms, the spiral has
 * wound up most of a turn, and the nucleus has bloomed.
 */
const SCRUB = {
  /** Horizontal camera distance from the core. Ends inside the arm field, clear of the halo. */
  distance: [8.6, 4.2] as const,
  /** Camera height: a dive from a raised three-quarter view down toward the plane of the arms. */
  height: [3.4, 1.6] as const,
  /** Radians the camera swings around the core across the section. */
  orbit: 1.15,
  /** Radians the whole disc is turned by the scroll, on top of its ambient drift. */
  turn: Math.PI * 1.35,
  /** Per-world-unit twist handed to `uWind`: ~3.2 rad of extra sweep at the arm tips. */
  wind: [0, 0.6] as const,
  /** The disc flattens toward the viewer as we drop into its plane. */
  tilt: [0.42, 0.28] as const,
  /**
   * Point size falls as the camera closes in. `gl_PointSize` already scales with 1/distance,
   * so holding it flat would double every sprite and blow the additive core out to white; this
   * keeps the *apparent* growth to a believable ~1.7x instead.
   */
  pointSize: [BASE_POINT_SIZE, BASE_POINT_SIZE * 0.82] as const,
  /** Slightly thinner stars, for the same reason: overlap multiplies near the core. */
  opacity: [BASE_OPACITY, 0.82] as const,
  /** The nucleus grows into the bloom pass. Stays smaller than the final camera distance. */
  core: [1, 1.45] as const,
};

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/**
 * Mulberry32 — a tiny deterministic PRNG.
 *
 * The galaxy must look identical on every render, on every machine and (were the module ever
 * evaluated on the server) in both environments, so `Math.random` is never used. Seeded here,
 * called only inside `useMemo`.
 */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const POINT_VERTEX_SHADER = /* glsl */ `
  uniform float uSize;
  uniform float uPixelRatio;
  uniform float uWind;

  attribute vec3 aColor;
  attribute float aScale;

  varying vec3 vColor;
  varying float vDepthFade;

  void main() {
    vColor = aColor;

    // Extra twist proportional to each star's radius: the outer arms lag the core, so raising
    // uWind visibly *winds the spiral up*. At uWind = 0 this is an exact identity transform,
    // which is what keeps the standalone hero pixel-identical to the un-scrubbed scene.
    vec3 wound = position;
    float armRadius = length(position.xz);
    float twist = uWind * armRadius;
    float s = sin(twist);
    float c = cos(twist);
    wound.x = position.x * c - position.z * s;
    wound.z = position.x * s + position.z * c;

    vec4 viewPosition = modelViewMatrix * vec4(wound, 1.0);
    gl_Position = projectionMatrix * viewPosition;

    float distance = max(-viewPosition.z, 0.1);
    gl_PointSize = clamp(uSize * aScale * uPixelRatio / distance, 1.0, 42.0);
    vDepthFade = clamp(1.0 - distance / 34.0, 0.12, 1.0);
  }
`;

const POINT_FRAGMENT_SHADER = /* glsl */ `
  uniform float uOpacity;

  varying vec3 vColor;
  varying float vDepthFade;

  void main() {
    // Round the square point sprite off into a soft disc — no texture required.
    vec2 offset = gl_PointCoord - 0.5;
    float radial = dot(offset, offset);
    float alpha = smoothstep(0.25, 0.0, radial);
    if (alpha < 0.002) discard;

    float core = pow(alpha, 2.4);
    gl_FragColor = vec4(vColor * (0.5 + core * 1.35), alpha * uOpacity * vDepthFade);

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

type PointUniforms = {
  uSize: THREE.IUniform<number>;
  uPixelRatio: THREE.IUniform<number>;
  uOpacity: THREE.IUniform<number>;
  uWind: THREE.IUniform<number>;
};

interface Palette {
  readonly core: THREE.Color;
  readonly mid: THREE.Color;
  readonly rim: THREE.Color;
  readonly dust: THREE.Color;
}

/**
 * Derive a hot-core / cool-arm palette from a single brand colour.
 *
 * `accent` and `variant` come from `SceneParams`: `createSwatchFactory` pulls the hue-SHIFTED
 * swatches toward the accent hue and leaves the on-brand ones alone, and applies the reserved tone
 * variants. With neither supplied it reproduces the hand-rolled `at()` this palette used to
 * declare, bit for bit.
 */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    core: at(0.06, hsl.s * 0.35 + 0.1, 0.94),
    mid: at(0.02, hsl.s + 0.2, 0.66),
    rim: at(-0.11, hsl.s + 0.25, 0.42),
    dust: at(-0.16, hsl.s + 0.15, 0.3),
  };
}

interface GalaxyBuffers {
  readonly geometry: THREE.BufferGeometry;
  readonly uniforms: PointUniforms;
  readonly material: THREE.ShaderMaterial;
}

/**
 * Build the point field: positions, per-vertex colour gradient and per-point size jitter.
 *
 * `variant` only ever changes how `x`/`y`/`z`/`distance` are derived per point below — the
 * random stream, the colour-by-distance gradient and the size jitter formula are shared by every
 * variant, which is what keeps them all reading as the same *kind* of object (a point-cloud
 * formation) while still being structurally distinct arrangements of it.
 */
function createGalaxy(budget: Budget, palette: Palette, variant: GalaxyVariant): GalaxyBuffers {
  const { count, branches, spin } = budget;

  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const scales = new Float32Array(count);

  const random = createRandom(0x9e3779b9);
  const swatch = new THREE.Color();

  // 'binary' splits the population into two smaller spiral cores, offset either side of the
  // origin along X, each roughly half the full galaxy's radius.
  const binaryOffset = GALAXY_RADIUS * 0.62;
  const binaryRadius = GALAXY_RADIUS * 0.5;

  for (let i = 0; i < count; i += 1) {
    const offset = i * 3;
    let x = 0;
    let y = 0;
    let z = 0;
    let distance = 0;

    switch (variant) {
      case 'cluster': {
        // Sum-of-three-uniforms approximates a gaussian (the central-limit trick): closed-form,
        // seeded, and denser at the centre than a flat cube fill — a believable globular core
        // with no branch angle anywhere, so no arm structure survives.
        const gx = (random() + random() + random() - 1.5) / 1.5;
        const gy = (random() + random() + random() - 1.5) / 1.5;
        const gz = (random() + random() + random() - 1.5) / 1.5;
        const spread = GALAXY_RADIUS * 0.6;
        x = gx * spread;
        y = gy * spread * 0.82;
        z = gz * spread;
        distance = clamp01(Math.sqrt(gx * gx + gz * gz));
        break;
      }
      case 'ring': {
        // A thin torus band at a fixed radius: an angle and a small wobble, nothing else — no
        // radial spread, no spin-driven twist, so the spiral's arms disappear entirely.
        const angle = random() * Math.PI * 2;
        const band = GALAXY_RADIUS * 0.62;
        const wobble = (random() - 0.5) * band * 0.16;
        const radius = band + wobble;
        x = Math.cos(angle) * radius;
        y = (random() - 0.5) * band * 0.05;
        z = Math.sin(angle) * radius;
        distance = clamp01(radius / GALAXY_RADIUS);
        break;
      }
      case 'nebula': {
        // Spherical-coordinate fill of an ellipsoid, biased toward the centre by `t`. There is
        // no branch angle here either — a loose volumetric cloud, not a disc with structure.
        const t = Math.pow(random(), 1.7);
        const theta = random() * Math.PI * 2;
        const phi = Math.acos(2 * random() - 1);
        const radius = t * GALAXY_RADIUS * 0.9;
        x = Math.sin(phi) * Math.cos(theta) * radius;
        y = Math.cos(phi) * radius * 0.55;
        z = Math.sin(phi) * Math.sin(theta) * radius;
        distance = clamp01(t);
        break;
      }
      case 'binary': {
        // Parity picks the core; the second core's spin is NEGATED, not just offset — the
        // opposing handedness is what reads as two interacting galaxies rather than one
        // lopsided one.
        const half = i % 2;
        const t = Math.pow(random(), 0.62);
        const radius = t * binaryRadius;
        const branchAngle = ((i % branches) / branches) * Math.PI * 2;
        const spinAngle = radius * spin * (half === 0 ? 1 : -1);
        x = Math.cos(branchAngle + spinAngle) * radius + (half === 0 ? -binaryOffset : binaryOffset);
        y = Math.sin(radius * 1.5) * 0.06;
        z = Math.sin(branchAngle + spinAngle) * radius;
        distance = clamp01(radius / binaryRadius);
        break;
      }
      case 'spiral':
      default: {
        // The original spiral-arm disc, byte-for-byte identical to before this variant axis
        // existed. `pickVariant` falls back here for any unrecognised string (including the
        // reserved tone names), so an un-parameterised scene renders exactly the frame it
        // always has.

        // `pow` biases samples toward the middle, so the core is dense and the arms thin out.
        const t = Math.pow(random(), 0.62);
        const radius = t * GALAXY_RADIUS;
        const branchAngle = ((i % branches) / branches) * Math.PI * 2;
        const spinAngle = radius * spin;

        // Cubed noise keeps most points tight on the arm while a few stray into the dust lanes.
        const spread = Math.pow(random(), 3) * (0.35 + radius * 0.32);
        const strayX = (random() - 0.5) * 2 * spread;
        const strayY = (random() - 0.5) * 2 * spread * 0.42;
        const strayZ = (random() - 0.5) * 2 * spread;

        x = Math.cos(branchAngle + spinAngle) * radius + strayX;
        y = strayY + Math.sin(radius * 1.5) * 0.07;
        z = Math.sin(branchAngle + spinAngle) * radius + strayZ;
        distance = clamp01(radius / GALAXY_RADIUS);
        break;
      }
    }

    positions[offset] = x;
    positions[offset + 1] = y;
    positions[offset + 2] = z;

    if (distance < 0.45) {
      swatch.copy(palette.core).lerp(palette.mid, distance / 0.45);
    } else if (distance < 0.8) {
      swatch.copy(palette.mid).lerp(palette.rim, (distance - 0.45) / 0.35);
    } else {
      swatch.copy(palette.rim).lerp(palette.dust, (distance - 0.8) / 0.2);
    }

    colors[offset] = swatch.r;
    colors[offset + 1] = swatch.g;
    colors[offset + 2] = swatch.b;

    scales[i] = 0.45 + random() * 0.95 + (1 - distance) * 0.5;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('aScale', new THREE.BufferAttribute(scales, 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), GALAXY_RADIUS * 1.6);

  const uniforms: PointUniforms = {
    uSize: { value: BASE_POINT_SIZE },
    uPixelRatio: { value: 1 },
    uOpacity: { value: BASE_OPACITY },
    uWind: { value: 0 },
  };

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: POINT_VERTEX_SHADER,
    fragmentShader: POINT_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  return { geometry, uniforms, material };
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * Under reduced motion the canvas drops to a demand frameloop, and the bloom pass needs at
 * least one real frame after it mounts or the composer would present an empty buffer. In
 * ambient mode `invalidate()` is a no-op, so this costs nothing there.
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
  variant: GalaxyVariant;
  reduced: boolean;
  /** Scroll progress from a surrounding `<Scene3DStory>`, or `null` when standing alone. */
  progress: MotionValue<number> | null;
}

function ParticleGalaxyContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const galaxyRef = React.useRef<THREE.Points>(null);
  const discRef = React.useRef<THREE.Group>(null);
  const coreRef = React.useRef<THREE.Mesh>(null);
  const haloRef = React.useRef<THREE.Mesh>(null);
  /** Ambient spin, accumulated separately so the scroll term can be absolute (and reverse). */
  const driftRef = React.useRef(0);

  const readProgress = useProgressReader(progress);
  const scrubbed = progress != null;
  // On a demand frameloop the scene would render once and freeze; this repaints per scroll tick.
  useInvalidateOnProgress(progress);

  const pixelRatio = useThree((state) => state.viewport.dpr);

  const galaxy = React.useMemo(() => createGalaxy(budget, palette, variant), [budget, palette, variant]);

  // Point size is expressed in device pixels, so it has to track the DPR — but rebuilding
  // twelve thousand stars for a monitor change would be wasteful, so only the uniform moves.
  React.useEffect(() => {
    galaxy.uniforms.uPixelRatio.value = pixelRatio;
  }, [galaxy, pixelRatio]);

  const coreGeometry = React.useMemo(() => new THREE.SphereGeometry(1, 32, 24), []);
  const coreMaterial = React.useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: palette.core,
        toneMapped: false,
        transparent: true,
        opacity: 0.55,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    [palette],
  );
  const haloMaterial = React.useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        color: palette.mid,
        toneMapped: false,
        transparent: true,
        opacity: 0.14,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.BackSide,
      }),
    [palette],
  );

  React.useEffect(
    () => () => {
      galaxy.geometry.dispose();
      galaxy.material.dispose();
    },
    [galaxy],
  );
  React.useEffect(() => () => coreGeometry.dispose(), [coreGeometry]);
  React.useEffect(() => () => coreMaterial.dispose(), [coreMaterial]);
  React.useEffect(() => () => haloMaterial.dispose(), [haloMaterial]);

  useWarmFrames(4);

  useFrame((state, delta) => {
    if (reduced) return;
    const step = Math.min(delta, 0.05);

    // Ambient drift accumulates forward forever; the scroll adds an ABSOLUTE turn on top, so
    // scrolling back genuinely unwinds the disc instead of merely pausing it.
    driftRef.current += step * budget.rotation;
    const p = clampProgress(readProgress());

    const galaxyPoints = galaxyRef.current;
    if (galaxyPoints) galaxyPoints.rotation.y = driftRef.current + p * SCRUB.turn;

    if (!scrubbed) return;

    // Dive: swing around the core while dropping from the raised three-quarter view toward the
    // plane of the arms. `distance` is the horizontal radius, so at p = 0 this resolves to
    // exactly the default camera placement of [0, 3.4, 8.6] looking at the origin.
    const distance = progressTo(p, SCRUB.distance[0], SCRUB.distance[1]);
    const angle = p * SCRUB.orbit;
    state.camera.position.set(
      Math.sin(angle) * distance,
      progressTo(p, SCRUB.height[0], SCRUB.height[1]),
      Math.cos(angle) * distance,
    );
    state.camera.lookAt(0, 0, 0);

    galaxy.uniforms.uWind.value = progressTo(p, SCRUB.wind[0], SCRUB.wind[1]);
    galaxy.uniforms.uSize.value = progressTo(p, SCRUB.pointSize[0], SCRUB.pointSize[1]);
    galaxy.uniforms.uOpacity.value = progressTo(p, SCRUB.opacity[0], SCRUB.opacity[1]);

    const disc = discRef.current;
    if (disc) disc.rotation.x = progressTo(p, SCRUB.tilt[0], SCRUB.tilt[1]);

    const swell = progressTo(p, SCRUB.core[0], SCRUB.core[1]);
    const core = coreRef.current;
    if (core) core.scale.set(0.44 * swell, 0.34 * swell, 0.44 * swell);
    const halo = haloRef.current;
    if (halo) halo.scale.set(1.75 * swell, 0.5 * swell, 1.75 * swell);
  });

  return (
    <>
      {/* The disc is tilted so the arms read as a spiral rather than a flat ring. */}
      <group ref={discRef} rotation={[0.42, 0, 0.12]}>
        <points ref={galaxyRef} geometry={galaxy.geometry} material={galaxy.material} frustumCulled={false} />

        {/* Hot nucleus plus a flattened bulge of haze — the bloom pass turns both into glow. */}
        <mesh ref={coreRef} geometry={coreGeometry} material={coreMaterial} scale={[0.44, 0.34, 0.44]} />
        <mesh ref={haloRef} geometry={coreGeometry} material={haloMaterial} scale={[1.75, 0.5, 1.75]} />

        <Sparkles
          count={budget.sparkles}
          scale={[GALAXY_RADIUS * 2.1, 2.2, GALAXY_RADIUS * 2.1]}
          size={5}
          speed={reduced ? 0 : 0.32}
          opacity={0.7}
          noise={1.2}
          color={palette.core}
        />
      </group>

      {/* Deep field behind everything. */}
      <Stars
        radius={70}
        depth={44}
        count={budget.stars}
        factor={3.4}
        saturation={0}
        fade
        speed={reduced ? 0 : 0.4}
      />

      <EffectComposer multisampling={0}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.12}
          luminanceSmoothing={0.5}
          radius={0.82}
          mipmapBlur
        />
      </EffectComposer>
    </>
  );
}

export interface ParticleGalaxyProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Particle budget and motion. Defaults to `'medium'` (~12k points); `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the whole hot-core-to-cool-arm gradient. */
  color?: string;
  /** Force the frameloop. Omit: the galaxy turns continuously, so it runs ambient by default. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /** Fires once the scene has actually painted, so the caller can retire the poster behind it. */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` drives the hot-core-to-cool-arm gradient, `accent`
   * re-hues the mid/rim/dust swatches, `density` moves the star-count ladder, `speed` scales
   * the ambient rotation, and `background` sets the canvas clear colour. `variant` picks the
   * galaxy's formation — `'spiral'` (default) | `'cluster'` | `'ring'` | `'nebula'` |
   * `'binary'` — see {@link GalaxyVariant}. All optional — omit `params` and the scene renders
   * exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * A procedural spiral galaxy: a single additive point cloud of up to sixteen thousand stars
 * laid out on logarithmic arms by a seeded PRNG, coloured by radius from a white-hot core to
 * cool outer dust, wrapped in drei `<Sparkles>` and a `<Stars>` deep field and finished with
 * one bloom pass. Round star sprites come from a hand-written point shader, so there is not a
 * single texture, font or network request anywhere in the scene.
 *
 * One geometry, one draw call for twelve thousand stars. Reduced motion parks the disc on a
 * static, fully visible frame.
 *
 * Drop it inside `<Scene3DStory>` and the scroll takes over: the camera dives from a raised
 * three-quarter view down into the plane of the arms, the disc turns most of a revolution and
 * the spiral winds visibly tighter as the stars brighten. Scroll back and every bit of it
 * reverses. Standing alone it simply keeps its slow ambient rotation.
 *
 * @example
 * // Scroll-scrubbed: the galaxy is driven by the section's scroll, not a timer.
 * <Scene3DStory
 *   scene="ParticleGalaxy"
 *   title="From dust to structure"
 *   steps={[
 *     { title: 'Collapse', description: 'A cold cloud loses its battle with gravity.' },
 *     { title: 'Spin-up', description: 'Angular momentum flattens it into a disc.' },
 *     { title: 'Arms', description: 'Density waves wind the spiral into shape.' },
 *   ]}
 * />
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[85vh]">
 *   <ParticleGalaxy />
 * </section>
 *
 * @example
 * // Denser, warmer, and announced to screen readers.
 * <ParticleGalaxy color="#f97316" intensity="high" ariaLabel="Slowly turning spiral galaxy" />
 *
 * @example
 * // A dense globular cluster instead of a spiral disc — no arms, just a gaussian-ish core.
 * <ParticleGalaxy color="#f97316" params={{ variant: 'cluster' }} />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="ParticleGalaxy" eager posterVariant="dark" className="h-[90vh]" />
 */
export function ParticleGalaxy({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: ParticleGalaxyProps) {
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
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#8b5cf6' });
  // `scaleMotion` returns the ORIGINAL budget object when speed is 1, so the unparameterised
  // scene keeps the identity its contents used to receive and rebuilds nothing.
  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  // `variant` doubles as the reserved tone name (consumed above, by buildPalette) OR one of this
  // scene's own formations — never both at once. Unrecognised or absent (including the tone
  // names themselves) resolves to 'spiral', the original disc, unchanged.
  const galaxyVariant = React.useMemo(() => pickVariant(variant, GALAXY_VARIANTS), [variant]);
  // Read OUTSIDE the canvas: R3F mounts its own reconciler, and React context does not cross
  // that boundary — the value has to be handed to the scene graph as a plain prop.
  const progress = useSceneProgress();

  return (
    <R3FCanvas
      className={className}
      ariaLabel={ariaLabel}
      ambient={ambient}
      poster={poster}
      onReady={onReady}
      camera={{ position: [0, 3.4, 8.6], fov: 46 }}
    >
      <SceneBackground color={background} />
      <ParticleGalaxyContents
        budget={budget}
        palette={palette}
        variant={galaxyVariant}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default ParticleGalaxy;
