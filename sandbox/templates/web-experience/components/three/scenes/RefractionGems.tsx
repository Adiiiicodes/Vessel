'use client';

import * as React from 'react';
import * as THREE from 'three';
import { useFrame } from '@react-three/fiber';
import { CubeCamera, Lightformer, MeshRefractionMaterial, Sparkles } from '@react-three/drei';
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

interface GemSettings {
  /** Number of instanced stones. Each one is a full BVH refraction trace, so keep it lean. */
  count: number;
  /** Internal ray bounces. Higher reads as deeper, more "expensive" glass. */
  bounces: number;
  /** Chromatic split across the facets. */
  aberration: number;
  /** Tumble speed. */
  speed: number;
  /** Sparkle motes floating between the stones. */
  sparkles: number;
  /** Bloom strength. */
  bloom: number;
}

const SETTINGS: Record<Intensity, GemSettings> = {
  subtle: { count: 8, bounces: 2, aberration: 0.01, speed: 0.12, sparkles: 40, bloom: 0.5 },
  medium: { count: 12, bounces: 3, aberration: 0.02, speed: 0.18, sparkles: 70, bloom: 0.85 },
  high: { count: 18, bounces: 4, aberration: 0.035, speed: 0.26, sparkles: 110, bloom: 1.25 },
};

/** Rate-like budget field `params.speed` scales. Never `count` — that is `density`'s job. */
const MOTION_KEYS = ['speed'] as const;

/**
 * `params.variant` — the gem field's ARRANGEMENT, not just its tint. Each name lays the same
 * seeded stones out through a different closed-form placement (and, for `'shard'`, a smaller
 * per-instance count and a non-uniform per-instance scale), so the read changes structurally
 * rather than by recolour alone. The stone geometry, the BVH refraction material, the
 * `<CubeCamera>` probe, the sparkles and the bloom pass are all shared and untouched.
 *
 * - `'scatter'` (default) — the original loose ring scatter, unchanged.
 * - `'cluster'` — the same stone count pulled into one dense pile at the centre.
 * - `'necklace'` — stones strung evenly around a circular orbit at a fixed radius.
 * - `'shard'` — fewer, larger stones, each stretched non-uniformly into a longer, flatter,
 *   more angular silhouette instead of the scatter's near-uniform scale. Fewer instances than
 *   every other variant, so it stays the cheapest, not the priciest, of the five.
 * - `'lattice'` — stones set out on a precise regular 3D grid instead of an organic scatter.
 */
type GemVariant = 'scatter' | 'cluster' | 'necklace' | 'shard' | 'lattice';
const GEM_VARIANTS: readonly GemVariant[] = ['scatter', 'cluster', 'necklace', 'shard', 'lattice'];

/**
 * Sentinel returned by the progress reader when there is no surrounding `<Scene3DStory>`.
 * Real progress is always 0..1, so a negative reading is an unambiguous "standalone" — and
 * it lets the frame loop bail out BEFORE it touches the camera, which is what keeps a plain
 * `<Hero3D>` identical to what it rendered before this scene learned to scrub.
 */
const NO_STORY = -1;

/** Framerate-independent approach toward a target. `lambda` is roughly "e-folds per second". */
function damp(current: number, target: number, lambda: number, dt: number): number {
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

/** Smoothstep, so the dispersal eases out of rest and settles instead of snapping. */
function ease(p: number): number {
  return p * p * (3 - 2 * p);
}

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

/** Soft radial blob in equirect UV space, wrapping across the seam. */
function blob(u: number, v: number, cu: number, cv: number, radius: number): number {
  let du = Math.abs(u - cu);
  du = Math.min(du, 1 - du);
  const dv = v - cv;
  const d = Math.sqrt(du * du + dv * dv);
  return Math.max(0, 1 - d / radius);
}

/**
 * Builds a small equirectangular studio gradient in code. It is handed to `<CubeCamera>`
 * as its `envMap`, so it is installed as `scene.background` only while the cube probe
 * renders — the canvas itself stays transparent and the poster shows through.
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

      scratch.copy(bottom).lerp(top, Math.pow(v, 0.75));
      const highlight = Math.min(
        1,
        blob(u, v, 0.2, 0.78, 0.22) * 1.0 + blob(u, v, 0.62, 0.62, 0.15) * 0.85 + blob(u, v, 0.88, 0.3, 0.12) * 0.6,
      );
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

interface GemLayout {
  position: THREE.Vector3;
  /** Euler start angles. */
  rotation: THREE.Euler;
  /**
   * Per-axis scale. Uniform (`x === y === z`) for every variant except `'shard'`, which
   * stretches it non-uniformly — the silhouette lever a shared instanced mesh can reach
   * without a second geometry.
   */
  scale: THREE.Vector3;
  /** Per-stone tumble axis, normalised. */
  axis: THREE.Vector3;
  /** Per-stone tumble rate multiplier. */
  rate: number;
  /** Bob phase so the cluster never moves in lockstep. */
  phase: number;
}

