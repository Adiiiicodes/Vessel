# Component catalog — props and worked code

The full reference for every shipped component: what it takes, what it already does for you, and the
exact code to compose it. SKILL.md §10 is the one-line index; this is the detail.

Everything here already has `'use client'` where needed, sane zero-prop defaults, reduced-motion
handling and strict types. Import from the barrel or the exact module — both exist.

```ts
import { Reveal, RevealGroup, KineticHeading, AnimatedCounter } from '@/components/motion';
import { transitions, stagger, distance, ART_DIRECTIONS, pickArtDirection } from '@/lib/motion';
```

> [!note]
> `components/three/*` and `components/media/*` exist on the experience tier only. On the baseline
> tier there is **no three.js and no `components/three/`** — anything that wants WebGL is out of
> scope there; build depth with type, contrast, layering and `<ParallaxLayer>` instead.

---

## 1. Root wiring (`app/layout.tsx`) — do this once

`layout.tsx` is a **Server Component** and stays one. If the providers are not already there, add
them around what exists — and keep the `export { metadata }` line and the `JSON_LD` script exactly
as they are: `robots.ts`, `sitemap.ts` and `opengraph-image.tsx` import from `./metadata`, so
removing an export breaks the build.

```tsx
import './globals.css';
import { metadata, JSON_LD } from './metadata';
import { MotionProvider, SmoothScroll, PageTransition, ScrollProgress } from '@/components/motion';

export { metadata };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">
        <PageTransition>
          <MotionProvider>
            <ScrollProgress />
            <SmoothScroll>{children}</SmoothScroll>
          </MotionProvider>
        </PageTransition>
        {JSON_LD ? (
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON_LD }} />
        ) : null}
      </body>
    </html>
  );
}
```

Order matters: **`PageTransition` goes OUTSIDE `MotionProvider`**, `SmoothScroll` inside.

- `MotionProvider` mounts `LazyMotion(domAnimation, strict)` + `MotionConfig reducedMotion="user"`.
  It is the reason `<m.*>` is mandatory **and the reason `layout` / `layoutId` / `drag` do not
  work** (SKILL.md §9).
- `SmoothScroll` owns the single Lenis instance, renders **no** wrapper element, and disables itself
  entirely under reduced motion. `enabled={false}` opts a build out. It needs a plain document
  scroller — no `h-full overflow-auto` on `html`/`body`, no `scroll-behavior: smooth`. Lenis
  `anchors` is **on** with offset 0. Set target CSS scroll-margin-top to the measured
  sticky-header clearance plus intended gap; native and Lenis consume it once.
- `ScrollProgress` and `PageTransition` are optional. Add `ScrollProgress` for long/editorial pages;
  skip it on a one-screen site. Add `PageTransition` when the site has more than one route.
- All four are **singletons** — mount them here, once, never inside a page or a section.
  `CustomCursor`, if used at all, also mounts here, once.

A section still animates if someone forgets `MotionProvider` — every component wraps itself in
`MotionFeatures`, which supplies a bundle when none is above it. Wire the layout anyway; the
fallback exists so the worst case is a slightly bigger tree, never a blank section.

---

## 2. Entrances — the workhorses

| Component | Key props | Notes |
|---|---|---|
| `<Reveal>` | `direction` `distance` `transition` `delay` `once` `amount` `margin` `as` `className` | one element |
| `<RevealGroup>` | `stagger` `pattern` `direction` `distance` `transition` `delay` `as` `itemAs` `itemClassName` `className` | choreographs its direct children |

```tsx
import { Reveal, RevealGroup } from '@/components/motion';

<Reveal>
  <h2 className="text-3xl font-semibold tracking-tight">Built for speed</h2>
</Reveal>

<Reveal as="section" direction="left" distance="lg" delay={0.1}>
  <p className="text-muted-foreground">Everything you need, nothing you don&apos;t.</p>
</Reveal>
```

Defaults: `direction="up"`, `distance="md"` (16px), `transition="gentle"`, `once={true}`,
`amount="some"`, `margin="0px"`, `as="div"`. A numeric `distance` is clamped to 40px, the `xl`
ceiling. Leave `amount` alone unless you have a reason —
`"some"` (threshold 0) is what an entrance wants, and a higher threshold is unreachable for a target
taller than ~3.3 viewports, which would strand it invisible.

**Layout note:** the item wrappers are the grid/flex children — put the layout classes on the group
and per-cell classes on `itemClassName` (usually `h-full`).
**Never nest `<Reveal>` inside `<RevealGroup>`** — the child animates twice.

