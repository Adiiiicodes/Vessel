'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '../R3FCanvas';
import { usePrefersReducedMotion } from '../usePrefersReducedMotion';
import { clampProgress, useProgressReader, useSceneProgress } from '../scene-progress';
import { useInvalidateOnProgress } from '../scene-progress-frame';
import { resolveSceneParams, scaleMotion, type SceneParams } from '../scene-params';
import { SceneBackground, createSwatchFactory } from '../scene-params-three';
import { pickVariant } from '../scene-variant';

/** Motion + cost budget. `subtle` is calm and cheap, `high` is showy and heavier. */
type SceneIntensity = 'subtle' | 'medium' | 'high';

interface Budget {
  readonly speed: number;
  readonly scale: number;
  readonly glow: number;
  readonly grain: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { speed: 0.045, scale: 1.35, glow: 0.4, grain: 0.018 },
  medium: { speed: 0.085, scale: 1.75, glow: 0.72, grain: 0.028 },
  high: { speed: 0.16, scale: 2.3, glow: 1.0, grain: 0.04 },
};

/** Rate-like budget field `params.speed` scales. `scale`, `glow` and `grain` are visual magnitudes, not rates. */
const MOTION_KEYS = ['speed'] as const;

/**
 * The field's spatial character — `params.variant`. Unlike the reserved tone names, these change
 * the COMPOSITION the fbm runs through (see the branch at the top of `main()` in the shader
 * below), not just the palette, so each one reads as a genuinely different field rather than a
 * recolour of the same one.
 *
 * - `'flow'` (default) — the original diagonal drifting fbm, unchanged.
 * - `'waves'` — stretched long and banded with a travelling sine term: horizontal, ribbon-like
 *   colour bands rather than an isotropic blob field.
 * - `'aurora'` — sampled tall and thin with a darker base and bright vertical streaks: curtains
 *   of light rather than a blob field.
 * - `'mesh'` — a gentler warp and sharper edges: a handful of large, distinct, soft-edged colour
 *   regions — a Stripe/Linear-style mesh gradient — rather than a fine liquid blend.
 */
type GradientVariant = 'flow' | 'waves' | 'aurora' | 'mesh';
const GRADIENT_VARIANTS: readonly GradientVariant[] = ['flow', 'waves', 'aurora', 'mesh'];

/** Index fed to the shader as `uVariant` — cheaper and simpler than a string uniform. */
const VARIANT_INDEX: Record<GradientVariant, number> = {
  flow: 0,
  waves: 1,
  aurora: 2,
  mesh: 3,
};

/**
 * Where the loop starts. Non-zero so a reduced-motion viewer — who only ever sees this one
 * instant — gets an interesting, well-mixed field instead of the flat noise at t = 0.
 */
const START_TIME = 7.4;

/**
 * How far the scroll fast-forwards the flow, in shader-time units, from one end of a
 * `<Scene3DStory>` to the other. Large enough that the field is unrecognisably re-mixed by the
 * end; the ambient drift keeps running underneath it, so the two blend rather than fight.
 */
const SCRUB_TIME = 9;

/** Hue rotation between the opening palette and the closing one, in turns. */
const SCRUB_HUE = 0.34;

const VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;

  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/**
 * Ashima Arts / Stefan Gustavson 3D simplex noise, inlined so the scene owns every line of
 * GLSL it runs. Layered into an fBm and then domain-warped twice, which is what turns a
 * plain noise field into slow, liquid colour flow.
 */
