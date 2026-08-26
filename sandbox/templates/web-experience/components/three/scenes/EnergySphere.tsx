'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame } from '@react-three/fiber';
import { CubeCamera, Lightformer } from '@react-three/drei';
import { Bloom, EffectComposer } from '@react-three/postprocessing';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import { clampProgress, progressTo, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { resolveSceneParams, scaleMotion, type SceneParams } from '../scene-params';
import { SceneBackground, shiftBrandColor } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

type Intensity = 'subtle' | 'medium' | 'high';

interface SphereSettings {
  /** Displacement amplitude in world units. */
  amplitude: number;
  /** Noise scroll speed. */
  speed: number;
  /** How strongly the runtime cube map shows through. */
  envStrength: number;
  /** Bloom strength. */
  bloom: number;
}

const SETTINGS: Record<Intensity, SphereSettings> = {
  subtle: { amplitude: 0.09, speed: 0.5, envStrength: 0.5, bloom: 0.55 },
  medium: { amplitude: 0.16, speed: 0.75, envStrength: 0.7, bloom: 0.95 },
  high: { amplitude: 0.26, speed: 1.05, envStrength: 0.9, bloom: 1.4 },
};

/** Rate-like budget field `params.speed` scales. `amplitude`/`envStrength`/`bloom` are magnitudes. */
const MOTION_KEYS = ['speed'] as const;

/**
 * `params.variant` — the orb's own form, not just its tint. Each name pairs a base-geometry
 * choice (the silhouette lever a shader displacement alone can't reach) with, where it matters,
 * a change to the `field()` displacement function itself (branched on a `uFieldVariant` int
 * uniform, same pattern as `ShaderGradient`'s `warpCoord()`).
 *
 * - `'plasma'` (default) — the original smooth high-poly sphere with turbulent fbm veins,
 *   unchanged.
 * - `'crystal'` — the SAME displacement formula as `'plasma'`, but built on a low-subdivision
 *   icosahedron instead of a smooth sphere, so the underlying flat facets show through it.
 * - `'spikes'` — the same fbm field sharpened into isolated, higher-amplitude peaks (a
 *   sea-urchin silhouette) instead of smooth crawling veins.
 * - `'shell'` — the outer shell renders as a literal low-segment wireframe cage instead of a
 *   shaded surface, so the bright inner core is genuinely visible through the gaps — a real
 *   two-mesh composition, not a solid orb with a glow behind it.
 * - `'rings'` — the outer shell shrinks to a smaller companion sphere and a thin tilted torus
 *   orbits around it, Saturn-like, replacing the single large sphere silhouette entirely.
 */
type EnergyVariant = 'plasma' | 'crystal' | 'spikes' | 'shell' | 'rings';
const ENERGY_VARIANTS: readonly EnergyVariant[] = ['plasma', 'crystal', 'spikes', 'shell', 'rings'];

/** Index fed to the shell shader as `uFieldVariant`. Only `'spikes'` changes the field formula —
 * `'crystal'`, `'shell'` and `'rings'` reuse the plasma field on a different geometry/composition. */
const FIELD_INDEX: Record<EnergyVariant, number> = {
  plasma: 0,
  crystal: 0,
  spikes: 1,
  shell: 0,
  rings: 0,
};

/** Shell sphere radius per variant. Only `'rings'` shrinks it, to make room for the orbiting torus. */
const SHELL_RADIUS: Record<EnergyVariant, number> = {
  plasma: 1.35,
  crystal: 1.35,
  spikes: 1.35,
  shell: 1.35,
  rings: 0.85,
};

/** Inner core sphere radius per variant. Shrinks in step with `'rings'`'s smaller shell. */
const CORE_RADIUS: Record<EnergyVariant, number> = {
  plasma: 0.92,
  crystal: 0.92,
  spikes: 0.92,
  shell: 0.92,
  rings: 0.55,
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
    p = p * 2.03 + 9.1;
    amplitude *= 0.5;
  }
  return value;
}
`;

const SHELL_VERTEX = /* glsl */ `
uniform float uTime;
uniform float uAmplitude;
uniform float uFrequency;
uniform int uFieldVariant;