`as` / `itemAs` take a `RevealTag`, and that union is the whole list: `div` `section` `article`
`aside` `header` `footer` `main` `nav` `ul` `ol` `li` `p` `span` `figure` `blockquote`. Anything else
(`dl`, `dt`, `dd`, `table`, `h1`…) is a TS2322 that **fails `npm run build`**
(`next.config.mjs` sets `typescript.ignoreBuildErrors: false`). To animate a heading, wrap it:
`<Reveal><h2>…</h2></Reveal>`.

---

## 3. Type & numbers

```tsx
import { KineticHeading, AnimatedCounter } from '@/components/motion';

<KineticHeading as="h1" by="char" className="text-6xl font-semibold tracking-tight">
  Design that moves
</KineticHeading>

<KineticHeading by="line" as="h2" className="text-5xl leading-[1.05]">
  {'Build once.\nShip everywhere.'}
</KineticHeading>

<AnimatedCounter value={99.9} suffix="%" />
<AnimatedCounter value={48000} prefix="$" separator="" duration={2} />
```

`KineticHeading` — `as` (`h1`…`h6` `p` `span` `div`, default `h2`), `by` (`word` default · `char`
for ≤5-word display lines · `line` for `\n`-split editorial stacks), `transition`, `stagger`,
`delay`, `once`. It puts `aria-label` on the root and `aria-hidden` on every fragment, so screen
readers read the sentence, not the letters. Pass a **plain string** — a non-string child renders
unanimated. **One kinetic heading per page**; if every heading splits, none of them land, and it is
never for body copy.

`AnimatedCounter` — `value`, `duration` (1.2s, `0` snaps), `from`, `decimals` (inferred from
`value`, so `99.9` keeps its `.9`), `separator` (`,`, pass `''` to disable), `prefix`, `suffix`,
`once`. It renders the FINAL number on the server (crawler-correct, hydration-safe), formats without
`toLocaleString`, and already applies `tabular-nums` so digits don't jitter. Never put one on a
live/changing value — only on a static summary figure.

---

## 4. Scroll-driven

```tsx
import { ParallaxLayer, StickyScrollSection, ScrollProgress, Marquee } from '@/components/motion';
import type { ScrollStep } from '@/components/motion';

<section className="relative isolate overflow-hidden py-40">
  <ParallaxLayer speed={0.35} className="absolute inset-0 -z-10 bg-muted" />
  <ParallaxLayer speed={0.1} className="mx-auto max-w-3xl px-6">
    <h1 className="text-6xl font-semibold tracking-tight">Depth, on scroll</h1>
  </ParallaxLayer>
</section>

<ParallaxLayer speed={-0.15}>{/* leads the scroll instead of trailing it */}</ParallaxLayer>
```

`ParallaxLayer.speed` is a fraction of the layer's own height, clamped to `-1..1` (default `0.2`).
Backgrounds `0.2–0.4`, foreground content `0.05–0.15`, negative to lead the scroll. Above ~0.5 it
detaches from the page and looks broken. Transform only; fully static under reduced motion —
parallax is a vestibular trigger, which is exactly why the component kills it. It is also static on
touch screens (`(pointer: coarse)`), so no `md:` wrapper or mobile variant is needed.

`ScrollProgress` — `height` (2), `color`, `smooth` (true), `className`. Fixed, `aria-hidden`,
renders `null` under reduced motion.

`Marquee` — `speed` (seconds per loop, default `30`; **higher is slower**), `direction`
(`left`|`right`), `pauseOnHover` (true), `gap` (`2rem`). It renders two copies of the children with
the second `aria-hidden`, so content is announced once, and collapses to a single wrapped readable
row under reduced motion. Keep `pauseOnHover` on for anything readable; turn it off only for a
decorative logo strip.

`StickyScrollSection` — `steps: ScrollStep[]` (`{ title, description?, content? }`), `height`
(default `300vh`; rule of thumb `${(steps.length + 1) * 100}vh`), and `children` as the visual
pinned beside the steps. As many steps as the sequence actually has — there is no required step
count — with short copy (the pinned stage is exactly one viewport tall). Under reduced motion it
renders every step stacked in normal flow, nothing pinned. **No ancestor may set `overflow: hidden`
/ `overflow: clip`**, or CSS sticky silently stops working. At most one per site — a second one is
scroll-jacking, and that ceiling includes a `<Scene3DStory>`.

---

## 5. Interaction

