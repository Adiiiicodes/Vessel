---
name: motion
description: The shipped motion component library, its timing tokens, the build-gate rules and the anti-slop bar for every web build.
---

# Motion — the motion system every web template ships with

The components in `components/motion/*` and `lib/motion/*` are already built, typed, SSR-safe,
reduced-motion-safe and offline-safe. **Compose** them; never re-implement or skip them.

**The one rule that matters:** motion must be *choreographed*, not *applied*. A page where every
element fades up 500ms in unison is the single loudest "an AI made this" tell there is. Sequence it,
vary it, and let **most of the page hold still**. The best animation goes unnoticed — remove it and
something should feel *missing*.

Stack (installed — never `npm install`, never add a dep): `next 14.2.35` · `react 18.3.1` ·
`tailwindcss 3.4.13` + `tailwindcss-animate` · `motion 12.42.2` · `gsap 3.15.0` + `@gsap/react
2.1.2` · `lenis 1.3.25` · `next-view-transitions 0.3.5` · `lucide-react`; experience tier also
`three 0.170` + `@react-three/fiber 8.18` + `@react-three/drei 9.122` + `@react-three/postprocessing`.

| File in `references/` | Read it when |
|---|---|
| `component-catalog.md` | a component's props, defaults or code |
| `composition-patterns.md` | hero, grid, stats band, marquee, CTA, scroll story |
| `timing-and-easing.md` | a curve or duration this page does not name; springs; `linear()`; `@property`; `clip-path`; scroll-linked vs triggered |
| `interaction-recipes.md` | modal, drawer, toast, tabs, accordion, wizard, icon swap, forms |
| `build-gates.md` | the exact gate rule text and what each repair message asks |

---

## 0. Which tier is this build?

**BASELINE** (`web` / `web-blank`, `web-crud-db`, `web-dashboard`) — restraint: entrances,
hover/focus/press feedback and state changes only; no scroll choreography, no 3D, no pinned tracks.
**EXPERIENCE** (`web-experience`, motion level `animated` or `3d`) — the full library: scroll
choreography, one pinned track at most, and — `3d` only — `components/three/*`.

If `components/three/` exists in the workspace you are on the experience tier, otherwise baseline.

---

## 1. Precedence — the brief wins

**The structure is not this skill's to decide.** Which sections a page has, how many and in what
order comes from the build prompt and the user's answers to it; everything here is a **default for
whatever the brief leaves open**. Not negotiable is the craft: the composition contract (§3), the
budgets (§8), the anti-slop checklist (§9), reduced motion, transform-and-opacity-only.

---

## 2. Should this animate at all?

Run this **before** writing a single `initial=` or `transition-`: most bad motion is not badly-tuned
motion, it is motion that should not exist. **The frequency gate** — how often is it triggered?

| Frequency | Treatment |
|---|---|
| Rare — a landing page seen once, an onboarding, a hero | Expressive motion welcome; 300–600ms on a real curve |
| Occasional — opening a dialog, switching a tab | Subtle and fast, 150–250ms |
| Frequent — a dashboard row, a filter chip, a table sort | **No animation.** Instant; a colour change at most |
| Keyboard-initiated — a shortcut, Enter, Tab | **Never animate.** The user asked for speed |

**The purpose test.** Every animation names one of: **hierarchy** (eyebrow → headline → CTA),
**continuity** (a dropdown grows out of its trigger), **feedback** (your input registered).
Decoration is not on the list.

**What must NOT move**

- **Looped attention-seeking motion** — pulsing dots, glowing "live" rings, breathing CTAs,
  `animate-pulse` on a status indicator. (Skeleton loaders excepted.)
- **Navigation and header** — persistent chrome; hover/focus colour only. **Body paragraphs
  mid-page** — reveal the *block*, never the paragraphs one at a time, and never `KineticHeading`
  on body copy. **Forms and inputs** — visible and focusable immediately.
- **Tables, data grids, dashboard rows, chart contents** — no per-row stagger, no counters on live
  values; anything re-rendering on data change must not re-animate.
- **Anything toggled with `hidden` / `display:none`** — tab panels, accordion bodies, modals, mobile
  menus. Such an element never intersects the viewport, so a `whileInView` reveal strands it at
  `opacity: 0` forever; use `animate-in fade-in slide-in-from-bottom-2 duration-200`.
