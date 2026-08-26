'use client';

// NOTE — like `ScrollVideoBackground`, this module must NEVER import `three` / `@react-three/*`.
// It wraps the WHOLE page, so anything pulled in here lands in the INITIAL bundle of every route
// that uses it. The scene itself arrives through `resolveScene()`, which is `next/dynamic` with
// `ssr: false` — the same lazy path `<Hero3D>` uses — so three.js stays in its own chunk,
// requested after hydration and never on the critical path.
import * as React from 'react';
import { useScroll } from 'motion/react';

import { cn } from '@/lib/utils';
// Exact path, never the `@/components/media` barrel: the barrel pulls
// ScrollVideoFrames in with it, and this module is on the critical path of every
// page that uses a backdrop. `substrate-context` is plain React with no imports
// of its own. The dependency may only point three -> media (see that file).
import { useBackdropSubstrate } from '@/components/media/substrate-context';

import { Poster, type PosterVariant } from './Poster';
import { resolveScene, PosterSlotContext } from './Hero3DLoader';
import { SceneLookProvider } from './scene-look';
import type { AnySceneName, SceneParams } from './scene-params';
import { SceneProgressProvider } from './scene-progress';
import { usePrefersReducedMotion } from './usePrefersReducedMotion';

/** How hard the scrim works to keep copy legible over a render nobody has seen. */
export type Scene3DOverlayStrength = 'none' | 'soft' | 'strong';

/**
 * Scrim presets — a vertical gradient that is densest at the top and bottom of the viewport,
 * where headers, headings and CTAs actually sit, and thinnest through the middle, where the
 * picture should breathe.
 *
 * Both ends pull toward the THEME BACKGROUND token rather than to black, so one preset darkens a
 * dark theme and lightens a light one. That is what keeps `text-foreground` readable in either,
 * over a scene whose exposure depends on the brand colour it was handed.
 *
 * Deliberately the same three names and the same values as `ScrollVideoBackground`: a page should
 * not have to learn a second vocabulary because the picture happens to be rendered rather than
 * filmed.
 */
const OVERLAY_CLASS: Record<Scene3DOverlayStrength, string | null> = {
  none: null,
  soft: 'bg-gradient-to-b from-background/70 via-background/20 to-background/70',
  strong: 'bg-gradient-to-b from-background/95 via-background/60 to-background/95',
};

export interface Scene3DBackdropProps {
  /** Which curated scene becomes the page's surface. Omitted -> the default scene. */
  scene?: AnySceneName;
  /**
   * Brand + theme parameters for the scene — see `./scene-params`. `look` matters more here than
   * anywhere else: this canvas IS the page, so its grade is the page's grade.
   */
  params?: SceneParams;
  /** THE WHOLE PAGE. Every section renders inside this, unchanged. */
  children?: React.ReactNode;
  /** Scrim density between the scene and the content. Default `'soft'`. */
  overlay?: Scene3DOverlayStrength;
  /** Describe the scene for assistive tech, or omit to mark it decorative. */
  ariaLabel?: string;
  /** Art direction for the fallback poster — also the whole picture under reduced motion. */
  posterVariant?: PosterVariant;
  /** Extra classes on the outer wrapper. **Never** `overflow-*` — see the warning below. */
  className?: string;
  /** Extra classes on the content layer, e.g. a page-wide `min-h-screen`. */
  contentClassName?: string;
}

