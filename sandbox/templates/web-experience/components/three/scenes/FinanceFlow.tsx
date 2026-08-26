'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { ContactShadows, Environment, Lightformer } from '@react-three/drei';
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

/** Motion + cost budget. `subtle` is a short tape, `high` is a long, busy one. */
interface Budget {
  /** Candles in the series. One instanced draw call for the bodies, one for the wicks. */
  readonly candles: number;
  /** How hard the newest candles pulse as they "form", radians per second. */
  readonly formRate: number;
  /** How far each ribbon's travelling pulse moves per second, in laps of its own length. */
  readonly pulseSpeed: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { candles: 22, formRate: 0.5, pulseSpeed: 0.12, bloom: 0.4 },
  medium: { candles: 30, formRate: 0.7, pulseSpeed: 0.18, bloom: 0.58 },
  high: { candles: 40, formRate: 0.95, pulseSpeed: 0.26, bloom: 0.8 },
};

/** Rate-like budget fields `speed` scales. Never `candles` — that is `density`'s job. */
const MOTION_KEYS = ['formRate', 'pulseSpeed'] as const;

/** Which parts of the readout are on screen. `params.variant` selects it. */
type FlowVariant = 'candles' | 'ribbon' | 'both';

const FLOW_VARIANTS: readonly FlowVariant[] = ['candles', 'ribbon', 'both'];

/** World units between candle centres. */
const SPACING = 0.5;
/** Footprint of one candle body, in world units. */
const BODY_WIDTH = 0.3;
const WICK_WIDTH = 0.055;
const MIN_BODY = 0.03;
const MIN_WICK = 0.05;
/** How many of the newest (rightmost) candles carry the ambient "still forming" pulse. */
const FORM_WINDOW = 3;
const FORM_AMOUNT = 0.14;

/**
 * How much of the scroll is spent staggering the change across the row.
 *
 * At 0 every candle would flip readings at once, which reads as one bar chart replacing another.
 * At 0.5 the change sweeps left-to-right across the row like a tape catching up to a new close —
 * the same staggered-window technique `DataTowers` uses across its field, borrowed here for a
 * single line instead of a square one.
 */
const STAGGER_SPAN = 0.5;

/** How much brighter the ribbon pulse runs at the top of the scrub. */
const SCRUB_RIBBON_BOOST = 0.85;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both the orbit and every candle's transition so nothing snaps. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the tape prints identically on every render and machine. */
function makeRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** Writes the orbit pose for `value` into the two scratch vectors. Allocates nothing. */
const ORBIT = {
  azimuth: [0.08, 0.82] as const,
  radius: [11.0, 6.6] as const,
  height: [4.1, 1.35] as const,
  targetY: [0.35, 0.6] as const,
};

function sampleOrbit(value: number, position: THREE.Vector3, target: THREE.Vector3): void {
  const t = smoothstep01(clamp01(value));
  const azimuth = lerp(ORBIT.azimuth[0], ORBIT.azimuth[1], t);
  const radius = lerp(ORBIT.radius[0], ORBIT.radius[1], t);
  position.set(
    Math.sin(azimuth) * radius,
    lerp(ORBIT.height[0], ORBIT.height[1], t),
    Math.cos(azimuth) * radius,
  );
  target.set(0, lerp(ORBIT.targetY[0], ORBIT.targetY[1], t), 0);
}

/** Resolved once at module scope so the canvas preset and progress 0 are the same shot. */
const START_POSITION = new THREE.Vector3();
const START_TARGET = new THREE.Vector3();
sampleOrbit(0, START_POSITION, START_TARGET);

// ── The series itself ───────────────────────────────────────────────────────────────────────

/**
 * A smooth price generator: a linear trend plus three harmonics of decreasing amplitude — never
 * a single noise term, so the series has a real shape (a run, a pullback, a drift) rather than
 * jitter. `damp` scales down the two faster harmonics, which is how the ribbons derive a calmer
 * "moving average" read from the exact same function the candles use.
 */