- **Anything clickable within ~100ms of appearing** (sticky CTA bars, cookie bars, toolbars),
  **error, empty and loading states**, anything that delays first paint, and anything below the
  third fold repeating the same trick.

**Baseline restraint.** `web-blank`: ~**one motion moment per viewport of scroll**. `web-crud-db`:
the marketing shell and page headers, plus *feedback* (a toast on save, a 150ms row highlight on a
create). `web-dashboard`: one reveal on the shell / KPI row, `AnimatedCounter` on static figures.

---

## 3. The composition contract — what the build gates enforce

Static gates scan the generated source after the build and append findings to the audit turn as
repair instructions; each costs a repair turn and real money.

**Only these directories may touch a motion/WebGL/media library directly:** `components/motion/`,
`components/three/`, `components/media/`, `lib/motion/`. **Every other file** (`app/**`,
`components/<yours>/`, `lib/<yours>/`) is scanned, and these are findings:

- `no-direct-motion-import` `'motion/react'` · `'motion/react-m'` · `'framer-motion'`;
  `no-direct-gsap-import` `'gsap'` · `'@gsap/react'`; `no-direct-three-import` `'three'` ·
  `'@react-three/fiber' | 'drei' | 'postprocessing'`; `no-webgl-renderer` `new WebGLRenderer(`.
- `no-raf-loop` — `requestAnimationFrame(` anywhere in code.
- `no-raw-canvas` — a lowercase `<canvas` in a file that also shows 3D intent (r3f's `<Canvas>` is
  fine); `no-hand-rolled-frame-scrub` — `<canvas` + `drawImage(` in a scroll-driven file;
  `no-hand-rolled-video-scrub` — a write to `.currentTime` (or `fastSeek`) in a scroll-driven file.

**The offline gate.** The container has **no network egress**: a remote reference does not fail, it
hangs forever — the build stays green and the page renders blank. Findings: `no-remote-asset` (an
http(s) URL on an asset/CDN host) · `no-next-font-google` · `no-environment-preset` (it downloads
an HDRI) · `no-remote-loader` (remote/dynamic/decoder-backed `useGLTF`, plus `useFBX`, `useKTX2`,
`useMatcapTexture`, `useNormalTexture`) · `no-remote-texture` (`useTexture('https://…')`). A
self-contained uncompressed mesh generated for this brief may use a literal `/models/<name>.glb`
or `.gltf` path; other loaders remain forbidden. Local files under `public/` are fine.

---

## 4. Decision tree — pick the CHEAPEST technique that lands the effect

Stop at the first row that does the job; reaching for a late row when row 1 would do is how a page
gets slow and cheap-looking at once.

| # | Technique | Use it for | Cost |
|---|---|---|---|
| 1 | **CSS / Tailwind** — `transition-colors`, `hover:-translate-y-0.5`, `active:scale-[0.98]`, `focus-visible:ring-2`, `animate-in fade-in slide-in-from-bottom-2` | hover, focus, press, accordions, tooltips, dropdowns, badges, tab panels, anything `hidden`-toggled | ~0 |
| 2 | **`<Reveal>` / `<RevealGroup>`** | content entering on scroll: headings, paragraphs, cards, lists, stats, logo walls | ~4.6kb once |
| 3 | **Scroll-linked** — `<ParallaxLayer>`, `<StickyScrollSection>`, `<ScrollProgress>`, `<Marquee>` | depth, a pinned "how it works" story, a reading indicator, a band of running words | small |
| 4 | **Scroll-scrubbed video** — `<ScrollVideoBackground>` (DEFAULT) or `<ScrollVideoSection>` mid-page | footage the reader scrubs; only when the build staged a `/media/<slot>/` sequence | canvas + WebP frames |
| 5 | **Scroll-driven 3D** — `<Scene3DStory scene="…" steps={…} />` | a sequence the reader *drives*: a process, a journey, a product story | three.js, lazy |
| 6 | **3D headline moment** — `<Hero3D>` (behind copy) or `<Product3D>` (object centre stage) | ONE brand moment per site | three.js chunk, lazy |
| 7 | **`useGsapScope()`, inside `components/motion/` only** | horizontal scrub pinning, complex timeline sequencing, SVG path work | GSAP + your cleanup |