```tsx
import { MagneticButton, CustomCursor } from '@/components/motion';

<MagneticButton onClick={onStart}>Start a project</MagneticButton>
<MagneticButton type="submit" strength={0.5} className="border border-border bg-transparent text-foreground">
  Send enquiry
</MagneticButton>

<CustomCursor size={22} color="hsl(var(--primary))" />
{/* opt any element into the hover swell */}
<div data-cursor="interactive">Drag me</div>
```

`MagneticButton` is a real `<button>` (all native props: `type`, `disabled`, `onClick`, `aria-*`).
Props: `strength` (0–1, default `0.3`), `maxOffset` (px, default `28`). It disables itself for
reduced motion, coarse pointers and `disabled`. Use it for the ONE hero CTA and maybe the closing
CTA — not for every button; `@/components/ui/button` is still the default.

`CustomCursor` — `color`, `size` (16), `hideNativeCursor` (true), `className`. Mount once in the
layout. It suits `kinetic` / `immersive-dark` only; it is wrong on `product`, `editorial` and
`minimal`, wrong on any site with forms or dense UI, and it renders nothing on touch or under
reduced motion. **When in doubt, don't.**

Never hand-write a pointer follower, a `requestAnimationFrame` loop or a scroll/pointermove handler that
sets React state: use `CustomCursor` (one rAF loop that only writes `transform`, stops when idle or when
the tab is hidden). A custom loop that reads layout (`getBoundingClientRect`, `getComputedStyle`) after
writing in the same frame, next to `SmoothScroll`'s per-frame `scrollTo`, is what froze a preview tab on
2026-10-21. `SmoothScroll` drops Lenis by itself after repeated long tasks; the runtime smoke now fails a
page that blocks the main thread for 2 s or more under a few seconds of pointer movement and scrolling.

---

## 6. Navigation

```tsx
import { TransitionLink } from '@/components/motion';

<nav className="flex gap-6">
  <TransitionLink href="/work" className="text-muted-foreground transition-colors hover:text-foreground">
    Work
  </TransitionLink>
</nav>
```

`TransitionLink` is `next/link`'s API and must live under `<PageTransition>`. Browsers without the
View Transitions API degrade to a normal navigation — no fallback to write. Customise the cross-fade
in `globals.css` with `::view-transition-old(root)` / `::view-transition-new(root)`, opacity and
transform only, and keep the exit shorter than the entrance:

```css
::view-transition-old(root) { animation: 180ms cubic-bezier(0.4, 0, 1, 1) both vt-out; }
::view-transition-new(root) { animation: 260ms cubic-bezier(0, 0, 0.2, 1) both vt-in; }
@keyframes vt-out { to { opacity: 0; transform: translateY(-8px); } }
@keyframes vt-in  { from { opacity: 0; transform: translateY(8px); } }
```

---

## 7. Programmatic scrolling

```tsx
'use client';
import { useLenis } from 'lenis/react';

export function BackToTop() {
  const lenis = useLenis();
  return <button onClick={() => lenis?.scrollTo(0)}>Back to top</button>;
}
```

Never `new Lenis()` and never a second `<ReactLenis>` (SKILL.md §9). Plain `<a href="#pricing">`
already works — `SmoothScroll` enables Lenis `anchors`; `lenis?.scrollTo('#pricing')` is only for
programmatic jumps.
Element/hash-target Lenis scrollTo already subtracts computed scroll-margin and
scroll-padding: additional offset must be 0 when CSS owns that clearance. A custom
anchor handler calling the shared scroll owner must preventDefault AND
stopPropagation, because installed Lenis's global anchor listener ignores
defaultPrevented. Otherwise two jumps compete. Preserve plain unhandled anchors,
the single Lenis and reduced-motion/native fallback; align tracking to the real
settled landing rather than pinning a false chapter selection.
When an in-flow collapsible menu changes page geometry, close it and wait for the
committed collapsed layout before target measurement or scrollTo. Use one pending
navigation intent in a framework post-commit/layout phase, refreshing Lenis
dimensions if required. Do not issue a jump against the expanded menu and then
collapse it in the same event. Avoid arbitrary timeout guesses and duplicate
jumps; preserve heading focus, actual chapter tracking and reduced-motion fallback.

---

## 8. 3D — experience tier only

Two entry points, and the difference is **whose timeline drives the scene**: a `<Hero3D>` (or
`<Product3D>`) loops on its own; a `<Scene3DStory>` is driven by the scroll and reverses when the
user scrolls back.

