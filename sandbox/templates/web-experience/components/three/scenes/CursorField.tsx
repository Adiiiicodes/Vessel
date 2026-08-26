'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame } from '@react-three/fiber';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import { clampProgress, progressTo, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { resolveSceneParams, scaleMotion, type SceneParams } from '../scene-params';
import { SceneBackground, shiftBrandColor } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

type Intensity = 'subtle' | 'medium' | 'high';

interface FieldSettings {
  /** Particle count. Every particle is one GPU point — no per-frame CPU work. */
  count: number;
  /** How far the curl field pushes a particle from its home position, in world units. */
  swirl: number;
  /** Base point size in pixels at the reference depth. */
  size: number;
  /** Peak displacement caused by the cursor, in world units. */
  push: number;
  /** Overall opacity. */
  opacity: number;
}

const SETTINGS: Record<Intensity, FieldSettings> = {
  subtle: { count: 6000, swirl: 0.85, size: 9, push: 0.9, opacity: 0.55 },
  medium: { count: 12000, swirl: 1.25, size: 11, push: 1.35, opacity: 0.7 },
  high: { count: 20000, swirl: 1.7, size: 13, push: 1.9, opacity: 0.85 },
};

/** Rate-like budget fields `params.speed` scales. Never `count` — that is `density`'s job. */
const MOTION_KEYS = ['swirl', 'push'] as const;

/**
 * The field's spatial distribution AND base motion — `params.variant`. Unlike the reserved tone
 * names, these change where points start and how they move at rest, not just the palette; the
 * cursor repulsion and touch-disable behaviour below is identical for all four.
 *
 * - `'flow'` (default) — the original scattered flat disc, unchanged: points curl ambiently and
 *   part around the cursor.
 * - `'grid'` — points start from a jittered grid lattice instead of a scatter, then the same
 *   curl/cursor terms apply on top — a more ordered, "grid coming alive" base look.
 * - `'orbit'` — points fill a spherical volume that continuously orbits its centre (rotating
 *   around the Y axis in the vertex shader), with the cursor perturbing the orbit locally.
 * - `'burst'` — points are arranged along radial spokes and a strong baseline outward flow term
 *   cycles their radius from the centre outward, wrapping back once they clear the field's
 *   footprint — a starburst rather than an ambient swirl — with curl/cursor layered on top.
 */
type CursorVariant = 'flow' | 'grid' | 'orbit' | 'burst';

const CURSOR_VARIANTS: readonly CursorVariant[] = ['flow', 'grid', 'orbit', 'burst'];

/** `CursorVariant` -> the `uVariant` index the vertex shader's base-motion branch reads. */
const VARIANT_INDEX: Record<CursorVariant, number> = { flow: 0, grid: 1, orbit: 2, burst: 3 };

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

/** Ashima simplex noise (289 variant). Self-contained, no chunk collisions. */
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
`;

const VERTEX_SHADER = /* glsl */ `
attribute float aSeed;
attribute float aScale;

uniform float uTime;
uniform vec2 uPointer;
uniform float uPointerStrength;
uniform float uPointerRadius;
uniform float uSwirl;
uniform float uSize;
uniform float uPixelRatio;
uniform float uProgress;
uniform int uVariant;

varying float vGlow;
varying float vSeed;

${NOISE_GLSL}

/**
 * Curl of a scalar potential in 2D: velocity = (dP/dy, -dP/dx).
 * Divergence-free by construction, which is what makes the drift look like real flow
 * instead of particles piling into sinks.
 */
vec2 curl2(vec2 p, float t) {
  float e = 0.09;
  float ny1 = snoise(vec3(p.x, p.y + e, t));
  float ny0 = snoise(vec3(p.x, p.y - e, t));
  float nx1 = snoise(vec3(p.x + e, p.y, t));
  float nx0 = snoise(vec3(p.x - e, p.y, t));
  return vec2(ny1 - ny0, -(nx1 - nx0));
}

