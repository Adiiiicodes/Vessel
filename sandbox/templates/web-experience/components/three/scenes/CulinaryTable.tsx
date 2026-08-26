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

/** Motion + cost budget. `subtle` is a quiet plate, `high` is a fully dressed one. */
interface Budget {
  /** Ingredient pieces laid out on the spiral. One instanced draw call whatever this is. */
  readonly ingredients: number;
  /** Small garnish forms scattered on top of the ingredients. A second instanced draw call. */
  readonly garnish: number;
  /** Steam particles in the `<points>` plume. */
  readonly steam: number;
  /** Ambient plate yaw, radians per second. */
  readonly turn: number;
  /** Steam rise rate — how fast one particle completes its climb and recycles. */
  readonly steamSpeed: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { ingredients: 13, garnish: 9, steam: 90, turn: 0.05, steamSpeed: 0.15, bloom: 0.3 },
  medium: { ingredients: 19, garnish: 15, steam: 150, turn: 0.08, steamSpeed: 0.21, bloom: 0.46 },
  high: { ingredients: 27, garnish: 22, steam: 230, turn: 0.11, steamSpeed: 0.28, bloom: 0.66 },
};

/** Rate-like budget fields `speed` scales. Never `ingredients`/`garnish`/`steam` — that is `density`'s job. */
const MOTION_KEYS = ['turn', 'steamSpeed'] as const;

/** Which vessel carries the dish. `params.variant` selects it. */
type TableVariant = 'plate' | 'bowl' | 'board';

const TABLE_VARIANTS: readonly TableVariant[] = ['plate', 'bowl', 'board'];

/** Table-top height. Everything is measured off it. */
const TABLE_Y = -1.2;
/** Resting height of the vessel's own origin. */
const VESSEL_Y = TABLE_Y + 0.05;

/** Where food sits on top of each vessel, and how wide the spiral spreads, in local vessel space. */
const VESSEL_SURFACE_Y: Record<TableVariant, number> = { plate: 0.075, bowl: 0.29, board: 0.066 };
const VESSEL_SPREAD: Record<TableVariant, number> = { plate: 0.6, bowl: 0.4, board: 0.7 };

/** The scrub, as absolute endpoints — progress 0 must reproduce the standalone framing exactly. */
const ORBIT = {
  azimuth: [0.3, -0.7] as const,
  radius: [1.55, 3.35] as const,
  height: [3.05, 1.05] as const,
  targetY: [0, 0.24] as const,
};

/** How far the garnish lifts and pops above its resting height as the scrub plays out. */
const SCRUB_GARNISH_LIFT = 0.09;
const SCRUB_GARNISH_SCALE = 0.16;
/** Steam thickens and warms as the scrub plays out — a material change, not just the camera. */
const SCRUB_STEAM_SIZE = 0.85;
const SCRUB_STEAM_OPACITY = 0.55;
const SCRUB_STEAM_WARM = 1;
/** A slow extra turn added on top of the ambient one, so the reveal itself has motion. */
const SCRUB_SPIN = Math.PI * 0.4;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both the orbit and the garnish rise so nothing snaps. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the plate is dressed identically on every render and machine. */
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

interface Palette {
  /** Porcelain / ceramic body of the plate and bowl. */
  readonly ceramic: THREE.Color;
  /** The rim highlight — where the overhead light catches the rolled edge. */
  readonly rim: THREE.Color;
  /** The cutting board's timber. */
  readonly wood: THREE.Color;
  /** The dark table surface everything stands on. */
  readonly table: THREE.Color;
  /** First ingredient tone on the spiral. */
  readonly ingredientA: THREE.Color;
  /** Second ingredient tone, alternated in per-instance colour. */
  readonly ingredientB: THREE.Color;
  /** The small garnish forms — carries the accent, since it is the "chef's touch" detail. */
  readonly garnish: THREE.Color;
  /** Steam at rest: pale and cool. */
  readonly steam: THREE.Color;
  /** Steam at the top of the scrub: thicker and warmed by the overhead light. */
  readonly steamWarm: THREE.Color;
  /** The warm overhead light and its pool on the table. */
  readonly glow: THREE.Color;
}

