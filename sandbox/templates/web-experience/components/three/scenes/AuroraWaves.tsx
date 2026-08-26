'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame } from '@react-three/fiber';
import { Sparkles } from '@react-three/drei';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import { clampProgress, progressTo, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { resolveSceneParams, scaleMotion, type SceneParams } from '../scene-params';
import { SceneBackground, shiftBrandColor, type SceneTone } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

type Intensity = 'subtle' | 'medium' | 'high';

interface AuroraSettings {
  /** How many ribbons are layered front to back. */
  ribbons: number;
  /** Per-ribbon opacity. Additive blending means these stack. */
  opacity: number;
  /** Vertex-shader undulation in world units. */
  wave: number;
  /** Time multiplier. */
  speed: number;
  /** Star motes drifting behind the curtains. */
  sparkles: number;
}

const SETTINGS: Record<Intensity, AuroraSettings> = {
  subtle: { ribbons: 3, opacity: 0.34, wave: 0.5, speed: 0.6, sparkles: 40 },
  medium: { ribbons: 5, opacity: 0.46, wave: 0.85, speed: 0.85, sparkles: 70 },
  high: { ribbons: 7, opacity: 0.58, wave: 1.25, speed: 1.15, sparkles: 110 },
};

/** Rate-like budget fields `params.speed` scales. Never a COUNT — that is `density`'s job. */
const MOTION_KEYS = ['speed'] as const;

/**
 * `params.variant` — the curtain's FORMATION, not just its tint. Each option lays the same
 * seeded sheets out with a different closed-form count/placement/orientation, so the read
 * changes structurally — vertical sheets vs. horizontal bands vs. a radial vortex — rather
 * than by recolour alone. The shared fbm2 warp fragment shader is untouched in every case.
 *
 * - `'curtain'` (default) — the original loosely-stacked vertical bands, unchanged.
 * - `'ribbon'` — fewer, wider, near-horizontal sheets fanned vertically across the frame
 *   instead of stacked mainly by depth.
 * - `'spiral'` — the sheets rotated at even angle steps around a centre, forming a vortex
 *   instead of parallel vertical sheets.
 * - `'veil'` — more numerous, thinner, more densely overlapping sheets, capped at the
 *   density ladder's own `high`-tier ribbon count so it never exceeds the scene's ceiling.
 * - `'pillar'` — fewer, narrower, taller, more rigidly vertical beams with damped horizontal
 *   drift — an architectural read instead of an organic one.
 */
type AuroraVariant = 'curtain' | 'ribbon' | 'spiral' | 'veil' | 'pillar';
const AURORA_VARIANTS: readonly AuroraVariant[] = ['curtain', 'ribbon', 'spiral', 'veil', 'pillar'];

/** Deterministic PRNG (mulberry32) so SSR, CSR and every re-render agree. */
function makeRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Derive a swatch by shifting `base`'s hue and scaling its saturation/lightness.
 *
 * `accent` and `variant` come from `SceneParams`: passing them as `tone` pulls a hue-shifted
 * swatch toward the accent hue and applies the reserved saturation variants. With neither
 * supplied this delegates straight through to `shiftBrandColor`, which reproduces the maths
 * this function used to inline, bit for bit — including the `0.03` lightness floor.
 */
function shiftColor(
  base: THREE.Color,
  hueShift: number,
  satMul: number,
  lightMul: number,
  tone?: SceneTone,
): THREE.Color {
  return shiftBrandColor(base, hueShift, satMul, lightMul, tone);
}

const VERTEX_SHADER = /* glsl */ `
uniform float uTime;
uniform float uWave;
uniform float uPhase;

varying vec2 vUv;

void main() {
  vUv = uv;

  vec3 pos = position;
  float t = uTime + uPhase;

  // Three offset sine terms: enough to read as a rippling sheet, far cheaper than noise.
  pos.z += sin(pos.x * 0.55 + t * 0.7) * uWave;
  pos.z += sin(pos.y * 0.9 - t * 0.45) * uWave * 0.5;
  pos.x += sin(pos.y * 0.4 + t * 0.3) * uWave * 0.4;

  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
`;

const FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform float uPhase;
uniform float uOpacity;
uniform float uSpeed;
uniform float uProgress;
uniform vec3 uColorA;
uniform vec3 uColorB;

varying vec2 vUv;

/**
 * Rodrigues rotation about the grey axis — a hue turn that needs no RGB/HSV round trip.
 * At amount = 0 it is an exact identity, so an un-scrubbed curtain keeps its authored colour.
 */
vec3 hueRotate(vec3 color, float amount) {
  const vec3 k = vec3(0.57735026919);
  float c = cos(amount);
  return color * c + cross(k, color) * sin(amount) + k * dot(k, color) * (1.0 - c);
}

float hash21(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm2(vec2 p) {
  float value = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    value += amplitude * valueNoise(p);
    p = p * 2.03 + 17.3;
    amplitude *= 0.5;
  }
  return value;
}

void main() {
  // Scroll progress: 0 is the ambient curtain exactly as it renders standalone, 1 is the peak
  // of the story. Every term below is written so that uProgress = 0 cancels out.
  float prog = clamp(uProgress, 0.0, 1.0);

  float t = uTime * uSpeed + uPhase;
  vec2 p = vec2(vUv.x * 2.4, vUv.y * 1.2);

  float n = fbm2(p + vec2(t * 0.16, -t * 0.09));
  float detail = fbm2(p * 2.2 + vec2(-t * 0.11, t * 0.07));

  // Warped bands running up the sheet: the vertical rays of a real aurora curtain. The band
  // count climbs with progress, so the curtain visibly gains structure as the story builds.
  float bands = sin((vUv.y * (3.1 + prog * 2.4) + n * 1.7 + t * 0.22) * 3.14159265);
  float curtain = pow(1.0 - smoothstep(0.04, 1.0, abs(bands)), 1.8);

  // Fade every edge so the plane never reveals itself as a rectangle.
  float verticalFade = smoothstep(0.0, 0.34, vUv.y) * smoothstep(1.0, 0.6, vUv.y);
  float horizontalFade = smoothstep(0.0, 0.2, vUv.x) * smoothstep(1.0, 0.8, vUv.x);

  float glow = curtain * verticalFade * horizontalFade * (0.55 + 0.45 * detail);

  vec3 color = mix(uColorA, uColorB, clamp(vUv.y * 0.75 + n * 0.45, 0.0, 1.0));
  color += uColorB * pow(glow, 3.0) * 0.9;

  // Turn the whole curtain through ~70 degrees of hue and lift it as the section plays. The
  // gains are kept modest because additive sheets stack: too much and the rays clip to white.
  color = hueRotate(color, prog * 1.22);
  color *= 1.0 + prog * 0.35;

  float alpha = clamp(glow * uOpacity * (1.0 + prog * 0.5), 0.0, 1.0);
  gl_FragColor = vec4(color, alpha);
}
`;

type RibbonUniforms = {
  uTime: THREE.IUniform<number>;
  uPhase: THREE.IUniform<number>;
  uWave: THREE.IUniform<number>;
  uSpeed: THREE.IUniform<number>;
  uOpacity: THREE.IUniform<number>;
  uProgress: THREE.IUniform<number>;
  uColorA: THREE.IUniform<THREE.Color>;
  uColorB: THREE.IUniform<THREE.Color>;
};

/** A pleasing non-zero start time, so the reduced-motion still frame is already "in motion". */
const STATIC_TIME = 7.9;

/**
 * The scroll-driven build, expressed as `[start, end]` bands.
 *
 * Progress 0 is the standalone curtain exactly (default camera at `[0, 0, 9.5]`, authored wave
 * amplitude); progress 1 is the peak — the camera has drifted up and in among the sheets, the
 * sheets have parted toward the viewer, and the curtains are taller, faster and hue-shifted.
 */
const SCRUB = {
  /** How far the scroll fast-forwards the curtain, in shader-time units. */
  time: 7,
  /** Undulation multiplier: the sheets swell to well over twice their resting amplitude. */
  wave: [1, 2.2] as const,
  /** Camera drifts in among the sheets and rises, as if the aurora were coming overhead. */
  cameraZ: [9.5, 6.0] as const,
  cameraY: [0, 1.6] as const,
  /** Radians of lateral swing, so the approach is not a dead-straight dolly. */
  cameraSwing: 0.6,
  cameraSwingRadius: 1.3,
  /** Look-at height. The Z target is fixed and dead ahead, so p = 0 matches the default view. */
  targetY: [0, 1.0] as const,
  targetZ: -3.5,
};

interface RibbonLayout {
  key: number;
  position: [number, number, number];
  rotation: [number, number, number];
  size: [number, number];
  phase: number;
  speed: number;
  opacity: number;
  /** World units this sheet travels toward the viewer across a scrub — nearer sheets move most. */
  parallax: number;
  /**
   * Per-ribbon multiplier on the shared `wave` uniform. Omitted (→ 1) for every variant except
   * `'pillar'`, which damps it — the "less horizontal drift, more rigid" read the spec calls
   * for, without touching the shared vertex shader.
   */
  waveScale?: number;
  colorA: THREE.Color;
  colorB: THREE.Color;
}

interface RibbonProps {
  layout: RibbonLayout;
  wave: number;
  reduced: boolean;
  /** Scroll progress from a surrounding `<Scene3DStory>`, or `null` when standing alone. */
  progress: MotionValue<number> | null;
}

function Ribbon({ layout, wave, reduced, progress }: RibbonProps) {
  const meshRef = React.useRef<THREE.Mesh>(null);
  /** Ambient time, accumulated apart from the scroll so the scroll term can be absolute. */
  const timeRef = React.useRef(STATIC_TIME);
  const readProgress = useProgressReader(progress);

  const geometry = React.useMemo(
    () => new THREE.PlaneGeometry(layout.size[0], layout.size[1], 48, 24),
    [layout.size],
  );

  React.useEffect(() => () => geometry.dispose(), [geometry]);

  const uniforms = React.useMemo<RibbonUniforms>(
    () => ({
      uTime: { value: STATIC_TIME },
      uPhase: { value: layout.phase },
      uWave: { value: wave },
      uSpeed: { value: layout.speed },
      uOpacity: { value: layout.opacity },
      uProgress: { value: 0 },
      uColorA: { value: layout.colorA.clone() },
      uColorB: { value: layout.colorB.clone() },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  React.useEffect(() => {
    uniforms.uPhase.value = layout.phase;
    uniforms.uSpeed.value = layout.speed;
    uniforms.uOpacity.value = layout.opacity;
    uniforms.uColorA.value.copy(layout.colorA);
    uniforms.uColorB.value.copy(layout.colorB);
  }, [uniforms, layout]);

  React.useEffect(() => {
    uniforms.uWave.value = wave;
  }, [uniforms, wave]);

  useFrame((_, delta) => {
    if (reduced) return;
    // Ambient time creeps forward; the scroll adds an ABSOLUTE offset on top, so scrolling back
    // rewinds the curtain rather than just pausing it.
    timeRef.current += Math.min(delta, 0.05);
    const p = clampProgress(readProgress());

    uniforms.uTime.value = timeRef.current + p * SCRUB.time;
    uniforms.uProgress.value = p;
    uniforms.uWave.value = wave * progressTo(p, SCRUB.wave[0], SCRUB.wave[1]);

    // Sheets part toward the viewer at different rates: the depth of the stack opens up.
    const mesh = meshRef.current;
    if (mesh) mesh.position.z = layout.position[2] + p * layout.parallax;
  });

  return (
    <mesh ref={meshRef} geometry={geometry} position={layout.position} rotation={layout.rotation}>
      <shaderMaterial
        uniforms={uniforms}
        vertexShader={VERTEX_SHADER}
        fragmentShader={FRAGMENT_SHADER}
        transparent
        depthWrite={false}
        depthTest={false}
        blending={THREE.AdditiveBlending}
        side={THREE.DoubleSide}
      />
    </mesh>
  );
}

/** Ribbon instance count for a variant, always at or below the scene's own `ribbons` ladder. */
function auroraCountFor(variant: AuroraVariant, ribbons: number): number {
  switch (variant) {
    case 'ribbon':
    case 'pillar':
      return Math.max(2, Math.round(ribbons * 0.6));
    case 'veil':
      // Denser than the curtain, but never past the budget ladder's own `high` ceiling — the
      // scene's heaviest legal plane count, whatever density tier is actually active.
      return Math.min(SETTINGS.high.ribbons, ribbons + 2);
    case 'spiral':
    case 'curtain':
    default:
      return ribbons;
  }
}

/**
 * The ribbon field's instance count, position, rotation and size for a variant — the other
 * half of what makes `'spiral'` read as a vortex and `'pillar'` read as a row of beams, not
 * just a recoloured `'curtain'`. Every placement is closed-form off a seeded PRNG, never
 * `Math.random()`, so the composition is identical on every render and every machine. The
 * `'curtain'` branch reproduces the scene's original loop, formula for formula, so the default
 * render is bit-for-bit unchanged.
 */
function auroraLayoutFor(
  variant: AuroraVariant,
  ribbons: number,
  rng: () => number,
  base: THREE.Color,
  tone: SceneTone,
  settings: AuroraSettings,
): RibbonLayout[] {
  const count = auroraCountFor(variant, ribbons);
  const items: RibbonLayout[] = [];

  for (let i = 0; i < count; i += 1) {
    const depth = i / Math.max(1, count - 1);

    switch (variant) {
      case 'ribbon': {
        items.push({
          key: i,
          // Fanned vertically across the frame instead of stacked mainly by depth: a stack of
          // wide horizontal bands rather than parallel vertical sheets.
          position: [(rng() - 0.5) * 2.2, (depth - 0.5) * 4.6 + (rng() - 0.5) * 0.5, -depth * 3.4 - rng() * 0.8],
          rotation: [(rng() - 0.5) * 0.1, (rng() - 0.5) * 0.14, (rng() - 0.5) * 0.08],
          // Wide and short: the shader's vertical band function compresses into a broad
          // horizontal ribbon instead of a tall curtain.
          size: [20 + rng() * 8, 3.2 + rng() * 1.6],
          phase: rng() * Math.PI * 2,
          parallax: 0.3 + (1 - depth) * 0.7,
          speed: settings.speed * (0.65 + (1 - depth) * 0.6 + rng() * 0.25),
          opacity: settings.opacity * (0.55 + (1 - depth) * 0.65),
          colorA: shiftColor(base, (rng() - 0.5) * 0.1, 0.9, 0.7 + rng() * 0.3, tone),
          colorB: shiftColor(base, 0.12 + (rng() - 0.5) * 0.12, 0.75, 1.6, tone),
        });
        break;
      }
      case 'spiral': {
        // Rotated around the vertical axis at an even angle step per sheet — a pinwheel of
        // planes instead of a stack of parallel ones.
        const angle = (i / count) * Math.PI * 2 + rng() * 0.15;
        const radius = 0.6 + depth * 1.6;
        items.push({
          key: i,
          position: [
            Math.cos(angle) * radius,
            (rng() - 0.5) * 1.3 + 0.35,
            Math.sin(angle) * radius - depth * 3.2 - rng() * 0.6,
          ],
          rotation: [(rng() - 0.5) * 0.18, angle, (rng() - 0.5) * 0.22],
          size: [12 + rng() * 5, 8 + rng() * 3],
          phase: rng() * Math.PI * 2,
          parallax: 0.3 + (1 - depth) * 0.7,
          speed: settings.speed * (0.65 + (1 - depth) * 0.6 + rng() * 0.25),
          opacity: settings.opacity * (0.55 + (1 - depth) * 0.65),
          colorA: shiftColor(base, (rng() - 0.5) * 0.1, 0.9, 0.7 + rng() * 0.3, tone),
          colorB: shiftColor(base, 0.12 + (rng() - 0.5) * 0.12, 0.75, 1.6, tone),
        });
        break;
      }
      case 'veil': {
        items.push({
          key: i,
          // Tighter spatial spread than the curtain at a higher count -> more overlap.
          position: [(rng() - 0.5) * 3, (rng() - 0.5) * 1.2 + 0.4, -depth * 3.6 - rng() * 0.8],
          rotation: [(rng() - 0.5) * 0.3, (rng() - 0.5) * 0.46, (rng() - 0.5) * 0.4],
          size: [11 + rng() * 5, 7 + rng() * 3],
          phase: rng() * Math.PI * 2,
          parallax: 0.3 + (1 - depth) * 0.7,
          speed: settings.speed * (0.65 + (1 - depth) * 0.6 + rng() * 0.25),
          // A touch more diffuse per-sheet since there are more of them stacking additively.
          opacity: settings.opacity * (0.55 + (1 - depth) * 0.65) * 0.85,
          colorA: shiftColor(base, (rng() - 0.5) * 0.1, 0.9, 0.7 + rng() * 0.3, tone),
          colorB: shiftColor(base, 0.12 + (rng() - 0.5) * 0.12, 0.75, 1.6, tone),
        });
        break;
      }
      case 'pillar': {
        items.push({
          key: i,
          position: [(rng() - 0.5) * 3.2, (rng() - 0.5) * 0.5 + 0.15, -depth * 4.4 - rng() * 0.8],
          // Minimal tilt jitter: rigid, architectural beams rather than drifting sheets.
          rotation: [(rng() - 0.5) * 0.05, (rng() - 0.5) * 0.06, (rng() - 0.5) * 0.04],
          // Narrow and tall: the inverse aspect of 'ribbon'.
          size: [4 + rng() * 2, 14 + rng() * 4],
          phase: rng() * Math.PI * 2,
          parallax: 0.3 + (1 - depth) * 0.7,
          speed: settings.speed * (0.65 + (1 - depth) * 0.6 + rng() * 0.25),
          opacity: settings.opacity * (0.55 + (1 - depth) * 0.65),
          // Damped: pillars read as rigid, so they should drift far less than the other forms.
          waveScale: 0.45,
          colorA: shiftColor(base, (rng() - 0.5) * 0.1, 0.9, 0.7 + rng() * 0.3, tone),
          colorB: shiftColor(base, 0.12 + (rng() - 0.5) * 0.12, 0.75, 1.6, tone),
        });
        break;
      }
      case 'curtain':
      default: {
        items.push({
          key: i,
          position: [(rng() - 0.5) * 5, (rng() - 0.5) * 1.6 + 0.4, -depth * 5.5 - rng() * 1.2],
          rotation: [(rng() - 0.5) * 0.32, (rng() - 0.5) * 0.5, (rng() - 0.5) * 0.42],
          size: [13 + rng() * 6, 8 + rng() * 4],
          phase: rng() * Math.PI * 2,
          parallax: 0.3 + (1 - depth) * 0.7,
          speed: settings.speed * (0.65 + (1 - depth) * 0.6 + rng() * 0.25),
          opacity: settings.opacity * (0.55 + (1 - depth) * 0.65),
          colorA: shiftColor(base, (rng() - 0.5) * 0.1, 0.9, 0.7 + rng() * 0.3, tone),
          colorB: shiftColor(base, 0.12 + (rng() - 0.5) * 0.12, 0.75, 1.6, tone),
        });
      }
    }
  }

  return items;
}

interface ContentsProps {
  layouts: readonly RibbonLayout[];
  sparkles: number;
  accent: THREE.Color;
  wave: number;
  reduced: boolean;
  /** Scroll progress from a surrounding `<Scene3DStory>`, or `null` when standing alone. */
  progress: MotionValue<number> | null;
}

/**
 * Everything inside the canvas. It exists so the scroll plumbing has one home in the scene
 * graph: the repaint subscription and the camera rig both have to live INSIDE the R3F
 * reconciler, which the scene component itself does not.
 */
function AuroraWavesContents({ layouts, sparkles, accent, wave, reduced, progress }: ContentsProps) {
  const readProgress = useProgressReader(progress);
  const scrubbed = progress != null;
  // On a demand frameloop the curtains would render once and freeze; this repaints per scroll tick.
  useInvalidateOnProgress(progress);

  useFrame((state) => {
    if (reduced || !scrubbed) return;
    const p = clampProgress(readProgress());

    // Drift in among the sheets while rising, as if the aurora were coming overhead. The look-at
    // sits dead ahead on the axis, so at p = 0 this is exactly the default framing.
    const swing = p * SCRUB.cameraSwing;
    state.camera.position.set(
      Math.sin(swing) * SCRUB.cameraSwingRadius,
      progressTo(p, SCRUB.cameraY[0], SCRUB.cameraY[1]),
      progressTo(p, SCRUB.cameraZ[0], SCRUB.cameraZ[1]),
    );
    state.camera.lookAt(0, progressTo(p, SCRUB.targetY[0], SCRUB.targetY[1]), SCRUB.targetZ);
  });

  return (
    <>
      {layouts.map((layout) => (
        <Ribbon
          key={layout.key}
          layout={layout}
          wave={wave * (layout.waveScale ?? 1)}
          reduced={reduced}
          progress={progress}
        />
      ))}

      <Sparkles
        count={sparkles}
        scale={[18, 10, 8]}
        size={1.8}
        speed={reduced ? 0 : 0.18}
        opacity={0.55}
        noise={0.6}
        color={accent}
      />
    </>
  );
}

export interface AuroraWavesProps {
  /** Sizing/positioning for the canvas element. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Ribbon count, brightness and undulation. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: Intensity;
  /** Any CSS color. The curtain base; the second tone is derived from it. Defaults to an emerald. */
  color?: string;
  /** Forced frameloop override. Defaults to `true` (this scene animates continuously). */
  ambient?: boolean;
  /** Replaces the fallback shown before mount and when WebGL is unavailable. */
  poster?: React.ReactNode;
  /** Fires once the scene has actually painted, so the caller can retire the poster behind it. */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` becomes the curtain base and the second tone shifted
   * from it, `accent` re-hues the star motes, `density` moves the ribbon count and brightness,
   * `speed` scales the ambient drift and the scroll build, and `background` sets the canvas
   * clear colour. `variant` picks the sheets' formation — `'curtain'` (default) | `'ribbon'` |
   * `'spiral'` | `'veil'` | `'pillar'` — see {@link AuroraVariant}. All optional — omit `params`
   * and the scene renders exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * Aurora borealis: a handful of large, gently rippling sheets, each running a cheap
 * value-noise fbm that warps a band function into soft vertical curtains. Additive
 * blending layers them into depth, and every edge is faded out so the planes never read
 * as rectangles. No noise textures, no postprocessing pass — it is deliberately the
 * lightest scene in the set.
 *
 * Ribbon placement comes from a seeded PRNG, so the composition is identical on every
 * render. Under `prefers-reduced-motion` it renders a single fully-formed still frame.
 *
 * Inside `<Scene3DStory>` the scroll makes it build: the sheets more than double their
 * undulation and gain rays, the whole curtain turns ~70 degrees of hue and brightens, the stack
 * parts toward the viewer, and the camera drifts up into it. Scroll back and it subsides.
 * Standing alone it keeps exactly the slow ambient shimmer it has today.
 *
 * @example
 * // Scroll-scrubbed: the aurora builds across the section.
 * <Scene3DStory
 *   scene="AuroraWaves"
 *   title="Anatomy of a solar storm"
 *   steps={[
 *     { title: 'Ejection', description: 'A billion tonnes of plasma leaves the corona.' },
 *     { title: 'Impact', description: 'The magnetosphere buckles and funnels it poleward.' },
 *     { title: 'Curtain', description: 'Oxygen fluoresces green at 100 kilometres up.' },
 *   ]}
 * />
 *
 * @example
 * // Wide, calm hero
 * <section className="relative h-[80vh]">
 *   <AuroraWaves ariaLabel="Slow aurora curtains" />
 * </section>
 *
 * @example
 * // Vivid magenta night sky
 * <div className="relative h-[70vh]">
 *   <AuroraWaves intensity="high" color="#d946ef" />
 * </div>
 *
 * @example
 * // Sheets arranged radially around a centre instead of parallel vertical bands
 * <AuroraWaves color="#38bdf8" params={{ variant: 'spiral' }} />
 */
export function AuroraWaves({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: AuroraWavesProps) {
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
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#34d399' });
  // `scaleMotion` returns the ORIGINAL settings object when speed is 1, so the unparameterised
  // scene keeps the identity its contents used to receive and rebuilds nothing.
  const settings = React.useMemo(
    () => scaleMotion(SETTINGS[level] ?? SETTINGS.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  // `variant` doubles as the reserved tone name (consumed below, by `shiftColor`) OR one of
  // this scene's own formations — never both. Unrecognised or absent (including the tone names
  // themselves) resolves to 'curtain', the original formation, unchanged.
  const auroraVariant = React.useMemo(() => pickVariant(variant, AURORA_VARIANTS), [variant]);
  // Read OUTSIDE the canvas: R3F mounts its own reconciler, and React context does not cross
  // that boundary — the value has to be handed to the scene graph as a plain prop.
  const progress = useSceneProgress();

  const sparkleColor = React.useMemo(
    () => shiftColor(new THREE.Color(brand), 0.14, 0.8, 1.5, { accent, variant }),
    [brand, accent, variant],
  );

  const layouts = React.useMemo<RibbonLayout[]>(() => {
    const rng = makeRng(0x2c9f4b1);
    const base = new THREE.Color(brand);
    const tone: SceneTone = { accent, variant };
    return auroraLayoutFor(auroraVariant, settings.ribbons, rng, base, tone, settings);
  }, [settings, brand, accent, variant, auroraVariant]);

  return (
    <R3FCanvas
      className={className}
      ariaLabel={ariaLabel}
      ambient={ambient}
      poster={poster}
      onReady={onReady}
      camera={{ position: [0, 0, 9.5], fov: 55, near: 0.1, far: 60 }}
    >
      <SceneBackground color={background} />
      <AuroraWavesContents
        layouts={layouts}
        sparkles={settings.sparkles}
        accent={sparkleColor}
        wave={settings.wave}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default AuroraWaves;
