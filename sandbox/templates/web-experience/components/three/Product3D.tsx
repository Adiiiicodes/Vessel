'use client';

import * as React from 'react';
import { useMotionValue, type MotionValue } from 'motion/react';

import { cn } from '@/lib/utils';
import { Poster, type PosterVariant } from './Poster';
import { resolveScene, PosterSlotContext, type Scene3DFrame } from './Hero3DLoader';
import { SceneLookProvider } from './scene-look';
import type { AnySceneName, SceneParams } from './scene-params';
import { SceneProgressProvider } from './scene-progress';
import { usePrefersReducedMotion } from './usePrefersReducedMotion';

/** One spec callout beside (or under) the object. Keep `value` short — it is set large. */
export interface ProductHighlight {
  /** What the number is: `Switch travel`, `Thrust`, `Battery`. */
  label: string;
  /** The number itself, with its unit: `3.4 mm`, `845 kN`, `28 h`. */
  value: string;
}

/**
 * How far the pointer has to travel, in multiples of the stage width, to play the object's
 * whole reveal once. A little over one width: a comfortable single swipe turns it fully,
 * and a short nudge still moves it visibly.
 */
const DRAG_SPAN = 1.15;

/** Flick decay, per second. Tuned so a throw coasts for roughly half a second and settles. */
const FLICK_DECAY = 3.4;

/** Below this (progress units per second) a release is a stop, not a throw. */
const FLICK_MIN_VELOCITY = 0.06;

/** How early the scene chunk is requested. Generous: the object IS the section. */
const ROOT_MARGIN = '400px';

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Live `(pointer: fine)` state — SSR-safe, mirrors {@link usePrefersReducedMotion}'s shape. */
function useFinePointer(): boolean {
  const [fine, setFine] = React.useState(false);

  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const query = window.matchMedia('(pointer: fine)');
    setFine(query.matches);

    const handleChange = (event: MediaQueryListEvent) => setFine(event.matches);

    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', handleChange);
      return () => query.removeEventListener('change', handleChange);
    }

    query.addListener(handleChange);
    return () => query.removeListener(handleChange);
  }, []);

  return fine;
}

interface DragState {
  /** Active pointer, or -1 when idle. Guards against a second finger hijacking the drag. */
  pointerId: number;
  lastX: number;
  lastTime: number;
  /** Smoothed progress-per-second, used to throw the object on release. */
  velocity: number;
  /** Stage width at press time, so the mapping is resolution-independent. */
  width: number;
}

interface DragOrbit {
  /** 0..1, exactly the channel `<Scene3DStory>` fills with scroll. */
  value: MotionValue<number>;
  dragging: boolean;
  /** `true` once the user has moved it — used to retire the affordance hint. */
  touched: boolean;
  handlers: {
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void;
    onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => void;
  };
}

/**
 * Turn a horizontal drag into scene progress, with a flick that coasts to a stop.
 *
 * Deliberately NOT drei's `<OrbitControls>`. It exists in the installed drei (9.122) — but it
 * is a canvas child, and in this library the SCENE owns its `<Canvas>`; an entry point mounts
 * `<Scene />` and has no way to put a node inside it. Progress is the one channel that does
 * cross that boundary, and every scene already spends it on a reveal — an orbit, a rise, an
 * assembly. So dragging drives exactly the choreography scrolling drives inside
 * `<Scene3DStory>`, which means it is a real camera move on a real scene graph rather than a
 * transform faked on the canvas element.
 */