interface Reading {
  readonly base: number;
  readonly trend: number;
  readonly f1: number;
  readonly p1: number;
  readonly a1: number;
  readonly f2: number;
  readonly p2: number;
  readonly a2: number;
  readonly f3: number;
  readonly p3: number;
  readonly a3: number;
  readonly wf: number;
  readonly wp: number;
  readonly wa: number;
}

/** The opening reading — a steady climb with one mid-run pullback. */
const READING_A: Reading = {
  base: 0.85,
  trend: 0.55,
  f1: 0.9,
  p1: 0.4,
  a1: 0.42,
  f2: 2.3,
  p2: 1.8,
  a2: 0.16,
  f3: 5.4,
  p3: 0.6,
  a3: 0.07,
  wf: 6.1,
  wp: 1.1,
  wa: 0.1,
};

/** The reading the scroll morphs into — a shallower, choppier run the other direction. */
const READING_B: Reading = {
  base: 0.65,
  trend: -0.32,
  f1: 1.35,
  p1: 1.9,
  a1: 0.5,
  f2: 3.1,
  p2: 0.3,
  a2: 0.2,
  f3: 6.8,
  p3: 2.4,
  a3: 0.09,
  wf: 7.4,
  wp: 2.7,
  wa: 0.12,
};

function priceAt(t: number, reading: Reading, damp = 1): number {
  return (
    reading.base +
    reading.trend * t +
    Math.sin(t * reading.f1 * Math.PI * 2 + reading.p1) * reading.a1 +
    Math.sin(t * reading.f2 * Math.PI * 2 + reading.p2) * reading.a2 * damp +
    Math.sin(t * reading.f3 * Math.PI * 2 + reading.p3) * reading.a3 * damp
  );
}

/** Always positive — how far the high/low extend past the candle body at `t`. */
function wickAt(t: number, reading: Reading): number {
  return 0.05 + Math.abs(Math.sin(t * reading.wf * Math.PI * 2 + reading.wp)) * reading.wa;
}

interface Candle {
  readonly x: number;
  readonly openA: number;
  readonly closeA: number;
  readonly highA: number;
  readonly lowA: number;
  readonly openB: number;
  readonly closeB: number;
  readonly highB: number;
  readonly lowB: number;
  /** 0..1 across the row — when this candle's turn in the transition comes. */
  readonly stagger: number;
  readonly phase: number;
}

interface Series {
  readonly candles: readonly Candle[];
  /** Half-width of the plotted row, in world units. */
  readonly extent: number;
}

/**
 * Build the tape. `open` for candle `i` is `close` for candle `i - 1` — real OHLC continuity,
 * not an independent random bar each time — which is what makes the row read as one price
 * moving rather than a field of unrelated columns.
 */
function createSeries(count: number): Series {
  const rng = makeRng(0x51ab7d3);
  const candles: Candle[] = [];
  const half = (count - 1) / 2;

  for (let i = 0; i < count; i += 1) {
    const x = (i - half) * SPACING;
    const tOpen = i / count;
    const tClose = (i + 1) / count;

    const openA = priceAt(tOpen, READING_A);
    const closeA = priceAt(tClose, READING_A);
    const wA = wickAt(tClose, READING_A);
    const openB = priceAt(tOpen, READING_B);
    const closeB = priceAt(tClose, READING_B);
    const wB = wickAt(tClose, READING_B);

    candles.push({
      x,
      openA,
      closeA,
      highA: Math.max(openA, closeA) + wA,
      lowA: Math.min(openA, closeA) - wA,
      openB,
      closeB,
      highB: Math.max(openB, closeB) + wB,
      lowB: Math.min(openB, closeB) - wB,
      stagger: i / Math.max(count - 1, 1),
      phase: rng() * Math.PI * 2,
    });
  }

  return { candles, extent: half * SPACING };
}

interface Palette {
  /** Bullish candles — the primary brand hue. */
  readonly up: THREE.Color;
  /** Bearish candles — the opposite tone, so the tape reads at a glance. */
  readonly down: THREE.Color;
  /** Ribbon base colour. */
  readonly ribbon: THREE.Color;
  /** The travelling glow along each ribbon. */
  readonly pulse: THREE.Color;
  readonly floor: THREE.Color;
  readonly fog: THREE.Color;
  readonly rim: THREE.Color;
}