/** A deterministic unit vector from three PRNG draws — the tumble axis every layout needs. */
function randomAxis(rng: () => number): THREE.Vector3 {
  return new THREE.Vector3(rng() * 2 - 1, rng() * 2 - 1, rng() * 2 - 1).normalize();
}

/**
 * The gem field's instance count, positions, rotations and scale for a variant — the other
 * half of what makes `'necklace'` read as a ring and `'lattice'` read as a grid, not just a
 * recoloured `'scatter'`. Positions are closed-form (angle/index maths off a seeded PRNG,
 * never `Math.random()`), so the arrangement is identical on every render and every machine.
 * The `'scatter'` branch reproduces the scene's original loop, formula for formula, so the
 * default render is bit-for-bit unchanged.
 */
function gemLayoutFor(variant: GemVariant, count: number, rng: () => number): GemLayout[] {
  switch (variant) {
    case 'cluster': {
      const items: GemLayout[] = [];
      for (let i = 0; i < count; i += 1) {
        // Same angular spread as the scatter, but pulled tight to the centre instead of
        // spanning the frame — a dense pile rather than a spread field.
        const angle = (i / count) * Math.PI * 2 + rng() * 0.6;
        const radius = 0.25 + rng() * 0.85;
        items.push({
          position: new THREE.Vector3(
            Math.cos(angle) * radius,
            (rng() - 0.5) * 1.1,
            Math.sin(angle) * radius * 0.8 - rng() * 0.5,
          ),
          rotation: new THREE.Euler(rng() * Math.PI, rng() * Math.PI, rng() * Math.PI),
          scale: new THREE.Vector3().setScalar(0.4 + rng() * 0.4),
          axis: randomAxis(rng),
          rate: 0.6 + rng() * 1.1,
          phase: rng() * Math.PI * 2,
        });
      }
      return items;
    }
    case 'necklace': {
      const radius = 2.6;
      const items: GemLayout[] = [];
      for (let i = 0; i < count; i += 1) {
        // Evenly spaced by index, not jittered by angle — a ring only reads as a ring when
        // the spacing is exact.
        const angle = (i / count) * Math.PI * 2;
        const wobble = Math.sin(angle * 3) * 0.18;
        items.push({
          position: new THREE.Vector3(Math.cos(angle) * radius, wobble, Math.sin(angle) * radius * 0.55),
          rotation: new THREE.Euler(rng() * Math.PI, rng() * Math.PI, rng() * Math.PI),
          scale: new THREE.Vector3().setScalar(0.34 + rng() * 0.22),
          axis: randomAxis(rng),
          rate: 0.5 + rng() * 0.9,
          phase: rng() * Math.PI * 2,
        });
      }
      return items;
    }
    case 'shard': {
      // Fewer, larger stones: the BVH-traced refraction material is the scene's most
      // expensive part, so this deliberately stays well under the scatter's own count.
      const shardCount = Math.max(4, Math.round(count * 0.5));
      const items: GemLayout[] = [];
      for (let i = 0; i < shardCount; i += 1) {
        const angle = (i / shardCount) * Math.PI * 2 + rng() * 0.4;
        const radius = 1.1 + rng() * 1.4;
        items.push({
          position: new THREE.Vector3(
            Math.cos(angle) * radius,
            (rng() - 0.5) * 2.2,
            Math.sin(angle) * radius * 0.7 - rng() * 1.0,
          ),
          rotation: new THREE.Euler(rng() * Math.PI, rng() * Math.PI, rng() * Math.PI),
          // Non-uniform: stretched along one axis per stone, which reads as a longer,
          // flatter, more angular facet than the scatter's near-uniform scale.
          scale: new THREE.Vector3(0.85 + rng() * 0.4, 0.5 + rng() * 0.25, 0.85 + rng() * 0.4),
          axis: randomAxis(rng),
          rate: 0.4 + rng() * 0.7,
          phase: rng() * Math.PI * 2,
        });
      }
      return items;
    }
    case 'lattice': {
      const dim = Math.max(1, Math.ceil(Math.cbrt(count)));
      const spacing = 1.15;
      const offset = (dim - 1) / 2;
      const items: GemLayout[] = [];
      let placed = 0;
      grid: for (let x = 0; x < dim; x += 1) {
        for (let y = 0; y < dim; y += 1) {
          for (let z = 0; z < dim; z += 1) {
            if (placed >= count) break grid;
            items.push({
              position: new THREE.Vector3(
                (x - offset) * spacing,
                (y - offset) * spacing,
                (z - offset) * spacing - 1.2,
              ),
              rotation: new THREE.Euler(rng() * Math.PI, rng() * Math.PI, rng() * Math.PI),
              scale: new THREE.Vector3().setScalar(0.4 + rng() * 0.3),
              axis: randomAxis(rng),
              rate: 0.5 + rng() * 0.8,
              phase: rng() * Math.PI * 2,
            });
            placed += 1;
          }
        }
      }
      return items;
    }
    case 'scatter':
    default: {
      const items: GemLayout[] = [];
      for (let i = 0; i < count; i += 1) {
        // Spread the stones on a loose ring so none sits dead-centre hiding the rest.
        const angle = (i / count) * Math.PI * 2 + rng() * 0.5;
        const radius = 1.5 + rng() * 1.9;
        items.push({
          position: new THREE.Vector3(
            Math.cos(angle) * radius,
            (rng() - 0.5) * 2.6,
            Math.sin(angle) * radius * 0.7 - rng() * 1.2,
          ),
          rotation: new THREE.Euler(rng() * Math.PI, rng() * Math.PI, rng() * Math.PI),
          scale: new THREE.Vector3().setScalar(0.42 + rng() * 0.46),
          axis: randomAxis(rng),
          rate: 0.6 + rng() * 1.1,
          phase: rng() * Math.PI * 2,
        });
      }
      return items;
    }
  }
}

