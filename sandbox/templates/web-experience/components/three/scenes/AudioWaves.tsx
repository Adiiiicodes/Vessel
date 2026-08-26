'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { ContactShadows, Environment, Grid, Lightformer } from '@react-three/drei';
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

/** Motion + cost budget. `subtle` is a small quiet rig, `high` is a full festival stack. */
interface Budget {
  /** Bars per ring (`radial`), or the whole row/sphere point count divided by `rings` otherwise. */
  readonly bands: number;
  /** Concentric rings (`radial`) — multiplies the total bar count for every variant. */
  readonly rings: number;
  /** Cycles per second of the centre disc's pulse. */
  readonly pulse: number;
  /** Ripple rings launched per second from the centre. */
  readonly ripple: number;
  /** How much faster the outermost (treble) band wobbles than the innermost (bass) one. */
  readonly jitter: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { bands: 20, rings: 3, pulse: 0.5, ripple: 0.2, jitter: 2.4, bloom: 0.55 },
  medium: { bands: 30, rings: 4, pulse: 0.7, ripple: 0.3, jitter: 3.4, bloom: 0.85 },
  high: { bands: 44, rings: 6, pulse: 0.95, ripple: 0.42, jitter: 4.6, bloom: 1.15 },
};

/** Rate-like budget fields `speed` scales. Never `bands`/`rings` — that is `density`'s job. */
const MOTION_KEYS = ['pulse', 'ripple', 'jitter'] as const;

/** How the spectrum bars are arranged. `params.variant` selects it. */
type WaveVariant = 'radial' | 'linear' | 'sphere';

const WAVE_VARIANTS: readonly WaveVariant[] = ['radial', 'linear', 'sphere'];

const TAU = Math.PI * 2;

/** Floor height. The disc, the ripples and the `radial`/`linear` bars all sit on it. */
const FLOOR_Y = -1.05;
/** Radius of the innermost (bass) ring. */
const INNER_RADIUS = 0.85;
/** World units between successive ring radii. */
const RADIUS_STEP = 0.58;
/** Footprint of one bar — small enough that even the densest inner ring doesn't overlap. */
const BAR_FOOTPRINT = 0.078;
const BAR_CORNER = 0.014;
/** Shortest a bar ever gets — never fully flat, so a silent band still reads as an instrument. */
const BAR_MIN_HEIGHT = 0.05;
/** Height ceiling for the bass ring; the treble ring's ceiling is lower — see `heightRangeFor`. */
const BASS_HEIGHT_RANGE = 1.85;
const TREBLE_HEIGHT_RANGE = 1.05;
/** Used only to normalise a bar's height into a 0..1 ramp position for its colour. */
const MAX_BAR_HEIGHT = BAR_MIN_HEIGHT + BASS_HEIGHT_RANGE;
/** Gap between bar centres in the `linear` row. */
const LINEAR_GAP = 0.155;
/** Radius of the point sphere the `sphere` variant's bars stand on. */
const SPHERE_RADIUS = 1.65;

const DISC_RADIUS = 0.5;
const DISC_Y = FLOOR_Y + 0.012;
/** "A couple of" ripple rings — a fixed decorative count, not a density lever. */
const RIPPLE_COUNT = 3;
const RIPPLE_OFFSETS: readonly number[] = [0, 1 / 3, 2 / 3];

/** How much taller the whole spectrum stands at the top of the scroll. */
const SCRUB_AMPLITUDE_GAIN = 0.6;
/** How much faster the ripples launch at the top of the scroll. */
const SCRUB_RIPPLE_BOOST = 1.5;
/** Extra emissive punch as the scroll lands — the "drop" beat. */
const SCRUB_GLOW = 1.3;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both the tilt and every bar's amplitude gain so nothing snaps. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the rig is loaded identically on every render and machine. */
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
 * A deterministic pseudo-spectrum sample for one band.
 *
 * `freq` is 0 (bass) .. 1 (treble). Three sines at different rates stand in for an FFT bin: the
 * bass end runs slow and smooth, the treble end runs fast and jittery — `jitter` is
 * `budget.jitter`, the treble wobble ceiling, so `speed` visibly changes how frantic the outer
 * bands get — and every band shares one slow "track swell" term so the whole rig breathes
 * together rather than each bar sampling pure noise. `seed` offsets each bar's phase so
 * neighbours in the same ring never move in lockstep.
 */