/** Derive the whole tape — up, down, ribbon, pulse — from one brand colour. */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    up: at(0, Math.min(1, hsl.s + 0.15), 0.52),
    down: at(0.52, Math.min(1, hsl.s + 0.1), 0.56),
    ribbon: at(0.08, hsl.s * 0.6 + 0.15, 0.5),
    pulse: at(0.12, Math.min(1, hsl.s + 0.3), 0.72),
    floor: at(-0.04, hsl.s * 0.25, 0.045),
    fog: at(-0.03, hsl.s * 0.2, 0.035),
    rim: at(-0.1, Math.min(1, hsl.s + 0.2), 0.5),
  };
}

// ── Ribbons ──────────────────────────────────────────────────────────────────────────────────

const RIBBON_POINTS = 40;

interface RibbonSpec {
  readonly damp: number;
  readonly z: number;
  readonly y: number;
  readonly radius: number;
  readonly phase: number;
}

/** Three threads at different smoothing windows, each on its own lane so they never overlap. */
const RIBBON_SPECS: readonly RibbonSpec[] = [
  { damp: 1, z: 0.22, y: 0.05, radius: 0.02, phase: 0 },
  { damp: 0.4, z: 0, y: 0.14, radius: 0.024, phase: 0.33 },
  { damp: 0.12, z: -0.22, y: 0.24, radius: 0.028, phase: 0.66 },
];

/**
 * Build one ribbon's tube from `READING_A` at a given smoothing `damp` — always the OPENING
 * reading, never morphed. The scroll's job here is to brighten the pulse, not reshape the
 * geometry every frame (that would mean rebuilding a `TubeGeometry`, with its Frenet-frame pass,
 * inside `useFrame`, which is exactly the per-frame allocation the perf budget forbids).
 */
function createRibbonGeometry(spec: RibbonSpec, extent: number, radialSegments: number): THREE.BufferGeometry {
  const points: THREE.Vector3[] = [];
  for (let i = 0; i <= RIBBON_POINTS; i += 1) {
    const t = i / RIBBON_POINTS;
    const x = lerp(-extent, extent, t);
    const y = priceAt(t, READING_A, spec.damp) * 0.5 + spec.y;
    points.push(new THREE.Vector3(x, y, spec.z));
  }
  const curve = new THREE.CatmullRomCurve3(points);
  return new THREE.TubeGeometry(curve, RIBBON_POINTS * 2, spec.radius, radialSegments, false);
}

const RIBBON_VERTEX = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const RIBBON_FRAGMENT = /* glsl */ `
uniform vec3 uColor;
uniform vec3 uPulseColor;
uniform float uPulse;
uniform float uWidth;
uniform float uBrightness;
varying vec2 vUv;

void main() {
  // TubeGeometry's own UV.x runs 0..1 along the tube length -- exactly the coordinate a
  // travelling pulse needs, with no extra attribute required.
  float dist = abs(vUv.x - uPulse);
  dist = min(dist, 1.0 - dist);
  float glow = exp(-pow(dist / uWidth, 2.0));
  vec3 color = uColor * 0.65 + uPulseColor * glow * uBrightness;
  gl_FragColor = vec4(color, 1.0);
}
`;

interface RibbonUniforms {
  // Matches `ShaderMaterialParameters['uniforms']` structurally, which is what lets this
  // strongly-typed record be handed straight to `new THREE.ShaderMaterial({ uniforms })`.
  [uniform: string]: THREE.IUniform<any>;
  uColor: THREE.IUniform<THREE.Color>;
  uPulseColor: THREE.IUniform<THREE.Color>;
  uPulse: THREE.IUniform<number>;
  uWidth: THREE.IUniform<number>;
  uBrightness: THREE.IUniform<number>;
}