const FRAGMENT_SHADER = /* glsl */ `
  uniform float uTime;
  uniform float uAspect;
  uniform float uScale;
  uniform float uGlow;
  uniform float uGrain;
  uniform float uProgress;
  uniform int uVariant;
  uniform vec3 uColorA;
  uniform vec3 uColorB;
  uniform vec3 uColorC;
  uniform vec3 uColorD;
  uniform vec3 uColorA2;
  uniform vec3 uColorB2;
  uniform vec3 uColorC2;
  uniform vec3 uColorD2;

  varying vec2 vUv;

  vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec4 mod289(vec4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
  vec4 permute(vec4 x) { return mod289(((x * 34.0) + 1.0) * x); }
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

    vec3 x1 = x0 - i1 + C.xxx;
    vec3 x2 = x0 - i2 + C.yyy;
    vec3 x3 = x0 - D.yyy;

    i = mod289(i);
    vec4 p = permute(permute(permute(
               i.z + vec4(0.0, i1.z, i2.z, 1.0))
             + i.y + vec4(0.0, i1.y, i2.y, 1.0))
             + i.x + vec4(0.0, i1.x, i2.x, 1.0));

    float n_ = 0.142857142857;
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

  float fbm(vec3 p) {
    float value = 0.0;
    float amplitude = 0.5;
    for (int i = 0; i < 4; i++) {
      value += amplitude * snoise(p);
      p *= 2.02;
      amplitude *= 0.5;
    }
    return value;
  }

  void main() {
    // Scroll progress: 0 is the ambient field exactly as it renders standalone, 1 is the far
    // end of the story. Every term below is written so that uProgress = 0 cancels out.
    float prog = clamp(uProgress, 0.0, 1.0);

    vec2 centered = (vUv - 0.5) * vec2(uAspect, 1.0);
    float scale = uScale * (1.0 + prog * 0.6);

    // params.variant lives here: the branch remaps the same centred UV into a different
    // coordinate space and tunes a few shared knobs BEFORE any of it reaches the fbm, so the
    // SAME noise machinery reads as a genuinely different composition rather than a recoloured
    // one. uVariant == 0 (flow) touches none of these and falls straight through to the
    // original field, unchanged.
    vec2 p = centered * scale;
    float band = 0.0;
    float warpMul = 1.0;
    float ridgePow = 3.0;
    float edgeSoft = 1.0;
    float darken = 0.0;

    if (uVariant == 1) {
      // waves: stretched long and thin along x, plus a travelling band term riding the first
      // warp layer, so the field reads as horizontal ribbons rather than an isotropic blob.
      p = vec2(centered.x * scale * 0.55, centered.y * scale * 1.7);
      band = sin(centered.x * 3.1 + uTime * 0.5) * 0.35;
    } else if (uVariant == 2) {
      // aurora: sampled tall and thin (barely any horizontal variation, lots of vertical) plus
      // a static vertical streak term and a darker base -- curtains of light, not a blob field.
      p = vec2(centered.x * scale * 1.9, centered.y * scale * 0.35);
      band = sin(centered.x * 5.5) * 0.5;
      darken = 0.32;
    } else if (uVariant == 3) {
      // mesh: a gentler warp (warpMul below) plus a sharper ridge/edge curve -- fewer, larger,
      // more defined colour fields instead of a fine liquid blend.
      p = centered * scale * 0.65;
      warpMul = 0.35;
      ridgePow = 6.0;
      edgeSoft = 0.35;
    }
    // The field both zooms in and travels sideways, so the scroll reads as movement THROUGH
    // the colour rather than a crossfade on top of it.
    p += vec2(prog * 1.7, prog * -0.95);
    float t = uTime;

    // Two rounds of domain warping: each layer is displaced by the one before it. warpMul
    // softens that displacement for mesh, which is what turns the liquid warp into distinct,
    // soft-edged colour regions instead of fewer raw octaves.
    float w1 = fbm(vec3(p * 1.15, t * 0.6)) + band;
    float w2 = fbm(vec3(p + vec2(w1 * 0.9 + 5.2, w1 * 0.65 + 1.3) * warpMul, t * 0.45));
    float w3 = fbm(vec3(p * 0.62 + vec2(w2 * 1.45 + 9.1, -w2 * 1.15 - 3.7) * warpMul, -t * 0.35));

    float mixB = smoothstep(-0.62 * edgeSoft, 0.78 * edgeSoft, w2);
    float mixC = smoothstep(-0.52 * edgeSoft, 0.9 * edgeSoft, w3);
    float ridge = pow(clamp(w1 * 0.5 + 0.5, 0.0, 1.0), ridgePow);

    // Travel the whole palette from its opening stops to the closing ones.
    vec3 cA = mix(uColorA, uColorA2, prog);
    vec3 cB = mix(uColorB, uColorB2, prog);
    vec3 cC = mix(uColorC, uColorC2, prog);
    vec3 cD = mix(uColorD, uColorD2, prog);
    float glow = uGlow * (1.0 + prog * 0.5);

    vec3 color = mix(cA, cB, mixB);
    color = mix(color, cC, mixC * 0.82);
    // Clamped: the progress-boosted glow can exceed 1, and an out-of-range mix would
    // extrapolate past the highlight stop into clipped white.
    color = mix(color, cD, clamp(ridge * glow, 0.0, 1.0));
    // aurora's darker base: everywhere except the bright streaks themselves dims down.
    color *= (1.0 - darken * (1.0 - ridge));

    // A soft light band riding the first warp, which reads as sheen across the flow.
    float sheen = smoothstep(0.34, 0.0, abs(w2 - 0.12));
    color += cD * sheen * 0.16 * glow;

    float radius = length(centered);
    float vignette = smoothstep(1.18, 0.22, radius);
    color *= mix(0.7, 1.0, vignette);

    // Hash grain breaks up the banding that large smooth gradients show on 8-bit displays.
    float grain = fract(sin(dot(vUv, vec2(12.9898, 78.233)) * 437.5453) * 43758.5453);
    color += (grain - 0.5) * uGrain;

    gl_FragColor = vec4(color, mix(0.88, 1.0, vignette));

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

type GradientUniforms = {
  uTime: THREE.IUniform<number>;
  uAspect: THREE.IUniform<number>;
  uScale: THREE.IUniform<number>;
  uGlow: THREE.IUniform<number>;
  uGrain: THREE.IUniform<number>;
  uProgress: THREE.IUniform<number>;
  uVariant: THREE.IUniform<number>;
  uColorA: THREE.IUniform<THREE.Color>;
  uColorB: THREE.IUniform<THREE.Color>;
  uColorC: THREE.IUniform<THREE.Color>;
  uColorD: THREE.IUniform<THREE.Color>;
  uColorA2: THREE.IUniform<THREE.Color>;
  uColorB2: THREE.IUniform<THREE.Color>;
  uColorC2: THREE.IUniform<THREE.Color>;
  uColorD2: THREE.IUniform<THREE.Color>;
};

interface Palette {
  readonly a: THREE.Color;
  readonly b: THREE.Color;
  readonly c: THREE.Color;
  readonly d: THREE.Color;
}

/**
 * Derive a four-stop analogous palette plus a bright highlight from a single brand colour.
 *
 * `hueShift` rotates the whole set around the wheel — 0 is the palette the scene opens on,
 * and a non-zero shift gives the palette a `<Scene3DStory>` scrub travels *to*. `accent` and
 * `variant` come from `SceneParams`: `createSwatchFactory` pulls the hue-SHIFTED swatches
 * toward the accent hue and leaves the on-brand ones alone, and applies the reserved tone
 * variants. With neither supplied it reproduces the hand-rolled `at()` this palette used to
 * declare, bit for bit.
 */
function buildPalette(color: string, hueShift = 0, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    a: at(-0.06 + hueShift, hsl.s * 0.9 + 0.1, 0.12),
    b: at(0 + hueShift, hsl.s + 0.1, 0.42),
    c: at(0.11 + hueShift, hsl.s + 0.18, 0.56),
    d: at(0.05 + hueShift, hsl.s * 0.5 + 0.22, 0.86),
  };
}

interface ContentsProps {
  budget: Budget;
  palette: Palette;
  paletteEnd: Palette;
  variant: GradientVariant;
  reduced: boolean;
  /** Scroll progress from a surrounding `<Scene3DStory>`, or `null` when standing alone. */
  progress: MotionValue<number> | null;
}

function ShaderGradientContents({
  budget,
  palette,
  paletteEnd,
  variant,
  reduced,
  progress,
}: ContentsProps) {
  const viewport = useThree((state) => state.viewport);
  const invalidate = useThree((state) => state.invalidate);

  /** Ambient flow, accumulated apart from the scroll so the scroll term can be absolute. */
  const flowRef = React.useRef(START_TIME);
  const readProgress = useProgressReader(progress);
  // On a demand frameloop the field would render once and freeze; this repaints per scroll tick.
  useInvalidateOnProgress(progress);

  const geometry = React.useMemo(() => new THREE.PlaneGeometry(1, 1), []);

  const uniforms = React.useMemo<GradientUniforms>(
    () => ({
      uTime: { value: START_TIME },
      uAspect: { value: 1 },
      uScale: { value: budget.scale },
      uGlow: { value: budget.glow },
      uGrain: { value: budget.grain },
      uProgress: { value: 0 },
      uVariant: { value: VARIANT_INDEX[variant] },
      uColorA: { value: palette.a.clone() },
      uColorB: { value: palette.b.clone() },
      uColorC: { value: palette.c.clone() },
      uColorD: { value: palette.d.clone() },
      uColorA2: { value: paletteEnd.a.clone() },
      uColorB2: { value: paletteEnd.b.clone() },
      uColorC2: { value: paletteEnd.c.clone() },
      uColorD2: { value: paletteEnd.d.clone() },
    }),
    [budget, palette, paletteEnd, variant],
  );

  const material = React.useMemo(
    () =>
      new THREE.ShaderMaterial({
        uniforms,
        vertexShader: VERTEX_SHADER,
        fragmentShader: FRAGMENT_SHADER,
        transparent: true,
        depthWrite: false,
        depthTest: false,
      }),
    [uniforms],
  );

  React.useEffect(() => () => geometry.dispose(), [geometry]);
  React.useEffect(() => () => material.dispose(), [material]);

  // Keep the noise field square regardless of the canvas shape, so it never smears on wide screens.
  // The explicit invalidate matters under reduced motion: the canvas is on a demand frameloop
  // there, and a uniform written outside the render loop would otherwise never reach the screen.
  React.useEffect(() => {
    uniforms.uAspect.value = viewport.width / Math.max(viewport.height, 0.0001);
    invalidate();
  }, [invalidate, uniforms, viewport.width, viewport.height]);

  useFrame((_state, delta) => {
    if (reduced) return;
    // Ambient flow keeps creeping forward; the scroll adds an ABSOLUTE offset on top of it, so
    // scrolling back rewinds the field rather than just stalling it.
    flowRef.current += Math.min(delta, 0.05) * budget.speed * 10;
    const p = clampProgress(readProgress());
    uniforms.uTime.value = flowRef.current + p * SCRUB_TIME;
    uniforms.uProgress.value = p;
  });

  return (
    <mesh
      geometry={geometry}
      material={material}
      scale={[viewport.width * 1.02, viewport.height * 1.02, 1]}
      frustumCulled={false}
    />
  );
}

export interface ShaderGradientProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Flow speed, warp scale and glow. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. The four gradient stops are derived from it. */
  color?: string;
  /** Force the frameloop. Omit: the gradient flows continuously, so it runs ambient by default. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /** Fires once the scene has actually painted, so the caller can retire the poster behind it. */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` drives the four gradient stops, `accent` re-hues the
   * palette this scrubs toward, `density` moves the warp/glow ladder, `speed` scales the flow
   * rate, and `background` sets the canvas clear colour. `variant` picks the field's spatial
   * character — `'flow'` (default) | `'waves'` | `'aurora'` | `'mesh'` — see
   * {@link GradientVariant}. All optional — omit `params` and the scene renders exactly the
   * frame it always has.
   */
  params?: SceneParams;
}

