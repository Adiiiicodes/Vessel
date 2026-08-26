'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { ContactShadows, Environment, Lightformer } from '@react-three/drei';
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

/** Motion + cost budget. `subtle` is a calm, coarse drape, `high` is a fully detailed one. */
interface Budget {
  /** Segments per side of the sheet — the only real cost knob here. */
  readonly segments: number;
  /** `1` renders the smaller, slower sheet behind the hero one; `0` omits it. */
  readonly secondary: number;
  /** Cycles per second the fold wave travels across the sheet. */
  readonly foldSpeed: number;
  /** Cycles per second the slower cross-swell travels. */
  readonly swellSpeed: number;
  /** How deep the sheet sags at rest, before any variant/scroll scaling. */
  readonly sagAmount: number;
  /** Fold wave amplitude at rest. */
  readonly ampFold: number;
  /** Swell wave amplitude at rest. */
  readonly ampSwell: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { segments: 40, secondary: 0, foldSpeed: 0.3, swellSpeed: 0.16, sagAmount: 0.3, ampFold: 0.09, ampSwell: 0.14 },
  medium: { segments: 56, secondary: 1, foldSpeed: 0.42, swellSpeed: 0.22, sagAmount: 0.4, ampFold: 0.13, ampSwell: 0.19 },
  high: { segments: 84, secondary: 1, foldSpeed: 0.56, swellSpeed: 0.3, sagAmount: 0.5, ampFold: 0.17, ampSwell: 0.24 },
};

/** Rate-like budget fields `speed` scales. Never `segments`/`secondary` — that is `density`'s job. */
const MOTION_KEYS = ['foldSpeed', 'swellSpeed'] as const;

/** Which cloth this reads as. `params.variant` selects it. */
type FabricVariant = 'silk' | 'linen' | 'velvet';

const FABRIC_VARIANTS: readonly FabricVariant[] = ['silk', 'linen', 'velvet'];

/** Per-variant material and fold tuning. Frequency/speed carry the "tight & fast" vs "broad & slow" read. */
interface VariantTuning {
  readonly roughness: number;
  readonly sheen: number;
  readonly sheenRoughness: number;
  readonly clearcoat: number;
  /** Multiplies the fold wave's spatial frequency — how many folds cross the sheet. */
  readonly foldFreqScale: number;
  /** Multiplies the fold wave's travel speed. */
  readonly foldSpeedScale: number;
  /** Multiplies the body colour's lightness — `velvet` runs the body dark. */
  readonly bodyLightness: number;
}

const VARIANT_TUNING: Record<FabricVariant, VariantTuning> = {
  silk: {
    roughness: 0.18,
    sheen: 0.85,
    sheenRoughness: 0.28,
    clearcoat: 0.25,
    foldFreqScale: 1.55,
    foldSpeedScale: 1.3,
    bodyLightness: 1.0,
  },
  linen: {
    roughness: 0.78,
    sheen: 0.22,
    sheenRoughness: 0.8,
    clearcoat: 0.0,
    foldFreqScale: 0.62,
    foldSpeedScale: 0.65,
    bodyLightness: 1.08,
  },
  velvet: {
    roughness: 0.5,
    sheen: 1.0,
    sheenRoughness: 0.12,
    clearcoat: 0.05,
    foldFreqScale: 1.05,
    foldSpeedScale: 0.95,
    bodyLightness: 0.5,
  },
};

/** Sheet footprint, world units. Portrait, like a length of cloth hung from a rail. */
const SHEET_WIDTH = 3.0;
const SHEET_HEIGHT = 3.8;
const HALF_HEIGHT = SHEET_HEIGHT / 2;
const INV_HEIGHT = 1 / SHEET_HEIGHT;
/** How wide the catenary droop spans. Kept well inside the sheet so `cosh` never runs hot. */
const SAG_WIDTH = SHEET_WIDTH * 0.55;
const INV_SAG_WIDTH = 1 / SAG_WIDTH;
/** The slower cross-swell's spatial frequency — shared by every variant. */
const SWELL_FREQ = 1.05;
/** How much the fold phase couples into the vertical axis, so folds run slightly on the bias. */
const FOLD_SKEW = 0.15;