void main() {
  vec3 pos = position;

  // Variant-specific BASE motion, applied to the raw seed position before the shared curl/scroll/
  // cursor stack below — every variant still gets the full interactive layer on top of this.
  // 'flow' (0) and 'grid' (1) add nothing here: 'flow' is the original field untouched, and
  // 'grid' only changes where points START (see the CPU-side distribution), not how they move.
  if (uVariant == 2) {
    // 'orbit': continuously rotate each particle around the Y axis, at a rate that varies
    // slightly per particle via aSeed so the volume orbits as a living swarm rather than one
    // rigid, synchronised disc. Scaled by uSwirl so 'density' and 'speed' both pace it, exactly
    // NOTE: never use backticks in this comment block — it lives inside a JS template
    // literal, so a backtick here terminates the shader string and breaks the build.
    // as they already pace the ambient curl below.
    float orbitAngle = uTime * uSwirl * (0.14 + aSeed * 0.22);
    float oc = cos(orbitAngle);
    float os = sin(orbitAngle);
    vec2 xz = pos.xz;
    pos.x = xz.x * oc - xz.y * os;
    pos.z = xz.x * os + xz.y * oc;
  } else if (uVariant == 3) {
    // 'burst': cycle each particle's radius outward along its own ray from the centre, wrapping
    // back to the origin once it clears the field's footprint — a continuous outward flow, on
    // top of which the curl/cursor terms below still apply.
    float baseRadius = length(pos.xy);
    vec2 rayDir = baseRadius > 1e-4 ? pos.xy / baseRadius : vec2(1.0, 0.0);
    float maxRadius = 7.4;
    float phase = fract(baseRadius / maxRadius + uTime * uSwirl * 0.06 + aSeed * 0.25);
    pos.xy = rayDir * (phase * maxRadius);
  }

  // Ambient drift. Present on every device, cursor or not.
  vec2 flow = curl2(pos.xy * 0.22, uTime * 0.12 + aSeed * 0.4);
  pos.xy += flow * uSwirl;
  pos.z += sin(uTime * 0.5 + aSeed * 6.2831853) * 0.3;

  // Scroll sweep. uProgress is pinned at 0 unless a <Scene3DStory> is driving the scene, so
  // a standalone hero takes the branch not at all and renders exactly the field above. The
  // condition is on a uniform, so it is coherent across the draw and effectively free.
  if (uProgress > 0.0) {
    // Each particle drifts along X at its own rate: the disc shears into streaks rather
    // than sliding across as one rigid sheet. Depth opens at the same time, so the field
    // stops being a plate and becomes a volume you are moving into.
    pos.x += uProgress * (aSeed * 3.6 - 1.3);
    pos.y += uProgress * (0.85 - aSeed * 1.5);
    pos.z += uProgress * (aSeed * 2.2 - 0.7);

    // A second, finer and faster curl octave layered over the base flow: as the section
    // plays the smooth drift roughens into turbulence.
    vec2 gust = curl2(pos.xy * 0.58 + vec2(4.7, -2.3), uTime * 0.26 + aSeed * 1.7);
    pos.xy += gust * uSwirl * uProgress * 1.05;
  }

  // Cursor repulsion with a gaussian falloff, guarded against the singularity at r = 0.
  // Deliberately applied AFTER the sweep, on the swept position: the pointer keeps parting
  // the field wherever the field has actually got to, which is the scene's whole identity.
  vec2 toPoint = pos.xy - uPointer;
  float dist = length(toPoint);
  float safeDist = max(dist, 1e-4);
  float radius = max(uPointerRadius, 1e-3);
  float influence = exp(-(dist * dist) / (radius * radius));
  pos.xy += (toPoint / safeDist) * influence * uPointerStrength;

  vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mvPosition;

  float depth = max(-mvPosition.z, 0.1);
  gl_PointSize = clamp(uSize * aScale * uPixelRatio * (10.0 / depth) * (1.0 + uProgress * 0.3), 1.0, 64.0);

  vGlow = influence;
  vSeed = aSeed;
}
`;

const FRAGMENT_SHADER = /* glsl */ `
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform float uOpacity;
uniform float uProgress;

varying float vGlow;
varying float vSeed;