Rows 4–6 are experience-tier only, and **row 1 is not a consolation prize**: a hover lift and a
focus ring beat any scroll effect.

**Cost is the tiebreaker, not the goal.** Row 5 outranks rows 2 and 3 in one case: the page has a
genuine sequence to explain *and* the tier is 3d; the cheaper row there is under-building, not
restraint. **The 3D budget is ONE headline moment (`<Hero3D>` OR `<Product3D>`) plus at most one
`<Scene3DStory>`.**

---

## 5. The motion vocabulary — `lib/motion/theme.ts`

Components name a **purpose**, never a number — that is what makes a site feel like one hand made
it. Never hand-write a duration or a cubic-bezier: name a token, or use one of the `--ease-*`
properties already declared in `app/globals.css` (`ease-gentle`). Raw numbers and
curves live in `references/timing-and-easing.md` and nowhere else; `transitions`, `stagger` and
`distance` come from `@/lib/motion`.

| Token | Value | Use for |
|---|---|---|
| `snap` | 120ms · `--ease-snap` | instant feedback — press states, cursor followers, hover ticks |
| `ui` | 240ms · `--ease-ui` | anything the user drives — buttons, tabs, menus, dialogs, filters |
| `gentle` | 500ms · `--ease-gentle` | **the default.** Content reveals, scroll-in, page-in |
| `lively` | spring · stiffness 300 / damping 24 | playful cards, badges, pills. Never on body copy |
| `ambient` | 1.2s · `linear` | background loops only. Linear so a repeat has no seam |

**Choosing:** the *user* caused it → `snap` or `ui`; the *viewport* → `gentle`; *nothing* (it loops)
→ `ambient`. `lively` is a flavour choice; use it sparingly.

| `stagger` | s | Use for | `distance` | px | Use for |
|---|---|---|---|---|---|
| `tight` | 0.05 | dense lists, nav, tags, 6+ cards | `sm` | 8 | inline text, small labels |
| `normal` | 0.08 | **default** — grids, 3–5 cards | `md` | 16 | **default** — cards, paragraphs |
| `loose` | 0.12 | a few large editorial items | `lg` | 24 | section headings |
| | | | `xl` | 40 | full-bleed hero blocks only |

Travel further than 40px reads as cheap, so a numeric `distance` is clamped to 40 for you; smaller
elements move less and faster than larger ones.

---

## 6. Choreography

`<RevealGroup>` applies lead / body / trail automatically — which is why you use it instead of N
identical `<Reveal>`s:

| Role | Travel | Duration | Curve |
|---|---|---|---|
| **lead** — first child | **1.6×** base distance | **1.2×** base duration | `cubic-bezier(0.16, 1, 0.3, 1)` |
| **body** — middle children | 1× | 1× | `cubic-bezier(0.22, 1, 0.36, 1)` |
| **trail** — last of 3+ | **0.55×** | **0.78×** | `cubic-bezier(0.32, 0.94, 0.6, 1)` |

The eye reads that as *emphasis, then support, then settle*; uniform timings read as a machine. It
also compresses the per-item step so the **whole sequence finishes inside ~0.9s** however many
children there are — never fight it with `delay` props.

`pattern`: `cascade` (first→last, default) · `center-out` (middle first — logo walls, symmetric
stat rows) · `edges-in` (both ends closing in — a pair of columns).

**Vary between sections** — change `direction`, `pattern`, `distance`, or drop the reveal on the
quieter ones. By the fourth identical fade-up motion has become noise, and two adjacent sections
must never share the same heading treatment *and* the same reveal props (§8).

---

## 7. Art direction

For interactive 3D, DESIGN.md supplies the authored palette, type and composition; the presets below are optional references only. Keep semantic motion tokens.