function sampleBand(freq: number, time: number, seed: number, jitter: number): number {
  const rate = lerp(0.5, 4.4, freq);
  const wobbleRate = lerp(0.35, jitter, freq);
  const s1 = Math.sin(time * rate + seed * TAU);
  const s2 = Math.sin(time * rate * 1.87 + seed * TAU * 1.6 + 1.1);
  const s3 = Math.sin(time * wobbleRate * 2.6 + seed * TAU * 2.3);
  const raw = s1 * 0.5 + s2 * 0.3 + s3 * 0.2;
  const swell = 0.55 + 0.45 * Math.sin(time * 0.28 + freq * 2.3);
  return clamp01((raw * 0.5 + 0.5) * swell);
}

/** Bass bars are allowed to climb much taller than treble ones — the "low end is loud" read. */
function heightRangeFor(freq: number): number {
  return lerp(BASS_HEIGHT_RANGE, TREBLE_HEIGHT_RANGE, freq);
}

/** The camera tilt, as absolute endpoints — progress 0 must reproduce the standalone framing. */
const ORBIT = {
  azimuth: [0.32, 1.05] as const,
  radius: [1.35, 6.6] as const,
  height: [7.6, 1.05] as const,
  targetY: [0, 0.45] as const,
};

/** Writes the tilt pose for `value` into the two scratch vectors. Allocates nothing. */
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

/** Shared, never mutated — `setFromUnitVectors` only reads its arguments. */
const UP_AXIS = new THREE.Vector3(0, 1, 0);

interface Palette {
  /** Base of the amplitude ramp — a quiet bar. */
  readonly low: THREE.Color;
  /** Middle of the ramp — a bar carrying real signal. */
  readonly high: THREE.Color;
  /** Top of the ramp — a bar slammed near its ceiling. This one carries the accent. */
  readonly peak: THREE.Color;
  /** The centre pulse. */
  readonly disc: THREE.Color;
  /** The expanding rings. */
  readonly ripple: THREE.Color;
  /** Rim light from the back of the stage. */
  readonly rim: THREE.Color;
  readonly floor: THREE.Color;
  readonly gridCell: THREE.Color;
  readonly gridSection: THREE.Color;
}

/** Derive the whole stage — bar ramp, pulse, ripples, floor — from one brand colour. */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    low: at(-0.07, hsl.s * 0.55 + 0.15, 0.26),
    high: at(0.02, hsl.s * 0.75 + 0.2, 0.54),
    peak: at(0.09, Math.min(1, hsl.s + 0.35), 0.72),
    disc: at(0.05, Math.min(1, hsl.s + 0.3), 0.64),
    ripple: at(-0.02, hsl.s * 0.6 + 0.2, 0.6),
    rim: at(-0.12, hsl.s * 0.5 + 0.2, 0.44),
    floor: at(-0.03, hsl.s * 0.35, 0.035),
    gridCell: at(0, hsl.s * 0.4, 0.16),
    gridSection: at(0.04, hsl.s * 0.55, 0.34),
  };
}

/**
 * A bar with softened vertical edges, standing on `y = 0` with a height of exactly 1.
 *
 * Extruded rather than a rounded box on purpose: only the profile carries the radius, so a bar
 * scaled to any height keeps the same crisp arris instead of the radius smearing up its sides.
 */
function createBarGeometry(size: number, radius: number): THREE.BufferGeometry {
  const half = size / 2;
  const r = Math.min(radius, half * 0.9);
  const shape = new THREE.Shape();
  shape.moveTo(-half + r, -half);
  shape.lineTo(half - r, -half);
  shape.quadraticCurveTo(half, -half, half, -half + r);
  shape.lineTo(half, half - r);
  shape.quadraticCurveTo(half, half, half - r, half);
  shape.lineTo(-half + r, half);
  shape.quadraticCurveTo(-half, half, -half, half - r);
  shape.lineTo(-half, -half + r);
  shape.quadraticCurveTo(-half, -half, -half + r, -half);

  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: 1,
    bevelEnabled: false,
    curveSegments: 3,
    steps: 1,
  });
  // Extrusion runs along +Z; stand it up so +Y is the amplitude and the base sits on the anchor.
  geometry.rotateX(-Math.PI / 2);
  return geometry;
}

