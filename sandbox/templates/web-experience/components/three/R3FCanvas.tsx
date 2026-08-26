'use client';

import * as React from 'react';
import { Canvas, useFrame, useThree, type CanvasProps, type RootState } from '@react-three/fiber';
import type { WebGLRendererParameters } from 'three';

import { cn } from '@/lib/utils';
import { Poster } from './Poster';
import { lookPreset, useSceneLook, vignetteBackground } from './scene-look';
import { SceneGrade } from './scene-look-three';
import type { SceneLook } from './scene-params';
import { usePrefersReducedMotion } from './usePrefersReducedMotion';
import { webglAvailable } from './webgl';

/** Window shape for the automated readiness probe — avoids an `any` cast. */
type SceneReadyWindow = Window & { __SCENE_READY__?: boolean };

/**
 * Flip the readiness signal that verification (and any smoke test) polls:
 * `window.__SCENE_READY__ === true` plus `data-scene-ready="true"` on the canvas.
 * Safe on the server and impossible to throw.
 *
 * Only ever call this from a `useFrame` callback. `onCreated` fires from R3F's provider
 * layout effect — the scene graph exists there but nothing has rendered yet, so a flag
 * raised at that point makes a screenshot capture a transparent canvas.
 *
 * @example
 * useFrame(() => markSceneReady(gl.domElement));
 */
export function markSceneReady(canvas?: HTMLCanvasElement | null): void {
  try {
    if (typeof window !== 'undefined') {
      (window as SceneReadyWindow).__SCENE_READY__ = true;
    }
    if (canvas) {
      canvas.setAttribute('data-scene-ready', 'true');
    }
  } catch {
    // Signalling readiness must never break a render.
  }
}

/**
 * Frames that must have reached the GPU before readiness is announced. One is not enough:
 * an `EffectComposer` pass and a `<CubeCamera>` probe only fill their buffers on the frames
 * after the graph first draws, so a flag raised on frame 1 screenshots as an empty canvas.
 */
const READY_FRAMES = 3;

/**
 * Renders nothing; flips the readiness flag once {@link READY_FRAMES} frames have actually
 * reached the GPU. `R3FCanvas` already mounts one — inside its `<Suspense>` boundary, so a
 * still-loading scene cannot report itself ready — so you only need this if you build a bare
 * `<Canvas>` yourself. Must live INSIDE a canvas.
 *
 * @example
 * <Canvas>
 *   <SceneReady />
 *   <mesh><boxGeometry /><meshStandardMaterial /></mesh>
 * </Canvas>
 */
export function SceneReady({ onReady }: { onReady?: () => void } = {}): null {
  const gl = useThree((state) => state.gl);
  const invalidate = useThree((state) => state.invalidate);
  const frames = React.useRef(0);
  const notified = React.useRef(false);

  useFrame(() => {
    // `useFrame` runs BEFORE this tick's `gl.render`, so on callback n only n-1 frames are
    // painted — hence the strict `>` rather than `>=`.
    if (frames.current > READY_FRAMES) return;
    frames.current += 1;
    if (frames.current > READY_FRAMES) {
      markSceneReady(gl.domElement);
      // Per-instance signal, so a caller can retire its poster for THIS canvas. The global
      // flag cannot do that job once a page holds more than one scene.
      if (!notified.current) {
        notified.current = true;
        onReady?.();
      }
      return;
    }
    // On a demand frameloop (static scene, or reduced motion) nothing else may schedule the
    // next frame, so pull the ones we are waiting on instead of stalling the flag forever.
    invalidate();
  });

  return null;
}

export interface SceneErrorBoundaryProps {
  children: React.ReactNode;
  /** Shown instead of the subtree when a scene throws while rendering. */
  fallback?: React.ReactNode;
}

interface SceneErrorBoundaryState {
  failed: boolean;
}

/**
 * Last line of defence: if a scene throws while rendering, show the fallback instead
 * of taking the whole page down. `R3FCanvas` wraps its canvas in one automatically.
 *
 * @example
 * <SceneErrorBoundary fallback={<Poster />}>
 *   <SomeExperimentalScene />
 * </SceneErrorBoundary>
 */