varying vec3 vWorldNormal;
varying vec3 vWorldPosition;
varying float vNoise;

${NOISE_GLSL}

// params.variant lives here, for the branch that actually changes the DISPLACEMENT FORMULA
// (as opposed to just the base geometry). 'spikes' sharpens the same turbulent field into
// isolated, higher-amplitude peaks; every other variant reuses the plasma field untouched.
float field(vec3 p) {
  float len = max(length(p), 1e-4);
  vec3 dir = p / len;
  float base = fbm3(dir * uFrequency + vec3(0.0, 0.0, uTime * 0.22));

  if (uFieldVariant == 1) {
    // spikes: remap to 0..1 and sharpen with pow() -- most of the surface stays low, isolated
    // spots shoot out into tall, narrow spikes. A sea-urchin silhouette, not smooth veins.
    float n = clamp(base * 0.5 + 0.5, 0.0, 1.0);
    return pow(n, 3.4) * 2.3 - 0.28;
  }
  return base;
}

vec3 displaced(vec3 p) {
  float len = max(length(p), 1e-4);
  vec3 dir = p / len;
  float pulse = 0.74 + 0.26 * sin(uTime * 0.8);
  return p + dir * (field(p) * uAmplitude * pulse);
}

void main() {
  vec3 p0 = displaced(position);

  // Rebuild the normal from the displaced surface: without this the rim term and the
  // reflection both read off the undisplaced sphere and the surface looks flat.
  vec3 up = abs(normal.y) > 0.99 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
  vec3 tangent = normalize(cross(normal, up));
  vec3 bitangent = cross(normal, tangent);

  float eps = 0.04;
  vec3 pa = displaced(position + tangent * eps);
  vec3 pb = displaced(position + bitangent * eps);
  vec3 crossed = cross(pa - p0, pb - p0);
  vec3 n = length(crossed) > 1e-8 ? normalize(crossed) : normal;

  vec4 worldPosition = modelMatrix * vec4(p0, 1.0);
  vWorldPosition = worldPosition.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * n);
  vNoise = field(position);

  gl_Position = projectionMatrix * viewMatrix * worldPosition;
}
`;

const SHELL_FRAGMENT = /* glsl */ `
uniform samplerCube uEnvMap;
uniform vec3 uColorCore;
uniform vec3 uColorRim;
uniform float uFresnelPower;
uniform float uEnvStrength;

varying vec3 vWorldNormal;
varying vec3 vWorldPosition;
varying float vNoise;

void main() {
  vec3 n = normalize(vWorldNormal);
  vec3 viewDir = normalize(cameraPosition - vWorldPosition);

  float facing = clamp(dot(n, viewDir), 0.0, 1.0);
  float fresnel = pow(1.0 - facing, uFresnelPower);

  // Live reflection from the CubeCamera — a real runtime probe, not a loaded HDRI.
  vec3 reflection = textureCube(uEnvMap, reflect(-viewDir, n)).rgb;

  float n01 = clamp(vNoise * 0.5 + 0.5, 0.0, 1.0);

  // A thin isoline of the noise field reads as plasma veins crawling over the shell.
  float veins = clamp(smoothstep(0.44, 0.6, n01) - smoothstep(0.6, 0.8, n01), 0.0, 1.0);

  vec3 color = uColorCore * (0.3 + 0.85 * pow(n01, 2.0));
  color += reflection * uEnvStrength * (0.2 + 0.8 * fresnel);
  color += uColorRim * fresnel * 2.4;
  color += uColorRim * veins * 1.2;

  float alpha = clamp(0.18 + fresnel * 1.2 + veins * 0.32 + pow(n01, 3.0) * 0.45, 0.0, 1.0);
  gl_FragColor = vec4(color, alpha);
}
`;

const CORE_VERTEX = /* glsl */ `
varying vec3 vWorldNormal;
varying vec3 vWorldPosition;

