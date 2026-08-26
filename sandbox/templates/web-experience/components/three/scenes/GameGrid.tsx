'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame, useThree } from '@react-three/fiber';
import { Environment, Grid, Lightformer, MeshReflectorMaterial } from '@react-three/drei';
import { Bloom, ChromaticAberration, EffectComposer } from '@react-three/postprocessing';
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

/** Motion + cost budget. `subtle` is a small quiet arena, `high` is a packed, fast one. */
interface Budget {
  /** Grid side length — the floor is `resolution × resolution` cubes, one instanced draw call. */
  readonly resolution: number;
  /** Wave travel rate. */
  readonly waveRate: number;
  /** Player-run rate along its lap. */
  readonly runRate: number;
  readonly bloom: number;
}

const BUDGET: Record<SceneIntensity, Budget> = {
  subtle: { resolution: 16, waveRate: 0.5, runRate: 0.4, bloom: 0.55 },
  medium: { resolution: 20, waveRate: 0.72, runRate: 0.55, bloom: 0.8 },
  high: { resolution: 24, waveRate: 1.0, runRate: 0.72, bloom: 1.05 },
};

/** Rate-like budget fields `speed` scales. Never `resolution` — that is `density`'s job. */
const MOTION_KEYS = ['waveRate', 'runRate'] as const;

/** How the floor is built. `params.variant` selects it. */
type GridVariant = 'arena' | 'tunnel' | 'maze';

const GRID_VARIANTS: readonly GridVariant[] = ['arena', 'tunnel', 'maze'];

/** World units between cube centres. */
const SPACING = 0.34;
/** Footprint of one cube. The remainder of `SPACING` is the neon gap between cells. */
const FOOTPRINT = 0.26;
const FLOOR_Y = 0;
const MIN_HEIGHT = 0.05;
const WAVE_AMPLITUDE_REST = 0.32;
const WAVE_AMPLITUDE_OPEN = 0.62;
/** Tunnel-variant radius the grid is wrapped onto. */
const TUNNEL_RADIUS = 2.1;
/** Maze-variant wall height and the fraction of cells held tall. */
const MAZE_WALL_HEIGHT = 0.9;
const MAZE_WALL_RATIO = 0.32;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Smoothstep. Eases both ends of the scrub so nothing snaps at the top or bottom. */
function smoothstep01(value: number): number {
  return value * value * (3 - 2 * value);
}

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/** Mulberry32 — deterministic, so the arena is laid out identically on every render and machine. */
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
  const azimuth = lerp(0.7, 0.18, t);
  const radius = lerp(5.4, 3.0, t);
  position.set(Math.sin(azimuth) * radius, lerp(4.6, 1.15, t), Math.cos(azimuth) * radius);
  target.set(0, lerp(0.1, 0.35, t), 0);
}

/** Resolved once at module scope so the canvas preset and progress 0 are the same shot. */
const START_POSITION = new THREE.Vector3();
const START_TARGET = new THREE.Vector3();
sampleOrbit(0, START_POSITION, START_TARGET);

interface Palette {
  /** Value ramp: the cool floor of the wave. */
  readonly cool: THREE.Color;
  /** Value ramp: the hot crest of the wave. */
  readonly hot: THREE.Color;
  readonly peak: THREE.Color;
  /** The player's own voxel — the single brightest thing in the arena. */
  readonly player: THREE.Color;
  /** Trailing echoes behind the player. */
  readonly trail: THREE.Color;
  readonly rail: THREE.Color;
  readonly floor: THREE.Color;
  readonly gridCell: THREE.Color;
  readonly gridSection: THREE.Color;
  readonly fog: THREE.Color;
}

/** Derive the whole arena — value ramp, rails, player, floor, grid — from one brand colour. */
function buildPalette(color: string, accent?: string, variant?: string): Palette {
  const { hsl, at } = createSwatchFactory(color, { accent, variant });

  return {
    cool: at(-0.08, hsl.s * 0.75 + 0.12, 0.32),
    hot: at(0.05, Math.min(1, hsl.s + 0.25), 0.6),
    peak: at(0.12, Math.min(1, hsl.s + 0.35), 0.78),
    player: at(0.16, Math.min(1, hsl.s + 0.4), 0.86),
    trail: at(0.1, Math.min(1, hsl.s + 0.3), 0.62),
    rail: at(0.02, Math.min(1, hsl.s + 0.2), 0.58),
    floor: at(-0.03, hsl.s * 0.3, 0.03),
    gridCell: at(0, hsl.s * 0.4, 0.2),
    gridSection: at(0.04, hsl.s * 0.6, 0.4),
    fog: at(-0.03, hsl.s * 0.35, 0.03),
  };
}