const FLOOR_Y = -HALF_HEIGHT - 0.55;

/** How far the sag relaxes, the amplitude flattens and the sheet widens by the end of the scroll. */
const SCRUB_SAG_RELEASE = 0.85;
const SCRUB_FOLD_RELEASE = 0.5;
const SCRUB_SWELL_RELEASE = 0.35;
const SCRUB_WIDEN = 0.16;
const SCRUB_SHEEN_SHARPEN = 0.55;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both the camera pull-back and the unfurl so nothing snaps. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** The camera pull-back, as absolute endpoints — progress 0 must reproduce the standalone framing. */
const CAMERA = {
  azimuth: [0.06, -0.12] as const,
  distance: [3.5, 5.3] as const,
  height: [0.3, 1.05] as const,
  targetY: [-0.15, 0.2] as const,
};

/** Writes the camera pose for `value` into the two scratch vectors. Allocates nothing. */
function sampleOrbit(value: number, position: THREE.Vector3, target: THREE.Vector3): void {
  const t = smoothstep01(clamp01(value));
  const azimuth = lerp(CAMERA.azimuth[0], CAMERA.azimuth[1], t);
  const distance = lerp(CAMERA.distance[0], CAMERA.distance[1], t);
  position.set(
    Math.sin(azimuth) * distance,
    lerp(CAMERA.height[0], CAMERA.height[1], t),
    Math.cos(azimuth) * distance,
  );
  target.set(0, lerp(CAMERA.targetY[0], CAMERA.targetY[1], t), 0);
}

/** Resolved once at module scope so the canvas preset and progress 0 are the same shot. */
const START_POSITION = new THREE.Vector3();
const START_TARGET = new THREE.Vector3();
sampleOrbit(0, START_POSITION, START_TARGET);

interface Palette {
  /** The sheet's own base colour. */
  readonly body: THREE.Color;
  /** The sheen highlight tint — carries the accent, since sheen is where a satin reads as coloured. */
  readonly sheenColor: THREE.Color;
  /** Grazing-angle rim light. */
  readonly rim: THREE.Color;
  /** The dark floor the sheet hangs above. */
  readonly floor: THREE.Color;
  /** The secondary sheet's duller, darker tone — it reads as behind by colour as well as blur-free depth. */
  readonly back: THREE.Color;
}

/** Derive the whole drape — body, sheen, rim, floor, backing sheet — from one brand colour. */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    body: at(0, hsl.s * 0.75 + 0.1, 0.4),
    sheenColor: at(0.06, Math.min(1, hsl.s + 0.3), 0.75),
    rim: at(-0.08, hsl.s * 0.5 + 0.15, 0.6),
    floor: at(-0.03, hsl.s * 0.3, 0.03),
    back: at(-0.05, hsl.s * 0.4, 0.22),
  };
}

/**
 * The sheet, as a flat grid. All the shape — folds, swell, catenary sag — is added in the vertex
 * shader below, never here: a flat source mesh is what lets the two sheets share one geometry.
 */
function createFabricGeometry(segments: number): THREE.PlaneGeometry {
  return new THREE.PlaneGeometry(SHEET_WIDTH, SHEET_HEIGHT, segments, segments);
}

/** Uniforms the fabric material's injected shader reads. One set per sheet. */
interface FabricUniforms {
  uTime: THREE.IUniform<number>;
  uSag: THREE.IUniform<number>;
  uAmpFold: THREE.IUniform<number>;
  uFoldFreq: THREE.IUniform<number>;
  uFoldSpeed: THREE.IUniform<number>;
  uAmpSwell: THREE.IUniform<number>;
  uSwellSpeed: THREE.IUniform<number>;
}

const FABRIC_HEAD = /* glsl */ `
uniform float uTime;
uniform float uSag;
uniform float uAmpFold;
uniform float uFoldFreq;
uniform float uFoldSpeed;
uniform float uAmpSwell;
uniform float uSwellSpeed;
// A plain global rather than a varying: it is written in <beginnormal_vertex> (which runs before
// <begin_vertex>) and read back a few lines later in the SAME shader invocation, so the vertex
// position and its analytic normal are computed from one shared calculation, never duplicated.
vec3 gFabricPosition;
`;