**For other motion builds, the decision is not made here.** The named world comes from the **art-direction** skill; that
world names which `lib/motion/presets.ts` preset — `editorial`, `kinetic`, `immersive-dark`,
`product` or `minimal` — you pass in code. Then **derive, don't re-decide**: palette from
`spec.accents`, type from `spec.typeScale`, padding and container from `spec.rhythm` on *every*
section, and the motion budget from `spec.motion`, passed through as
`<RevealGroup transition={spec.motion.defaultTransition} stagger={spec.motion.defaultStagger}>`.
Easing carries the personality: `product` and `editorial` want `ui` / `gentle` and `bounce: 0`;
`kinetic` is the only direction where `lively` is the house default. `pickArtDirection` is deterministic (FNV-1a hash, no `Math.random`) — never replace it with a random pick. There is no scene selector; author CustomScene for 3D.

---

## 8. Cinematic budgets — the measured rules

A further gate scores the page's **craft**, not its correctness. Each number is a measured "clearly
outside the contract" line — missing the ideal is never flagged, blowing through one buys a repair
turn.

| Rule | The line |
|---|---|
| **Copy is captions, not essays** | ≤ **500 words** page-wide (headings, nav, buttons, card titles and mapped-data copy all count), ≤ **250** in any one section |
| **The film is the substrate** | With a `<ScrollVideoBackground>` / `<Scene3DBackdrop>` and 4+ sections: not every section solid (the film must show somewhere), nor every section transparent once the page carries ≥250 words |
| **3D framing follows the brief** | Choose framed or immersive composition deliberately; keep the subject visible and copy readable. No prescribed page layout. |
| **Pin length** | **150–400vh**: below ~100vh it is no scroll track, 100–150vh too short to register, above 400vh nothing changes as you scroll. A **stepped** pin (`<StickyScrollSection>`, `<Scene3DStory>`) is `(steps + 1) × 100vh`, under **700vh** total |
| **Breathing room** | At most **3 consecutive pins** with no scrolling section between |
| **Motion pile-up** | At most **3 DOM motion families per section**: `Reveal`/`RevealGroup` (one family), `KineticHeading`, `Marquee`, `AnimatedCounter`, `ParallaxLayer`, `MagneticButton`, `StickyScrollSection`. A 3D scene or film is the substrate and does **not** count, nor does page chrome (`ScrollProgress`, `SmoothScroll`, `PageTransition`, `CustomCursor`) |
| **Anti-convergence** | Three consecutive sections with the same heading construct *and* the same reveal props is the flag; two is a smell |

**The transparent / solid rhythm.** With `<ScrollVideoBackground>` each section's background is the
whole composition: **transparent** (no `bg-*`) → the film shows through; use `min-h-screen` and a
short caption. **scrim** (`bg-background/70`, `backdrop-blur`, a gradient) → copy legible, film
still reading; the best default for a section with a paragraph. **solid** (`bg-background`,
`bg-card`) → the film is hidden, a reading chapter. All-solid hides the film; all-transparent is
unreadable by the third paragraph.

---

## 9. THE ANTI-SLOP CHECKLIST

Each tell alone is survivable; three and the site reads as machine output. Slop is usually the
**repetition**, so the taste entries carry the count that makes them a defect.

1. **Pulsing / glowing / breathing indicators** — `animate-pulse` on a status dot, an `infinite`
   scale or box-shadow loop. **Flag any** (skeletons excepted).
2. **Uniform fade-in on everything** — same `opacity + translateY`, duration, curve. **Flag at 4+.**
   A 3-card grid arriving on one frame is a page-load flash: `RevealGroup` for siblings.
3. **Stagger spam** — **flag at 2+** staggered lists in one view; search results and settings rows
   never stagger.
4. **Hover-scale on everything** — **flag at 3+** sharing `hover:scale-*`. Prefer
   `hover:-translate-y-1`; reserve scale for one primary CTA; never scale text.
5. **Blur-everywhere entrances** — **flag at 3+.** One hero element or an icon swap only; `filter`
   janks in bulk and delays legibility.
6. **Bouncy springs on utility actions** (dropdown, toggle, menu, modal, settings) — **flag any.**
7. **Motion on static content** — `whileInView` on nav links, body paragraphs, an above-the-fold
   `<h1>`.
8. **Snapping instead of easing** — a default `linear`/`ease` cubic or an instant class swap on an
   entrance. Always a named transition or a `--ease-*` variable; the one legitimate `linear` is a
   continuous loop.
9. **Hover states that do nothing** — every interactive element needs `transition-colors`,
   `hover:-translate-y-0.5`, `active:scale-[0.98]` or a border/bg shift. The one tell where the
   failure is *too little*.