/**
 * **The full-page 3D backdrop** — the scene is not a section on the page, it is the page's
 * SURFACE. It sits pinned behind everything, and scrolling the document from the very top to the
 * very bottom scrubs it from its first pose to its last while the content travels over it.
 *
 * This is the 3D twin of {@link ScrollVideoBackground}, and it exists for the same reason: a
 * bordered rectangle beside body copy reads as a widget no matter how good the render is. It is
 * the option to reach for when the brief has no footage — a B2B product, a SaaS launch, anything
 * where a film was never going to be generated — and the 3D still has to carry the page.
 *
 * ## Composing it
 *
 * Wrap the page body — everything, in order, exactly as it would be without the scene. Nothing
 * inside needs to know it is there.
 *
 * ```tsx
 * // app/page.tsx
 * import { Scene3DBackdrop } from '@/components/three';
 *
 * export default function Page() {
 *   return (
 *     <Scene3DBackdrop scene="LuxuryPrism" params={{ primary: '#c8a86b', look: 'cinematic' }}>
 *       <section className="flex min-h-screen flex-col justify-end px-6 pb-24">…hero copy…</section>
 *       <section className="bg-background px-6 py-24">…features, on a solid panel…</section>
 *       <section className="min-h-screen">…a transparent beat: the scene shows through…</section>
 *       <footer className="bg-background px-6 py-16">…</footer>
 *     </Scene3DBackdrop>
 *   );
 * }
 * ```
 *
 * ## THE SECTION CONTRACT — every section chooses whether it shows the scene
 *
 * The scene is behind the whole page, so **each section decides for itself**, purely through its
 * own background — identical to the film contract, because it is the same mechanism:
 *
 * | Section background | What the visitor sees | Use it for |
 * | --- | --- | --- |
 * | none / transparent | the scene, full strength | the hero, chapter breaks, one big statement |
 * | `bg-background/70` + `backdrop-blur` | the scene, softened behind the copy | a short paragraph, a testimonial |
 * | `bg-background` (solid) | no scene at all | anything with real reading: grids, tables, forms, the footer |
 *
 * Every section solid hides the scene entirely; none of them solid is unreadable by the third
 * paragraph. Anything between those works — let the brief's sections decide. Keep the transparent
 * ones tall (`min-h-screen`); that is the scroll distance the scene gets to move through.
 *
 * ## Guarantees
 *
 * - Scroll progress is the WHOLE DOCUMENT's, published on the existing `SceneProgressProvider`
 *   channel — so **every scene already understands it** and not one of them needed a change. It
 *   is delivered as a `MotionValue`, so scrubbing never re-renders React, and it tracks under the
 *   Lenis smooth scrolling `SmoothScroll` installs (Lenis moves the real document scroll).
 * - `prefers-reduced-motion` pins the layer to the poster: a still, code-drawn backdrop, no
 *   canvas mounted at all and no three.js chunk requested — the honest reading of "reduce motion"
 *   when the motion in question is a full-viewport scroll-driven render.
 * - No WebGL, a thrown scene or a still-loading chunk all fall back to the same poster.
 * - The scene layer is `aria-hidden` unless you pass `ariaLabel`, and is never focusable or
 *   clickable — pointer events pass through to the content.
 *
 * ## Compositing it OVER a film
 *
 * Nesting this inside a `<ScrollVideoBackground>` is supported and is the strongest thing either
 * component can do: the film is the ENVIRONMENT — a real place, filmed, moving under a real camera
 * — and the scene is geometry travelling through it. Neither can produce that alone.
 *
 * ```tsx
 * <ScrollVideoBackground src="/media/hero" ariaLabel="A coastal road at dusk">
 *   <Scene3DBackdrop scene="LuxuryPrism" params={{ look: 'cinematic' }}>
 *     …the whole page…
 *   </Scene3DBackdrop>
 * </ScrollVideoBackground>
 * ```
 *
 * Pass nothing extra. The film announces itself and this component drops its poster (an opaque
 * gradient over a film is a lid, not a fallback) and its scrim (the film already laid one down),
 * leaving a transparent WebGL layer over the footage. Under reduced motion it renders nothing at
 * all and the film's own still is the picture. Keep the scene SPARSE when it composites — a scene
 * that fills the frame hides the film that was paid for.
 *
 * > [!warning] **Still at most one of each.** Two films, or two 3D backdrops, is two of everything
 * > for one picture — and do not put a `<Hero3D>` or `<Product3D>` inside this one either: a
 * > second WebGL context costs GPU and buys nothing.
 *
 * > [!warning] Do not put `overflow-hidden` / `overflow-clip` on the wrapper or on any section
 * > inside it: it breaks CSS sticky for every section below, and `contain` / `transform` /
 * > `filter` on an ancestor would break the fixed layer itself (the scene would scroll away
 * > instead of staying put).
 *
 * @example
 * // Heavier scrim, because the copy is dense and the scene is bright.
 * <Scene3DBackdrop scene="AuroraWaves" overlay="strong">{sections}</Scene3DBackdrop>
 *
 * @example
 * // No scrim at all — the sections bring their own panels and the render must stay pure.
 * <Scene3DBackdrop scene="CityGrid" params={{ look: 'noir' }} overlay="none">{sections}</Scene3DBackdrop>
 */