// ── Layout ───────────────────────────────────────────────────────────────────────────────────

interface Cell {
  readonly i: number;
  readonly j: number;
  readonly x: number;
  readonly z: number;
  /** `maze` only: held permanently tall, floor otherwise. */
  readonly wall: boolean;
}

interface Field {
  readonly cells: readonly Cell[];
  readonly extent: number;
  readonly half: number;
}

/** Lay the grid out. Deterministic — the seeded wall pattern never reshuffles between renders. */
function createField(resolution: number): Field {
  const rng = makeRng(0x6a11f0);
  const cells: Cell[] = [];
  const half = (resolution - 1) / 2;
  const extent = half * SPACING + FOOTPRINT * 0.5;

  for (let i = 0; i < resolution; i += 1) {
    for (let j = 0; j < resolution; j += 1) {
      cells.push({
        i,
        j,
        x: (i - half) * SPACING,
        z: (j - half) * SPACING,
        wall: rng() < MAZE_WALL_RATIO,
      });
    }
  }

  return { cells, extent, half };
}

/** The travelling wave: a blend of a radial ripple and a diagonal front. */
function waveHeight(x: number, z: number, time: number, amplitude: number, rate: number): number {
  const radial = Math.hypot(x, z);
  const diagonal = (x + z) * 0.5;
  const phaseA = radial * 2.6 - time * rate * 2.6;
  const phaseB = diagonal * 1.7 + time * rate * 1.1;
  return amplitude * (Math.sin(phaseA) * 0.62 + Math.sin(phaseB) * 0.38) * 0.5 + amplitude * 0.5;
}

/** The player's deterministic lap — a Lissajous loop bounded well inside the arena. */
function playerPath(t: number, extent: number, out: THREE.Vector2): void {
  out.set(Math.sin(t * 0.55) * extent * 0.68, Math.sin(t * 0.83 + 1.15) * extent * 0.68);
}

/**
 * Ask the renderer for a handful of extra frames after mount.
 *
 * The bloom pass and the reflector each need a real frame before they are correct, and under
 * reduced motion nothing else ever invalidates.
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
  variant: GridVariant;
  reduced: boolean;
  /**
   * Scroll progress from a surrounding `<Scene3DStory>`, or `null` when the scene stands alone in
   * a `<Hero3D>`. It arrives as a plain prop because React context does not cross the `<Canvas>`
   * reconciler boundary.
   */
  progress: MotionValue<number> | null;
}

const TRAIL_MAX = 9;
/** Phase gap between the player and each trailing echo, in the same units as `playerPath`'s `t`. */
const TRAIL_GAP = 0.12;
const UP = new THREE.Vector3(0, 1, 0);

