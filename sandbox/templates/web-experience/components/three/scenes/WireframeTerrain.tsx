'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame } from '@react-three/fiber';
import { Grid } from '@react-three/drei';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { clampProgress, progressTo, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import { resolveSceneParams, scaleMotion, type SceneParams } from '../scene-params';
import { SceneBackground, shiftBrandColor } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

type Intensity = 'subtle' | 'medium' | 'high';

interface TerrainSettings {
  /** Plane subdivisions per axis. Drives the wireframe density. */
  segments: number;
  /** World-unit height of the displacement. */
  amplitude: number;
  /** Noise scroll speed. */
  speed: number;
  /** Base line opacity. */
  opacity: number;
}

const SETTINGS: Record<Intensity, TerrainSettings> = {
  subtle: { segments: 80, amplitude: 0.7, speed: 0.06, opacity: 0.34 },
  medium: { segments: 104, amplitude: 1.05, speed: 0.09, opacity: 0.46 },
  high: { segments: 128, amplitude: 1.5, speed: 0.13, opacity: 0.6 },
};

/** Rate-like budget field `params.speed` scales. `segments` is a count, never a rate. */
const MOTION_KEYS = ['speed'] as const;

/**
 * `params.variant` — the landscape's own carving, not just its palette. Each name changes the
 * DISPLACEMENT FUNCTION the vertex shader runs (see `terrainHeight()` in `VERTEX_SHADER` below),
 * branched on a `uVariant` int uniform exactly like `ShaderGradient`'s `warpCoord()` — so the
 * same underlying fbm noise reads as a genuinely different landform, not a recoloured one.
 *
 * - `'dunes'` (default) — the original rolling-dune fbm plus a soft ridged crest, unchanged.
 * - `'canyon'` — a V-shaped trench carved straight down the middle of the field (linear in
 *   `|worldX|`, which is what makes it a V and not a rounded valley), subtracted from the dune
 *   displacement, so the flight crosses a gorge instead of open rolling ground.
 * - `'peaks'` — the ridged trick (`1 - abs(noise)`) applied to the BASE term too, sampled at a
 *   higher frequency, for sharp jagged summits instead of smooth dunes.
 * - `'crater'` — a tiled lattice of radial bowl depressions (`fract()`-tiled, so it stays
 *   deterministic) mixed with the base noise, so the ground reads as an impact-crater field.
 * - `'circuit'` — the dunes' own height quantised into discrete bands
 *   (`floor(h / step) * step`), a terraced, circuit-board silhouette instead of a continuous
 *   slope.
 */
type TerrainVariant = 'dunes' | 'canyon' | 'peaks' | 'crater' | 'circuit';
const TERRAIN_VARIANTS: readonly TerrainVariant[] = ['dunes', 'canyon', 'peaks', 'crater', 'circuit'];
/** Index fed to the shader as `uVariant` — cheaper and simpler than a string uniform. */
const VARIANT_INDEX: Record<TerrainVariant, number> = {
  dunes: 0,
  canyon: 1,
  peaks: 2,
  crater: 3,
  circuit: 4,
};

/** Ashima simplex noise (289 variant) + a 4-octave fbm. Self-contained, no chunk collisions. */
const NOISE_GLSL = /* glsl */ `
vec4 permute289(vec4 x) { return mod(((x * 34.0) + 1.0) * x, 289.0); }
vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }

float snoise(vec3 v) {
  const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
  const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);

  vec3 i  = floor(v + dot(v, C.yyy));
  vec3 x0 = v - i + dot(i, C.xxx);

  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g.xyz, l.zxy);
  vec3 i2 = max(g.xyz, l.zxy);

  vec3 x1 = x0 - i1 + 1.0 * C.xxx;
  vec3 x2 = x0 - i2 + 2.0 * C.xxx;
  vec3 x3 = x0 - 1.0 + 3.0 * C.xxx;

  i = mod(i, 289.0);
  vec4 p = permute289(permute289(permute289(
             i.z + vec4(0.0, i1.z, i2.z, 1.0))
           + i.y + vec4(0.0, i1.y, i2.y, 1.0))
           + i.x + vec4(0.0, i1.x, i2.x, 1.0));

  float n_ = 1.0 / 7.0;
  vec3 ns = n_ * D.wyz - D.xzx;

  vec4 j = p - 49.0 * floor(p * ns.z * ns.z);

  vec4 x_ = floor(j * ns.z);
  vec4 y_ = floor(j - 7.0 * x_);

  vec4 x = x_ * ns.x + ns.yyyy;
  vec4 y = y_ * ns.x + ns.yyyy;
  vec4 h = 1.0 - abs(x) - abs(y);

  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);

  vec4 s0 = floor(b0) * 2.0 + 1.0;
  vec4 s1 = floor(b1) * 2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));

  vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;

  vec3 p0 = vec3(a0.xy, h.x);
  vec3 p1 = vec3(a0.zw, h.y);
  vec3 p2 = vec3(a1.xy, h.z);
  vec3 p3 = vec3(a1.zw, h.w);

  vec4 norm = taylorInvSqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x;
  p1 *= norm.y;
  p2 *= norm.z;
  p3 *= norm.w;

  vec4 m = max(0.6 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
  m = m * m;
  return 42.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
}

float fbm3(vec3 p) {
  float value = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    value += amplitude * snoise(p);
    p = p * 2.02 + 13.7;
    amplitude *= 0.5;
  }
  return value;
}
`;

const VERTEX_SHADER = /* glsl */ `
uniform float uTime;
uniform float uAmplitude;
uniform float uFrequency;
uniform float uTravel;
uniform int uVariant;

varying vec2 vUv;
varying float vHeight;

${NOISE_GLSL}

// params.variant lives here: each branch reshapes the SAME fbm3 field into a different landform
// before it ever reaches the mesh, so the noise function itself never changes -- only what the
// terrain does with it does. Mirrors ShaderGradient's warpCoord()-branches-on-uVariant pattern.
float terrainHeight(vec3 samplePoint, vec2 worldXY) {
  float base = fbm3(samplePoint);
  float ridge = 1.0 - abs(fbm3(samplePoint * 1.9 + 31.4));

  if (uVariant == 1) {
    // canyon: a V-shaped trench down the middle (world X = 0) subtracted from the dune field --
    // linear in |x|, which is what makes it a V and not a rounded valley.
    float canyon = -clamp(1.6 - abs(worldXY.x) * 0.32, 0.0, 1.6);
    return base + ridge * 0.45 - 0.3 + canyon;
  } else if (uVariant == 2) {
    // peaks: ridge the BASE term too (not just the crest), sampled at a higher frequency --
    // sharp jagged summits instead of rolling dunes.
    float peakBase = 1.0 - abs(fbm3(samplePoint * 1.4));
    float peakRidge = 1.0 - abs(fbm3(samplePoint * 2.6 + 31.4));
    return peakBase * 0.85 + peakRidge * 0.55 - 0.32;
  } else if (uVariant == 3) {
    // crater: a tiled lattice of radial bowls (fract()-tiled -- deterministic, never random)
    // mixed with the base noise, so no two bowls are identical but every one is a real dip.
    vec2 cell = fract(samplePoint.xy * 0.42) - 0.5;
    float bowl = smoothstep(0.5, 0.0, length(cell)) * -1.35;
    return base * 0.55 + ridge * 0.2 + bowl - 0.3;
  } else if (uVariant == 4) {
    // circuit: the dunes' own height, stepped into discrete bands -- a terraced, circuit-board
    // silhouette instead of a continuous slope.
    float h = base + ridge * 0.45 - 0.3;
    float bandStep = 0.22;
    return floor(h / bandStep) * bandStep;
  }
  return base + ridge * 0.45 - 0.3; // dunes (default): unchanged.
}

void main() {
  vUv = uv;

  vec3 pos = position;
  // uTravel slides the noise field along the plane's depth axis. The mesh never moves --
  // the LANDSCAPE moves through it -- so driving this with scroll reads as flying forward
  // over the terrain, and scrubbing back rewinds the flight exactly.
  vec3 samplePoint = vec3(pos.x * uFrequency, (pos.y + uTravel) * uFrequency, uTime);

  float height = terrainHeight(samplePoint, pos.xy);

  // Local +Z becomes world +Y once the plane is laid flat, so this is the elevation.
  pos.z += height * uAmplitude;

  vHeight = height;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
`;

const FRAGMENT_SHADER = /* glsl */ `
uniform vec3 uColorLow;
uniform vec3 uColorHigh;
uniform float uOpacity;

varying vec2 vUv;
varying float vHeight;

void main() {
  float h = clamp(vHeight * 0.5 + 0.5, 0.0, 1.0);

  vec3 color = mix(uColorLow, uColorHigh, smoothstep(0.22, 0.88, h));
  // Crests bloom out toward white-hot without ever leaving the palette.
  color += uColorHigh * pow(h, 4.0) * 0.9;

  // Radial fade hides the plane's straight edges: the landscape dissolves into the void.
  float radius = length(vUv - 0.5) * 2.0;
  float edge = 1.0 - smoothstep(0.42, 1.0, radius);

  // Valleys sit back, ridges come forward.
  float depth = 0.35 + 0.65 * smoothstep(0.1, 0.75, h);

  float alpha = clamp(uOpacity * edge * depth, 0.0, 1.0);
  gl_FragColor = vec4(color, alpha);
}
`;

type TerrainUniforms = {
  uTime: THREE.IUniform<number>;
  uAmplitude: THREE.IUniform<number>;
  uFrequency: THREE.IUniform<number>;
  uTravel: THREE.IUniform<number>;
  uVariant: THREE.IUniform<number>;
  uColorLow: THREE.IUniform<THREE.Color>;
  uColorHigh: THREE.IUniform<THREE.Color>;
  uOpacity: THREE.IUniform<number>;
};

/** A pleasing non-zero start time, so the reduced-motion still frame is already "in motion". */
const STATIC_TIME = 8.4;

/**
 * The scrub choreography — every number is the value reached at progress 1, and every one of
 * them is written ABSOLUTELY from progress each frame, never accumulated. That is what makes
 * scrolling back retrace the flight instead of drifting somewhere new.
 */
/** World units of landscape that pass beneath the camera across the section. ~3 ridge lines. */
const SCRUB_TRAVEL = 34;
/** How far the camera descends toward the surface. */
const SCRUB_DESCENT = 1.05;
/** How far the camera flies forward, on top of the ground travel. */
const SCRUB_DOLLY = 4.6;
/** Pitch lift, in radians. Dropping without this would bury the horizon in ground. */
const SCRUB_PITCH = 0.18;
/** Relief multiplier at the end: dunes grow into a ridge line as we descend into them. */
const SCRUB_AMPLITUDE = 1.75;
/** Line-brightness multiplier at the end, so the landscape gains presence as it gains height. */
const SCRUB_OPACITY = 1.3;

/** Smoothstep. Eases the camera so both ends of the section settle instead of jerking. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

interface TerrainMeshProps {
  settings: TerrainSettings;
  color: string;
  /** `params.accent` — re-hues the valley swatch `shiftBrandColor` derives from `color`. */
  accent?: string;
  /** `params.variant` — the reserved saturation names, applied to both swatches. */
  variant?: string;
  /** `pickVariant(params.variant, TERRAIN_VARIANTS)` — the landform itself; picks `uVariant`. */
  terrain: TerrainVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands
   * alone in a `<Hero3D>`. It arrives as a plain prop because React context does not cross
   * the `<Canvas>` reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function TerrainMesh({ settings, color, accent, variant, terrain, reduced, progress }: TerrainMeshProps) {
  const palette = React.useMemo(() => {
    const high = new THREE.Color(color);
    return { high, low: shiftBrandColor(high, 0.52, 0.95, 0.42, { accent, variant }) };
  }, [color, accent, variant]);

  const geometry = React.useMemo(
    () => new THREE.PlaneGeometry(44, 44, settings.segments, settings.segments),
    [settings.segments],
  );

  React.useEffect(() => () => geometry.dispose(), [geometry]);

  // Built once and mutated in place — recreating this would recompile the shader every frame.
  const uniforms = React.useMemo<TerrainUniforms>(
    () => ({
      uTime: { value: STATIC_TIME },
      uAmplitude: { value: settings.amplitude },
      uFrequency: { value: 0.09 },
      uTravel: { value: 0 },
      uVariant: { value: VARIANT_INDEX[terrain] },
      uColorLow: { value: palette.low.clone() },
      uColorHigh: { value: palette.high.clone() },
      uOpacity: { value: settings.opacity },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  React.useEffect(() => {
    uniforms.uColorLow.value.copy(palette.low);
    uniforms.uColorHigh.value.copy(palette.high);
  }, [uniforms, palette]);

  React.useEffect(() => {
    uniforms.uAmplitude.value = settings.amplitude;
    uniforms.uOpacity.value = settings.opacity;
  }, [uniforms, settings]);

  // The landform switch — kept in sync the same way amplitude/opacity are above, without ever
  // recompiling the shader.
  React.useEffect(() => {
    uniforms.uVariant.value = VARIANT_INDEX[terrain];
  }, [uniforms, terrain]);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the flight would
  // never move, however far you scrolled.
  useInvalidateOnProgress(progress);

  /** Captured on the first scrubbed frame so every camera move is measured from the preset. */
  const baseCamera = React.useRef<{ y: number; z: number; pitch: number } | null>(null);

  useFrame((state, delta) => {
    if (!reduced) {
      // Clamping delta keeps a backgrounded tab from teleporting the noise field. This is the
      // ambient life of the scene and it keeps running underneath the scrub — the two blend.
      uniforms.uTime.value += Math.min(delta, 0.05) * settings.speed;
    }

    // Standalone hero, or reduced motion: the ambient noise scroll above is the whole scene.
    if (!progress || reduced) return;

    const p = clampProgress(readProgress());
    const eased = smoothstep01(p);

    // Linear, deliberately: ground speed then tracks the scroll 1:1 and the flight reads as
    // a constant cruise rather than a lurch.
    uniforms.uTravel.value = progressTo(p, 0, SCRUB_TRAVEL);
    uniforms.uAmplitude.value = settings.amplitude * progressTo(eased, 1, SCRUB_AMPLITUDE);
    uniforms.uOpacity.value = Math.min(1, settings.opacity * progressTo(eased, 1, SCRUB_OPACITY));

    const camera = state.camera;
    if (!baseCamera.current) {
      baseCamera.current = {
        y: camera.position.y,
        z: camera.position.z,
        pitch: camera.rotation.x,
      };
    }
    const base = baseCamera.current;
    camera.position.y = base.y - SCRUB_DESCENT * eased;
    camera.position.z = base.z - SCRUB_DOLLY * eased;
    camera.rotation.x = base.pitch + SCRUB_PITCH * eased;
  });

  return (
    <mesh geometry={geometry} rotation={[-Math.PI / 2, 0, 0]} position={[0, -1.35, -6]}>
      <shaderMaterial
        uniforms={uniforms}
        vertexShader={VERTEX_SHADER}
        fragmentShader={FRAGMENT_SHADER}
        wireframe
        transparent
        depthWrite={false}
        blending={THREE.AdditiveBlending}
        side={THREE.DoubleSide}
      />
    </mesh>
  );
}

export interface WireframeTerrainProps {
  /** Sizing/positioning for the canvas element. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** How dense and how tall the landscape is. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: Intensity;
  /** Any CSS color. The crest colour; valleys are derived from it. Defaults to a cyan. */
  color?: string;
  /** Forced frameloop override. Defaults to `true` (this scene animates continuously). */
  ambient?: boolean;
  /** Replaces the fallback shown before mount and when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without
   * it the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` drives the crest colour, `accent` re-hues the valley
   * swatch and the ground grid's cell lines, `density` moves the segment/relief ladder, `speed`
   * scales the noise scroll, `background` sets the canvas clear colour, and `variant` carves the
   * landform itself — `'dunes'` (default) | `'canyon'` | `'peaks'` | `'crater'` | `'circuit'` —
   * see {@link TerrainVariant}. All optional — omit `params` and the scene renders exactly the
   * frame it always has.
   */
  params?: SceneParams;
}

/**
 * A glowing wireframe landscape: a plane displaced by 4-octave simplex noise in the
 * vertex shader, drawn as additive wire lines over an infinite ground grid. The noise
 * field scrolls slowly, so the terrain undulates like a live topographic readout.
 *
 * 100% procedural — no heightmap, no texture, no network. The mesh fades out radially
 * so the plane's edges never show. Under `prefers-reduced-motion` it renders a single
 * fully-formed still frame instead of animating.
 *
 * **Inside `<Scene3DStory>` it becomes a flight.** Scroll progress travels the noise field
 * beneath the camera, so the landscape streams past; at the same time the camera descends,
 * flies forward and pitches up toward the horizon while the relief grows and the wire lines
 * brighten. Scroll back and the flight rewinds exactly. Standalone in a `<Hero3D>` there is
 * no progress to read, and it undulates in place as it always has.
 *
 * @example
 * // Full-bleed hero
 * <section className="relative h-[85vh]">
 *   <WireframeTerrain ariaLabel="Undulating digital landscape" />
 * </section>
 *
 * @example
 * // Calmer, brand-tinted, behind copy
 * <div className="relative h-[60vh]">
 *   <WireframeTerrain intensity="subtle" color="#a78bfa" />
 *   <h1 className="relative z-10 p-12 text-6xl text-foreground">Chart the unknown</h1>
 * </div>
 *
 * @example
 * // A V-shaped canyon carved down the middle instead of rolling dunes.
 * <WireframeTerrain color="#22d3ee" params={{ variant: 'canyon' }} />
 */
export function WireframeTerrain({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: WireframeTerrainProps) {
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
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#22d3ee' });
  // `scaleMotion` returns the ORIGINAL settings object when speed is 1, so the unparameterised
  // scene keeps the identity `<TerrainMesh>` used to receive and rebuilds nothing.
  const settings = React.useMemo(
    () => scaleMotion(SETTINGS[level] ?? SETTINGS.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  // `variant` doubles as the reserved tone name (consumed above, by `shiftBrandColor`) OR one of
  // this scene's own landforms — never both. Unrecognised or absent (including the tone names
  // themselves) resolves to 'dunes', the original landform, unchanged.
  const terrain = React.useMemo(() => pickVariant(variant, TERRAIN_VARIANTS), [variant]);
  // Read OUTSIDE the canvas — context does not cross the R3F reconciler — then hand the
  // MotionValue down as a plain prop.
  const progress = useSceneProgress();

  const gridColors = React.useMemo(() => {
    const base = new THREE.Color(brand);
    return {
      cell: shiftBrandColor(base, 0.5, 0.8, 0.5, { accent, variant }),
      section: base,
    };
  }, [brand, accent, variant]);

  return (
    <R3FCanvas
      className={className}
      ariaLabel={ariaLabel}
      ambient={ambient}
      poster={poster}
      onReady={onReady}
      camera={{ position: [0, 2.4, 7], fov: 58, near: 0.1, far: 90 }}
    >
      <SceneBackground color={background} />
      <TerrainMesh
        settings={settings}
        color={brand}
        accent={accent}
        variant={variant}
        terrain={terrain}
        reduced={reduced}
        progress={progress}
      />
      <Grid
        position={[0, -3.9, -6]}
        infiniteGrid
        followCamera={false}
        cellSize={0.7}
        cellThickness={0.5}
        cellColor={gridColors.cell}
        sectionSize={3.5}
        sectionThickness={1.1}
        sectionColor={gridColors.section}
        fadeDistance={38}
        fadeStrength={1.4}
        side={THREE.DoubleSide}
      />
    </R3FCanvas>
  );
}

export default WireframeTerrain;