/**
 * The whole shape, computed once, here, in `<beginnormal_vertex>` — which three runs BEFORE
 * `<begin_vertex>`, so this is the only point early enough to feed both the position and the
 * normal from the same numbers.
 *
 * The surface is a parametric `P(u, v) = (u, v + sagY(u, v), foldZ(u, v))`: `u`/`v` are the flat
 * plane's own x/y, `sagY` is a catenary droop that grows linearly from the anchored top edge
 * toward the free bottom one, and `foldZ` is a travelling fold wave plus a slower cross-swell.
 * The normal is `normalize(cross(dP/du, dP/dv))` — two ANALYTIC tangents, not a finite-difference
 * hack — which is what keeps the lit folds looking like cloth instead of a flat sheet with a
 * displacement map painted on it.
 */
const FABRIC_NORMAL_BODY = /* glsl */ `
  float u = position.x;
  float v = position.y;

  float coshTerm = cosh(u * ${INV_SAG_WIDTH.toFixed(6)});
  float sinhTerm = sinh(u * ${INV_SAG_WIDTH.toFixed(6)});
  // 1 at the free bottom edge (v = -halfHeight), 0 at the anchored top edge — the sag ramps in
  // exactly where the cloth is actually free to fall.
  float envV = clamp((${HALF_HEIGHT.toFixed(6)} - v) * ${INV_HEIGHT.toFixed(6)}, 0.0, 1.0);
  float sagY = -uSag * envV * (coshTerm - 1.0);
  float dSagYdu = -uSag * envV * sinhTerm * ${INV_SAG_WIDTH.toFixed(6)};
  float dSagYdv = uSag * ${INV_HEIGHT.toFixed(6)} * (coshTerm - 1.0);

  float phase = u * uFoldFreq + v * ${FOLD_SKEW.toFixed(6)} + uTime * uFoldSpeed;
  float swellPhase = v * ${SWELL_FREQ.toFixed(6)} - uTime * uSwellSpeed;
  float foldZ = uAmpFold * sin(phase);
  float swellZ = uAmpSwell * sin(swellPhase);
  float dZdu = uAmpFold * uFoldFreq * cos(phase);
  float dZdv = uAmpFold * ${FOLD_SKEW.toFixed(6)} * cos(phase) + uAmpSwell * ${SWELL_FREQ.toFixed(6)} * cos(swellPhase);

  vec3 tangentU = normalize(vec3(1.0, dSagYdu, dZdu));
  vec3 tangentV = normalize(vec3(0.0, 1.0 + dSagYdv, dZdv));
  objectNormal = normalize(cross(tangentU, tangentV));
  gFabricPosition = vec3(u, v + sagY, foldZ + swellZ);
`;

const FABRIC_POSITION_BODY = /* glsl */ `
  transformed = gFabricPosition;
`;

/**
 * One satin/linen/velvet material, with the fold shape injected into three's own physical shader
 * so the sheet still takes real `sheen`/`clearcoat` lighting and real environment reflections —
 * the whole point, since the lit folds are what make this a cloth and not a bent card. Nothing
 * here loads an asset, which is what makes it safe in an offline sandbox.
 */