10. **Over-animation** — per page: **one** headline moment, **one** scroll story, **one** marquee,
    **one** kinetic heading, ≤2 magnetic buttons; 0–1 custom cursor per *site*.
11. **Generic "shadcn-sameness"** — neon-on-black glowing cards, `from-purple-600 to-indigo-600`
    gradients, three identical icon-topped cards, the same centred hero with two buttons. Break the
    triptych (2 + 1, or an asymmetric 5/7 split), cap the palette at ~3 hues from the product.
12. **Fake 3D** — gradient blobs, a rotating conic-gradient "card", CSS `translateZ` as depth.
    Experience tier: real WebGL. Baseline tier: commit to flat — type, contrast, overlap, one
    `ParallaxLayer`.
13. **Essays over a film** — a section
    needing 300 words needs a solid background, or to be shorter (§8).
14. **Motion with no meaning** (§2) — cut it.
15. **Importing `motion`, `gsap` or `three` in page/section code** — the likeliest gate finding;
    `framer-motion` is not installed, the package here is `motion`.
16. **`<motion.div>` under `LazyMotion strict`** throws at runtime — inside `components/motion/`
    always `import * as m from 'motion/react-m'`; `useScroll`, `useInView`, `useSpring`,
    `useTransform`, `useMotionValue`, `useMotionValueEvent`, `AnimatePresence`, `Transition` and
    `Variants` still come from `motion/react`.
17. **`layout`, `layoutId` and `drag` silently do nothing** — they need `domMax`; `MotionProvider`
    loads `domAnimation`. Do not switch it (3× the bundle); use a transform.
18. **Forgetting `'use client'`** on a file touching hooks, handlers, `window`, motion, GSAP, Lenis
    or three — **first line**, on the leaf component, not `page.tsx`. The reduced-motion hook path
    also differs: `@/components/motion/usePrefersReducedMotion` (baseline) vs
    `@/components/three/usePrefersReducedMotion` (experience; the motion barrel omits it).
19. **`AnimatePresence` cannot animate App Router route changes** — the old tree unmounts first, so
    exits never run. Use `<PageTransition>` + `<TransitionLink>`; still right for in-page UI.
20. **A `useTransform` input range outside `[0, 1]`** — offsets must stay inside `[0, 1]` and never
    decrease, or `Offsets must be monotonically non-decreasing` throws **during hydration** and
    blanks the page while `tsc` and `npm run build` stay green. Clamp it:
    `references/timing-and-easing.md` §9.
21. **GSAP without cleanup** leaks a ScrollTrigger on every StrictMode double-mount and HMR save —
    always `useGsapScope()`, late handlers through `contextSafe()`. **Double-initialising Lenis**
    (`SmoothScroll` mounts it once) gives two RAF loops fighting over `scrollTop`; never a second
    `new Lenis()` / `<ReactLenis>`, never pumped from a `gsap.ticker`.
22. **Splitting text without accessibility** — a hand-rolled split needs `aria-label` on the root
    and `aria-hidden` on the fragments, never body copy.
23. **Nesting `Reveal` inside `RevealGroup`**, or one `<Reveal>` around a whole page — one per
    *section*. A tag outside `RevealTag` (`as="h2"`, `as="dl"`) is a TS2322 that fails the build.
24. **`overflow-hidden` above a pinned section** — sticky stops working and
    `<StickyScrollSection>`, `<ScrollVideoSection>`, `<Scene3DStory>` just scroll past.
25. **`tw-animate-css` / `@theme` / `@custom-variant`** are Tailwind **v4**; this is **3.4.13** with
    `tailwindcss-animate`, so extend `theme.extend` in `tailwind.config.ts`. **Inventing colours** —
    tokens only (`bg-background text-foreground bg-primary text-primary-foreground bg-muted
    text-muted-foreground bg-card border-border ring-ring`); `bg-primary-500` renders nothing.
26. **Any network request or new dependency** — no `next/font/google`, CDN, remote images, runtime
    `fetch`, `framer-motion`, `react-intersection-observer`, `aos`, `react-use-measure` or
    `usehooks-ts`; keep `opengraph-image.tsx` text ASCII/Latin.