function GameGridContents({ budget, palette, variant, reduced, progress }: ContentsProps) {
  const floorRef = React.useRef<THREE.InstancedMesh>(null);
  const trailRef = React.useRef<THREE.InstancedMesh>(null);
  const playerRef = React.useRef<THREE.Mesh>(null);
  const playerLightRef = React.useRef<THREE.PointLight>(null);
  const clock = React.useRef(2.1);

  const camera = useThree((state) => state.camera);
  const field = React.useMemo(() => createField(budget.resolution), [budget.resolution]);

  const cubeGeometry = React.useMemo(() => new THREE.BoxGeometry(FOOTPRINT, 1, FOOTPRINT), []);
  const playerGeometry = React.useMemo(
    () => new THREE.BoxGeometry(FOOTPRINT * 1.3, FOOTPRINT * 1.3, FOOTPRINT * 1.3),
    [],
  );
  const trailGeometry = React.useMemo(() => new THREE.BoxGeometry(FOOTPRINT, FOOTPRINT, FOOTPRINT), []);
  const railGeometry = React.useMemo(
    () => new THREE.BoxGeometry(field.extent * 2 + 0.1, 0.14, 0.03),
    [field.extent],
  );
  const floorPlateGeometry = React.useMemo(
    () => new THREE.PlaneGeometry(field.extent * 2.6, field.extent * 2.6),
    [field.extent],
  );

  const cubeMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.32,
        metalness: 0.35,
        emissiveIntensity: 0.9,
      }),
    [],
  );
  const playerMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.player,
        roughness: 0.15,
        metalness: 0.4,
        emissive: palette.player,
        emissiveIntensity: 1.6,
        toneMapped: false,
      }),
    [palette],
  );
  const trailMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.trail,
        roughness: 0.2,
        metalness: 0.3,
        emissive: palette.trail,
        emissiveIntensity: 0.9,
        transparent: true,
      }),
    [palette],
  );
  const railMaterial = React.useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: palette.rail,
        roughness: 0.25,
        metalness: 0.5,
        emissive: palette.rail,
        emissiveIntensity: 0.8,
      }),
    [palette],
  );
  React.useEffect(
    () => () => {
      [cubeGeometry, playerGeometry, trailGeometry, railGeometry, floorPlateGeometry].forEach((item) =>
        item.dispose(),
      );
      [cubeMaterial, playerMaterial, trailMaterial, railMaterial].forEach((item) => item.dispose());
    },
    [
      cubeGeometry,
      playerGeometry,
      trailGeometry,
      railGeometry,
      floorPlateGeometry,
      cubeMaterial,
      playerMaterial,
      trailMaterial,
      railMaterial,
    ],
  );

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      position: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      color: new THREE.Color(),
      direction: new THREE.Vector3(),
      playerLocal: new THREE.Vector2(),
      trailLocal: new THREE.Vector2(),
      cameraPosition: new THREE.Vector3(),
      cameraTarget: new THREE.Vector3(),
    }),
    [],
  );

  const cubeColorArray = React.useMemo(
    () => new Float32Array(field.cells.length * 3),
    [field.cells.length],
  );
  /** A subtle neon fringe on the bloom highlights — memoised so postprocessing never re-allocates. */
  const chromaOffset = React.useMemo(() => new THREE.Vector2(0.0006, 0.0006), []);

  React.useLayoutEffect(() => {
    const mesh = floorRef.current;
    if (!mesh) return;
    mesh.instanceColor = new THREE.InstancedBufferAttribute(cubeColorArray, 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
  }, [cubeColorArray]);

  /**
   * Compute one cell's world transform for the current variant, `time` and scrub `eased`.
   * Writes into `scratch.position` / `scratch.quaternion` / `scratch.scale` and returns the
   * normalised 0..1 height used for the colour ramp.
   */
  const placeCell = React.useCallback(
    (cell: Cell, time: number, eased: number): number => {
      const amplitude = lerp(WAVE_AMPLITUDE_REST, WAVE_AMPLITUDE_OPEN, eased);
      const rate = budget.waveRate * (1 + eased * 0.6);

      let height: number;
      if (variant === 'maze') {
        const wave = cell.wall
          ? 0
          : waveHeight(cell.x, cell.z, time, amplitude * 0.3, rate) * 0.2;
        height = cell.wall ? MAZE_WALL_HEIGHT : MIN_HEIGHT + 0.05 + wave;
      } else {
        height = Math.max(MIN_HEIGHT, waveHeight(cell.x, cell.z, time, amplitude, rate));
      }

      if (variant === 'tunnel') {
        const angle = (cell.i / budget.resolution) * Math.PI * 2;
        const depth = cell.j * SPACING;
        const radius = TUNNEL_RADIUS + height;
        scratch.position.set(Math.cos(angle) * radius, Math.sin(angle) * radius, -depth + field.extent);
        scratch.direction.set(Math.cos(angle), Math.sin(angle), 0);
        scratch.quaternion.setFromUnitVectors(UP, scratch.direction);
        scratch.scale.set(1, height, 1);
      } else {
        scratch.position.set(cell.x, FLOOR_Y + height / 2, cell.z);
        scratch.quaternion.identity();
        scratch.scale.set(1, height, 1);
      }

      return clamp01((height - MIN_HEIGHT) / (variant === 'maze' ? MAZE_WALL_HEIGHT : WAVE_AMPLITUDE_OPEN));
    },
    [budget.resolution, budget.waveRate, field.extent, scratch, variant],
  );

  /** Plot the whole floor for one moment. Shared by the pre-paint layout effect and every frame. */
  const plotField = React.useCallback(
    (time: number, eased: number) => {
      const mesh = floorRef.current;
      if (!mesh) return;

      for (let index = 0; index < field.cells.length; index += 1) {
        const cell = field.cells[index];
        if (!cell) continue;
        const value = placeCell(cell, time, eased);
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        mesh.setMatrixAt(index, scratch.matrix);

        scratch.color.copy(palette.cool).lerp(palette.hot, Math.pow(value, 0.85));
        scratch.color.lerp(palette.peak, clamp01((value - 0.62) / 0.38) * 0.8);
        cubeColorArray[index * 3] = scratch.color.r;
        cubeColorArray[index * 3 + 1] = scratch.color.g;
        cubeColorArray[index * 3 + 2] = scratch.color.b;
      }

      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    },
    [cubeColorArray, field.cells, palette, placeCell, scratch],
  );

  /** Plot the player and its trailing echoes for one moment — a pure function of `time`. */
  const plotPlayer = React.useCallback(
    (time: number, eased: number) => {
      const trailMesh = trailRef.current;
      const trailCount = Math.round(lerp(3, TRAIL_MAX, eased));
      const runTime = time * budget.runRate;

      playerPath(runTime, field.extent, scratch.playerLocal);
      const playerHeight = Math.max(
        MIN_HEIGHT,
        waveHeight(scratch.playerLocal.x, scratch.playerLocal.y, time, WAVE_AMPLITUDE_OPEN, budget.waveRate),
      );
      const player = playerRef.current;
      if (player) {
        player.position.set(scratch.playerLocal.x, FLOOR_Y + playerHeight + FOOTPRINT * 0.5, scratch.playerLocal.y);
      }
      const light = playerLightRef.current;
      if (light) {
        light.position.set(scratch.playerLocal.x, FLOOR_Y + playerHeight + 0.3, scratch.playerLocal.y);
        light.intensity = 3.2 + eased * 3.4;
      }

      if (!trailMesh) return;
      for (let t = 0; t < TRAIL_MAX; t += 1) {
        if (t >= trailCount) {
          scratch.scale.setScalar(0);
          scratch.matrix.compose(scratch.position.set(0, -50, 0), IDENTITY_QUATERNION, scratch.scale);
          trailMesh.setMatrixAt(t, scratch.matrix);
          continue;
        }
        playerPath(runTime - (t + 1) * TRAIL_GAP, field.extent, scratch.trailLocal);
        const trailHeight = Math.max(
          MIN_HEIGHT,
          waveHeight(scratch.trailLocal.x, scratch.trailLocal.y, time, WAVE_AMPLITUDE_OPEN, budget.waveRate),
        );
        const fade = 1 - t / TRAIL_MAX;
        scratch.position.set(scratch.trailLocal.x, FLOOR_Y + trailHeight + FOOTPRINT * 0.4, scratch.trailLocal.y);
        scratch.scale.setScalar((0.55 + fade * 0.4) * (0.7 + eased * 0.3));
        scratch.matrix.compose(scratch.position, IDENTITY_QUATERNION, scratch.scale);
        trailMesh.setMatrixAt(t, scratch.matrix);
      }
      trailMesh.instanceMatrix.needsUpdate = true;
    },
    [budget.runRate, budget.waveRate, field.extent, scratch],
  );

  // Plot before the first paint, so there is never a frame of stacked unit cubes at the origin
  // and reduced motion freezes on a complete, fully-lit pose.
  React.useLayoutEffect(() => {
    const mesh = floorRef.current;
    if (mesh) mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    plotField(clock.current, 0);
    plotPlayer(clock.current, 0);
  }, [plotField, plotPlayer]);

  // Standalone framing, set once. The story's progress-0 pose resolves to exactly this.
  React.useLayoutEffect(() => {
    camera.position.copy(START_POSITION);
    camera.lookAt(START_TARGET);
  }, [camera]);

  useWarmFrames(6);

  const readProgress = useProgressReader(progress);
  // On a demand frameloop the canvas paints once and sleeps; without this the arena would never
  // answer the scroll at all.
  useInvalidateOnProgress(progress);

  useFrame((state, delta) => {
    // Reduced motion holds the frame the layout effect already plotted: the resting wave, the
    // player at its lap start with three echoes, fully lit and completely still.
    if (reduced) return;

    clock.current += Math.min(delta, 0.05);
    const time = clock.current;
    const eased = progress ? smoothstep01(clampProgress(readProgress())) : 0;

    plotField(time, eased);
    plotPlayer(time, eased);

    // Standalone hero: the ambient loop above is the whole performance, camera untouched.
    if (!progress) return;

    sampleOrbit(clampProgress(readProgress()), scratch.cameraPosition, scratch.cameraTarget);
    state.camera.position.copy(scratch.cameraPosition);
    state.camera.lookAt(scratch.cameraTarget);
  });

  return (
    <>
      {/* Just enough haze to sink the far edge of the arena into the dark. */}
      <fog attach="fog" args={[palette.fog, 5, 15]} />

      <ambientLight intensity={0.22} />
      <hemisphereLight intensity={0.3} color={palette.hot} groundColor={palette.fog} />
      <directionalLight position={[3, 6, 4]} intensity={0.7} />
      <pointLight ref={playerLightRef} intensity={3.2} distance={3.4} color={palette.player} />

      {/* The voxel floor: one instanced draw call, coloured every frame from its own height. */}
      <instancedMesh
        ref={floorRef}
        args={[undefined, undefined, Math.max(field.cells.length, 1)]}
        geometry={cubeGeometry}
        material={cubeMaterial}
        frustumCulled={false}
      />

      {/* The player, bright and alone, and its trailing echoes right behind it. */}
      <mesh ref={playerRef} geometry={playerGeometry} material={playerMaterial} />
      <instancedMesh
        ref={trailRef}
        args={[undefined, undefined, TRAIL_MAX]}
        geometry={trailGeometry}
        material={trailMaterial}
        frustumCulled={false}
      />

      {variant !== 'tunnel' ? (
        <>
          {/* Neon boundary rails around the arena. */}
          <mesh geometry={railGeometry} material={railMaterial} position={[0, 0.02, -field.extent]} />
          <mesh geometry={railGeometry} material={railMaterial} position={[0, 0.02, field.extent]} />
          <mesh
            geometry={railGeometry}
            material={railMaterial}
            position={[-field.extent, 0.02, 0]}
            rotation={[0, Math.PI / 2, 0]}
          />
          <mesh
            geometry={railGeometry}
            material={railMaterial}
            position={[field.extent, 0.02, 0]}
            rotation={[0, Math.PI / 2, 0]}
          />

          {/* A dark reflective floor beneath the voxels — it is what doubles the neon downward. */}
          <mesh geometry={floorPlateGeometry} position={[0, FLOOR_Y - 0.01, 0]} rotation={[-Math.PI / 2, 0, 0]}>
            <MeshReflectorMaterial
              mirror={0.4}
              resolution={256}
              blur={[200, 60]}
              mixBlur={1}
              mixStrength={20}
              mixContrast={1.1}
              depthScale={0.6}
              minDepthThreshold={0.3}
              maxDepthThreshold={1.4}
              roughness={0.85}
              metalness={0.6}
              color={palette.floor}
            />
          </mesh>

          {/* Scanline grid, aligned to the voxel spacing. */}
          <Grid
            position={[0, FLOOR_Y, 0]}
            args={[field.extent * 2, field.extent * 2]}
            infiniteGrid
            cellSize={SPACING}
            cellThickness={0.4}
            cellColor={palette.gridCell}
            sectionSize={SPACING * 4}
            sectionThickness={0.9}
            sectionColor={palette.gridSection}
            fadeDistance={18}
            fadeStrength={1.5}
            fadeFrom={1}
            side={THREE.DoubleSide}
          />
        </>
      ) : null}

      {/* Arcade softboxes built from emissive planes — no HDRI, no network. What makes the
          reflective floor and the metal rails read as lit rather than flat-shaded. */}
      <Environment resolution={256}>
        <Lightformer form="rect" intensity={3} color="#ffffff" scale={[10, 3, 1]} position={[0, 6, 0]} />
        <Lightformer form="rect" intensity={3.4} color={palette.hot} scale={[3, 7, 1]} position={[-6, 1.5, 3]} />
        <Lightformer form="rect" intensity={2.8} color={palette.cool} scale={[3, 7, 1]} position={[6, 1.5, -3]} />
      </Environment>

      <EffectComposer multisampling={4}>
        <Bloom
          intensity={budget.bloom}
          luminanceThreshold={0.28}
          luminanceSmoothing={0.4}
          radius={0.75}
          mipmapBlur
        />
        <ChromaticAberration offset={chromaOffset} radialModulation={false} modulationOffset={0} />
      </EffectComposer>
    </>
  );
}