/** One bar's anchor: where it stands, which way it points, and which band it plots. */
interface BarSlot {
  /** Base position — a floor point for `radial`/`linear`, a sphere-surface point for `sphere`. */
  readonly position: THREE.Vector3;
  /** Identity for `radial`/`linear` (the bar already points +Y); outward-facing for `sphere`. */
  readonly quaternion: THREE.Quaternion;
  /** 0 (bass) .. 1 (treble) — which slice of the spectrum this bar plots. */
  readonly freq: number;
  /** Phase offset so this bar doesn't move in lockstep with its neighbours. */
  readonly seed: number;
}

interface Layout {
  readonly slots: readonly BarSlot[];
  /** Outer reach of the layout — sizes the ripple rings and the floor/grid. */
  readonly maxRadius: number;
}

/**
 * Lay the spectrum out.
 *
 * `radial` groups bars into concentric rings — ring 0 is the bass, the outermost ring is the
 * treble. `linear` runs every bar in one straight row, bass to treble left to right — the classic
 * equaliser. `sphere` places the same total count on a fibonacci sphere and points each bar along
 * its own outward normal, with the sphere's "up" pole reading as bass and its "down" pole as
 * treble. Purely deterministic: only the phase seed comes off the PRNG, never a position.
 */
function createLayout(budget: Budget, variant: WaveVariant): Layout {
  const rng = makeRng(0x4157caf3);
  const slots: BarSlot[] = [];
  const outerRingRadius = INNER_RADIUS + (budget.rings - 1) * RADIUS_STEP;
  const total = budget.bands * budget.rings;

  if (variant === 'linear') {
    const span = (total - 1) * LINEAR_GAP;
    for (let i = 0; i < total; i += 1) {
      const freq = total > 1 ? i / (total - 1) : 0;
      slots.push({
        position: new THREE.Vector3(i * LINEAR_GAP - span / 2, 0, 0),
        quaternion: new THREE.Quaternion(),
        freq,
        seed: rng(),
      });
    }
  } else if (variant === 'sphere') {
    const golden = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < total; i += 1) {
      const y = total > 1 ? 1 - (i / (total - 1)) * 2 : 0;
      const ringRadius = Math.sqrt(Math.max(0, 1 - y * y));
      const theta = golden * i;
      const normal = new THREE.Vector3(Math.cos(theta) * ringRadius, y, Math.sin(theta) * ringRadius);
      const position = normal.clone().multiplyScalar(SPHERE_RADIUS);
      const quaternion = new THREE.Quaternion().setFromUnitVectors(UP_AXIS, normal);
      slots.push({ position, quaternion, freq: clamp01((1 - y) / 2), seed: rng() });
    }
  } else {
    for (let ring = 0; ring < budget.rings; ring += 1) {
      const radius = INNER_RADIUS + ring * RADIUS_STEP;
      const freq = budget.rings > 1 ? ring / (budget.rings - 1) : 0;
      for (let band = 0; band < budget.bands; band += 1) {
        // Each ring is offset a little from the last so the spokes don't all line up radially.
        const angle = (band / budget.bands) * TAU + ring * 0.35;
        slots.push({
          position: new THREE.Vector3(Math.sin(angle) * radius, 0, Math.cos(angle) * radius),
          quaternion: new THREE.Quaternion(),
          freq,
          seed: rng(),
        });
      }
    }
  }

  return { slots, maxRadius: Math.max(outerRingRadius, SPHERE_RADIUS) + 0.55 };
}

/** Uniforms the bar material's injected shader reads. */
interface BarUniforms {
  uGlow: THREE.IUniform<number>;
}

const BAR_VERTEX_HEAD = /* glsl */ `
attribute vec3 aTint;
varying vec3 vTint;
`;

const BAR_VERTEX_BODY = /* glsl */ `
  vTint = aTint;
`;

const BAR_FRAGMENT_HEAD = /* glsl */ `
uniform float uGlow;
varying vec3 vTint;
`;

/**
 * One material for every bar, with the per-bar colour ramp injected into three's own standard
 * shader instead of baked as a flat instance colour — cheap, and it means the bars still take
 * real lights and real environment reflections. Colour arrives on a custom `aTint` attribute
 * rather than three's built-in `instanceMesh.instanceColor`, matching `CityGrid`/`DataTowers`:
 * on the pinned three version here, `instanceColor` alone is not reliably multiplied into the
 * fragment without an unrelated per-vertex `color` attribute this geometry has no reason to own.
 */