function useDragOrbit(enabled: boolean): DragOrbit {
  const value = useMotionValue(0);
  const [dragging, setDragging] = React.useState(false);
  const [touched, setTouched] = React.useState(false);
  const state = React.useRef<DragState>({
    pointerId: -1,
    lastX: 0,
    lastTime: 0,
    velocity: 0,
    width: 1,
  });
  const frame = React.useRef(0);

  const stopInertia = React.useCallback(() => {
    if (frame.current !== 0) {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    }
  }, []);

  const startInertia = React.useCallback(() => {
    let last = performance.now();
    const step = (now: number) => {
      const delta = Math.min((now - last) / 1000, 0.05);
      last = now;
      const drag = state.current;
      drag.velocity *= Math.exp(-FLICK_DECAY * delta);
      const next = clamp01(value.get() + drag.velocity * delta);
      value.set(next);
      // Stop at the ends too: coasting against a clamp burns frames for no visible change.
      if (Math.abs(drag.velocity) < 0.02 || next === 0 || next === 1) {
        frame.current = 0;
        return;
      }
      frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  }, [value]);

  // Never leave a rAF running: StrictMode double-invokes effects and remounts this in dev.
  React.useEffect(() => stopInertia, [stopInertia]);

  // Reduced motion switched on mid-session, or the user moved to a touch screen: park the
  // object back at its opening frame so what is left on screen is the composed hero pose.
  React.useEffect(() => {
    if (enabled) return;
    stopInertia();
    state.current.pointerId = -1;
    value.set(0);
  }, [enabled, stopInertia, value]);

  const onPointerDown = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!enabled || event.button !== 0) return;
      stopInertia();
      const element = event.currentTarget;
      state.current = {
        pointerId: event.pointerId,
        lastX: event.clientX,
        lastTime: event.timeStamp,
        velocity: 0,
        width: Math.max(element.clientWidth, 1),
      };
      try {
        // Keeps the drag alive when the pointer leaves the stage mid-throw.
        element.setPointerCapture(event.pointerId);
      } catch {
        // Capture is an optimisation, never a requirement.
      }
      setDragging(true);
    },
    [enabled, stopInertia],
  );

  const onPointerMove = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = state.current;
      if (!enabled || drag.pointerId !== event.pointerId) return;

      const dx = event.clientX - drag.lastX;
      // Floor the interval: two events can share a timestamp, and dividing by zero would
      // hand the flick an infinite velocity.
      const dt = Math.max((event.timeStamp - drag.lastTime) / 1000, 1 / 240);
      drag.lastX = event.clientX;
      drag.lastTime = event.timeStamp;

      const delta = dx / (drag.width * DRAG_SPAN);
      // Smoothed, so one jittery sample cannot define the throw.
      drag.velocity = drag.velocity * 0.6 + (delta / dt) * 0.4;

      const next = clamp01(value.get() + delta);
      if (next !== value.get()) {
        value.set(next);
        if (!touched) setTouched(true);
      }
    },
    [enabled, touched, value],
  );

  const endDrag = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = state.current;
      if (drag.pointerId !== event.pointerId) return;
      drag.pointerId = -1;
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // Already released — the browser does this for us on some paths.
      }
      setDragging(false);
      if (Math.abs(drag.velocity) > FLICK_MIN_VELOCITY) startInertia();
    },
    [startInertia],
  );

  return {
    value,
    dragging,
    touched,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
    },
  };
}