27. **`Math.random()` / `Date.now()` in render** — hydration mismatch. Use `stableHash()` from
    `@/lib/motion`, or read in `useEffect`.

---

## 10. Component catalog — the index

Props, defaults and worked code: `references/component-catalog.md`. All in `components/motion/`
unless the row says otherwise.

| Component | Purpose |
|---|---|
| `MotionProvider` | `LazyMotion(domAnimation, strict)` + `MotionConfig reducedMotion="user"` |
| `SmoothScroll` | the single Lenis instance; renders no wrapper |
| `PageTransition` / `TransitionLink` | View-Transition route cross-fade |
| `ScrollProgress` | fixed reading-progress bar |
| `Reveal` / `RevealGroup` | entrance for one element · choreographs direct children |
| `KineticHeading` | heading split by word / char / line |
| `AnimatedCounter` | a static figure counting up, SSR-correct |
| `Marquee` | a looping band of words, logos or quote cards |
| `MagneticButton` | a `<button>` that leans toward the cursor |
| `ParallaxLayer` | transform-only depth on scroll; self-disables on touch |
| `StickyScrollSection` | a pinned, stepped "how it works" track |
| `CustomCursor` | a cursor follower; `kinetic` / `immersive-dark` only |
| `useGsapScope` | the scoped, auto-reverting GSAP escape hatch |
| `Hero3D` / `Product3D` | the ONE headline 3D moment — `components/three/Hero3DLoader` |
| `Scene3DStory` / `Scene3DBackdrop` | scroll-driven scene · page substrate — `components/three/` |
| `ScrollVideoBackground` / `ScrollVideoSection` | scroll-scrubbed frames — `components/media` |

---

## 11. Composition patterns

Worked examples of the section recipe, hero, scroll-video hero, feature grid, stats band, marquee,
CTA, scroll story and in-page interactive UI: `references/composition-patterns.md` — **a parts bin,
not a page template**.

---

## 12. Reduced motion & performance — non-negotiable

- `MotionConfig reducedMotion="user"` is a safety net, not a substitute: anything hand-written
  checks `usePrefersReducedMotion` and renders the **final visible state**. Fold `reduced` into the
  motion **values**; never collapse the prop shape between renders, or the element strands at
  `opacity: 0` — which a zero-duration transition does not fix.
- The blanket `@media (prefers-reduced-motion: reduce)` guard is **already in `app/globals.css`**;
  do not duplicate it. Kill autoplay, infinite loops and parallax under reduced motion; nothing may
  flash more than 3×/second; large zooms, spins and parallax are vestibular triggers even when
  motion is not reduced. Functional motion needs a non-motion alternative — an instant state change,
  a colour or a label; decorative motion can simply go.
- **Transform + opacity only.** Never animate `width` / `height` / `top` / `left` / `margin` /
  `box-shadow`. To "grow" a card, `scale`; for a shadow change, cross-fade two stacked layers.
  `filter: blur()` is fine on ONE small element, never on many.

`will-change`, `content-visibility`, passive listeners, layout thrash and the
never-`setState`-per-frame rule: `references/component-catalog.md` §11.

---

## Pre-ship motion checklist

- Section list from the BRIEF; every animation passed the gate and named a purpose?
- Gates clean: no library import, `requestAnimationFrame`, 3D-file `<canvas>`, `.currentTime` write,
  remote URL, `next/font/google` or `<Environment preset>` outside the curated directories; no new
  dep, no `Math.random()` in render?
- One art direction everywhere; siblings in a `RevealGroup`, none nested; semantic transitions only;
  exits ~75% shorter and smaller than enters?
- Hover/focus/press feedback on everything, `active:scale-[0.97]` on buttons, zero pulsing loops,
  one signature moment, ≤3 motion families per section?
- Experience tier: within the §8 budgets (words, film visibility, unboxed scenes, pin lengths), a
  3d-tier sequence built as `<Scene3DStory>`, staged footage in `<ScrollVideoBackground>` with no
  existence check?
- Reduced motion renders the final visible state; transform/opacity only; no `overflow-hidden` above
  a pin; `'use client'` exactly where needed; singletons mounted once in `app/layout.tsx` with
  `export { metadata }` and JSON-LD intact?
- `npx tsc --noEmit` clean and `npm run build` green?