export class SceneErrorBoundary extends React.Component<
  SceneErrorBoundaryProps,
  SceneErrorBoundaryState
> {
  constructor(props: SceneErrorBoundaryProps) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError(): SceneErrorBoundaryState {
    return { failed: true };
  }

  render(): React.ReactNode {
    if (this.state.failed) {
      return <>{this.props.fallback ?? null}</>;
    }
    return <>{this.props.children}</>;
  }
}

/** Fixed renderer parameters — antialiasing on, discrete GPU preferred, never bail out. */
const GL_PARAMS: WebGLRendererParameters = {
  antialias: true,
  powerPreference: 'high-performance',
  failIfMajorPerformanceCaveat: false,
};

export interface R3FCanvasProps extends Omit<CanvasProps, 'children'> {
  /** Shown before the canvas mounts and whenever WebGL is unavailable. Defaults to `<Poster />`; pass `null` for nothing. */
  poster?: React.ReactNode;
  /** Omit for a decorative canvas (`aria-hidden`). Provide it to expose the canvas as `role="img"`. */
  ariaLabel?: string;
  /** `true` for continuously moving scenes (capped DPR + `frameloop="always"`). Static scenes stay on demand. */
  ambient?: boolean;
  /**
   * Fires once this canvas has actually painted (not merely mounted). Callers use it to
   * retire the poster sitting behind the canvas — without it the poster stays lit under a
   * transparent scene and its gradient bleeds through the finished render.
   */
  onReady?: () => void;
  /**
   * The GRADE — exposure, vignette, colour and depth of field, layered over whatever the scene
   * drew. Omit and the canvas renders exactly what it always has.
   *
   * A scene almost never passes this: the four entry points publish `params.look` through
   * `<SceneLookProvider>` and this component reads it from there, which is how one grade reaches
   * all twenty-eight scenes without any of them knowing it exists. An explicit prop wins over the
   * context, for the same reason an explicit `color` beats `params.primary`.
   */
  look?: SceneLook;
  children: React.ReactNode;
}

/**
 * The hardened `<Canvas>` wrapper — the only place WebGL boilerplate lives.
 *
 * What it guarantees:
 * - never crashes and never renders blank: no WebGL, still mounting, a thrown scene or
 *   a lost context all fall back to the poster;
 * - SSR-safe (the server renders the poster; the canvas appears after the mount probe);
 * - context loss is caught, `preventDefault`-ed and recovered by remounting on restore,
 *   with listeners removed on cleanup (StrictMode double-invokes effects);
 * - decorative by default (`aria-hidden`) and never focusable; opt into `role="img"` by
 *   passing `ariaLabel`;
 * - reduced motion downgrades an ambient scene to a single static frame instead of hiding it;
 * - sets `window.__SCENE_READY__` and `data-scene-ready="true"` only once the suspended scene
 *   has genuinely painted a few frames — never at canvas-creation time, when nothing has drawn;
 * - applies the page's `look` (exposure, vignette, colour grade, depth of field) over the scene,
 *   so no scene has to know a grade exists. Absent `look` = the render this canvas always made.
 *
 * It fills its parent, so the parent needs `position: relative` and a height.
 *
 * @example
 * <section className="relative h-[80vh]">
 *   <R3FCanvas ariaLabel="Rotating glass sculpture" camera={{ position: [0, 0, 6], fov: 45 }}>
 *     <ambientLight intensity={0.6} />
 *     <mesh>
 *       <icosahedronGeometry args={[1.4, 4]} />
 *       <meshStandardMaterial color="#8ab4ff" roughness={0.15} metalness={0.9} />
 *     </mesh>
 *   </R3FCanvas>
 * </section>
 */