```tsx
import { Hero3D } from '@/components/three/Hero3DLoader';

<Hero3D scene="custom" eager posterVariant="dark" className="h-[85vh]">
  <div className="flex h-full items-center justify-center">
    <h1 className="text-6xl font-semibold text-foreground">Sound, in motion</h1>
  </div>
</Hero3D>
```

```tsx
import { Scene3DStory } from '@/components/three/Scene3DStory';

<Scene3DStory
  scene="custom"
  eyebrow="How it works"
  title="From raw signal to finished master"
  height="400vh"
  steps={[
    { title: 'Capture', description: 'Every take lands in one session.' },
    { title: 'Shape', description: 'Edit, comp and colour in the browser.' },
    { title: 'Ship', description: 'One link, every format.' },
  ]}
/>
```

`eager` only for an above-the-fold hero; omit it mid-page so the chunk loads on scroll.
`Scene3DStory` takes no `children` — the chapters are the content — and its `height` is the scroll
runway (~`100vh` per step plus one), so never put a height on its `className`. Author story states in CustomScene using params.variant and progress. Choose framing from the brief.

**Both entry points also take `params`** — one small brand object (`primary`, `accent`,
`background`, `density`, `speed`, `variant`) that the custom scene understands. Every field is optional,
and omitting `params` leaves the scene wearing the look it was designed with. Give the hero and the
story the SAME params so they read as one art direction:

```tsx
<Hero3D scene="custom" params={{ primary: '#ff4d00', density: 'dense' }} className="h-[80vh]" />
```