/** The spec callouts. `value` leads, `label` sits under it — a number is the thing you read. */
function Highlights({
  items,
  align,
}: {
  items: readonly ProductHighlight[];
  align: 'center' | 'start';
}) {
  const centered = align === 'center';
  return (
    <dl
      className={cn(
        'grid gap-x-8 gap-y-8',
        centered ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-2',
      )}
    >
      {items.map((item, index) => (
        <div
          key={`${item.label}-${index}`}
          className={cn('flex flex-col', centered ? 'items-center text-center' : 'items-start')}
        >
          {/* `order` flips the pair visually while the DL keeps term-before-definition order. */}
          <dt className="order-2 mt-2 text-xs font-medium uppercase tracking-[0.16em] text-muted-foreground">
            {item.label}
          </dt>
          <dd className="order-1 text-2xl font-semibold tabular-nums tracking-tight sm:text-3xl">
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export interface Product3DProps {
  /** Which scene to put on the pedestal. Choose one that models the actual product. */
  scene?: AnySceneName;
  /**
   * Brand + theme parameters for the scene — see `./scene-params`. This is the page's product
   * shot, so it is the one place a brand colour pays off most.
   */
  params?: SceneParams;
  /** Section heading, rendered as an `<h2>` above (center) or beside (split) the object. */
  title?: string;
  /** Small uppercase kicker above the title. */
  eyebrow?: string;
  /** One or two sentences. Never overlaid on the object — it sits under or beside it. */
  description?: string;
  /** Spec callouts. Four reads best in `center`, two or four in `split`. */
  highlights?: ProductHighlight[];
  /** `center` (default) puts the object centre stage with copy above and below; `split` sets it beside the copy. */
  layout?: 'center' | 'split';
  /**
   * How much frame the stage gets.
   *
   * - `'card'` (default) — the rounded, bordered, opaque pedestal this section has always drawn.
   * - `'bleed'` — no border, no rounding, no panel, and (in the `center` layout) the stage breaks
   *   out of the container to run edge to edge, with the copy still measured inside it.
   *
   * See {@link Scene3DFrame}. In the `split` layout `'bleed'` only drops the chrome — the object
   * still shares the grid with the copy, because that is what a split layout IS.
   */
  frame?: Scene3DFrame;
  /** Drag the stage to turn the object. Default `true`; ignored on touch and under reduced motion. */
  interactive?: boolean;
  /** Describe the object for assistive tech, or omit to mark the canvas decorative. */
  ariaLabel?: string;
  /** Art direction for the fallback poster. */
  posterVariant?: PosterVariant;
  className?: string;
}

/**
 * **The 3D object as the subject.** A section that puts a scene centre stage at 60–80vh with
 * nothing painted over it, and sets the copy around it instead of on top of it.
 *
 * This is the counterpart to `<Hero3D>`, and the difference is the whole point. `<Hero3D>`
 * uses the scene as a backdrop: headline on top, poster gradient behind, 3D reading as
 * wallpaper. `<Product3D>` inverts that — the object gets the frame, a border and real
 * height, the poster is retired the instant the scene paints, and the words wait their turn
 * underneath. Reach for it when the site sells the thing the scene models; reach for
 * `<Hero3D>` when the 3D is atmosphere.
 *
 * ```tsx
 * <Product3D
 *   scene="KeyboardArray"
 *   eyebrow="TR-87 · Tactile"
 *   title="Machined from one billet"
 *   description="A 75% board with a gasket mount, hot-swap sockets and a 6.4 mm brass weight."
 *   highlights={[
 *     { label: 'Switch travel', value: '3.4 mm' },
 *     { label: 'Actuation', value: '45 g' },
 *     { label: 'Polling', value: '1000 Hz' },
 *     { label: 'Weight', value: '1.9 kg' },
 *   ]}
 *   ariaLabel="Aluminium mechanical keyboard, lit from above"
 * />
 * ```
 *
 * Guarantees, all handled here so a page never has to think about them:
 * - three.js stays off the initial paint (the scene chunk loads when the section nears view);
 * - no WebGL, a thrown scene or a still-loading chunk all fall back to the poster;
 * - the poster is a *fallback*, not a scrim: it fades out on the scene's first real frame and
 *   nothing is ever laid over the object;
 * - drag-to-turn on a mouse or trackpad, with a flick that coasts and settles; silently off on
 *   touch (where the gesture belongs to the page) and under `prefers-reduced-motion`;
 * - `prefers-reduced-motion` gets a still frame with every word and every spec still on screen;
 * - the canvas is `aria-hidden` unless you name it, and never lands in the tab order.
 *
 * `frame="bleed"` drops the pedestal's border, rounding and opaque panel and — in the `center`
 * layout — lets the stage run edge to edge while the copy stays measured:
 *
 * ```tsx
 * <Product3D scene="LuxuryPrism" frame="bleed" params={{ look: 'cinematic' }} title="One stone" />
 * ```
 *
 * Page budget: ONE of `<Hero3D>` or `<Product3D>`, plus at most one `<Scene3DStory>`. The
 * heading is an `<h2>` — if this section opens the page, keep the page's `<h1>` above it.
 */
export function Product3D({
  scene,
  params,
  title,
  eyebrow,
  description,
  highlights,
  layout = 'center',
  frame = 'card',
  interactive = true,
  ariaLabel,
  posterVariant = 'brand',
  className,
}: Product3DProps) {
  const sectionRef = React.useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = React.useState(false);
  const [painted, setPainted] = React.useState(false);
  const handlePainted = React.useCallback(() => setPainted(true), []);
  const reduced = usePrefersReducedMotion();
  const finePointer = useFinePointer();

  // Both media queries resolve to their SSR default on the first client render, so this is
  // false during hydration and can never desync the markup.
  const dragEnabled = interactive && finePointer && !reduced;
  const orbit = useDragOrbit(dragEnabled);

  // Load three.js only when the section is close to view — same budget as the other entries.
  React.useEffect(() => {
    const element = sectionRef.current;
    if (!element || typeof IntersectionObserver === 'undefined') {
      setMounted(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setMounted(true);
          observer.disconnect();
        }
      },
      { rootMargin: ROOT_MARGIN },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const Scene = resolveScene(scene);
  const poster = <Poster variant={posterVariant} />;
  const centered = layout === 'center';
  const bleed = frame === 'bleed';

  const sceneNode = Scene ? (
    // Forward the SAME poster node the stage shows: without it the scene falls back to
    // `R3FCanvas`'s own default <Poster />, which stacks over this one and wins permanently
    // when WebGL is unavailable — silently ignoring `posterVariant`.
    <Scene
      {...(ariaLabel ? { ariaLabel } : {})}
      poster={poster}
      onReady={handlePainted}
      params={params}
      className="absolute inset-0"
    />
  ) : null;

  const stage = (
    <div
      className={cn(
        // The pedestal's chrome — border, rounding and the opaque panel behind a transparent
        // canvas — is exactly what makes a stage read as a component on a page. `bleed` drops
        // all three, and nothing else about the stage changes.
        bleed
          ? 'relative isolate w-full select-none overflow-hidden'
          : 'relative isolate w-full select-none overflow-hidden rounded-2xl border border-border/40 bg-background',
        centered
          ? bleed
            ? 'h-[88vh] min-h-[max(70vh,520px)]'
            : 'h-[72vh] min-h-[max(60vh,420px)] max-h-[80vh]'
          : 'h-[60vh] min-h-[380px] lg:h-[78vh] lg:max-h-[820px]',
        dragEnabled && (orbit.dragging ? 'cursor-grabbing' : 'cursor-grab'),
      )}
      {...(dragEnabled ? orbit.handlers : {})}
    >
      {/* The poster is the LCP element and the fallback, so it stays mounted — but a WebGL
          canvas is transparent, so once the scene has painted the poster's gradient shows
          THROUGH the finished render. Fade it out on the first real frame; it comes straight
          back if the context is later lost. This is the ONLY layer over the object, and it
          leaves entirely — the product is never sitting behind a scrim. */}
      <div
        className={cn(
          'absolute inset-0 transition-opacity duration-700',
          painted ? 'opacity-0' : 'opacity-100',
        )}
      >
        {poster}
      </div>

      {mounted && sceneNode ? (
        <PosterSlotContext.Provider value={poster}>
          {/* The grade travels by context: `params` goes to the SCENE, and it is the scene that
              renders the canvas, so this is the only place it can be published. */}
          <SceneLookProvider value={params?.look}>
            {dragEnabled ? (
              // The scene reads this OUTSIDE its own <Canvas> and hands it to its meshes.
              <SceneProgressProvider value={orbit.value}>{sceneNode}</SceneProgressProvider>
            ) : (
              // No provider at all -> the scene sees `null` and runs its own ambient motion,
              // which is exactly what a static, non-draggable product shot should be doing.
              sceneNode
            )}
          </SceneLookProvider>
        </PosterSlotContext.Provider>
      ) : null}

      {/* Affordance, not chrome: a hairline pill at the foot of the stage that leaves for
          good the moment the object first moves. */}
      {dragEnabled ? (
        <div
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-x-0 bottom-5 flex justify-center transition-opacity duration-500',
            painted && !orbit.touched ? 'opacity-100' : 'opacity-0',
          )}
        >
          <span className="rounded-full border border-border/60 bg-background/70 px-3.5 py-1.5 text-[11px] font-medium uppercase tracking-[0.18em] text-muted-foreground backdrop-blur">
            Drag to turn
          </span>
        </div>
      ) : null}
    </div>
  );

  if (centered) {
    const centreHeader =
      eyebrow || title ? (
        <div className="mx-auto mb-10 max-w-3xl text-center sm:mb-12">
          {eyebrow ? (
            <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground">
              {eyebrow}
            </p>
          ) : null}
          {title ? (
            <h2 className="mt-4 text-4xl font-semibold tracking-tight sm:text-5xl">{title}</h2>
          ) : null}
        </div>
      ) : null;

    const centreFooter =
      description || (highlights && highlights.length > 0) ? (
        <div className="mx-auto mt-12 max-w-4xl">
          {description ? (
            <p className="mx-auto max-w-2xl text-center text-lg leading-relaxed text-muted-foreground">
              {description}
            </p>
          ) : null}
          {highlights && highlights.length > 0 ? (
            <div className={cn(description && 'mt-12')}>
              <Highlights items={highlights} align="center" />
            </div>
          ) : null}
        </div>
      ) : null;

    // Full bleed: the copy stays measured inside the container, the stage does not — it runs
    // the full width of the section, which is the whole point of asking for it.
    if (bleed) {
      return (
        <section ref={sectionRef} className={cn('relative w-full', className)}>
          <div className="py-20 sm:py-24">
            {centreHeader ? <div className="container mx-auto px-6">{centreHeader}</div> : null}
            {stage}
            {centreFooter ? <div className="container mx-auto px-6">{centreFooter}</div> : null}
          </div>
        </section>
      );
    }

    return (
      <section ref={sectionRef} className={cn('relative w-full', className)}>
        <div className="container mx-auto px-6 py-20 sm:py-24">
          {centreHeader}

          {stage}

          {centreFooter}
        </div>
      </section>
    );
  }

  return (
    <section ref={sectionRef} className={cn('relative w-full', className)}>
      <div className="container mx-auto px-6 py-20 sm:py-24">
        <div className="grid items-center gap-12 lg:grid-cols-12 lg:gap-16">
          <div className="lg:col-span-7">{stage}</div>
          <div className="lg:col-span-5">
            {eyebrow ? (
              <p className="text-xs font-medium uppercase tracking-[0.2em] text-muted-foreground">
                {eyebrow}
              </p>
            ) : null}
            {title ? (
              <h2 className="mt-4 text-3xl font-semibold tracking-tight sm:text-4xl">{title}</h2>
            ) : null}
            {description ? (
              <p className="mt-6 max-w-md text-lg leading-relaxed text-muted-foreground">
                {description}
              </p>
            ) : null}
            {highlights && highlights.length > 0 ? (
              <div className="mt-10 border-t border-border/60 pt-10">
                <Highlights items={highlights} align="start" />
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}

export default Product3D;