void main() {
  vec4 worldPosition = modelMatrix * vec4(position, 1.0);
  vWorldPosition = worldPosition.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * worldPosition;
}
`;

const CORE_FRAGMENT = /* glsl */ `
uniform vec3 uColor;
uniform float uTime;
uniform float uStrength;

varying vec3 vWorldNormal;
varying vec3 vWorldPosition;

void main() {
  vec3 n = normalize(vWorldNormal);
  vec3 viewDir = normalize(cameraPosition - vWorldPosition);

  // Inverse fresnel: brightest dead-centre, falling off to nothing at the silhouette.
  float facing = clamp(dot(n, viewDir), 0.0, 1.0);
  float core = pow(facing, 2.6);

  float breathe = 0.78 + 0.22 * sin(uTime * 1.15);
  float alpha = clamp(core * uStrength * breathe, 0.0, 1.0);

  gl_FragColor = vec4(uColor * (0.6 + 1.4 * core), alpha);
}
`;

type ShellUniforms = {
  uTime: THREE.IUniform<number>;
  uAmplitude: THREE.IUniform<number>;
  uFrequency: THREE.IUniform<number>;
  uFieldVariant: THREE.IUniform<number>;
  uEnvMap: THREE.IUniform<THREE.Texture | null>;
  uColorCore: THREE.IUniform<THREE.Color>;
  uColorRim: THREE.IUniform<THREE.Color>;
  uFresnelPower: THREE.IUniform<number>;
  uEnvStrength: THREE.IUniform<number>;
};

type CoreUniforms = {
  uTime: THREE.IUniform<number>;
  uColor: THREE.IUniform<THREE.Color>;
  uStrength: THREE.IUniform<number>;
};

/** A pleasing non-zero start time, so the reduced-motion still frame is already "in motion". */
const STATIC_TIME = 5.6;

/**
 * Sentinel returned by the progress reader when there is no surrounding `<Scene3DStory>`.
 * A real progress value is always 0..1, so a negative reading is an unambiguous "standalone"
 * — and it lets the frame loop bail out BEFORE it touches the camera, which is what keeps a
 * plain `<Hero3D>` pixel-identical to what it rendered before this scene learned to scrub.
 */
const NO_STORY = -1;

/** Framerate-independent approach toward a target. `lambda` is roughly "e-folds per second". */
function damp(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

/** Soft radial blob in equirect UV space, wrapping across the seam. */
function blob(u: number, v: number, cu: number, cv: number, radius: number): number {
  let du = Math.abs(u - cu);
  du = Math.min(du, 1 - du);
  const dv = v - cv;
  const d = Math.sqrt(du * du + dv * dv);
  return Math.max(0, 1 - d / radius);
}

/**
 * Builds a small equirectangular gradient texture in code. It is handed to `<CubeCamera>`
 * as its `envMap`, which means it is installed as `scene.background` only for the duration
 * of the cube capture — the on-screen canvas stays transparent and the poster shows through.
 */
function createEnvTexture(bottom: THREE.Color, top: THREE.Color, glow: THREE.Color): THREE.DataTexture {
  const width = 128;
  const height = 64;
  const data = new Uint8Array(width * height * 4);
  const scratch = new THREE.Color();

  for (let y = 0; y < height; y += 1) {
    const v = y / (height - 1);
    for (let x = 0; x < width; x += 1) {
      const u = x / (width - 1);

      scratch.copy(bottom).lerp(top, Math.pow(v, 0.8));
      const highlight = Math.min(1, blob(u, v, 0.24, 0.74, 0.2) * 0.95 + blob(u, v, 0.71, 0.55, 0.14) * 0.8);
      scratch.lerp(glow, highlight);

      const i = (y * width + x) * 4;
      data[i] = Math.round(scratch.r * 255);
      data[i + 1] = Math.round(scratch.g * 255);
      data[i + 2] = Math.round(scratch.b * 255);
      data[i + 3] = 255;
    }
  }

  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

/**
 * The shell mesh's own base geometry per variant — the silhouette lever the shader displacement
 * alone can't reach. `'crystal'` swaps in a low-subdivision icosahedron so its flat facets show
 * through the (unchanged) displacement formula; `'shell'` drops to a coarser, evenly-spaced
 * sphere so its wireframe reads as a legible cage rather than a near-solid mesh of lines;
 * `'rings'` shrinks the sphere so the orbiting torus reads as the dominant silhouette. Every
 * triangle count here stays at or below `'plasma'`'s own 128x128 sphere.
 */
function createShellGeometry(energyVariant: EnergyVariant): THREE.BufferGeometry {
  const radius = SHELL_RADIUS[energyVariant];
  switch (energyVariant) {
    case 'crystal':
      return new THREE.IcosahedronGeometry(radius, 1);
    case 'shell':
      return new THREE.IcosahedronGeometry(radius, 3);
    case 'rings':
      return new THREE.SphereGeometry(radius, 96, 96);
    case 'spikes':
    case 'plasma':
    default:
      return new THREE.SphereGeometry(radius, 128, 128);
  }
}

interface OrbProps {
  envMap: THREE.Texture;
  settings: SphereSettings;
  color: string;
  /** `params.accent` — re-hues the core swatch `shiftBrandColor` derives from `color`. */
  accent?: string;
  /** `params.variant` — the reserved saturation names, applied to both swatches. */
  variant?: string;
  /** `pickVariant(params.variant, ENERGY_VARIANTS)` — the orb's own form. */
  energyVariant: EnergyVariant;
  reduced: boolean;
  /** Scroll progress from the surrounding story, or `null` when the orb stands alone. */
  progress: MotionValue<number> | null;
}

function Orb({ envMap, settings, color, accent, variant, energyVariant, reduced, progress }: OrbProps) {
  const groupRef = React.useRef<THREE.Group>(null);

  // Read OUTSIDE React's render path: a stable getter sampled in `useFrame`, so a scroll
  // never re-renders anything. `useInvalidateOnProgress` is what keeps an on-demand canvas
  // painting while the wheel turns — without it the orb would freeze on its first frame.
  const readProgress = useProgressReader(progress, NO_STORY);
  useInvalidateOnProgress(progress);

  /** Ambient spin, accumulated separately so the scrub can be added on top of it. */
  const spin = React.useRef(0);
  /** Damped copy of the scroll position — raw wheel deltas are steppy, this is silk. */
  const scrub = React.useRef(0);

  const palette = React.useMemo(() => {
    const rim = new THREE.Color(color);
    return { rim, core: shiftBrandColor(rim, 0.08, 0.85, 1.5, { accent, variant }) };
  }, [color, accent, variant]);

  const shellGeometry = React.useMemo(() => createShellGeometry(energyVariant), [energyVariant]);
  const coreGeometry = React.useMemo(
    () => new THREE.SphereGeometry(CORE_RADIUS[energyVariant], 48, 48),
    [energyVariant],
  );
  // 'rings' only: a thin torus tilted like Saturn's, orbiting the shrunken shell/core pair.
  // Segment counts are deliberately light — this replaces silhouette area the shrunken shell
  // gave up, not adds to the scene's overall budget.
  const ringGeometry = React.useMemo(
    () => (energyVariant === 'rings' ? new THREE.TorusGeometry(1.85, 0.045, 12, 96) : null),
    [energyVariant],
  );

  React.useEffect(() => () => shellGeometry.dispose(), [shellGeometry]);
  React.useEffect(() => () => coreGeometry.dispose(), [coreGeometry]);
  React.useEffect(() => () => ringGeometry?.dispose(), [ringGeometry]);

  const shellUniforms = React.useMemo<ShellUniforms>(
    () => ({
      uTime: { value: STATIC_TIME },
      uAmplitude: { value: settings.amplitude },
      uFrequency: { value: 2.1 },
      uFieldVariant: { value: FIELD_INDEX[energyVariant] },
      uEnvMap: { value: envMap },
      uColorCore: { value: palette.core.clone() },
      uColorRim: { value: palette.rim.clone() },
      uFresnelPower: { value: 2.4 },
      uEnvStrength: { value: settings.envStrength },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const coreUniforms = React.useMemo<CoreUniforms>(
    () => ({
      uTime: { value: STATIC_TIME },
      uColor: { value: palette.core.clone() },
      uStrength: { value: 0.72 },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  React.useEffect(() => {
    shellUniforms.uEnvMap.value = envMap;
  }, [shellUniforms, envMap]);

  React.useEffect(() => {
    shellUniforms.uColorCore.value.copy(palette.core);
    shellUniforms.uColorRim.value.copy(palette.rim);
    coreUniforms.uColor.value.copy(palette.core);
  }, [shellUniforms, coreUniforms, palette]);

  React.useEffect(() => {
    shellUniforms.uAmplitude.value = settings.amplitude;
    shellUniforms.uEnvStrength.value = settings.envStrength;
  }, [shellUniforms, settings]);

  // The displacement-formula switch — kept in sync the same way amplitude/envStrength are
  // above, without ever recompiling the shader.
  React.useEffect(() => {
    shellUniforms.uFieldVariant.value = FIELD_INDEX[energyVariant];
  }, [shellUniforms, energyVariant]);

  useFrame((state, delta) => {
    if (reduced) return;

    const dt = Math.min(delta, 0.05);
    const step = dt * settings.speed;
    shellUniforms.uTime.value += step;
    coreUniforms.uTime.value += step;

    // The ambient loop runs in BOTH modes: the scrub is layered over it, never instead of
    // it, so a parked scroll still leaves a living orb rather than a frozen prop.
    spin.current += dt * 0.12;
    const group = groupRef.current;

    const target = readProgress();
    if (target < 0) {
      // Standalone: today's behaviour, byte for byte. No camera, no uniform overrides.
      if (group) group.rotation.y = spin.current;
      return;
    }

    const goal = clampProgress(target);
    scrub.current = damp(scrub.current, goal, 9, dt);
    const p = scrub.current;

    // The orb CHARGES across the section: the noise displacement swells, the shell's
    // detail gets finer, the fresnel rim widens from a hairline into a full corona and the
    // inner core comes up from an ember to a star. All of it reverses on the way back.
    shellUniforms.uAmplitude.value = settings.amplitude * (0.55 + 1.35 * p);
    shellUniforms.uFrequency.value = progressTo(p, 2.1, 3.7);
    // Fresnel power is an EXPONENT: the lower it goes the wider and hotter the rim burns.
    // Taking it to ~1.25 while the core also brightens and bloom runs on top drives the
    // whole sphere to flat white by mid-scroll — the scrub is working but you cannot see
    // it. Stop well short so the silhouette stays readable the whole way through.
    shellUniforms.uFresnelPower.value = progressTo(p, 2.9, 2.0);
    shellUniforms.uEnvStrength.value = settings.envStrength * (0.7 + 0.9 * p);
    // Keep the core under 1.0: past that it clips to pure white and the bloom pass smears
    // the clipped area outward, erasing the displacement detail the scrub is meant to show.
    coreUniforms.uStrength.value = progressTo(p, 0.42, 0.92);

    if (group) {
      group.rotation.y = spin.current + p * Math.PI * 1.7;
      group.rotation.x = -0.42 * p;
    }

    // A slow dolly from "distant and dormant" to "filling the frame". Position only, then
    // re-aimed at the origin — the orb stays centred the whole way in.
    const camera = state.camera;
    camera.position.set(
      Math.sin(p * Math.PI) * 0.95,
      progressTo(p, 0.75, -0.25),
      progressTo(p, 6.1, 4.15),
    );
    camera.lookAt(0, 0, 0);

    // On a demand frameloop the damper would stall the moment the scroll stops, a hair
    // short of its target. Pull frames until it has actually arrived.
    if (Math.abs(goal - p) > 1e-4) state.invalidate();
  });

  return (
    <group ref={groupRef}>
      <mesh geometry={shellGeometry}>
        <shaderMaterial
          uniforms={shellUniforms}
          vertexShader={SHELL_VERTEX}
          fragmentShader={SHELL_FRAGMENT}
          transparent
          depthWrite={false}
          blending={THREE.AdditiveBlending}
          side={THREE.DoubleSide}
          // 'shell': a literal wireframe cage instead of a shaded surface, so the bright core
          // sitting inside it is genuinely visible through the gaps between the lines.
          wireframe={energyVariant === 'shell'}
        />
      </mesh>
      <mesh geometry={coreGeometry}>
        <shaderMaterial
          uniforms={coreUniforms}
          vertexShader={CORE_VERTEX}
          fragmentShader={CORE_FRAGMENT}
          transparent
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </mesh>
      {ringGeometry ? (
        <mesh geometry={ringGeometry} rotation={[1.18, 0.35, 0]}>
          <meshBasicMaterial
            color={palette.rim}
            transparent
            opacity={0.6}
            blending={THREE.AdditiveBlending}
            depthWrite={false}
            side={THREE.DoubleSide}
            toneMapped={false}
          />
        </mesh>
      ) : null}
    </group>
  );
}

export interface EnergySphereProps {
  /** Sizing/positioning for the canvas element. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Displacement, reflection strength and bloom. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: Intensity;
  /** Any CSS color. Drives the rim; the core is a brighter relative of it. Defaults to a violet. */
  color?: string;
  /** Forced frameloop override. Defaults to `true` (this scene animates continuously). */
  ambient?: boolean;
  /** Replaces the fallback shown before mount and when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to the canvas — without
   * it the poster behind a transparent canvas never retires and bleeds through the render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` drives the rim and studio `<Lightformer>`s, `accent`
   * re-hues the core swatch and the runtime env map, `density` moves the displacement/bloom
   * ladder, `speed` scales the noise and pulse rate, `background` sets the canvas clear colour,
   * and `variant` picks the orb's own form — `'plasma'` (default) | `'crystal'` | `'spikes'` |
   * `'shell'` | `'rings'` — see {@link EnergyVariant}. All optional — omit `params` and the
   * scene renders exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * A living orb of energy: a sphere displaced by simplex noise in the vertex shader with
 * fully rebuilt normals, a fresnel rim, plasma veins traced along a noise isoline, and a
 * glowing inner core — all lit by real reflections from a runtime `<CubeCamera>` probe.
 *
 * The environment it reflects is generated in code (a small equirect `DataTexture`), so
 * there is no HDRI, no file and no network. That texture is only bound as the scene
 * background while the cube probe renders, leaving the canvas itself transparent.
 * Under `prefers-reduced-motion` it renders a single fully-formed still frame.
 *
 * Drop it inside `<Scene3DStory>` and the scroll takes over: the orb charges as you
 * descend — displacement swells, the noise detail sharpens, the fresnel rim opens from a
 * hairline into a corona and the core lifts from ember to star — while the camera dollies
 * in from a distant, dormant framing. Scroll back and the whole charge runs in reverse.
 * Standing alone in a `<Hero3D>` it keeps exactly the ambient loop it always had.
 *
 * @example
 * // Centrepiece hero
 * <section className="relative h-[90vh]">
 *   <EnergySphere ariaLabel="Pulsing orb of light" />
 * </section>
 *
 * @example
 * // Scroll-scrubbed: the orb charges across the section
 * <Scene3DStory
 *   scene="EnergySphere"
 *   title="How the reactor spins up"
 *   steps={[
 *     { title: 'Cold', description: 'The core sits dark and still.' },
 *     { title: 'Ignition', description: 'Plasma veins crawl across the shell.' },
 *     { title: 'Critical', description: 'Full output, rim blazing.' },
 *   ]}
 * />
 *
 * @example
 * // Restrained, brand-tinted product accent
 * <div className="relative h-[50vh]">
 *   <EnergySphere intensity="subtle" color="#f59e0b" />
 * </div>
 *
 * @example
 * // Saturn-like: a small core orbited by a thin ring, instead of one large sphere.
 * <EnergySphere color="#f59e0b" params={{ variant: 'rings' }} />
 */