void main() {
  // Round, soft-edged sprite drawn procedurally — no texture needed.
  vec2 offset = gl_PointCoord - 0.5;
  float rSq = dot(offset, offset) * 4.0;
  if (rSq > 1.0) discard;

  float falloff = pow(1.0 - rSq, 2.0);
  vec3 color = mix(uColorA, uColorB, fract(vSeed));

  // Particles caught in the cursor's wake flare toward the highlight colour.
  color = mix(color, uColorB, clamp(vGlow, 0.0, 1.0) * 0.85);

  // The scroll lifts the whole field toward the highlight too, so the section brightens as
  // it plays. Zero when standalone, so this line is a no-op for a plain hero.
  color = mix(color, uColorB, uProgress * 0.4);

  float alpha = falloff * uOpacity * (0.45 + 0.55 * clamp(vGlow, 0.0, 1.0)) * (1.0 + uProgress * 0.35);

  gl_FragColor = vec4(color, clamp(alpha, 0.0, 1.0));
}
`;

type FieldUniforms = {
  uTime: THREE.IUniform<number>;
  uPointer: THREE.IUniform<THREE.Vector2>;
  uPointerStrength: THREE.IUniform<number>;
  uPointerRadius: THREE.IUniform<number>;
  uSwirl: THREE.IUniform<number>;
  uSize: THREE.IUniform<number>;
  uPixelRatio: THREE.IUniform<number>;
  uColorA: THREE.IUniform<THREE.Color>;
  uColorB: THREE.IUniform<THREE.Color>;
  uOpacity: THREE.IUniform<number>;
  uProgress: THREE.IUniform<number>;
  uVariant: THREE.IUniform<number>;
};

/** A pleasing non-zero start time, so the reduced-motion still frame is already "in motion". */
const STATIC_TIME = 11.2;

/**
 * Sentinel returned by the progress reader when there is no surrounding `<Scene3DStory>`.
 * Real progress is always 0..1, so a negative reading is an unambiguous "standalone" — and
 * it lets the frame loop bail out BEFORE it touches the camera or `uProgress`, which is what
 * keeps a plain `<Hero3D>` identical to what it rendered before this scene learned to scrub.
 */
const NO_STORY = -1;

/** Framerate-independent approach toward a target. `lambda` is roughly "e-folds per second". */
function damp(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

/**
 * Narrow the frame's camera to a perspective one, or `null`.
 *
 * The pointer mapping below needs the camera's own fov/aspect rather than `state.viewport`:
 * viewport is only recomputed on resize, so once the scroll has dollied the camera it is
 * stale and the cursor would repel the field at the wrong place.
 */
function asPerspective(camera: THREE.Camera): THREE.PerspectiveCamera | null {
  const candidate = camera as THREE.PerspectiveCamera;
  return candidate.isPerspectiveCamera ? candidate : null;
}

/**
 * True on devices with a real hovering pointer. On touch the cursor term is disabled and
 * the field falls back to its ambient curl drift, which is the whole scene minus the
 * interaction — never a dead canvas.
 */
function useHasHover(): boolean {
  const [hasHover, setHasHover] = React.useState(false);

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const query = window.matchMedia('(hover: hover) and (pointer: fine)');
    setHasHover(query.matches);

    const handleChange = (event: MediaQueryListEvent) => setHasHover(event.matches);

    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', handleChange);
      return () => query.removeEventListener('change', handleChange);
    }

    query.addListener(handleChange);
    return () => query.removeListener(handleChange);
  }, []);

  return hasHover;
}

interface ParticlesProps {
  settings: FieldSettings;
  color: string;
  /** `params.accent` — re-hues the highlight swatch `shiftBrandColor` derives from `color`. */
  accent?: string;
  /** `params.variant` — the reserved saturation names, applied to both swatches. */
  variant?: string;
  /** `params.variant` resolved to the scene's own spatial distribution. */
  distribution: CursorVariant;
  reduced: boolean;
  interactive: boolean;
  /** Scroll progress from the surrounding story, or `null` when the field stands alone. */
  progress: MotionValue<number> | null;
}

function Particles({
  settings,
  color,
  accent,
  variant,
  distribution,
  reduced,
  interactive,
  progress,
}: ParticlesProps) {
  // Sampled in `useFrame`, never subscribed to in React — a scroll must not re-render a
  // 20k-point field. The invalidate hook keeps an on-demand canvas painting as it moves.
  const readProgress = useProgressReader(progress, NO_STORY);
  useInvalidateOnProgress(progress);

  /** Damped copy of the scroll position, so wheel steps arrive as a glide. */
  const scrub = React.useRef(0);

  const palette = React.useMemo(() => {
    const a = new THREE.Color(color);
    return { a, b: shiftBrandColor(a, 0.12, 0.75, 1.7, { accent, variant }) };
  }, [color, accent, variant]);

  const geometry = React.useMemo(() => {
    const rng = makeRng(0x9e3779b9);
    const { count } = settings;
    const positions = new Float32Array(count * 3);
    const seeds = new Float32Array(count);
    const scales = new Float32Array(count);

    if (distribution === 'orbit') {
      // A filled sphere: a random direction off a cube-jittered vector, normalised, then pushed
      // out by a cube-root radius so the VOLUME — not just the surface — is uniformly dense. The
      // vertex shader's uVariant branch spins this whole volume around the Y axis continuously.
      for (let i = 0; i < count; i += 1) {
        let dx = rng() * 2 - 1;
        let dy = rng() * 2 - 1;
        let dz = rng() * 2 - 1;
        let len = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (len < 1e-5) {
          dx = 0;
          dy = 1;
          dz = 0;
          len = 1;
        }
        const radius = Math.cbrt(rng()) * 6.2;
        positions[i * 3] = (dx / len) * radius;
        positions[i * 3 + 1] = (dy / len) * radius;
        positions[i * 3 + 2] = (dz / len) * radius;

        seeds[i] = rng();
        scales[i] = 0.45 + rng() * 0.9;
      }
    } else if (distribution === 'grid') {
      // A jittered lattice instead of a scatter: reads as a structured "data field" rather than
      // a cloud. The footprint and the 0.62 vertical compression match the disc's own, so the
      // field occupies the same frame as every other variant.
      const aspect = 0.62;
      const halfWidth = 7.4;
      const halfHeight = 7.4 * aspect;
      const cols = Math.max(1, Math.round(Math.sqrt(count / aspect)));
      const rows = Math.max(1, Math.ceil(count / cols));
      const cellW = (halfWidth * 2) / cols;
      const cellH = (halfHeight * 2) / rows;
      let i = 0;
      for (let gy = 0; gy < rows && i < count; gy += 1) {
        for (let gx = 0; gx < cols && i < count; gx += 1) {
          positions[i * 3] = -halfWidth + cellW * (gx + 0.5) + (rng() - 0.5) * cellW * 0.7;
          positions[i * 3 + 1] = -halfHeight + cellH * (gy + 0.5) + (rng() - 0.5) * cellH * 0.7;
          positions[i * 3 + 2] = (rng() - 0.5) * 3.2;

          seeds[i] = rng();
          scales[i] = 0.45 + rng() * 0.9;
          i += 1;
        }
      }
    } else if (distribution === 'burst') {
      // Radial spokes: a fixed number of rays fanning out from the centre, each carrying many
      // particles at varied radii — reads as a starburst rather than a filled disc. The radius
      // assigned here doubles as the vertex shader's per-particle phase seed (see uVariant), so
      // the flow already looks mid-cycle on the very first frame instead of igniting from a
      // single point all at once.
      const rays = 42;
      for (let i = 0; i < count; i += 1) {
        const ray = i % rays;
        const angle = (ray / rays) * Math.PI * 2 + (rng() - 0.5) * 0.08;
        const radius = rng() * 7.4;

        positions[i * 3] = Math.cos(angle) * radius;
        positions[i * 3 + 1] = Math.sin(angle) * radius * 0.62;
        positions[i * 3 + 2] = (rng() - 0.5) * 3.2;

        seeds[i] = rng();
        scales[i] = 0.45 + rng() * 0.9;
      }
    } else {
      // 'flow' (default): today's flat disc, unchanged. sqrt keeps it uniformly dense instead of
      // clumping at the centre.
      for (let i = 0; i < count; i += 1) {
        const radius = Math.sqrt(rng()) * 7.4;
        const angle = rng() * Math.PI * 2;

        positions[i * 3] = Math.cos(angle) * radius;
        positions[i * 3 + 1] = Math.sin(angle) * radius * 0.62;
        positions[i * 3 + 2] = (rng() - 0.5) * 3.2;

        seeds[i] = rng();
        scales[i] = 0.45 + rng() * 0.9;
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 1));
    geo.setAttribute('aScale', new THREE.BufferAttribute(scales, 1));
    // The shader moves points well outside their authored bounds, so frustum culling
    // would pop the whole field out of view. A generous manual sphere avoids that.
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 14);
    return geo;
  }, [settings, distribution]);

  React.useEffect(() => () => geometry.dispose(), [geometry]);

  const uniforms = React.useMemo<FieldUniforms>(
    () => ({
      uTime: { value: STATIC_TIME },
      uPointer: { value: new THREE.Vector2(0, 0) },
      uPointerStrength: { value: 0 },
      uPointerRadius: { value: 1.9 },
      uSwirl: { value: settings.swirl },
      uSize: { value: settings.size },
      uPixelRatio: { value: 1 },
      uColorA: { value: palette.a.clone() },
      uColorB: { value: palette.b.clone() },
      uOpacity: { value: settings.opacity },
      uProgress: { value: 0 },
      uVariant: { value: VARIANT_INDEX[distribution] },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  React.useEffect(() => {
    uniforms.uColorA.value.copy(palette.a);
    uniforms.uColorB.value.copy(palette.b);
  }, [uniforms, palette]);

  React.useEffect(() => {
    uniforms.uSwirl.value = settings.swirl;
    uniforms.uSize.value = settings.size;
    uniforms.uOpacity.value = settings.opacity;
  }, [uniforms, settings]);

  React.useEffect(() => {
    uniforms.uVariant.value = VARIANT_INDEX[distribution];
  }, [uniforms, distribution]);

  useFrame((state, delta) => {
    const step = Math.min(delta, 0.05);
    uniforms.uPixelRatio.value = state.gl.getPixelRatio();

    if (!reduced) {
      uniforms.uTime.value += step;
    }

    // Exponential smoothing, framerate-independent. Everything here mutates refs.
    const smoothing = 1 - Math.pow(0.0015, step);
    const targetStrength = interactive && !reduced ? settings.push : 0;
    uniforms.uPointerStrength.value += (targetStrength - uniforms.uPointerStrength.value) * smoothing;

    // The scroll sweep is layered UNDER the cursor, never in place of it: the field still
    // parts around the pointer at every point of the story.
    const target = reduced ? NO_STORY : readProgress();
    if (target >= 0) {
      const goal = clampProgress(target);
      scrub.current = damp(scrub.current, goal, 9, step);
      uniforms.uProgress.value = scrub.current;

      // Pure translation, no rotation: the pointer mapping below only holds for an
      // axis-aligned camera, and keeping it exact is worth more than a tilt.
      const camera = state.camera;
      camera.position.set(
        progressTo(scrub.current, -1.0, 1.6),
        progressTo(scrub.current, -0.5, 0.85),
        progressTo(scrub.current, 10.6, 6.1),
      );

      // On a demand frameloop the damper would stall a hair short once scrolling stops.
      if (Math.abs(goal - scrub.current) > 1e-4) state.invalidate();
    }

    if (interactive) {
      // Where the pointer lands on the z = 0 plane. Derived from the camera rather than
      // `state.viewport` so a dollied camera still aims true; with the authored camera at
      // (0, 0, 9) this is arithmetically the same value viewport would have given.
      const perspective = asPerspective(state.camera);
      let halfWidth = state.viewport.width * 0.5;
      let halfHeight = state.viewport.height * 0.5;
      let originX = 0;
      let originY = 0;

      if (perspective) {
        const distance = Math.max(Math.abs(perspective.position.z), 1e-3);
        halfHeight = Math.tan((perspective.fov * Math.PI) / 360) * distance;
        halfWidth = halfHeight * perspective.aspect;
        originX = perspective.position.x;
        originY = perspective.position.y;
      }

      const targetX = originX + state.pointer.x * halfWidth;
      const targetY = originY + state.pointer.y * halfHeight;
      const pointer = uniforms.uPointer.value;
      pointer.x += (targetX - pointer.x) * smoothing;
      pointer.y += (targetY - pointer.y) * smoothing;
    }
  });

  return (
    <points geometry={geometry} frustumCulled={false}>
      <shaderMaterial
        uniforms={uniforms}
        vertexShader={VERTEX_SHADER}
        fragmentShader={FRAGMENT_SHADER}
        transparent
        depthWrite={false}
        blending={THREE.AdditiveBlending}
      />
    </points>
  );
}

export interface CursorFieldProps {
  /** Sizing/positioning for the canvas element. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Particle count, drift amplitude and cursor force. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: Intensity;
  /** Any CSS color. The base particle colour; highlights are derived from it. Defaults to a sky blue. */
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
   * Brand + theme parameters. `primary` drives the base particle colour, `accent` re-hues the
   * highlight swatch, `density` moves the particle-count ladder, `speed` scales the swirl,
   * cursor push and the `'orbit'`/`'burst'` base-motion rate, `background` sets the canvas clear
   * colour, and `variant` picks the field's spatial distribution and base motion: `'flow'`
   * (default, a flat scattered disc drifting on curl noise alone), `'grid'` (the same curl/cursor
   * behaviour, but starting from a jittered structured lattice instead of a scatter), `'orbit'`
   * (a filled spherical volume that continuously orbits its centre) or `'burst'` (points on
   * radial spokes with a strong baseline outward flow, cycling from the centre out). All
   * optional — omit `params` and the scene renders exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * A field of thousands of points swimming through a divergence-free curl-noise flow, which
 * parts around the cursor and closes back in behind it. Everything — the flow, the
 * repulsion, the round sprite, the size attenuation — happens on the GPU, so the particle
 * count costs nothing on the main thread and there is no per-particle CPU loop.
 *
 * Positions come from a seeded PRNG, so the layout is identical on every render. On touch
 * devices (`hover: none`) the cursor term is switched off and the ambient drift carries the
 * scene on its own. Under `prefers-reduced-motion` it renders a single still frame.
 *
 * Drop it inside `<Scene3DStory>` and the scroll sweeps the field: the particles shear away
 * along their own axes, the smooth drift roughens into a second, faster turbulence and the
 * camera pushes in from a wide framing to sit inside the swarm — all while the cursor keeps
 * parting it exactly as it does in a hero. Standing alone the sweep is switched off entirely.
 *
 * `params.variant` swaps where points start and how they move at rest, not just the palette:
 * `'flow'` (default) is the scattered curl-noise disc above; `'grid'` starts from a jittered
 * lattice instead of a scatter; `'orbit'` fills a sphere that continuously orbits its centre;
 * `'burst'` sends points outward along radial spokes in a repeating starburst. The cursor
 * repulsion and touch-disable behaviour is identical across all four.
 *
 * @example
 * // Interactive hero backdrop
 * <section className="relative h-[80vh]">
 *   <CursorField ariaLabel="Particles reacting to the pointer" />
 * </section>
 *
 * @example
 * // Scroll-scrubbed, and still cursor-reactive
 * <Scene3DStory
 *   scene="CursorField"
 *   title="Signal, end to end"
 *   steps={[
 *     { title: 'Captured', description: 'Every event lands in one stream.' },
 *     { title: 'Enriched', description: 'The stream picks up context in flight.' },
 *     { title: 'Delivered', description: 'It arrives where the decision is made.' },
 *   ]}
 * />
 *
 * @example
 * // Dense and vivid
 * <div className="relative h-[70vh]">
 *   <CursorField intensity="high" color="#f472b6" />
 * </div>
 *
 * @example
 * // An orbiting swarm instead of the flat default field
 * <CursorField params={{ primary: '#a855f7', variant: 'orbit' }} />
 */
export function CursorField({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: CursorFieldProps) {
  const reduced = usePrefersReducedMotion();
  const hasHover = useHasHover();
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
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#38bdf8' });
  // `scaleMotion` returns the ORIGINAL settings object when speed is 1, so the unparameterised
  // scene keeps the identity `<Particles>` used to receive and rebuilds nothing.
  const settings = React.useMemo(
    () => scaleMotion(SETTINGS[level] ?? SETTINGS.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const distribution = pickVariant(variant, CURSOR_VARIANTS);

  // Read HERE, outside the canvas: `<Canvas>` mounts its own reconciler and React context
  // does not cross that boundary, so the value has to travel down as a plain prop.
  const progress = useSceneProgress();

  return (
    <R3FCanvas
      className={className}
      ariaLabel={ariaLabel}
      ambient={ambient}
      poster={poster}
      onReady={onReady}
      camera={{ position: [0, 0, 9], fov: 55, near: 0.1, far: 60 }}
    >
      <SceneBackground color={background} />
      <Particles
        settings={settings}
        color={brand}
        accent={accent}
        variant={variant}
        distribution={distribution}
        reduced={reduced}
        interactive={hasHover}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default CursorField;