interface GemsProps {
  envMap: THREE.Texture;
  settings: GemSettings;
  color: string;
  /** `params.variant` resolved to the scene's own arrangement — see {@link GemVariant}. */
  variant: GemVariant;
  reduced: boolean;
  /** Scroll progress from the surrounding story, or `null` when the cluster stands alone. */
  progress: MotionValue<number> | null;
}

function Gems({ envMap, settings, color, variant, reduced, progress }: GemsProps) {
  const meshRef = React.useRef<THREE.InstancedMesh>(null);
  const groupRef = React.useRef<THREE.Group>(null);
  const elapsed = React.useRef(0);

  // Sampled in `useFrame`, never subscribed to in React — a scroll must not re-render.
  // The invalidate hook is what keeps an on-demand canvas painting while the wheel turns.
  const readProgress = useProgressReader(progress, NO_STORY);
  useInvalidateOnProgress(progress);

  /** Damped copy of the scroll position, so the cluster glides rather than jitters. */
  const scrub = React.useRef(0);

  const layouts = React.useMemo<GemLayout[]>(
    () => gemLayoutFor(variant, settings.count, makeRng(0x1f3b5d7)),
    [variant, settings.count],
  );

  const geometry = React.useMemo(() => new THREE.IcosahedronGeometry(0.62, 0), []);
  React.useEffect(() => () => geometry.dispose(), [geometry]);

  // Scratch objects reused every frame — allocating inside useFrame would churn the GC.
  const scratch = React.useMemo(
    () => ({
      matrix: new THREE.Matrix4(),
      quaternion: new THREE.Quaternion(),
      spin: new THREE.Quaternion(),
      position: new THREE.Vector3(),
      scale: new THREE.Vector3(),
    }),
    [],
  );

  /**
   * Writes every instance matrix. `spread` is the scrub: at 0 the cluster sits exactly where
   * the seeded layout put it (which is what a standalone hero must show), and as it rises
   * the stones push out along their orbit and open up in depth. Nothing here allocates.
   */
  const writeInstances = React.useCallback(
    (time: number, spread: number) => {
      const mesh = meshRef.current;
      if (!mesh) return;

      // Depth opens up harder than the ring does: pulling the cluster apart mostly along Z
      // reads as real dispersal while keeping the outer stones inside the frame.
      const radial = 1 + 0.62 * spread;
      const depth = 1 + 1.55 * spread;
      const bob = 0.16 + 0.2 * spread;
      const grow = 1 + 0.22 * spread;

      for (let i = 0; i < layouts.length; i += 1) {
        const layout = layouts[i];

        scratch.quaternion.setFromEuler(layout.rotation);
        scratch.spin.setFromAxisAngle(layout.axis, time * layout.rate);
        scratch.quaternion.premultiply(scratch.spin);

        scratch.position.set(
          layout.position.x * radial,
          layout.position.y * radial + Math.sin(time * 0.8 + layout.phase) * bob,
          layout.position.z * depth,
        );

        scratch.scale.copy(layout.scale).multiplyScalar(grow);
        scratch.matrix.compose(scratch.position, scratch.quaternion, scratch.scale);
        mesh.setMatrixAt(i, scratch.matrix);
      }

      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    },
    [layouts, scratch],
  );

  // Lay the cluster out before the first paint, so there is never a frame of stacked cubes.
  React.useLayoutEffect(() => {
    elapsed.current = 3.2;
    writeInstances(elapsed.current, 0);
  }, [writeInstances]);

  useFrame((state, delta) => {
    if (reduced) return;

    const dt = Math.min(delta, 0.05);
    // The ambient tumble runs in BOTH modes — the scrub layers over it, so a parked scroll
    // still leaves the stones turning instead of freezing them mid-air.
    elapsed.current += dt * settings.speed * 4;

    const target = readProgress();
    if (target < 0) {
      // Standalone: today's cluster, today's framing. The camera is never touched.
      writeInstances(elapsed.current, 0);
      return;
    }

    const goal = clampProgress(target);
    scrub.current = damp(scrub.current, goal, 9, dt);
    const p = ease(scrub.current);

    writeInstances(elapsed.current, p);

    // The whole constellation turns as it opens, so the dispersal is a move through space
    // rather than stones sliding on a plate.
    const group = groupRef.current;
    if (group) {
      group.rotation.y = p * Math.PI * 1.35;
      group.rotation.x = Math.sin(p * Math.PI) * 0.28;
    }

    // p = 0 is exactly the authored camera, so the story opens on the hero's own framing
    // and then retreats to hold the whole spread. Position only, re-aimed at the origin.
    const camera = state.camera;
    camera.position.set(Math.sin(p * Math.PI * 0.85) * 1.5, p * 1.1, progressTo(p, 7.2, 10.6));
    camera.lookAt(0, 0, 0);

    // On a demand frameloop the damper would stall a hair short the moment scrolling stops.
    if (Math.abs(goal - scrub.current) > 1e-4) state.invalidate();
  });

  return (
    <group ref={groupRef}>
      <instancedMesh
        ref={meshRef}
        args={[undefined, undefined, layouts.length]}
        geometry={geometry}
        frustumCulled={false}
      >
        <MeshRefractionMaterial
          envMap={envMap}
          bounces={settings.bounces}
          ior={2.42}
          fresnel={0.85}
          aberrationStrength={settings.aberration}
          color={color}
          fastChroma={false}
          toneMapped={false}
        />
      </instancedMesh>
    </group>
  );
}