/** A fixed identity — the trail and stacked-off instances carry no rotation. */
const IDENTITY_QUATERNION = new THREE.Quaternion();

export interface GameGridProps {
  /** Sizing/positioning for the canvas element. It fills its parent by default. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Grid resolution and bloom. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: SceneIntensity;
  /** Any CSS colour. Drives the value ramp, the player, the rails and the grid. */
  color?: string;
  /** Force the frameloop. Defaults to `true`: the wave rolls and the player runs its lap. */
  ambient?: boolean;
  /** Replaces the fallback painted when WebGL is unavailable. */
  poster?: React.ReactNode;
  /**
   * Fires once the scene has genuinely painted. Forwarded straight to `R3FCanvas` — without it
   * the poster behind the canvas never retires and bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * Brand + theme parameters. `primary` colours the value ramp and the player, `accent` re-hues
   * the trail and rails, `density` sets the grid resolution, `speed` sets the wave and run rate,
   * and `variant` picks the floor: `'arena'` (default, a flat neon floor), `'tunnel'` (the same
   * voxels wrapped into a cylinder the camera flies through) or `'maze'` (a seeded subset of
   * voxels held tall as walls, the rest low).
   */
  params?: SceneParams;
}

/**
 * **A neon voxel arena.** A floor of instanced cubes — one draw call, however dense the grid —
 * whose heights follow a travelling radial/diagonal wave and whose colour is rewritten every
 * frame from that same height, cool at the floor and hot at the crest. A single bright "player"
 * voxel runs a deterministic lap across the arena on top of the wave, trailing a comet of dimmer
 * instanced echoes, inside a ring of neon boundary rails over a dark reflective floor with a
 * scanline grid and a strong bloom.
 *
 * Entirely procedural: one instanced box geometry, a hand-written travelling-wave function and a
 * Lissajous path for the player. No model, no texture, no HDRI, no network.
 *
 * Reduced motion parks the arena on the resting wave with the player at its lap start and three
 * short echoes — fully lit and completely still.
 *
 * **Inside `<Scene3DStory>` the camera drops into the arena.** Progress swoops the camera from
 * high above down to floor level while the wave's amplitude and rate climb and the player's trail
 * lengthens and brightens. Scroll back and the camera rises and the wave settles exactly where it
 * started.
 *
 * Use it for gaming, esports, streaming, game studios, arcades and VR.
 *
 * @example
 * // Straight into a hero — the parent needs `relative` and a height.
 * <section className="relative h-[80vh]">
 *   <GameGrid />
 * </section>
 *
 * @example
 * // Brand-tinted, densely gridded, and announced to screen readers.
 * <GameGrid
 *   params={{ primary: '#22d3ee', density: 'dense', speed: 'energetic', variant: 'maze' }}
 *   ariaLabel="A neon voxel arena with a runner tracing a lap across it"
 * />
 *
 * @example
 * // Through the loader, which adds the poster and the lazy scroll gate.
 * <Hero3D scene="GameGrid" params={{ primary: '#22d3ee', variant: 'tunnel' }} className="h-[75vh]" />
 */
export function GameGrid({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: GameGridProps) {
  const reduced = usePrefersReducedMotion();
  const {
    color: brand,
    accent,
    background,
    intensity: level,
    speed,
    variant,
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#22d3ee' });

  const budget = React.useMemo(
    () => scaleMotion(BUDGET[level] ?? BUDGET.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  const palette = React.useMemo(() => buildPalette(brand, accent, variant), [brand, accent, variant]);
  const gridVariant = pickVariant(variant, GRID_VARIANTS);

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
        far: 40,
      }}
    >
      <SceneBackground color={background} />
      <GameGridContents
        budget={budget}
        palette={palette}
        variant={gridVariant}
        reduced={reduced}
        progress={progress}
      />
    </R3FCanvas>
  );
}

export default GameGrid;