function createFabricMaterial(
  uniforms: FabricUniforms,
  color: THREE.Color,
  tuning: VariantTuning,
  sheenColor: THREE.Color,
): THREE.MeshPhysicalMaterial {
  const material = new THREE.MeshPhysicalMaterial({
    color,
    roughness: tuning.roughness,
    metalness: 0,
    sheen: tuning.sheen,
    sheenRoughness: tuning.sheenRoughness,
    sheenColor,
    clearcoat: tuning.clearcoat,
    clearcoatRoughness: 0.3,
    side: THREE.DoubleSide,
    envMapIntensity: 1.1,
  });

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uSag = uniforms.uSag;
    shader.uniforms.uAmpFold = uniforms.uAmpFold;
    shader.uniforms.uFoldFreq = uniforms.uFoldFreq;
    shader.uniforms.uFoldSpeed = uniforms.uFoldSpeed;
    shader.uniforms.uAmpSwell = uniforms.uAmpSwell;
    shader.uniforms.uSwellSpeed = uniforms.uSwellSpeed;

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${FABRIC_HEAD}`)
      .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>\n${FABRIC_NORMAL_BODY}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${FABRIC_POSITION_BODY}`);
  };
  // Without a stable key three re-keys the program off the patched source on every compile. Both
  // sheets share this key on purpose: identical shader CODE, only the uniform VALUES differ, so
  // they compile to one shared WebGLProgram.
  material.customProgramCacheKey = () => 'fashion-fabric-cloth-1';

  return material;
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The environment probe and the contact shadow each need a real frame before they are correct,
 * and under reduced motion nothing else ever invalidates.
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
  variant: FabricVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function FashionFabricContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const frontRef = React.useRef<THREE.Mesh>(null);
  const backRef = React.useRef<THREE.Mesh>(null);
  const clock = React.useRef(1.6);

  const camera = useThree((state) => state.camera);
  const tuning = VARIANT_TUNING[variant];

  const fabricGeometry = React.useMemo(() => createFabricGeometry(budget.segments), [budget.segments]);
  const floorGeometry = React.useMemo(() => new THREE.PlaneGeometry(30, 30), []);

  // Both uniform objects are keyed on `tuning` ALONE, and every budget-derived value is WRITTEN
  // by the layout effect below rather than baked in here. The material memos hang off these
  // objects, so a new one recompiles both shaders — and `scaleMotion` mints a whole new budget
  // object whenever `speed` is not `'normal'`, which would have made a brand's speed hint cost
  // two shader compiles for the sake of two floats.
  const frontUniforms = React.useMemo<FabricUniforms>(
    () => ({
      uTime: { value: 0 },
      uSag: { value: budget.sagAmount },
      uAmpFold: { value: budget.ampFold },
      uFoldFreq: { value: 2.0 * tuning.foldFreqScale },
      uFoldSpeed: { value: budget.foldSpeed * tuning.foldSpeedScale },
      uAmpSwell: { value: budget.ampSwell },
      uSwellSpeed: { value: budget.swellSpeed },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tuning],
  );
  const backUniforms = React.useMemo<FabricUniforms>(
    () => ({
      uTime: { value: 0 },
      uSag: { value: budget.sagAmount * 0.7 },
      uAmpFold: { value: budget.ampFold * 0.55 },
      uFoldFreq: { value: 1.6 * tuning.foldFreqScale },
      uFoldSpeed: { value: budget.foldSpeed * tuning.foldSpeedScale * 0.6 },
      uAmpSwell: { value: budget.ampSwell * 0.55 },
      uSwellSpeed: { value: budget.swellSpeed * 0.6 },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tuning],
  );

  // Keep the budget-derived uniforms current without minting a new uniform object. `useFrame`
  // rewrites uSag/uAmpFold/uAmpSwell every tick anyway, but it returns early under reduced
  // motion — so this is what makes a density or speed change land there too.
  React.useLayoutEffect(() => {
    frontUniforms.uSag.value = budget.sagAmount;
    frontUniforms.uAmpFold.value = budget.ampFold;
    frontUniforms.uFoldFreq.value = 2.0 * tuning.foldFreqScale;
    frontUniforms.uFoldSpeed.value = budget.foldSpeed * tuning.foldSpeedScale;
    frontUniforms.uAmpSwell.value = budget.ampSwell;
    frontUniforms.uSwellSpeed.value = budget.swellSpeed;

    backUniforms.uSag.value = budget.sagAmount * 0.7;
    backUniforms.uAmpFold.value = budget.ampFold * 0.55;
    backUniforms.uFoldFreq.value = 1.6 * tuning.foldFreqScale;
    backUniforms.uFoldSpeed.value = budget.foldSpeed * tuning.foldSpeedScale * 0.6;
    backUniforms.uAmpSwell.value = budget.ampSwell * 0.55;
    backUniforms.uSwellSpeed.value = budget.swellSpeed * 0.6;
  }, [backUniforms, budget, frontUniforms, tuning]);

  const frontColor = React.useMemo(
    () => palette.body.clone().multiplyScalar(tuning.bodyLightness),
    [palette, tuning],
  );
  const frontMaterial = React.useMemo(
    () => createFabricMaterial(frontUniforms, frontColor, tuning, palette.sheenColor),
    [frontUniforms, frontColor, tuning, palette],
  );
  const backMaterial = React.useMemo(
    () => createFabricMaterial(backUniforms, palette.back, tuning, palette.sheenColor),
    [backUniforms, tuning, palette],
  );
  const floorMaterial = React.useMemo(
    () => new THREE.MeshStandardMaterial({ color: palette.floor, roughness: 0.95, metalness: 0.04 }),
    [palette],
  );

  const baseFrontSheenRoughness = tuning.sheenRoughness;

  // Scratch object reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(() => ({ cameraTarget: new THREE.Vector3() }), []);

  React.useEffect(
    () => () => {
      [fabricGeometry, floorGeometry].forEach((item) => item.dispose());
      [frontMaterial, backMaterial, floorMaterial].forEach((item) => item.dispose());
    },
    [fabricGeometry, floorGeometry, frontMaterial, backMaterial, floorMaterial],
  );

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the sheet would never
  // answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the uniforms already carry from creation, above: full sag,
    // full fold/swell amplitude, `uTime` frozen at 0. Still a complete, non-degenerate drape —
    // the fold pattern is a function of position as well as time, so freezing time never flattens
    // it — fully lit and completely still.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const time = clock.current;
    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    // Blend, don't switch: the folds keep travelling underneath the unfurl the whole time.
    frontUniforms.uTime.value = time;
    backUniforms.uTime.value = time;
    frontUniforms.uSag.value = budget.sagAmount * (1 - eased * SCRUB_SAG_RELEASE);
    backUniforms.uSag.value = budget.sagAmount * 0.7 * (1 - eased * SCRUB_SAG_RELEASE);
    frontUniforms.uAmpFold.value = budget.ampFold * (1 - eased * SCRUB_FOLD_RELEASE);
    backUniforms.uAmpFold.value = budget.ampFold * 0.55 * (1 - eased * SCRUB_FOLD_RELEASE);
    frontUniforms.uAmpSwell.value = budget.ampSwell * (1 - eased * SCRUB_SWELL_RELEASE);
    backUniforms.uAmpSwell.value = budget.ampSwell * 0.55 * (1 - eased * SCRUB_SWELL_RELEASE);

    // The sheen sharpens as the cloth flattens toward the camera — a lower sheenRoughness reads
    // as a crisper highlight, exactly what a stretched-taut sheet does under a softbox.
    frontMaterial.sheenRoughness = baseFrontSheenRoughness * (1 - eased * SCRUB_SHEEN_SHARPEN);

    const front = frontRef.current;
    if (front) {
      front.scale.x = 1 + eased * SCRUB_WIDEN;
      front.position.z = eased * 0.12;
    }
    const back = backRef.current;
    if (back) back.scale.x = 1 + eased * SCRUB_WIDEN * 0.7;

    // Standalone: the drape above is the whole performance, camera untouched.
    if (!progress) return;

    // `sampleOrbit` writes straight into the camera's own position vector — one fewer scratch
    // object, since nothing else ever needs the pre-move value.
    sampleOrbit(clampProgress(readProgress()), state.camera.position, scratch.cameraTarget);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      <fog attach="fog" args={[palette.floor, 5, 16]} />

      <ambientLight intensity={0.3} />
      <hemisphereLight intensity={0.4} color={palette.rim} groundColor={palette.floor} />
      {/* The raking key is the whole reason the sheen reads — a satin lit head-on looks flat. */}
      <directionalLight position={[3.4, 2.6, 3]} intensity={1.4} color="#ffffff" />
      <directionalLight position={[-4, 1.6, -2]} intensity={0.5} color={palette.rim} />

      {budget.secondary === 1 ? (
        <mesh
          ref={backRef}
          geometry={fabricGeometry}
          material={backMaterial}
          position={[0.25, -0.1, -0.85]}
          scale={[0.88, 0.9, 1]}
        />
      ) : null}

      <mesh ref={frontRef} geometry={fabricGeometry} material={frontMaterial} position={[0, 0, 0]} />

      <mesh geometry={floorGeometry} material={floorMaterial} position={[0, FLOOR_Y, 0]} rotation={[-Math.PI / 2, 0, 0]} />

      <ContactShadows
        position={[0, FLOOR_Y + 0.01, 0]}
        scale={8}
        opacity={0.45}
        blur={2.4}
        far={3.5}
        resolution={256}
        color="#000000"
      />

      {/* A softbox to one side plus a broad fill — no HDRI, no network. The side light is what
          draws the classic satin sheen streak diagonally across the folds. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={3.4} color="#ffffff" scale={[2.5, 6, 1]} position={[4, 2, 2]} />
        <Lightformer form="rect" intensity={1.6} color={palette.rim} scale={[6, 4, 1]} position={[-3, 3, -3]} />
        <Lightformer form="rect" intensity={1.1} color="#ffffff" scale={[8, 3, 1]} position={[0, -3, 4]} />
      </Environment>
    </>
  );
}

export interface FashionFabricProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Segment count and whether the backing sheet renders. Defaults to `'medium'`. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the cloth body, the sheen and the rim light. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the folds travel continuously. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the cloth body, `accent` re-hues the sheen
   * highlight, `density` sets the segment count and the backing sheet, `speed` sets the fold and
   * swell travel rate, and `variant` picks the cloth: `'silk'` (default — low roughness, high
   * sheen, tight fast folds), `'linen'` (high roughness, low sheen, broad slow folds) or
   * `'velvet'` (very high sheen, a dark body and a strong grazing-angle rim).
   */
  params?: SceneParams;
}

/**
 * **A single large sheet of cloth, hanging and flowing.** A high-segment plane, displaced entirely
 * in a vertex shader by a travelling fold wave, a slower cross-swell and a gentle catenary sag
 * that deepens from the anchored top edge toward the free bottom one — with two ANALYTIC tangents
 * crossed to give it a real normal every frame, so the lit folds read as cloth rather than a flat
 * card with a bump map on it. A smaller, slower, darker sheet floats behind it for depth, and a
 * soft contact shadow keeps the whole thing off a floor it would otherwise float above. Rendered
 * double-sided in a satin `MeshPhysicalMaterial` — real `sheen`/`sheenRoughness`/`sheenColor` and
 * a touch of `clearcoat` — lit by a raking side softbox, which is the one thing that makes a satin
 * read as satin instead of matte fabric.
 *
 * Entirely procedural: one plane, shaped and lit, no sample, no texture, no HDRI, no network.
 *
 * Reduced motion parks the sheet on one shaped frame — sagging, folded and fully lit — completely
 * still.
 *
 * **Inside `<Scene3DStory>` the sheet unfurls.** Progress relaxes the sag, flattens the fold and
 * swell amplitude and widens the sheet toward the camera, sharpening the sheen highlight as it
 * goes — while the camera pulls back and rises to take in the fuller reveal. The folds never stop
 * travelling underneath it. Scroll back and it re-drapes to exactly the hang it opened on.
 *
 * Use it for fashion, apparel, textiles, interiors and luxury goods.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <FashionFabric />
 * </section>
 *
 * @example
 * // Brand-tinted velvet, denser, announced to screen readers.
 * <FashionFabric
 *   params={{ primary: '#0f172a', accent: '#facc15', density: 'dense', variant: 'velvet' }}
 *   ariaLabel="A sheet of velvet cloth, folding and catching the light"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="FashionFabric" params={{ primary: '#be123c' }} className="h-[75vh]" />
 */
export function FashionFabric({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: FashionFabricProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#be123c' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(
    () => buildPalette(brand, accent, variant),
    [brand, accent, variant],
  );
  const cloth = pickVariant(variant, FABRIC_VARIANTS);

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
        far: 40,
      }}
    >
      <SceneBackground color={background} />
      <FashionFabricContents
        budget={budget}
        palette={palette}
        variant={cloth}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default FashionFabric;