export interface RefractionGemsProps {
  /** Sizing/positioning for the canvas element. */
  className?: string;
  /** Omit for a decorative scene (`aria-hidden`); provide to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** Stone count, bounce depth, dispersion and bloom. Defaults to `'medium'`; `params.density` sets it too. */
  intensity?: Intensity;
  /** Any CSS color. Tints the glass. Defaults to white for a clean diamond. */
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
   * Brand + theme parameters. `primary` tints the glass, `accent` becomes the ring/strip
   * studio lights and the sparkle colour directly (the default glass is white — saturation 0 —
   * so a hue-pull through it would be invisible), `density` moves the stone-count ladder,
   * `speed` scales the tumble rate, and `background` sets the canvas clear colour. `variant`
   * picks the cluster's arrangement — `'scatter'` (default) | `'cluster'` | `'necklace'` |
   * `'shard'` | `'lattice'` — see {@link GemVariant}. All optional — omit `params` and the
   * scene renders exactly the frame it always has.
   */
  params?: SceneParams;
}

/**
 * A slow-tumbling cluster of cut gemstones. Instanced icosahedrons carry drei's
 * `MeshRefractionMaterial`, which traces rays through a BVH of the stone and samples a
 * live `<CubeCamera>` probe — so the facets refract, disperse and throw real caustic
 * colour, with `<Sparkles>` drifting between them and bloom on the highlights.
 *
 * The environment is generated in code (a small equirect `DataTexture` used as the probe's
 * background) — no HDRI, no file, no network. Layout comes from a seeded PRNG so the
 * arrangement is identical on every render, and it is written before first paint so the
 * cluster is never seen mid-assembly. Under `prefers-reduced-motion` it holds a still frame.
 *
 * Drop it inside `<Scene3DStory>` and the scroll pulls the cluster apart: the stones push
 * out along their orbit and open up in depth, the constellation turns, and the camera
 * retreats to hold the full spread. Scroll back and they recombine into the tight cluster
 * you started with. Standing alone it keeps exactly the slow tumble it always had.
 *
 * @example
 * // Luxury product hero
 * <section className="relative h-[85vh]">
 *   <RefractionGems ariaLabel="Slowly turning cut gemstones" />
 * </section>
 *
 * @example
 * // Scroll-scrubbed: the cluster disperses and recombines
 * <Scene3DStory
 *   scene="RefractionGems"
 *   title="Every stone, accounted for"
 *   steps={[
 *     { title: 'Sourced', description: 'One rough parcel, one origin.' },
 *     { title: 'Cut', description: 'Each stone graded and separated.' },
 *     { title: 'Set', description: 'Brought back together as one piece.' },
 *   ]}
 * />
 *
 * @example
 * // Tinted and dialled back for a busy page
 * <div className="relative h-[55vh]">
 *   <RefractionGems intensity="subtle" color="#bae6fd" />
 * </div>
 *
 * @example
 * // Stones strung evenly around a ring instead of the default scatter
 * <RefractionGems color="#fca5a5" params={{ variant: 'necklace' }} />
 */