function createRibbonMaterial(uniforms: RibbonUniforms): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: RIBBON_VERTEX,
    fragmentShader: RIBBON_FRAGMENT,
  });
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The environment probe, the contact shadow and the bloom pass each need a real frame before
 * they are correct, and under reduced motion nothing else ever invalidates.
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
  variant: FlowVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function FinanceFlowContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const bodiesRef = React.useRef<THREE.InstancedMesh>(null);
  const wicksRef = React.useRef<THREE.InstancedMesh>(null);
  const clock = React.useRef(5.4);

  const camera = useThree((state) => state.camera);
  const series = React.useMemo(() => createSeries(budget.candles), [budget.candles]);

  const bodyGeometry = React.useMemo(() => new THREE.BoxGeometry(1, 1, 1), []);
  const wickGeometry = React.useMemo(() => new THREE.BoxGeometry(1, 1, 1), []);
  const floorGeometry = React.useMemo(() => new THREE.PlaneGeometry(50, 50), []);

  const candleMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: '#ffffff', // per-instance colour arrives through instanceColor
        roughness: 0.32,
        metalness: 0.35,
        envMapIntensity: 1.2,
      }),
    [],
  );
  const floorMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.floor,
        roughness: 0.9,
        metalness: 0.05,
        envMapIntensity: 0.3,
      }),
    [palette],
  );

  const ribbonRadialSegments = 8;
  const ribbonGeometries = React.useMemo(
    () => RIBBON_SPECS.map((spec) => createRibbonGeometry(spec, series.extent, ribbonRadialSegments)),
    [series.extent],
  );
  const ribbonUniformList = React.useMemo<readonly RibbonUniforms[]>(
    () =>
      RIBBON_SPECS.map(() => ({
        uColor: { value: palette.ribbon.clone() },
        uPulseColor: { value: palette.pulse.clone() },
        uPulse: { value: 0 },
        uWidth: { value: 0.08 },
        uBrightness: { value: 0.7 },
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ribbonGeometries],
  );
  const ribbonMaterials = React.useMemo(
    () => ribbonUniformList.map((uniforms) => createRibbonMaterial(uniforms)),
    [ribbonUniformList],
  );

  React.useEffect(() => {
    ribbonUniformList.forEach((uniforms) => {
      uniforms.uColor.value.copy(palette.ribbon);
      uniforms.uPulseColor.value.copy(palette.pulse);
    });
  }, [ribbonUniformList, palette]);

  React.useEffect(
    () => () => {
      [bodyGeometry, wickGeometry, floorGeometry].forEach((item) => item.dispose());
      ribbonGeometries.forEach((item) => item.dispose());
      [candleMaterial, floorMaterial].forEach((item) => item.dispose());
      ribbonMaterials.forEach((item) => item.dispose());
    },
    [bodyGeometry, wickGeometry, floorGeometry, ribbonGeometries, candleMaterial, floorMaterial, ribbonMaterials],
  );

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      position: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      color: new THREE.Color(),
      cameraPosition: new THREE.Vector3(),
      cameraTarget: new THREE.Vector3(),
    }),
    [],
  );

  /**
   * Print the tape. `morph` is the scrub: at 0 every candle shows reading A exactly (which is
   * what a standalone hero must show), and it sweeps to reading B left-to-right, each candle
   * eased on its own window — `DataTowers`' staggered-front technique, run across one axis
   * instead of two. The newest few candles also carry a small ambient "still forming" pulse,
   * independent of the scroll, so the tape never looks like a frozen printout.
   */
  const plot = React.useCallback(
    (time: number, morph: number) => {
      const bodies = bodiesRef.current;
      const wicks = wicksRef.current;
      if (!bodies || !wicks) return;

      const total = series.candles.length;
      for (let index = 0; index < total; index += 1) {
        const candle = series.candles[index];
        if (!candle) continue;
        const start = candle.stagger * STAGGER_SPAN;
        const local = clamp01((morph - start) / (1 - STAGGER_SPAN));
        const eased = smoothstep01(local);

        const open = lerp(candle.openA, candle.openB, eased);
        const close = lerp(candle.closeA, candle.closeB, eased);
        const high = lerp(candle.highA, candle.highB, eased);
        const low = lerp(candle.lowA, candle.lowB, eased);

        const edgeWeight = clamp01(1 - (total - 1 - index) / FORM_WINDOW);
        const pulse = 1 + edgeWeight * FORM_AMOUNT * Math.sin(time * budget.formRate + candle.phase);

        const bodyHeight = Math.max(Math.abs(close - open), MIN_BODY) * pulse;
        scratch.position.set(candle.x, (open + close) / 2, 0);
        scratch.scale.set(BODY_WIDTH, bodyHeight, BODY_WIDTH);
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        bodies.setMatrixAt(index, scratch.matrix);

        const wickHeight = Math.max(high - low, MIN_WICK);
        scratch.position.set(candle.x, (high + low) / 2, 0);
        scratch.scale.set(WICK_WIDTH, wickHeight, WICK_WIDTH);
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        wicks.setMatrixAt(index, scratch.matrix);

        scratch.color.copy(close >= open ? palette.up : palette.down);
        bodies.setColorAt(index, scratch.color);
        wicks.setColorAt(index, scratch.color);
      }

      bodies.instanceMatrix.needsUpdate = true;
      wicks.instanceMatrix.needsUpdate = true;
      if (bodies.instanceColor) bodies.instanceColor.needsUpdate = true;
      if (wicks.instanceColor) wicks.instanceColor.needsUpdate = true;
    },
    [budget.formRate, palette, scratch, series],
  );

  // Print the tape before the first paint, so there is never a frame of stacked unit cubes.
  React.useLayoutEffect(() => {
    const bodies = bodiesRef.current;
    const wicks = wicksRef.current;
    if (!bodies || !wicks) return;
    bodies.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    wicks.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    plot(clock.current, 0);
    if (bodies.instanceColor) bodies.instanceColor.setUsage(THREE.DynamicDrawUsage);
    if (wicks.instanceColor) wicks.instanceColor.setUsage(THREE.DynamicDrawUsage);
  }, [plot]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the tape would never
  // answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effects already printed: the opening reading,
    // fully lit, and completely still.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const time = clock.current;
    const morph = progress ? clampProgress(readProgress()) : 0;
    const eased = smoothstep01(morph);

    plot(time, morph);

    for (let i = 0; i < ribbonUniformList.length; i += 1) {
      const uniforms = ribbonUniformList[i];
      const spec = RIBBON_SPECS[i];
      if (!uniforms || !spec) continue;
      uniforms.uPulse.value = ((time * budget.pulseSpeed + spec.phase) % 1 + 1) % 1;
      uniforms.uBrightness.value = 0.7 + eased * SCRUB_RIBBON_BOOST;
    }

    // Standalone hero: the ambient tape above is the whole performance, camera untouched.
    if (!progress) return;

    sampleOrbit(morph, scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  const showCandles = variant === 'candles' || variant === 'both';
  const showRibbons = variant === 'ribbon' || variant === 'both';

  return (
    <>
      {/* Just enough haze to put the far end of the tape behind the near one. */}
      <fog attach="fog" args={[palette.fog, 7, 22]} />

      <ambientLight intensity={0.32} />
      <hemisphereLight intensity={0.45} color={palette.rim} groundColor={palette.fog} />
      <directionalLight position={[4, 7, 5]} intensity={1.2} />
      <directionalLight position={[-6, 3, -4]} intensity={0.5} color={palette.rim} />

      {showCandles ? (
        <>
          <instancedMesh
            ref={bodiesRef}
            args={[undefined, undefined, series.candles.length]}
            geometry={bodyGeometry}
            material={candleMaterial}
            frustumCulled={false}
          />
          <instancedMesh
            ref={wicksRef}
            args={[undefined, undefined, series.candles.length]}
            geometry={wickGeometry}
            material={candleMaterial}
            frustumCulled={false}
          />
        </>
      ) : null}

      {showRibbons
        ? ribbonGeometries.map((geometry, index) => {
            const material = ribbonMaterials[index];
            if (!material) return null;
            return <mesh key={index} geometry={geometry} material={material} />;
          })
        : null}

      <mesh geometry={floorGeometry} material={floorMaterial} position={[0, -0.9, 0]} rotation={[-Math.PI / 2, 0, 0]} />

      <ContactShadows
        position={[0, -0.88, 0]}
        scale={series.extent * 2.6}
        opacity={0.45}
        blur={2.4}
        far={4}
        resolution={256}
        color="#000000"
      />

      {/* A trading-floor softbox rig built from emissive planes — no HDRI, no network. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={4.5} color="#ffffff" scale={[16, 5, 1]} position={[0, 8, -6]} />
        <Lightformer form="rect" intensity={2.6} color={palette.up} scale={[4, 8, 1]} position={[-9, 2, 4]} />
        <Lightformer form="rect" intensity={2.2} color={palette.down} scale={[4, 8, 1]} position={[9, 2, -3]} />
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.4}
          luminanceSmoothing={0.45}
          radius={0.68}
          mipmapBlur
        />
      </EffectComposer>
    </>
  );
}

export interface FinanceFlowProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Series length and the ribbon pulse/candle-forming rates. Defaults to `'medium'`. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the bullish candles, the ribbon and the travelling pulse. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the tape prints and the ribbon pulses continuously. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the bullish candles and the ribbon glow, `accent`
   * re-hues the bearish candles and pulse, `density` sets the series length, `speed` sets the
   * forming/pulse rates, and `variant` picks what's on screen: `'candles'` (default, bodies and
   * wicks only), `'ribbon'` (the moving-average threads only, no candles) or `'both'`.
   */
  params?: SceneParams;
}

/**
 * **A price tape, modelled.** A single row of instanced candlesticks marching left to right —
 * each body scaled between its open and close, each wick a thin instanced box spanning its high
 * and low, coloured bullish or bearish from two palette swatches — printed from a smooth seeded
 * function with a real trend and real pullbacks, never noise, with each candle's open equal to
 * the previous candle's close so the row reads as one price moving. Threading through the row,
 * two or three `TubeGeometry` ribbons built on a `CatmullRomCurve3` of the opening reading at
 * different smoothing windows, each carrying its own travelling glow along the tube's own UV.x —
 * a small hand-written `ShaderMaterial`, not a texture.
 *
 * A genuinely different object from `DataTowers`: this is one axis, not a field — a time series,
 * not a plotted surface — and there is no mirror plate underneath it.
 *
 * Entirely procedural: boxes and tubes. No model, no texture, no HDRI, no network.
 *
 * Reduced motion parks it on the opening reading, fully lit and completely still.
 *
 * **Inside `<Scene3DStory>` the tape updates.** Progress tracks the camera from a wide side-on
 * read of the whole row into a low, close three-quarter, while the candles sweep from the
 * opening reading to a second one left-to-right — `DataTowers`' staggered-front technique, run
 * across one axis — and the ribbon pulses brighten. Scroll back and the tape reprints exactly
 * where it opened.
 *
 * Use it for fintech, trading, investing, banking and accounting.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[75vh]">
 *   <FinanceFlow />
 * </section>
 *
 * @example
 * // Brand-tinted, a longer tape, both candles and ribbons on screen.
 * <FinanceFlow
 *   params={{ primary: '#22c55e', accent: '#38bdf8', density: 'dense', variant: 'both' }}
 *   ariaLabel="A candlestick chart with a glowing moving-average ribbon"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="FinanceFlow" params={{ primary: '#22c55e' }} className="h-[70vh]" />
 */
export function FinanceFlow({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: FinanceFlowProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#22c55e' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  const flow = pickVariant(variant, FLOW_VARIANTS);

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
        fov: 40,
        near: 0.1,
        far: 90,
      }}
    >
      <SceneBackground color={background} />
      <FinanceFlowContents budget={budget} palette={palette} variant={flow} reduced={reduced} progress={progress} />
    </R3FCanvas>
  );
}

export default FinanceFlow;