/** Derive the whole table setting from one brand colour (plus an optional accent and tone). */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    ceramic: at(0.3, hsl.s * 0.1, 0.88),
    rim: at(0.04, Math.min(1, hsl.s + 0.2), 0.7),
    wood: at(-0.06, hsl.s * 0.35 + 0.15, 0.24),
    table: at(-0.1, hsl.s * 0.25, 0.045),
    ingredientA: at(0, Math.min(1, hsl.s + 0.22), 0.5),
    ingredientB: at(0.09, Math.min(1, hsl.s + 0.12), 0.4),
    garnish: at(0.32, Math.min(1, hsl.s * 0.6 + 0.35), 0.4),
    steam: at(-0.02, hsl.s * 0.06, 0.92),
    steamWarm: at(0.05, hsl.s * 0.35 + 0.1, 0.78),
    glow: at(0.03, Math.min(1, hsl.s + 0.28), 0.62),
  };
}

// ── Geometry ─────────────────────────────────────────────────────────────────────────────────

/**
 * A dinner plate, as a lathe: flat underside, a foot ring, a wall that climbs to a rolled rim,
 * then back down into a shallow well. A lathe is the honest tool for it — a plate genuinely IS a
 * profile revolved about its axis, so the rim is exactly round rather than approximated by
 * segments, and it costs one geometry for the whole vessel.
 */
function createPlateGeometry(): THREE.BufferGeometry {
  const profile: THREE.Vector2[] = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.62, 0.0),
    new THREE.Vector2(0.68, 0.015),
    new THREE.Vector2(0.6, 0.03),
    new THREE.Vector2(0.78, 0.045),
    new THREE.Vector2(0.95, 0.075),
    new THREE.Vector2(1.0, 0.1),
    new THREE.Vector2(0.94, 0.115),
    new THREE.Vector2(0.82, 0.095),
    new THREE.Vector2(0.45, 0.06),
    new THREE.Vector2(0.0, 0.055),
  ];
  const geometry = new THREE.LatheGeometry(profile, 48);
  geometry.computeVertexNormals();
  return geometry;
}

/** A deeper bowl: same lathe technique, taller wall, tighter rim. */
function createBowlGeometry(): THREE.BufferGeometry {
  const profile: THREE.Vector2[] = [
    new THREE.Vector2(0.0, 0.0),
    new THREE.Vector2(0.32, 0.0),
    new THREE.Vector2(0.36, 0.02),
    new THREE.Vector2(0.3, 0.045),
    new THREE.Vector2(0.34, 0.09),
    new THREE.Vector2(0.46, 0.2),
    new THREE.Vector2(0.58, 0.3),
    new THREE.Vector2(0.64, 0.36),
    new THREE.Vector2(0.66, 0.39),
    new THREE.Vector2(0.6, 0.4),
    new THREE.Vector2(0.5, 0.37),
    new THREE.Vector2(0.0, 0.25),
  ];
  const geometry = new THREE.LatheGeometry(profile, 44);
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * A wooden serving board: a rounded rectangle extruded thin, standing on its own bottom face.
 *
 * Same technique `DataTowers` uses for its columns — the extrusion runs along +Z, so rotating it
 * onto its side makes +Y the thickness and leaves the rounded footprint lying flat in X/Z.
 */
function createBoardGeometry(width: number, depth: number, thickness: number, radius: number): THREE.BufferGeometry {
  const hw = width / 2;
  const hd = depth / 2;
  const r = Math.min(radius, Math.min(hw, hd) * 0.9);
  const shape = new THREE.Shape();
  shape.moveTo(-hw + r, -hd);
  shape.lineTo(hw - r, -hd);
  shape.quadraticCurveTo(hw, -hd, hw, -hd + r);
  shape.lineTo(hw, hd - r);
  shape.quadraticCurveTo(hw, hd, hw - r, hd);
  shape.lineTo(-hw + r, hd);
  shape.quadraticCurveTo(-hw, hd, -hw, hd - r);
  shape.lineTo(-hw, -hd + r);
  shape.quadraticCurveTo(-hw, -hd, -hw + r, -hd);

  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: 0.012,
    bevelSize: 0.012,
    bevelSegments: 2,
    curveSegments: 8,
  });
  geometry.rotateX(-Math.PI / 2);
  geometry.computeVertexNormals();
  return geometry;
}

interface SpiralItem {
  readonly x: number;
  readonly z: number;
  readonly scale: number;
  readonly rotation: number;
  /** 0..1, used to pick a colour and to phase the ambient bob. */
  readonly seed: number;
  readonly phase: number;
}

/** Golden-angle phyllotaxis — the same packing a sunflower head uses, so items never collide. */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * Lay `count` items out on a deterministic spiral inside `maxRadius`.
 *
 * Position comes from a closed-form formula (no randomness), so it is identical on the server,
 * the client and every rebuild; a seeded PRNG only jitters which items get which scale/rotation.
 */