/**
 * Flowing colour built entirely in a fragment shader: four-octave simplex fBm, domain-warped
 * twice, blended across a palette derived from one brand colour, then vignetted and grained.
 * The whole scene is two triangles and one material — the cheapest hero in the library and the
 * safest choice behind heavy text.
 *
 * Reduced motion freezes the field on a single well-mixed frame; the gradient stays fully visible.
 *
 * `params.variant` swaps the field's composition, not just its palette — `'waves'` reads as
 * travelling horizontal ribbons, `'aurora'` as vertical light curtains over a darker base, and
 * `'mesh'` as a handful of large, soft-edged colour regions; `'flow'`, the default, is the
 * original liquid warp untouched. See {@link GradientVariant}.
 *
 * Inside `<Scene3DStory>` the scroll drives it: the flow fast-forwards, the field zooms and
 * drifts so you travel *through* the colour, and all four palette stops rotate a third of the
 * way round the wheel — one continuous journey from the opening palette to the closing one,
 * fully reversible. Standing alone it just flows at its own pace.
 *
 * @example
 * // Scroll-scrubbed: the field travels from one palette to another across the section.
 * <Scene3DStory
 *   scene="ShaderGradient"
 *   title="How the mix comes together"
 *   steps={[
 *     { title: 'Raw stems', description: 'Every take, unprocessed.' },
 *     { title: 'Balance', description: 'Levels, EQ and space.' },
 *     { title: 'Master', description: 'One coherent record.' },
 *   ]}
 * />
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[70vh]">
 *   <ShaderGradient />
 * </section>
 *
 * @example
 * // Slow and quiet behind a lot of copy.
 * <ShaderGradient color="#0ea5e9" intensity="subtle" />
 *
 * @example
 * // A different field entirely, same shader: vertical light curtains instead of a diagonal flow.
 * <ShaderGradient color="#0ea5e9" params={{ variant: 'aurora' }} />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="ShaderGradient" eager className="h-[80vh]">
 *   <div className="flex h-full items-center justify-center">
 *     <h1 className="text-6xl font-semibold text-foreground">Sound, in motion</h1>
 *   </div>
 * </Hero3D>
 */
export function ShaderGradient({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: ShaderGradientProps) {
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
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#6366f1' });
  // `scaleMotion` returns the ORIGINAL budget object when speed is 1, so the unparameterised
  // scene keeps the identity its contents used to receive and rebuilds nothing.
  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(
    () => buildPalette(brand, 0, accent, variant),
    [brand, accent, variant],
  );
  const paletteEnd = React.useMemo(
    () => buildPalette(brand, SCRUB_HUE, accent, variant),
    [brand, accent, variant],
  );
  // `variant` doubles as the reserved tone name (consumed above, by buildPalette) OR one of
  // this scene's own field shapes — never both at once. An unrecognised or absent string
  // (including 'mono' / 'soft' / 'vivid') resolves to 'flow', the original field, unchanged.
  const fieldVariant = pickVariant(variant, GRADIENT_VARIANTS);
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
      camera={{ position: [0, 0, 4], fov: 50 }}
    >
      <SceneBackground color={background} />
      <ShaderGradientContents
        budget={budget}
        palette={palette}
        paletteEnd={paletteEnd}
        variant={fieldVariant}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default ShaderGradient;