export function R3FCanvas({
  poster,
  ariaLabel,
  ambient = false,
  className,
  children,
  onCreated,
  onReady,
  look,
  style,
  ...props
}: R3FCanvasProps) {
  const contextLook = useSceneLook();
  // An unrecognised look degrades to "no grade" rather than throwing — a stale param on a
  // generated page must never be able to blank a hero.
  const grade = lookPreset(look ?? contextLook);
  const [ok, setOk] = React.useState<boolean | null>(null);
  const [instance, setInstance] = React.useState(0);
  const [contextLost, setContextLost] = React.useState(false);
  const [canvasEl, setCanvasEl] = React.useState<HTMLCanvasElement | null>(null);
  const reduced = usePrefersReducedMotion();

  // Resolve WebGL support on the client only, so SSR always renders the poster.
  React.useEffect(() => {
    setOk(webglAvailable());
  }, []);

  const handleCreated = React.useCallback(
    (state: RootState) => {
      const element = state.gl.domElement;
      element.tabIndex = -1; // decorative surface: keep it out of the tab order
      setCanvasEl(element);
      // Deliberately NOT marking readiness here: this runs before the first `gl.render`, so
      // the flag would be a lie. <SceneReady /> raises it from `useFrame` instead.
      onCreated?.(state);
    },
    [onCreated],
  );

  // Context loss recovery. Registered on the real canvas element and ALWAYS cleaned up.
  React.useEffect(() => {
    if (!canvasEl) return;

    const handleLost = (event: Event) => {
      event.preventDefault(); // required, or the browser never restores the context
      setContextLost(true);
    };
    const handleRestored = () => {
      setContextLost(false);
      setInstance((value) => value + 1); // remount the canvas onto the fresh context
    };
    const handleCreationError = () => {
      setOk(false); // GPU gone for good — fall back to the poster
    };

    canvasEl.addEventListener('webglcontextlost', handleLost);
    canvasEl.addEventListener('webglcontextrestored', handleRestored);
    canvasEl.addEventListener('webglcontextcreationerror', handleCreationError);

    return () => {
      canvasEl.removeEventListener('webglcontextlost', handleLost);
      canvasEl.removeEventListener('webglcontextrestored', handleRestored);
      canvasEl.removeEventListener('webglcontextcreationerror', handleCreationError);
    };
  }, [canvasEl]);

  // Default ONLY when nothing was supplied: `Hero3D` forwards its own poster node through
  // every scene, and a second default here would stack on top of the caller's art direction.
  const posterNode = poster === undefined ? <Poster /> : poster;

  if (ok !== true) {
    return <>{posterNode}</>;
  }

  const dpr: [number, number] = ambient ? [1, 1.5] : [1, 2];
  const frameloop: 'always' | 'demand' = ambient && !reduced ? 'always' : 'demand';
  const a11y: React.AriaAttributes & { role?: React.AriaRole } = ariaLabel
    ? { role: 'img', 'aria-label': ariaLabel }
    : { 'aria-hidden': true };

  // The colour half of the grade rides on the canvas element as a CSS filter. It is composited
  // on the GPU in one pass, it costs nothing per draw call, and — unlike the tone-mapping half —
  // it reaches a scene that owns its own <EffectComposer> too, which is most of them.
  const gradeStyle: React.CSSProperties | undefined = grade?.filter
    ? { ...style, filter: grade.filter }
    : style;

  return (
    <>
      <SceneErrorBoundary fallback={posterNode}>
        <Canvas
          key={instance}
          className={cn('h-full w-full', className)}
          dpr={dpr}
          frameloop={frameloop}
          gl={GL_PARAMS}
          {...a11y}
          {...props}
          style={gradeStyle}
          onCreated={handleCreated}
        >
          <React.Suspense fallback={null}>
            {/* Inside the boundary on purpose: while `children` suspend nothing is drawn, so
                a <SceneReady /> mounted outside would announce an empty canvas. */}
            <SceneReady {...(onReady ? { onReady } : {})} />
            {children}
            {/* LAST on purpose: it decides whether to compose by asking whether anything else
                already took over rendering, and every child has subscribed by the time its
                passive effect runs. */}
            {grade ? <SceneGrade preset={grade} /> : null}
          </React.Suspense>
        </Canvas>
      </SceneErrorBoundary>
      {/* The vignette. A DOM layer rather than a postprocessing pass so it lands on every scene,
          including the seventeen that own their own composer, and costs nothing on the GPU. It
          sits over the canvas and under any content the entry point lays on top. */}
      {grade && grade.vignette > 0 ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{ background: vignetteBackground(grade.vignette) }}
        />
      ) : null}
      {contextLost ? posterNode : null}
    </>
  );
}