function createSpiral(count: number, maxRadius: number, seed: number): readonly SpiralItem[] {
  const rng = makeRng(seed);
  const items: SpiralItem[] = [];
  for (let i = 0; i < count; i += 1) {
    const radius = maxRadius * Math.sqrt((i + 0.5) / count);
    const angle = i * GOLDEN_ANGLE;
    items.push({
      x: Math.cos(angle) * radius,
      z: Math.sin(angle) * radius,
      scale: 0.72 + rng() * 0.5,
      rotation: rng() * Math.PI * 2,
      seed: rng(),
      phase: rng() * Math.PI * 2,
    });
  }
  return items;
}

// ── Steam ────────────────────────────────────────────────────────────────────────────────────

interface SteamField {
  readonly positions: Float32Array;
  readonly seeds: Float32Array;
  readonly phases: Float32Array;
}

/** Scatter `count` steam seeds within a small disc above the food. Deterministic, as always. */
function createSteamField(count: number, seed: number): SteamField {
  const rng = makeRng(seed);
  const positions = new Float32Array(count * 3);
  const seeds = new Float32Array(count);
  const phases = new Float32Array(count);

  for (let i = 0; i < count; i += 1) {
    const radius = Math.sqrt(rng()) * 0.26;
    const angle = rng() * Math.PI * 2;
    positions[i * 3] = Math.cos(angle) * radius;
    positions[i * 3 + 1] = rng() * 0.08;
    positions[i * 3 + 2] = Math.sin(angle) * radius * 0.7;
    seeds[i] = rng();
    phases[i] = rng();
  }

  return { positions, seeds, phases };
}

const STEAM_VERTEX = /* glsl */ `
uniform float uTime;
uniform float uSpeed;
uniform float uRise;
uniform float uSpread;
uniform float uSize;
attribute float aSeed;
attribute float aPhase;
varying float vLife;
varying float vSeed;

void main() {
  // Each particle loops through 0..1 forever -- a plume that recycles instead of one that runs
  // out, and driven purely by uTime + a per-particle phase so it is identical on every machine.
  float life = fract(uTime * uSpeed * (0.7 + 0.5 * aSeed) + aPhase);
  vLife = life;
  vSeed = aSeed;

  vec3 pos = position;
  pos.y += life * uRise;
  float wobble = sin(life * 6.2831853 * 2.0 + aSeed * 41.0) * uSpread * life;
  float drift = cos(life * 6.2831853 * 1.5 + aSeed * 23.0) * uSpread * 0.6 * life;
  pos.x += wobble;
  pos.z += drift;

  vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  // Shrinks slightly as it climbs and disperses, and foreshortens with distance like any sprite.
  gl_PointSize = uSize * (1.0 - life * 0.35) * (260.0 / -mvPosition.z);
}
`;

const STEAM_FRAGMENT = /* glsl */ `
uniform vec3 uColor;
uniform float uOpacity;
varying float vLife;
varying float vSeed;

void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  if (d > 0.5) discard;
  // A soft round sprite, not a hard-edged square -- gl_PointCoord is the whole trick.
  float soft = smoothstep(0.5, 0.0, d);
  // Fades in as it leaves the food and fades out well before it reaches the top of its climb.
  float fade = smoothstep(0.0, 0.14, vLife) * smoothstep(1.0, 0.5, vLife);
  float alpha = soft * fade * uOpacity * (0.55 + 0.45 * vSeed);
  gl_FragColor = vec4(uColor, alpha);
}
`;

interface SteamUniforms {
  // Matches `ShaderMaterialParameters['uniforms']` structurally, which is what lets this
  // strongly-typed record be handed straight to `new THREE.ShaderMaterial({ uniforms })`.
  [uniform: string]: THREE.IUniform<any>;
  uTime: THREE.IUniform<number>;
  uSpeed: THREE.IUniform<number>;
  uRise: THREE.IUniform<number>;
  uSpread: THREE.IUniform<number>;
  uSize: THREE.IUniform<number>;
  uOpacity: THREE.IUniform<number>;
  uColor: THREE.IUniform<THREE.Color>;
}

/**
 * The steam material: a hand-written points shader rather than a texture, so the plume costs one
 * draw call for the whole `<points>` field and needs no asset at all — safe in an offline sandbox.
 */