`<Product3D>` (the object centre stage, optionally drag-to-orbit) and `<Scene3DBackdrop>` (a scene as
the page's substrate) are the other two composables. The authoring workflow, the `params` precedence rule, the props tables and the contract for writing a
scroll-aware scene are all in the **react-three-fiber** skill. Never build your own `<Canvas>`:
`<Hero3D>`, `<Product3D>`, `<Scene3DStory>` and `<Scene3DBackdrop>` are the only supported entry
points.

---

## 9. Scroll-scrubbed video (`components/media`) — experience tier only

The Apple product-page move, and the one thing in this template that is neither DOM motion nor WebGL:
footage that advances and rewinds with the scroll wheel. The footage is a folder of pre-rendered
stills under `public/media/<slot>/` — `manifest.json`, `poster.webp` and `frame-0001.webp …` —
painted onto a 2D canvas, because seeking a compressed `<video>` stutters on every keyframe boundary.

**The DEFAULT composition is `<ScrollVideoBackground>` — the film is the page's backdrop.** The whole
page scrolls over it: a fixed full-viewport canvas behind everything, document scroll as the scrub,
and your sections deciding what shows (SKILL.md §8's transparent/scrim/solid rhythm).

```tsx
import { ScrollVideoBackground } from '@/components/media';

<ScrollVideoBackground src="/media/hero" ariaLabel="Close-up film of the car interior">
  <HeroSection />                             {/* transparent — film visible behind the headline */}
  <FeatureStory className="bg-background" />  {/* solid — a reading chapter */}
  <SpecsReveal />                             {/* transparent again — film returns */}
</ScrollVideoBackground>
```

Props: `src` (required) · `children` · `overlay` (`'none' | 'soft' | 'strong'` — a built-in scrim
gradient over the film; reach for `'soft'` when copy sits directly on bright footage rather than
hand-rolling one) · `ariaLabel` · `posterSrc` · `className` · `contentClassName`.

`<ScrollVideoSection>` remains for a contained mid-page moment (a pinned chapter with its own
runway) — never render BOTH against the same `src` (two painters = double the decoded frames):

```tsx
import { ScrollVideoSection } from '@/components/media';

<ScrollVideoSection
  src="/media/hero"
  eyebrow="The process"
  heading="Machined from a single billet"
  ariaLabel="A five-axis mill cutting an aluminium case"
>
  <p className="text-lg text-muted-foreground">Nine hours on the mill, then hand-finished.</p>
</ScrollVideoSection>
```

`src` is the only required prop; everything else — `heading` `eyebrow` `children` `height` (default
`'300vh'`) `ariaLabel` `revealAt` `posterSrc` `eager` `overlayClassName` — is optional, and it
forwards any `<section>` prop. `height` owns the runway, so never put a height class on `className`.
Omit `revealAt` and the copy is present the whole way through, which is what a heading and a CTA
want.

**Do not guard against missing media — the component handles it.** Frames are generated
asynchronously and may not exist yet: it paints the poster, falls back to a code-drawn gradient,
re-polls `manifest.json` for two minutes, and upgrades itself to scrubbing the moment the file
lands — no reload, no layout shift. Never wrap it in a conditional, an existence check or a
`<Suspense>` of your own.

Also free, and not to be rebuilt: nothing is fetched until the section nears the viewport; the scrub
runs off a `MotionValue`, so scrolling never re-renders React; and `prefers-reduced-motion` drops the
pinning and lays the poster and copy out in normal flow. As with every pinned section, **no ancestor
may have `overflow-hidden`**.

---

## 10. GSAP escape hatch — inside `components/motion/` only

`import gsap from 'gsap'` in `app/` or in your own component folder is a `no-direct-gsap-import`
finding (SKILL.md §3). If a build genuinely needs GSAP — a horizontal scrub that
`<StickyScrollSection>` cannot express, complex timeline sequencing, SVG path work — the new file
goes in `components/motion/`, which the gate exempts, and the page composes it.

```tsx
'use client';
// components/motion/HorizontalRail.tsx  ← the directory is what makes this legal
import gsap from 'gsap';
import { useGsapScope } from '@/components/motion';

export function HorizontalRail() {
  const { scope } = useGsapScope(() => {
    gsap.to('.panel', {
      xPercent: -100,
      ease: 'none',
      scrollTrigger: { trigger: '.stage', start: 'top top', end: '+=200%', pin: true, scrub: true },
    });
  });
  return (
    <div ref={scope}>
      <div className="stage h-screen overflow-hidden">
        <div className="panel h-full w-[200%] bg-card" />
      </div>
    </div>
  );
}
```

`useGsapScope(callback, deps?)` returns `{ scope, contextSafe, context }`. It registers ScrollTrigger
once at module scope, scopes selector strings to `scope`, contains a throwing callback, and
auto-reverts every tween, timeline and trigger on unmount / dep change. Handlers created **after**
the initial run must go through `contextSafe()`. **Never** `import { ScrollTrigger }` and
`gsap.registerPlugin` yourself.

### If you reach `useGsapScope`, these are not optional

Nine rules. Every one of them is a defect that ships green.

1. **Reduced motion goes through `gsap.matchMedia()`**, not an `if`. It is the only form that
   reverts the animations when the preference changes:
   ```tsx
   const mm = gsap.matchMedia();
   mm.add('(prefers-reduced-motion: no-preference)', () => { /* the scrub */ });
   mm.add('(prefers-reduced-motion: reduce)', () => { /* the final state, set instantly */ });
   ```
2. **`ScrollTrigger.refresh()` after anything that changes layout** — fonts loading, images
   without intrinsic size settling, an accordion opening, a tab switch. Triggers cache their start
   and end pixels at creation; without the refresh every trigger below the shift is off by the
   shift. `document.fonts.ready.then(() => ScrollTrigger.refresh())` is the cheap version.
3. **Never animate the pinned element itself.** ScrollTrigger writes that element's transform to
   pin it; your tween and the pin fight and it jitters. Pin the wrapper, animate a child.
4. **No `transform`, `filter`, `will-change` or `contain` on any ancestor of a pin.** Each creates
   a containing block, and the pin then measures against the wrong box (same root cause as the
   `content-visibility` rule above).
5. **`ScrollTrigger.batch()` when there are many triggers** — 30 cards each with their own trigger
   is 30 scroll subscriptions; `batch` gives one with a grouped callback.
6. **`markers` never ships.** Not `markers: false` left in place either — delete the prop.
7. **`scrub` is a number, 0.5–1.5, not `true`.** `scrub: true` locks the animation to the raw
   scroll position, so every wheel notch is a hard step; a numeric scrub is the catch-up seconds
   and it is what makes a scrub feel like film. Above ~1.5 it lags behind the finger.
8. **Sync ScrollTrigger to Lenis with ONE line, and only one:**
   ```tsx
   lenis.on('scroll', ScrollTrigger.update);
   gsap.ticker.lagSmoothing(0);
   ```
   **Do NOT also add `gsap.ticker.add((t) => lenis.raf(t * 1000))`.** That line is correct in the
   canonical GSAP recipe because that recipe constructs Lenis with `autoRaf: false`; ours does
   not. `SmoothScroll.tsx` mounts `ReactLenis`, whose `autoRaf` prop defaults to `true`, so Lenis
   already drives its own rAF — pumping it from the ticker as well advances the smoothing twice
   per frame, which halves the effective lerp and makes the easing wrong. The component's comment
   is right; the blog recipe is right about a different setup. Without the `scroll` listener above
   ScrollTrigger still updates from the native scroll event, so a scrub lags Lenis by a frame or
   two — visible on a pinned scrub, invisible on an entrance.
9. **Or: do not scrub with GSAP at all.** `<StickyScrollSection>`, `<Scene3DStory>` and
   `<ScrollVideoBackground>` are already synced, already reduced-motion-correct and already
   refresh-safe. Reach for GSAP only for what they cannot express.

---

## 11. Writing your own inside `components/motion/`

That directory is the only place `motion/react` may be imported, so it is also the only place these
rules apply. Anything you hand-write there must check reduced motion and render the **final visible
state**:

```tsx
'use client';
import * as m from 'motion/react-m';
import { usePrefersReducedMotion } from '@/components/motion';
import { REDUCED_MOTION_TRANSITION, transitions } from '@/lib/motion';

export function NewBadge() {
  const reduced = usePrefersReducedMotion();
  return (
    <m.span
      initial={{ opacity: 0, y: reduced ? 0 : 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reduced ? REDUCED_MOTION_TRANSITION : transitions.gentle}
    >
      New
    </m.span>
  );
}
```

> [!warning]
> Two traps, both of which produce permanently invisible content — the worst failure mode in this
> system.
> - **Never change the SHAPE of the motion props between renders.** `usePrefersReducedMotion` starts
>   `false` (it can only read `matchMedia` after mount), so the first render commits `initial`.
>   Motion snapshots that; if the props later collapse to `{}` the element is stranded at
>   `opacity: 0` with nothing left to animate it. Keep the same keys and fold `reduced` into the
>   **values**, exactly like `Reveal` does.
> - **`opacity: 0` with a zero-duration transition is not "reduced motion".** Either
>   `initial={false}` or animate to the visible state instantly.

**The reduced-motion hook path differs by tier.** On the baseline tier it is
`@/components/motion/usePrefersReducedMotion` (or the `@/components/motion` barrel), and
`@/components/three/…` does not exist at all — that import is an instant build failure. On the
experience tier it is `@/components/three/usePrefersReducedMotion`, and the `@/components/motion`
barrel does **not** re-export it. Do not copy an import across.

`@/lib/motion` (the barrel) re-exports `transitions`, `stagger`, `distance`, `revealVariants` and
`REDUCED_MOTION_VARIANTS`. For `REDUCED_MOTION_TRANSITION`, `getTransition`, `getStagger` or
`staggerContainerVariants`, import from `@/lib/motion/theme`. `revealVariants(direction, dist,
transition)` and `staggerContainerVariants(step, delayChildren)` are occasionally useful when you
hand-write a one-off.

### Performance rules for hand-written motion

- **`will-change` discipline.** Only on an element *about* to animate, never on a static list of 50 —
  each is a permanent compositor layer. Budget: 0–3 promoted elements free, 4–10 needs a look, 10+
  means the approach is wrong. `translateZ(0)` sprayed everywhere is a memory leak in disguise.
- **`content-visibility: auto`** + `contain-intrinsic-size` on **tall offscreen NON-pinned
  sections only** (the `Hero3D` wrapper already does this). **Never on — or anywhere above — a
  pin, a `sticky` element, a `<StickyScrollSection>`, a `<Scene3DStory>` or a
  `<ScrollVideoBackground>` track.** `content-visibility` implies `contain: layout paint`, and a
  containment ancestor gives `position: sticky` and every pin a new containing block: the pinned
  element sticks to the wrong box, or stops sticking at all, and the scrub measures a height that
  is not there. It fails silently and only on scroll, which is why it keeps shipping.
- **Passive listeners** (`{ passive: true }`) — a non-passive scroll/touch listener blocks the
  compositor. Better: use `useScroll` / `useLenis` and add no listener at all.
- **No layout thrash.** Never read `getBoundingClientRect()` / `offsetHeight` inside a scroll or
  `useFrame` callback and then write a style — that is a synchronous reflow every frame. Measure once
  in an effect (or on resize), cache it, mutate refs after that.
- **Never `setState` per frame.** Drive continuous values with `MotionValue`s (`useTransform`,
  `useSpring`) or ref mutation; a `setState` in a scroll handler re-renders the subtree 60×/s. For
  drag, write `element.style.transform` directly — a CSS custom property recalculates style for every
  descendant.