function createBarMaterial(uniforms: BarUniforms): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    color: '#ffffff', // the real colour arrives per instance through aTint
    roughness: 0.32,
    metalness: 0.55,
    envMapIntensity: 1.2,
  });

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uGlow = uniforms.uGlow;

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${BAR_VERTEX_HEAD}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${BAR_VERTEX_BODY}`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${BAR_FRAGMENT_HEAD}`)
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
  diffuseColor.rgb *= vTint;`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
  totalEmissiveRadiance += vTint * uGlow;`,
      );
  };
  // Without a stable key three re-keys the program off the patched source on every compile.
  material.customProgramCacheKey = () => 'audio-waves-bar-1';

  return material;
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
  variant: WaveVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function AudioWavesContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const barsRef = React.useRef<THREE.InstancedMesh>(null);
  const discRef = React.useRef<THREE.Mesh>(null);
  const rippleRefs = React.useRef<(THREE.Mesh | null)[]>([null, null, null]);
  const clock = React.useRef(3.1);

  const camera = useThree((state) => state.camera);
  const layout = React.useMemo(() => createLayout(budget, variant), [budget, variant]);

  const barGeometry = React.useMemo(() => createBarGeometry(BAR_FOOTPRINT, BAR_CORNER), []);
  const discGeometry = React.useMemo(() => new THREE.CircleGeometry(DISC_RADIUS, 48), []);
  // A unit ring — each frame's `scale.setScalar(radius)` is what makes it expand.
  const rippleGeometry = React.useMemo(() => new THREE.RingGeometry(0.94, 1, 64), []);
  const floorGeometry = React.useMemo(() => new THREE.PlaneGeometry(60, 60), []);

  const barUniforms = React.useMemo<BarUniforms>(() => ({ uGlow: { value: 1.1 } }), []);
  const barMaterial = React.useMemo(() => createBarMaterial(barUniforms), [barUniforms]);
  const discMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.disc.clone().multiplyScalar(0.18),
        emissive: palette.disc,
        emissiveIntensity: 1.1,
        roughness: 0.3,
        metalness: 0.2,
        toneMapped: false,
      }),
    [palette],
  );
  const rippleMaterials = React.useMemo(
    () =>
      RIPPLE_OFFSETS.map(
        () =>
          new THREE.MeshBasicMaterial({
            color: palette.ripple,
            transparent: true,
            opacity: 0,
            side: THREE.DoubleSide,
            depthWrite: false,
            toneMapped: false,
          }),
      ),
    [palette],
  );
  const floorMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.floor,
        roughness: 0.92,
        metalness: 0.08,
        envMapIntensity: 0.4,
      }),
    [palette],
  );

  React.useEffect(
    () => () => {
      [barGeometry, discGeometry, rippleGeometry, floorGeometry].forEach((item) => item.dispose());
      [barMaterial, discMaterial, floorMaterial].forEach((item) => item.dispose());
      rippleMaterials.forEach((item) => item.dispose());
    },
    [barGeometry, discGeometry, rippleGeometry, floorGeometry, barMaterial, discMaterial, floorMaterial, rippleMaterials],
  );

  // Per-instance tint, rewritten every frame — a bar's colour IS its amplitude, so it travels
  // with the height rather than being baked once. Mirrors `DataTowers`' `attributes.tint`.
  const attributes = React.useMemo(() => {
    const tint = new THREE.InstancedBufferAttribute(new Float32Array(layout.slots.length * 3), 3);
    tint.setUsage(THREE.DynamicDrawUsage);
    return { tint };
  }, [layout]);

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      scale: new THREE.Vector3(),
      color: new THREE.Color(),
      cameraPosition: new THREE.Vector3(),
      cameraTarget: new THREE.Vector3(),
    }),
    [],
  );

  /**
   * Plot the spectrum. `eased` is the scroll: at 0 every bar shows its bare pseudo-spectrum level
   * (which is what a standalone hero must show), and above 0 the whole rig gains amplitude — the
   * "turn it up" beat that pairs with the camera dropping to ring level.
   */
  const plot = React.useCallback(
    (time: number, eased: number) => {
      const mesh = barsRef.current;
      if (!mesh) return;
      const array = attributes.tint.array as Float32Array;
      const gain = 1 + eased * SCRUB_AMPLITUDE_GAIN;

      for (let index = 0; index < layout.slots.length; index += 1) {
        const slot = layout.slots[index];
        if (!slot) continue;
        const level = sampleBand(slot.freq, time, slot.seed, budget.jitter);
        const height = Math.max(
          BAR_MIN_HEIGHT,
          (BAR_MIN_HEIGHT + level * heightRangeFor(slot.freq)) * gain,
        );

        scratch.scale.set(1, height, 1);
        scratch.matrix.compose(slot.position, slot.quaternion, scratch.scale);
        mesh.setMatrixAt(index, scratch.matrix);

        const value = clamp01(height / MAX_BAR_HEIGHT);
        scratch.color.copy(palette.low).lerp(palette.high, Math.pow(value, 0.75));
        scratch.color.lerp(palette.peak, clamp01((value - 0.55) / 0.45));
        array[index * 3] = scratch.color.r;
        array[index * 3 + 1] = scratch.color.g;
        array[index * 3 + 2] = scratch.color.b;
      }

      mesh.instanceMatrix.needsUpdate = true;
      attributes.tint.needsUpdate = true;
    },
    [attributes, budget, layout, palette, scratch],
  );

  // Plot before the first paint, so there is never a frame of stacked unit bars.
  React.useLayoutEffect(() => {
    const mesh = barsRef.current;
    if (!mesh) return;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    barGeometry.setAttribute('aTint', attributes.tint);
    plot(clock.current, 0);
  }, [attributes, barGeometry, plot]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the rig would never
  // answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effect already plotted: a real pseudo-spectrum
    // reading, fully lit and completely still.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const time = clock.current;
    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    plot(time, eased);

    const pulseCycle = 0.5 - 0.5 * Math.cos(time * budget.pulse * TAU);
    discMaterial.emissiveIntensity = 1.05 + pulseCycle * 0.85 + eased * SCRUB_GLOW * 0.5;
    barUniforms.uGlow.value = 1.05 + pulseCycle * 0.15 + eased * SCRUB_GLOW;
    const disc = discRef.current;
    if (disc) disc.scale.setScalar(1 + pulseCycle * 0.06 + eased * 0.1);

    // The ripples launch faster as the scroll lands — the rate rising along with the amplitude.
    const rippleRate = budget.ripple * (1 + eased * SCRUB_RIPPLE_BOOST);
    for (let i = 0; i < RIPPLE_COUNT; i += 1) {
      const mesh = rippleRefs.current[i];
      const material = rippleMaterials[i];
      if (!mesh || !material) continue;
      const offset = RIPPLE_OFFSETS[i] ?? 0;
      const cycle = ((time * rippleRate + offset) % 1 + 1) % 1;
      const radius = lerp(DISC_RADIUS * 1.15, layout.maxRadius, cycle);
      mesh.scale.setScalar(radius);
      material.opacity = (1 - cycle) * 0.55;
    }

    // Standalone: the spectrum above is the whole performance, camera untouched.
    if (!progress) return;

    sampleOrbit(clampProgress(readProgress()), scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      {/* Just enough haze to sink the outer ring into the dark. */}
      <fog attach="fog" args={[palette.floor, 6, 18]} />

      <ambientLight intensity={0.22} />
      <hemisphereLight intensity={0.35} color={palette.rim} groundColor={palette.floor} />
      <directionalLight position={[4, 6, 3]} intensity={0.7} color={palette.rim} />
      <directionalLight position={[-5, 3, -4]} intensity={0.4} color={palette.high} />

      <instancedMesh
        ref={barsRef}
        args={[undefined, undefined, Math.max(layout.slots.length, 1)]}
        geometry={barGeometry}
        material={barMaterial}
        frustumCulled={false}
      />

      <mesh ref={discRef} geometry={discGeometry} material={discMaterial} position={[0, DISC_Y, 0]} rotation={[-Math.PI / 2, 0, 0]} />

      {RIPPLE_OFFSETS.map((offset, index) => (
        <mesh
          key={offset}
          ref={(node) => {
            rippleRefs.current[index] = node;
          }}
          geometry={rippleGeometry}
          material={rippleMaterials[index]}
          position={[0, DISC_Y + 0.002 * (index + 1), 0]}
          rotation={[-Math.PI / 2, 0, 0]}
        />
      ))}

      <mesh geometry={floorGeometry} material={floorMaterial} position={[0, FLOOR_Y, 0]} rotation={[-Math.PI / 2, 0, 0]} />

      {/* Stage floor rhythm, mostly hidden under the rig — it's what keeps the bars from
          reading as floating in a void. */}
      <Grid
        position={[0, FLOOR_Y + 0.004, 0]}
        args={[24, 24]}
        infiniteGrid
        cellSize={0.5}
        cellThickness={0.4}
        cellColor={palette.gridCell}
        sectionSize={2}
        sectionThickness={0.9}
        sectionColor={palette.gridSection}
        fadeDistance={20}
        fadeStrength={1.4}
        fadeFrom={1}
        side={THREE.DoubleSide}
      />

      <ContactShadows
        position={[0, FLOOR_Y + 0.01, 0]}
        scale={12}
        opacity={0.5}
        blur={2.2}
        far={4}
        resolution={256}
        color="#000000"
      />

      {/* Stage softboxes built from emissive planes — no HDRI, no network. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={4} color="#ffffff" scale={[10, 3, 1]} position={[0, 7, 3]} />
        <Lightformer form="rect" intensity={3} color={palette.peak} scale={[3, 8, 1]} position={[-7, 2, 1]} />
        <Lightformer form="rect" intensity={2.4} color={palette.rim} scale={[3, 8, 1]} position={[7, 2, -1]} />
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.35}
          luminanceSmoothing={0.45}
          radius={0.72}
          mipmapBlur
        />
      </EffectComposer>
    </>
  );
}

export interface AudioWavesProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Band/ring count and bloom. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the bar ramp, the centre pulse, the ripples and the rim light. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the spectrum plays continuously. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the ramp and the pulse, `accent` re-hues the peak
   * and the ripples, `density` sets the band/ring count, `speed` sets the pulse/ripple/jitter
   * rates, and `variant` picks the layout: `'radial'` (default, concentric rings), `'linear'`
   * (one straight row — a classic equaliser) or `'sphere'` (bars pointing outward from a
   * fibonacci-placed sphere).
   */
  params?: SceneParams;
}

/**
 * **A radial spectrum analyser, modelled as real geometry.** Concentric rings of instanced bars —
 * bass at the inner ring, running slow and tall; treble at the outer ring, running fast and
 * jittery — each driven by a deterministic pseudo-spectrum (a few sines of time and band index
 * under a shared slow "track swell") so it reads as music rather than a rotating sine wave. Every
 * bar is recoloured up its own amplitude every frame, low to peak, exactly the technique
 * `DataTowers` uses for its value ramp. At the centre a pulsing emissive disc launches a couple of
 * expanding ripple rings that reset on wrap, and a fairly strong bloom pass blooms the hot peaks.
 *
 * Entirely procedural: one extruded bar profile instanced across the whole rig, a disc, two ring
 * primitives, softboxes made of emissive planes. No sample, no texture, no HDRI, no network.
 *
 * Reduced motion parks the rig on one plotted pseudo-spectrum frame, fully lit and completely
 * still — the layout effect that plots it runs before the first paint either way.
 *
 * **Inside `<Scene3DStory>` the scroll turns it up.** Progress tilts the camera from a near
 * top-down plan view down to edge-on at ring level while the whole spectrum gains amplitude and
 * the ripples launch faster — the ambient spectrum keeps playing underneath the whole time.
 * Scroll back and it settles to exactly the plan view it opened on.
 *
 * Use it for music, podcasts, audio production, live events and DJ/promoter sites.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <AudioWaves />
 * </section>
 *
 * @example
 * // Brand-tinted, denser, and run as a classic linear equaliser.
 * <AudioWaves
 *   params={{ primary: '#22d3ee', density: 'dense', speed: 'energetic', variant: 'linear' }}
 *   ariaLabel="A live audio spectrum analyser"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="AudioWaves" params={{ primary: '#a855f7' }} className="h-[75vh]" />
 */
export function AudioWaves({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: AudioWavesProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#a855f7' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(
    () => buildPalette(brand, accent, variant),
    [brand, accent, variant],
  );
  const wave = pickVariant(variant, WAVE_VARIANTS);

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
        fov: 42,
        near: 0.1,
        far: 60,
      }}
    >
      <SceneBackground color={background} />
      <AudioWavesContents
        budget={budget}
        palette={palette}
        variant={wave}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default AudioWaves;