function createSteamMaterial(uniforms: SteamUniforms): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: STEAM_VERTEX,
    fragmentShader: STEAM_FRAGMENT,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The environment probe, the contact shadow and the bloom pass each need a real frame before they
 * are correct, and under reduced motion nothing else ever invalidates.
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
  variant: TableVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

function CulinaryTableContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const vesselRef = React.useRef<THREE.Group>(null);
  const garnishRef = React.useRef<THREE.InstancedMesh>(null);
  const overheadRef = React.useRef<THREE.PointLight>(null);
  const clock = React.useRef(3.1);

  const camera = useThree((state) => state.camera);
  const surfaceY = VESSEL_SURFACE_Y[variant];
  const spread = VESSEL_SPREAD[variant];

  const ingredients = React.useMemo(
    () => createSpiral(budget.ingredients, spread, 0x9d1c4b7),
    [budget.ingredients, spread],
  );
  const garnish = React.useMemo(
    () => createSpiral(budget.garnish, spread * 0.62, 0x2f6ea31),
    [budget.garnish, spread],
  );
  const steamField = React.useMemo(() => createSteamField(budget.steam, 0x77c3a09), [budget.steam]);

  const plateGeometry = React.useMemo(() => createPlateGeometry(), []);
  const bowlGeometry = React.useMemo(() => createBowlGeometry(), []);
  const boardGeometry = React.useMemo(() => createBoardGeometry(1.7, 1.0, 0.06, 0.1), []);
  const tableGeometry = React.useMemo(() => new THREE.PlaneGeometry(60, 60), []);
  const ingredientGeometry = React.useMemo(() => new THREE.CylinderGeometry(0.085, 0.11, 0.05, 10), []);
  const garnishGeometry = React.useMemo(() => new THREE.IcosahedronGeometry(0.024, 0), []);

  const steamGeometry = React.useMemo(() => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(steamField.positions, 3));
    geometry.setAttribute('aSeed', new THREE.BufferAttribute(steamField.seeds, 1));
    geometry.setAttribute('aPhase', new THREE.BufferAttribute(steamField.phases, 1));
    return geometry;
  }, [steamField]);

  const vesselMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.ceramic,
        roughness: 0.32,
        metalness: 0.04,
        envMapIntensity: 1.1,
      }),
    [palette],
  );
  const woodMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.wood,
        roughness: 0.58,
        metalness: 0.0,
        envMapIntensity: 0.6,
      }),
    [palette],
  );
  const tableMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.table,
        roughness: 0.85,
        metalness: 0.05,
        envMapIntensity: 0.3,
      }),
    [palette],
  );
  const ingredientMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: '#ffffff', // per-instance colour arrives through instanceColor
        roughness: 0.5,
        metalness: 0.05,
        envMapIntensity: 0.8,
      }),
    [],
  );
  const garnishMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.garnish,
        roughness: 0.4,
        metalness: 0.05,
        emissive: palette.garnish,
        emissiveIntensity: 0.12,
        envMapIntensity: 1,
      }),
    [palette],
  );

  const steamUniforms = React.useMemo<SteamUniforms>(
    () => ({
      uTime: { value: 0 },
      uSpeed: { value: budget.steamSpeed },
      uRise: { value: 1.55 },
      uSpread: { value: 0.24 },
      uSize: { value: 34 },
      uOpacity: { value: 0.55 },
      uColor: { value: palette.steam.clone() },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const steamMaterial = React.useMemo(() => createSteamMaterial(steamUniforms), [steamUniforms]);

  React.useEffect(() => {
    steamUniforms.uSpeed.value = budget.steamSpeed;
  }, [steamUniforms, budget.steamSpeed]);

  React.useEffect(
    () => () => {
      [
        plateGeometry,
        bowlGeometry,
        boardGeometry,
        tableGeometry,
        ingredientGeometry,
        garnishGeometry,
        steamGeometry,
      ].forEach((item) => item.dispose());
      [vesselMaterial, woodMaterial, tableMaterial, ingredientMaterial, garnishMaterial, steamMaterial].forEach(
        (item) => item.dispose(),
      );
    },
    [
      plateGeometry,
      bowlGeometry,
      boardGeometry,
      tableGeometry,
      ingredientGeometry,
      garnishGeometry,
      steamGeometry,
      vesselMaterial,
      woodMaterial,
      tableMaterial,
      ingredientMaterial,
      garnishMaterial,
      steamMaterial,
    ],
  );

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      euler: new THREE.Euler(),
      position: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      color: new THREE.Color(),
      cameraPosition: new THREE.Vector3(),
      cameraTarget: new THREE.Vector3(),
    }),
    [],
  );

  // Ingredients are dressed once and hold still — only the garnish and the steam carry the
  // motion, so plating them statically keeps the draw call cheap without losing any of the read.
  const ingredientRef = React.useRef<THREE.InstancedMesh>(null);

  React.useLayoutEffect(() => {
    const mesh = ingredientRef.current;
    if (!mesh) return;
    for (let index = 0; index < ingredients.length; index += 1) {
      const item = ingredients[index];
      if (!item) continue;
      scratch.position.set(item.x, surfaceY + item.scale * 0.02, item.z);
      scratch.euler.set(0, item.rotation, 0);
      scratch.quaternion.setFromEuler(scratch.euler);
      scratch.scale.setScalar(item.scale);
      scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
      mesh.setMatrixAt(index, scratch.matrix);
      scratch.color.copy(item.seed > 0.5 ? palette.ingredientA : palette.ingredientB);
      mesh.setColorAt(index, scratch.color);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }, [ingredients, palette, scratch, surfaceY]);

  /**
   * Rest the garnish on the food. `rise` is the scrub's payoff on top of this resting pose — at
   * `rise = 0` (standalone, or progress 0 in a story) this alone must look like a finished plate.
   */
  const plateGarnish = React.useCallback(
    (time: number, rise: number) => {
      const mesh = garnishRef.current;
      if (!mesh) return;

      for (let index = 0; index < garnish.length; index += 1) {
        const item = garnish[index];
        if (!item) continue;
        const bob = Math.sin(time * 0.8 + item.phase) * 0.006;
        const lift = surfaceY + item.scale * 0.04 + bob + rise * SCRUB_GARNISH_LIFT;
        scratch.position.set(item.x, lift, item.z);
        scratch.euler.set(0, item.rotation + time * 0.15, 0.12);
        scratch.quaternion.setFromEuler(scratch.euler);
        scratch.scale.setScalar(item.scale * (1 + rise * SCRUB_GARNISH_SCALE));
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        mesh.setMatrixAt(index, scratch.matrix);
      }
      mesh.instanceMatrix.needsUpdate = true;
    },
    [garnish, scratch, surfaceY],
  );

  React.useLayoutEffect(() => {
    const mesh = garnishRef.current;
    if (!mesh) return;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    plateGarnish(clock.current, 0);
  }, [plateGarnish]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(8);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the table would never
  // answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effects already posed: the plate dressed, the
    // garnish resting, the steam mid-plume, fully lit and completely still.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const time = clock.current;
    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    plateGarnish(time, eased);

    const vessel = vesselRef.current;
    if (vessel) vessel.rotation.y = time * budget.turn + eased * SCRUB_SPIN;

    steamUniforms.uTime.value = time;
    steamUniforms.uSize.value = 34 + eased * 34 * SCRUB_STEAM_SIZE;
    steamUniforms.uOpacity.value = 0.55 + eased * SCRUB_STEAM_OPACITY;
    steamUniforms.uColor.value.copy(palette.steam).lerp(palette.steamWarm, clamp01(eased * SCRUB_STEAM_WARM));

    const overhead = overheadRef.current;
    if (overhead) overhead.intensity = 6 + eased * 5;

    // Standalone hero: the ambient dressing above is the whole performance, camera untouched.
    if (!progress) return;

    sampleOrbit(clampProgress(readProgress()), scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      {/* Just enough haze to sink the table's edges into the dark. */}
      <fog attach="fog" args={[palette.table, 6, 20]} />

      <ambientLight intensity={0.3} />
      <hemisphereLight intensity={0.4} color={palette.rim} groundColor={palette.table} />
      <directionalLight position={[3, 6, 4]} intensity={0.7} color={palette.glow} />
      <directionalLight position={[-5, 3, -3]} intensity={0.3} color={palette.rim} />
      {/* The warm overhead — the single light this whole scene is staged around. */}
      <pointLight
        ref={overheadRef}
        position={[0.4, 2.3, 0.6]}
        intensity={6}
        distance={7}
        color={palette.glow}
        decay={2}
      />

      <group ref={vesselRef} position={[0, VESSEL_Y, 0]}>
        {variant === 'plate' ? <mesh geometry={plateGeometry} material={vesselMaterial} /> : null}
        {variant === 'bowl' ? <mesh geometry={bowlGeometry} material={vesselMaterial} /> : null}
        {variant === 'board' ? <mesh geometry={boardGeometry} material={woodMaterial} /> : null}

        {/* Ingredients: one spiral, one draw call, coloured per-instance from the palette. */}
        <instancedMesh
          ref={ingredientRef}
          args={[undefined, undefined, Math.max(ingredients.length, 1)]}
          geometry={ingredientGeometry}
          material={ingredientMaterial}
          frustumCulled={false}
        />

        {/* Garnish: the small forms the scrub lifts into place. */}
        <instancedMesh
          ref={garnishRef}
          args={[undefined, undefined, Math.max(garnish.length, 1)]}
          geometry={garnishGeometry}
          material={garnishMaterial}
          frustumCulled={false}
        />

        {/* Steam: one shader-driven points field, additive, recycling forever. */}
        <points geometry={steamGeometry} material={steamMaterial} position={[0, surfaceY + 0.05, 0]} />
      </group>

      <mesh geometry={tableGeometry} material={tableMaterial} position={[0, TABLE_Y, 0]} rotation={[-Math.PI / 2, 0, 0]} />

      <ContactShadows
        position={[0, TABLE_Y + 0.006, 0]}
        scale={5}
        opacity={0.6}
        blur={2.2}
        far={3}
        resolution={256}
        color="#000000"
      />

      {/* A softbox studio built from emissive planes — no HDRI, no network. What makes the
          ceramic read as glazed rather than chalky, and gives the garnish a real specular pop. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={4.5} color={palette.glow} scale={[6, 3, 1]} position={[0.4, 4, 1.5]} />
        <Lightformer form="rect" intensity={1.8} color={palette.rim} scale={[3, 6, 1]} position={[-4, 1.5, -1]} />
        <Lightformer form="rect" intensity={1.2} color="#ffffff" scale={[5, 2, 1]} position={[3, -1, 3]} />
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.48}
          luminanceSmoothing={0.4}
          radius={0.62}
          mipmapBlur
        />
      </EffectComposer>
    </>
  );
}

export interface CulinaryTableProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Ingredient/garnish/steam counts and how much the plate turns. Defaults to `'medium'`. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the ingredients, the garnish, the glow and the overhead light. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the plate turns and the steam is always rising. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the ingredients and the light, `accent` re-hues
   * the garnish and rim, `density` sizes the spiral and the steam plume, `speed` sets the turn
   * and rise rate, and `variant` picks the vessel: `'plate'` (default), `'bowl'` or `'board'`.
   */
  params?: SceneParams;
}

/**
 * **A plated dish, modelled.** A ceramic plate — a real lathed profile, flat underside, foot
 * ring, a wall that climbs to a rolled rim and back down into a shallow well — turning slowly
 * under a single warm overhead light, dressed with an instanced spiral of ingredients and a
 * scatter of small garnish forms, with steam rising off it in a hand-written points shader:
 * soft round sprites via `gl_PointCoord`, additive, fading in as they leave the food and fading
 * out before they reach the top of their climb, then recycling forever.
 *
 * Entirely procedural: two lathes (or an extruded board), a cylinder, an icosahedron and a
 * points field. No model, no texture, no HDRI, no network.
 *
 * Reduced motion parks it mid-plume: the plate dressed, the garnish resting, the steam frozen
 * on one soft, fully lit frame.
 *
 * **Inside `<Scene3DStory>` the camera comes in for the shot.** Progress drops the camera from a
 * near-overhead flatlay down into a low three-quarter hero angle while the garnish lifts and
 * pops into place on top of its resting pose, the steam thickens and warms, and the plate keeps
 * turning underneath it all. Scroll back and it settles to exactly the flatlay it opened on.
 *
 * Use it for restaurants, bakeries, catering, meal kits, recipe sites and food delivery.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <CulinaryTable />
 * </section>
 *
 * @example
 * // Brand-tinted, densely dressed, and announced to screen readers.
 * <CulinaryTable
 *   params={{ primary: '#c2410c', accent: '#facc15', density: 'dense', speed: 'calm', variant: 'bowl' }}
 *   ariaLabel="A steaming bowl on a dark table"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="CulinaryTable" params={{ primary: '#e2703a', variant: 'board' }} className="h-[75vh]" />
 */
export function CulinaryTable({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: CulinaryTableProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#e2703a' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  const table = pickVariant(variant, TABLE_VARIANTS);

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
        fov: 36,
        near: 0.1,
        far: 60,
      }}
    >
      <SceneBackground color={background} />
      <CulinaryTableContents budget={budget} palette={palette} variant={table} reduced={reduced} progress={progress} />
    </R3FCanvas>
  );
}

export default CulinaryTable;