export function Scene3DBackdrop({
  scene,
  params,
  children,
  overlay = 'soft',
  ariaLabel,
  posterVariant = 'brand',
  className,
  contentClassName,
}: Scene3DBackdropProps) {
  // No `target`: this is the WHOLE DOCUMENT's scroll progress, 0 at the very top of the page and
  // 1 when the last pixel is on screen. There is no ref to attach and nothing to measure, which
  // is also why the scene cannot desync from the page the way a per-section track can.
  const { scrollYProgress } = useScroll();
  const reduced = usePrefersReducedMotion();
  const [painted, setPainted] = React.useState(false);
  const handlePainted = React.useCallback(() => setPainted(true), []);

  // ── COMPOSITE MODE ─────────────────────────────────────────────────────────
  // Something else — today, a `<ScrollVideoBackground>` — is already painting the
  // page's surface, and this scene is a LAYER OVER IT rather than the bottom of
  // the stack. Three things change, and each of them is a way this component
  // would otherwise destroy the picture underneath it:
  //
  //  1. NO POSTER. The poster is an opaque gradient; over a film it is not a
  //     fallback, it is a lid. Its whole job — "something is here while the
  //     canvas loads, and permanently if WebGL never arrives" — is already being
  //     done, better, by the film. `null` (not `undefined`) is what tells
  //     R3FCanvas to render nothing rather than substituting its own default.
  //  2. NO SCRIM. Two stacked gradients is not twice the legibility, it is mud.
  //     The outer painter's scrim already sits between the picture and the copy.
  //  3. REDUCED MOTION RENDERS NOTHING. On its own this component answers
  //     "reduce motion" with a still poster; over a film, the film's own
  //     reduced-motion still IS that answer, and adding a second layer would
  //     cover it.
  const substrate = useBackdropSubstrate();
  const composite = substrate !== null;

  const Scene = resolveScene(scene);
  const poster = composite ? null : <Poster variant={posterVariant} />;
  const scrim = composite ? null : OVERLAY_CLASS[overlay] ?? null;
  // No IntersectionObserver gate: a full-page backdrop is above the fold by definition, so there
  // is no viewport to wait for. `<Hero3D eager>` makes the same call for the same reason.
  const showScene = !reduced && Scene !== undefined;

  // Nothing of ours to draw: no scene (reduced motion, or an unknown name) and no poster to
  // stand in for it. Render the page and get out of the way rather than laying an empty fixed
  // layer over the substrate.
  if (composite && !showScene) {
    return (
      <div className={cn('relative isolate', className)}>
        <div className={cn('relative z-10', contentClassName)}>{children}</div>
      </div>
    );
  }

  return (
    // `relative isolate` and NOT `overflow-*`/`transform`: isolation makes the two z-indices
    // below answerable only to each other (a sticky nav inside the content can never fall behind
    // the scene), while a transform or a `contain` here would retarget the fixed layer's
    // containing block and the "backdrop" would simply scroll away with the page.
    <div className={cn('relative isolate', className)}>
      {/* Layer 0 — the scene. Fixed to the viewport, so it stays put for the whole document while
          the render advances with the scroll. */}
      <div className="pointer-events-none fixed inset-0 z-0">
        {/* The poster is the first paint and the permanent fallback, so it stays mounted — but a
            WebGL canvas is transparent, so once the scene has painted the poster's gradient shows
            THROUGH the finished render. Fade it out on the first real frame; it comes straight
            back if the context is later lost, and it never leaves under reduced motion.
            In composite mode there is no poster at all — the substrate underneath is doing this
            job — so the layer is not rendered rather than rendered empty. */}
        {poster ? (
          <div
            className={cn(
              'absolute inset-0 transition-opacity duration-700',
              painted && showScene ? 'opacity-0' : 'opacity-100',
            )}
          >
            {poster}
          </div>
        ) : null}
        {showScene && Scene ? (
          // Forward the SAME poster node: without it the scene falls back to `R3FCanvas`'s own
          // default <Poster />, which stacks over this one and wins permanently when WebGL is
          // unavailable — silently ignoring `posterVariant`.
          <PosterSlotContext.Provider value={poster}>
            <SceneLookProvider value={params?.look}>
              {/* The scene reads this OUTSIDE its own <Canvas> and hands it to its meshes. */}
              <SceneProgressProvider value={scrollYProgress}>
                <Scene
                  {...(ariaLabel ? { ariaLabel } : {})}
                  poster={poster}
                  onReady={handlePainted}
                  params={params}
                  className="absolute inset-0"
                />
              </SceneProgressProvider>
            </SceneLookProvider>
          </PosterSlotContext.Provider>
        ) : null}
        {/* The scrim, inside the fixed layer, so it never scrolls off the scene. */}
        {scrim ? <div className={cn('pointer-events-none absolute inset-0', scrim)} /> : null}
      </div>

      {/* Layer 1 — the page. Untouched: every section keeps its own background, and that is what
          decides whether the scene shows through it. */}
      <div className={cn('relative z-10', contentClassName)}>{children}</div>
    </div>
  );
}

export default Scene3DBackdrop;