export function EnergySphere({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: EnergySphereProps) {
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
  // `scaleMotion` returns the ORIGINAL settings object when speed is 1, so the unparameterised
  // scene keeps the identity `<Orb>` used to receive and rebuilds nothing.
  const settings = React.useMemo(
    () => scaleMotion(SETTINGS[level] ?? SETTINGS.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  // `variant` doubles as the reserved tone name (consumed below, by `shiftBrandColor`) OR one of
  // this scene's own forms — never both. Unrecognised or absent (including the tone names
  // themselves) resolves to 'plasma', the original form, unchanged.
  const energyVariant = React.useMemo(() => pickVariant(variant, ENERGY_VARIANTS), [variant]);

  // Read HERE, outside the canvas: `<Canvas>` mounts its own reconciler and React context
  // does not cross that boundary, so the value has to travel down as a plain prop.
  const progress = useSceneProgress();

  const envTexture = React.useMemo(() => {
    const rim = new THREE.Color(brand);
    return createEnvTexture(
      shiftBrandColor(rim, 0.5, 0.7, 0.18, { accent, variant }),
      shiftBrandColor(rim, 0.0, 0.9, 0.55, { accent, variant }),
      shiftBrandColor(rim, 0.06, 0.6, 2.0, { accent, variant }),
    );
  }, [brand, accent, variant]);

  React.useEffect(() => () => envTexture.dispose(), [envTexture]);

  return (
    <R3FCanvas
      className={className}
      ariaLabel={ariaLabel}
      ambient={ambient}
      poster={poster}
      onReady={onReady}
      camera={{ position: [0, 0, 4.8], fov: 45, near: 0.1, far: 60 }}
    >
      <SceneBackground color={background} />
      {/* Bright bars placed outside the frustum: invisible on screen, but the probe sees
          them, so they become the specular streaks sliding across the shell. */}
      <Lightformer form="rect" intensity={3} color="#ffffff" position={[-6, 2, 2]} scale={[3, 7, 1]} />
      <Lightformer form="rect" intensity={2.2} color={brand} position={[6, -1.5, 2.5]} scale={[3, 6, 1]} />
      <Lightformer form="circle" intensity={2.6} color="#ffffff" position={[0, 6, -3]} scale={[4, 4, 1]} />
      <Lightformer form="rect" intensity={1.6} color={brand} position={[0, -5, -1]} scale={[7, 2, 1]} />

      <CubeCamera frames={4} resolution={128} near={0.1} far={40} envMap={envTexture}>
        {(texture) => (
          <Orb
            envMap={texture}
            settings={settings}
            color={brand}
            accent={accent}
            variant={variant}
            energyVariant={energyVariant}
            reduced={reduced}
            progress={progress}
          />
        )}
      </CubeCamera>

      <EffectComposer multisampling={0} frameBufferType={THREE.HalfFloatType}>
        <Bloom
          intensity={settings.bloom}
          luminanceThreshold={0.25}
          luminanceSmoothing={0.5}
          mipmapBlur
          radius={0.72}
        />
      </EffectComposer>
    </R3FCanvas>
  );
}

export default EnergySphere;