export function RefractionGems({
  className,
  ariaLabel,
  intensity,
  color,
  ambient = true,
  poster,
  onReady,
  params,
}: RefractionGemsProps) {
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
  } = resolveSceneParams(params, { color, intensity, defaultColor: '#ffffff' });
  // `scaleMotion` returns the ORIGINAL settings object when speed is 1, so the unparameterised
  // scene keeps the identity `<Gems>` used to receive and rebuilds nothing.
  const settings = React.useMemo(
    () => scaleMotion(SETTINGS[level] ?? SETTINGS.medium, speed, MOTION_KEYS),
    [level, speed],
  );
  // `variant` doubles as the reserved tone name (consumed below, by `shiftBrandColor`) OR one
  // of this scene's own arrangements — never both. Unrecognised or absent (including the tone
  // names themselves) resolves to 'scatter', the original arrangement, unchanged.
  const gemVariant = React.useMemo(() => pickVariant(variant, GEM_VARIANTS), [variant]);

  // Read HERE, outside the canvas: `<Canvas>` mounts its own reconciler and React context
  // does not cross that boundary, so the value has to travel down as a plain prop.
  const progress = useSceneProgress();

  // Special case: the default glass is white (saturation 0), so pulling it toward an accent
  // hue through `shiftBrandColor` would be invisible. With `params.accent` supplied it is used
  // DIRECTLY for the ring/strip lights and the sparkles; with none this is exactly the old
  // `new THREE.Color(color)`.
  const accentColor = React.useMemo(() => new THREE.Color(accent ?? brand), [accent, brand]);

  const envTexture = React.useMemo(() => {
    const base = new THREE.Color(brand);
    return createEnvTexture(
      shiftBrandColor(base, 0.55, 0.55, 0.16, { accent, variant }),
      shiftBrandColor(base, 0.0, 0.35, 0.62, { accent, variant }),
      new THREE.Color('#ffffff'),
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
      camera={{ position: [0, 0, 7.2], fov: 45, near: 0.1, far: 60 }}
    >
      <SceneBackground color={background} />
      {/* Studio strip lights. Off-frustum, but the probe sees them, so they become the
          hard specular glints sliding across the facets. */}
      <Lightformer form="rect" intensity={4} color="#ffffff" position={[-8, 3, 3]} scale={[3, 8, 1]} />
      <Lightformer form="rect" intensity={3} color="#ffffff" position={[8, -2, 3]} scale={[3, 8, 1]} />
      <Lightformer form="ring" intensity={3.5} color={accentColor} position={[0, 8, -4]} scale={[5, 5, 1]} />
      <Lightformer form="rect" intensity={2} color={accentColor} position={[0, -7, 1]} scale={[9, 2, 1]} />

      <CubeCamera frames={4} resolution={256} near={0.1} far={40} envMap={envTexture}>
        {(texture) => (
          <Gems
            envMap={texture}
            settings={settings}
            color={brand}
            variant={gemVariant}
            reduced={reduced}
            progress={progress}
          />
        )}
      </CubeCamera>

      <Sparkles
        count={settings.sparkles}
        scale={[11, 7, 6]}
        size={2.6}
        speed={reduced ? 0 : 0.35}
        opacity={0.7}
        noise={1.2}
        color={accentColor}
      />

      <EffectComposer multisampling={0} frameBufferType={THREE.HalfFloatType}>
        <Bloom
          intensity={settings.bloom}
          luminanceThreshold={0.55}
          luminanceSmoothing={0.4}
          mipmapBlur
          radius={0.6}
        />
      </EffectComposer>
    </R3FCanvas>
  );
}

export default RefractionGems;
