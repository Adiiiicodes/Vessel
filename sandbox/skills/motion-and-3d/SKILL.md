---
name: motion-and-3d
description: How to make a web-experience site MOVE like a studio built it — the composition contract the build gates enforce (no direct motion/gsap/three imports, no raw canvas, no rAF, no remote assets), the decision tree (CSS → Reveal → scroll-linked → scroll-scrubbed video → scroll-driven 3D → 3D hero), exact durations and easing curves, the transition/stagger vocabulary, the five art directions, the measured cinematic budgets (copy length, pin height, motion families per section), the numeric anti-slop checklist, the component catalog (incl. ScrollVideoBackground/ScrollVideoSection), and the mistakes LLMs make with motion/react, GSAP and Lenis.
---

# Motion & 3D — the web-experience motion system

Load this when the workspace is the **web-experience** template (`components/motion/*`,
`components/three/*`, `components/media/*`, `lib/motion/*` exist). That template is a **frozen
library**: the components are already built, typed, reduced-motion-safe and offline-safe. Your job
is to **compose** them, not to re-implement them.

**The one rule that matters:** motion must be *choreographed*, not *applied*. A page where every
element fades up 500ms in unison is the single loudest "an AI made this" tell there is. Sequence,
vary, and let most of the page hold still.

> **The best animation is the one that goes unnoticed.** On a cinematic page the *film* and the
> *scene* are what the visitor should remember — not thirty separate fades.

Stack (already installed — never add deps, never `npm install`):
`next 14.2.15` · `react 18.3.1` · `tailwindcss 3.4.13` + `tailwindcss-animate` · `motion 12.42.2` ·
`gsap 3.15.0` + `@gsap/react 2.1.2` · `lenis 1.3.25` · `next-view-transitions 0.3.5` ·
`three 0.170` + `@react-three/fiber 8.18` + `@react-three/drei 9.122` + `@react-three/postprocessing`.

Deeper material:

| File | Read it when |
|---|---|
| `references/build-gates.md` | you want the exact rule list the post-build gates run, and what each repair message asks for |
| `references/timing-and-easing.md` | you need a curve or duration this page does not name; springs; `clip-path`; scroll-linked vs scroll-triggered |

---

## 0. Precedence — the brief wins

**The structure is not this skill's to decide.** Which sections a page has, how many, and in what
order comes from the build prompt and from the user's answers to the clarifying questions in it.
Everything here — the patterns in §11, the step counts, the section rhythms — is a **default for
whatever the brief leaves open**, never a required page shape. Where a default and the brief
disagree, **the brief wins**.

What is *not* negotiable is the craft: the composition contract (§2), the budgets (§8), the
anti-slop checklist (§9), reduced motion, transform-and-opacity-only. Those are what keep a free
page from becoming a bad one.

---

## 1. Should this animate at all?

Run this before writing a single `initial=`. Most bad motion is not badly-tuned motion; it is
motion that should not exist.

**The frequency gate.** How often does one visitor trigger it?

| Frequency | Treatment |
|---|---|
| Rare — a landing page seen once, an onboarding, a hero | Expressive motion welcome. This is what this template is for |
| Occasional — opening a dialog, switching a tab | Subtle and fast, 150–250ms |
| Frequent — a filter, a table sort, anything in an app surface | **No animation.** Instant |
| Keyboard-initiated | **Never animate** |

A web-experience build is almost entirely the first row, which is precisely why the *rest* of the
page must hold still: expressive motion only reads as expressive against stillness.

**The purpose test.** Every animation names one of: **hierarchy** (what arrived first matters most),
**continuity** (where this came from), **feedback** (your input registered). Anything else is
decoration — cut it.

**Never here:** looped attention-seeking motion. No pulsing dots, glowing "live" rings, breathing
CTAs, `animate-pulse` on a badge. It is the most recognisable AI-slop tell there is, and on a
cinematic page it competes with the one thing you want people to look at.

---

## 2. The composition contract — what the build gates enforce

Two static gates run over your generated source after the build, and their findings are appended to
the audit turn as repair instructions. A violation costs a repair turn and real money, so treat
these as hard constraints, not advice.

**Only these four directories may touch a motion/WebGL/media library directly:**
`components/motion/`, `components/three/`, `components/media/`, `lib/motion/`. They are the curated
library — the thing everything else composes. **Every other file** (`app/**`, `components/<yours>/`,
`lib/<yours>/`) is scanned, and the following are findings:

| Rule | What trips it |
|---|---|
| `no-direct-motion-import` | `import … from 'motion/react'`, `'motion/react-m'`, `'framer-motion'` |
| `no-direct-gsap-import` | `import … from 'gsap'`, `'@gsap/react'` |
| `no-direct-three-import` | `import … from 'three'`, `'@react-three/fiber' \| 'drei' \| 'postprocessing'` |
| `no-raf-loop` | `requestAnimationFrame(` anywhere in code |
| `no-raw-canvas` | a lowercase `<canvas` in a file that also shows 3D intent (`<Canvas>` is r3f's and fine) |
| `no-hand-rolled-frame-scrub` | `<canvas` + `drawImage(` in a scroll-driven file |
| `no-hand-rolled-video-scrub` | a write to `.currentTime` (or `fastSeek`) in a scroll-driven file |

A **commented-out** import is still a finding.

### What this means in practice

- **You never write `<m.div>` in a page or a section.** Compose `<Reveal>`, `<RevealGroup>`,
  `<KineticHeading>`, `<ParallaxLayer>`, `<Marquee>`, `<AnimatedCounter>`, `<MagneticButton>`,
  `<StickyScrollSection>`. They already do reduced motion, viewport config, SSR and the
  missing-provider case — which is exactly why the rule exists.
- **In-page interactive UI (modals, menus, tabs, accordions, toasts) is CSS.** `AnimatePresence`
  would need a `motion/react` import, so it is off-limits at page level. Use `tailwindcss-animate`:
  `animate-in fade-in zoom-in-95 slide-in-from-top-1 duration-200 ease-out` for panels,
  `transition-colors` / `active:scale-[0.97]` / `focus-visible:ring-2` for controls, and
  `grid-rows-[0fr] → grid-rows-[1fr]` (with `overflow-hidden` inside) for an accordion. That covers
  essentially everything a cinematic page needs, is `display:none`-safe, and costs nothing.
- **The GSAP escape hatch only exists inside `components/motion/`.** If a build genuinely needs a
  horizontal scrub that `<StickyScrollSection>` cannot express, put the new component *in that
  directory* — it is exempt — and compose it from the page. Do not import `gsap` from `app/`.
- **Never build your own `<Canvas>`.** `<Hero3D>`, `<Product3D>`, `<Scene3DStory>` and
  `<Scene3DBackdrop>` are the only supported entry points; the **react-three-fiber** skill owns all
  the details.
- **Never scrub a `<video>` by hand.** Assigning `.currentTime` from a scroll position seeks a
  compressed stream: it stutters on every keyframe and fights the browser's own scrolling.
  `<ScrollVideoBackground>` / `<ScrollVideoSection>` paint pre-decoded frames on a canvas (§10.7).
- A 2D `<canvas>` for a real chart or sparkline is legitimate — just keep 3D code out of that file.

### The offline gate

The container has **no network egress**. A remote reference does not fail — it hangs forever, so the
build stays green and the page renders blank. Findings:

`no-remote-asset` (any http(s) URL on an asset/CDN host) · `no-next-font-google` ·
`no-environment-preset` (`<Environment preset=…>` downloads an HDRI) · `no-remote-loader`
(`useGLTF`, `useFBX`, `useKTX2`, `useMatcapTexture`, `useNormalTexture`) · `no-remote-texture`
(`useTexture('https://…')`).

Local files under `public/` are fine. Build looks from geometry, materials, gradients and inline
SVG. Full rule text and repair advice: `references/build-gates.md`.

---

## 3. Decision tree — pick the CHEAPEST technique that lands the effect

Work down this list. Stop at the first row that does the job. Reaching for row 5 when row 1 would do
is how pages get slow and cheap-looking at the same time.

| # | Technique | Use it for | Cost |
|---|---|---|---|
| 1 | **CSS / Tailwind** — `transition-colors`, `hover:-translate-y-0.5`, `active:scale-[0.98]`, `animate-in fade-in slide-in-from-bottom-2` (tailwindcss-animate) | hover, focus, press, accordions, tooltips, dropdowns, badges, anything driven by user input | ~0 |
| 2 | **`<Reveal>` / `<RevealGroup>`** | content entering on scroll: headings, paragraphs, cards, lists, stats, logo walls | ~4.6kb once |
| 3 | **Scroll-linked** — `<ParallaxLayer>`, `<StickyScrollSection>`, `<ScrollProgress>`, `<Marquee>` | depth, a pinned "how it works" story, a reading indicator, a running band of words | small, per-section |
| 4 | **Scroll-scrubbed video** — `<ScrollVideoBackground src="/media/…">{page}</ScrollVideoBackground>` (DEFAULT) or `<ScrollVideoSection>` for a mid-page moment | cinematic footage the reader scrubs. The DEFAULT is the full-page background: the whole page scrolls over the film, transparent sections reveal it, solid `bg-background` sections cover it. Only when the build staged a `/media/<slot>/` frame sequence | a 2D canvas + the staged WebP frames. No three.js |
| 5 | **Scroll-driven 3D** — `<Scene3DStory scene="…" steps={…} />` | a sequence the reader *drives*: a process, a journey, a product story. The scene advances as they scroll and reverses when they scroll back | three.js chunk, lazily loaded |
| 6 | **3D headline moment** — `<Hero3D scene="…" />` (ambient, behind copy) or `<Product3D scene="…" />` (the object centre stage) | ONE brand moment per site | three.js chunk, lazily loaded |
| 7 | **`useGsapScope()`, inside `components/motion/` only** | when 2–6 genuinely cannot express it: horizontal scrub pinning, complex timeline sequencing, SVG path work | GSAP + your own cleanup discipline |

**Cost is the tiebreaker, not the goal.** Row 5 outranks rows 2 and 3 in one specific case: **the
page has a genuine sequence to explain and the site's tier is 3d.** A "how it works" with three real
beats deserves a `<Scene3DStory>`, not a text-only `<StickyScrollSection>` and certainly not a stack
of `<Reveal>`s — choosing the cheaper row there is under-building, not restraint. Without a 3d tier,
or without a real sequence, drop straight back to row 3.

**The 3D budget for a whole page is ONE headline moment (`<Hero3D>` OR `<Product3D>`, not both) plus
at most one `<Scene3DStory>`.** Two heroes, or two stories, is a budget failure and a taste failure.

---

## 4. The motion vocabulary — `lib/motion/theme.ts`

Components name a **purpose**, never a number. This is what makes an entire site feel like one hand
made it.

```ts
import { transitions, stagger, distance } from '@/lib/motion/theme';
```

| Token | Exact value | Use for |
|---|---|---|
| `snap` | 120ms · `cubic-bezier(0.2, 0, 0, 1)` | instant feedback — press states, cursor followers, hover ticks |
| `ui` | 240ms · `cubic-bezier(0.4, 0, 0.2, 1)` | anything the user directly drives — buttons, tabs, menus, filters |
| `gentle` | 500ms · `cubic-bezier(0.22, 1, 0.36, 1)` | **the default.** Content reveals, scroll-in, page-in. Fast out, long settle |
| `lively` | spring · stiffness 300 / damping 24 | playful cards, badges, pills — slight controlled overshoot. Never on body copy |
| `ambient` | 1.2s · `linear` | background loops only. Linear so a repeat has no visible seam |

**Choosing:** if the user caused it → `snap` or `ui`. If the viewport caused it → `gentle`. If
nothing caused it (it just loops) → `ambient`. `lively` is a flavour choice; use it sparingly.

> `@/lib/motion` (the barrel) re-exports only `transitions`, `stagger`, `distance`,
> `revealVariants` and `REDUCED_MOTION_VARIANTS` in this template. For `REDUCED_MOTION_TRANSITION`,
> `getTransition`, `getStagger` or `staggerContainerVariants`, import from `@/lib/motion/theme`.

### Stagger + distance

| `stagger` | Seconds | Use for |
|---|---|---|
| `tight` | 0.05 | dense lists, nav items, tags, 6+ cards |
| `normal` | 0.08 | **default** — feature grids, 3–5 cards |
| `loose` | 0.12 | a few large deliberate items (editorial) |

| `distance` | px | Use for |
|---|---|---|
| `sm` | 8 | inline text, small labels |
| `md` | 16 | **default** — cards, paragraphs |
| `lg` | 24 | section headings |
| `xl` | 40 | full-bleed hero blocks only |

Travel further than 40px reads as cheap. Smaller elements move less and faster; larger elements move
further and slower.

---

## 5. Timing & easing — the actual numbers

Components carry the tokens above. The CSS tier (row 1) does not — so these variables are
**already declared in `app/globals.css`**. Use them (`ease-[var(--ease-gentle)]`), do not
redeclare them. The values match the tokens exactly, so both tiers feel like the same hand:

```css
:root {
  --ease-snap:   cubic-bezier(0.2, 0, 0, 1);      /* = transitions.snap   */
  --ease-ui:     cubic-bezier(0.4, 0, 0.2, 1);    /* = transitions.ui     */
  --ease-gentle: cubic-bezier(0.22, 1, 0.36, 1);  /* = transitions.gentle */
  --ease-lead:   cubic-bezier(0.16, 1, 0.3, 1);   /* expo out — big, slow, deliberate arrivals */
  --ease-exit:   cubic-bezier(0.4, 0, 1, 1);      /* accelerate away */
  --ease-sheet:  cubic-bezier(0.32, 0.72, 0, 1);  /* iOS sheet/drawer curve */
}
```

| What | Duration | Curve |
|---|---|---|
| Hover / focus colour, border, opacity | **150ms** | `--ease-ui` |
| Hover lift or scale on a card | **200ms** | `--ease-gentle` |
| Press / active feedback | **100ms** | `--ease-snap` |
| Dropdown / popover / menu in → out | **200ms → 130ms** | `--ease-ui` → `--ease-exit` |
| Dialog / modal in → out | **220ms → 150ms** | `--ease-ui` → `--ease-exit` |
| Drawer / sheet | **400–500ms** | `--ease-sheet` |
| Accordion / height change | **200–300ms** | `--ease-ui` |
| Scroll-entrance (a `Reveal`) | **500ms** | `--ease-gentle` |
| Hero entrance, once per page | **600–900ms** | `--ease-lead` |
| Route / view transition | **180ms out, 260ms in** | `--ease-exit` / `--ease-gentle` |

**Never use bare `ease`, `ease-in-out` or `linear` for an entrance.** The built-in curves are weak —
they are what "default" looks like, and default is what generated sites look like. The one
legitimate `linear` is a continuous loop, where any curve would show a seam.

**Enter and exit are not the same animation:**

- Exits run at **~75%** of the enter duration (240ms in → 150–180ms out).
- Exits **travel less**: entered from 16px below → leaves 6–8px up, not 16px back down.
- Entrances decelerate (`--ease-gentle`), exits accelerate (`--ease-exit`).

Give an exit full weight only when the exit *is* the message — a deletion, a dismissal the user
deliberately performed.

**Springs.** `bounce: 0` is the production default. Bounce above zero reads as playful and belongs
on a deliberately energetic brand — never on a dropdown, a toggle or a modal.

---

## 6. Choreography

### The lead / body / trail rule

`<RevealGroup>` does this automatically, and it is exactly why you use it instead of N identical
`<Reveal>`s:

| Role | Travel | Duration | Curve |
|---|---|---|---|
| **lead** — first child | **1.6×** base distance | **1.2×** base duration | `cubic-bezier(0.16, 1, 0.3, 1)` |
| **body** — middle children | 1× | 1× | `cubic-bezier(0.22, 1, 0.36, 1)` |
| **trail** — last of 3+ | **0.55×** | **0.78×** | `cubic-bezier(0.32, 0.94, 0.6, 1)` |

The eye reads that as *emphasis, then support, then settle*. Uniform timings read as a machine.

`RevealGroup` also compresses the per-item step so the **whole sequence finishes inside ~0.9s**,
however many children there are. Never fight that with hand-written per-item delays.

`pattern`: `cascade` (first→last, default) · `center-out` (middle first, rippling out) · `edges-in`
(both ends closing in). `center-out` for logo walls and symmetric stat rows, `edges-in` for a pair of
columns, `cascade` for everything else.

**Vary between sections.** Even perfect choreography becomes wallpaper if every section does it
identically — change `direction`, `pattern`, `distance`, or drop the reveal on the quieter ones. Two
adjacent sections must never share the same heading treatment *and* the same reveal props (§8).

---

## 7. Art direction — pick ONE, derive everything from it

`lib/motion/presets.ts` ships five **coordinated** directions. Each one bundles a type scale, a
spacing rhythm, a motion budget, a colour instruction and a set of 3D scenes that suit it. Picking
one and applying it *everywhere* is the difference between "art-directed" and "a pile of default
components".

| Direction | Feel | Type | Motion | Scenes |
|---|---|---|---|---|
| `editorial` | print, literary, unhurried | serif display, narrow measure (`max-w-3xl`) | **subtle** · `gentle` · `loose` | FogFloor, AuroraWaves |
| `kinetic` | brutalist, loud, grid-locked | black uppercase sans, tight leading | **high** · `lively` · `tight` | WireframeTerrain, FloatingGrid |
| `immersive-dark` | cinematic, nocturnal, premium | large semibold sans, dark canvas | **high** · `gentle` · `normal` | ParticleGalaxy, ShaderGradient, EnergySphere |
| `product` | crisp, engineered, trustworthy | clean semibold sans, light base | **medium** · `ui` · `tight` | FloatingGrid, RefractionGems, GlassBlob |
| `minimal` | quiet, gallery-like, spare | medium weight, huge whitespace (`max-w-2xl`) | **subtle** · `gentle` · `loose` | ShaderGradient |

### Industry → direction

- finance · fintech · SaaS · dashboard · analytics · devtool · B2B · health · logistics → **product**
- music · art · gaming · agency · studio · film · fashion · crypto · photography → **immersive-dark** or **kinetic**
- blog · news · magazine · law · nonprofit · education · restaurant · winery → **editorial**
- portfolio · personal · docs · handbook → **minimal**

**Easing has a personality, and the direction chooses it.** You would not use an elastic overshoot on
a bank; you might on an energetic site for children. `product` and `editorial` want `ui` / `gentle`
and `bounce: 0`; `kinetic` is the only direction where `lively` is the house default.

### Applying it

```tsx
import { ART_DIRECTIONS, pickArtDirection, pickScene } from '@/lib/motion/presets';

const direction = pickArtDirection('acme-coffee', 'specialty coffee roaster'); // deterministic
const spec = ART_DIRECTIONS[direction];
const scene = pickScene(direction, 'acme-coffee');

<section className={spec.rhythm.section}>
  <div className={spec.rhythm.container}>
    <h1 className={spec.typeScale.display}>Roasted this morning</h1>
    <p className={spec.typeScale.body}>Single-origin beans, shipped the day they cool.</p>
  </div>
</section>
```

Then **derive, don't re-decide**:

- **Palette** comes from `spec.accents` — `editorial` = near-monochrome, spend the single accent on
  a rule or a link underline; `immersive-dark` = near-black surfaces where the 3D scene supplies the
  only saturated light.
- **Type** comes from `spec.typeScale` — use those class strings verbatim on every page.
- **Rhythm** comes from `spec.rhythm` — the same `section` padding and `container` on *every*
  section, so the page has a pulse.
- **Motion intensity** comes from `spec.motion`:
  - `subtle` → `Reveal`/`RevealGroup` only. No parallax, no 3D, or one barely-perceptible scene.
  - `medium` → reveals + one hero 3D + micro-interactions. Nothing else moves.
  - `high` → reveals + hero 3D + up to one parallax section, one marquee and one scroll story. A
    ceiling, not a checklist: spend only what the page's content earns. If the tier is 3d and the
    story is a real sequence, that scroll story should be a `<Scene3DStory>` rather than a
    `<StickyScrollSection>` — same slot, not an extra one.
- Pass the tokens through:
  `<RevealGroup transition={spec.motion.defaultTransition} stagger={spec.motion.defaultStagger}>`.

`pickArtDirection` / `pickScene` are deterministic (FNV-1a hash, no `Math.random`), so a rebuild
never re-skins the site and SSR never mismatches. Do not replace them with random picks.

---

## 8. Cinematic budgets — the measured rules

A third gate scores the page's **craft**, not its correctness: does it read like a film, or like a
SaaS landing page that happens to have a film behind it? Every number below is a measured "clearly
outside the contract" line, not a target — a page that merely misses the ideal is never flagged, but
a page that blows through one of these loses points and buys a repair turn.

| Rule | The line |
|---|---|
| **Copy is captions, not essays** | ≤ **500 words** on the whole page (counting headings, nav, buttons, card titles and any copy in mapped data), and ≤ **250 words** in any single section. Aim well under: ~250 total body words with a full-page film is the target |
| **The film is the substrate** | With a `<ScrollVideoBackground>` / `<Scene3DBackdrop>` and 4+ sections, do not make every section solid — the film must be visible somewhere. And do not make every section transparent once there is real copy to read (≥250 words) — some chapter has to be legible |
| **3D is full-bleed** | `<Hero3D>`, `<Scene3DStory>` and `<Scene3DBackdrop>` must not be wrapped in a `rounded-* border` card. A scene in a bordered box is a screenshot of a scene. (`<Product3D>` is the exception — its frame *is* the design, and it ships its own `rounded-2xl border`) |
| **Pin length** | A pinned track runs **150–400vh**. Below ~100vh it is not a scroll track at all and nobody minds; between 100 and 150vh it is too short to register; above 400vh the visitor scrolls and nothing changes. For a **stepped** pin (`<StickyScrollSection>`, `<Scene3DStory>`) the band is per chapter — size it `(steps + 1) × 100vh` and keep the whole track under **700vh** |
| **Breathing room** | At most **3 consecutive pinned blocks** with no ordinary scrolling section between them |
| **Motion pile-up** | At most **3 distinct DOM motion families per section**. The families: `Reveal`/`RevealGroup` (one family), `KineticHeading`, `Marquee`, `AnimatedCounter`, `ParallaxLayer`, `MagneticButton`, `StickyScrollSection`. A 3D scene or a film does **not** count — it is the substrate, not a competitor |
| **Anti-convergence** | Adjacent sections must not repeat the same treatment. Three consecutive sections with identical heading construct *and* identical reveal props is the flag; two is already a smell |

Page-level chrome (`ScrollProgress`, `SmoothScroll`, `PageTransition`, `CustomCursor`) is rendered
once for the document and never counts toward a section's budget.

### The transparent / solid rhythm

With `<ScrollVideoBackground>`, each section chooses its own background and that choice is the whole
composition:

- **transparent** (no `bg-*`) → the film shows through. Use `min-h-screen` and a short caption.
- **scrim** (`bg-background/70`, `backdrop-blur`, a gradient) → copy stays legible and the film still
  reads. The best default for a section with a paragraph in it.
- **solid** (`bg-background`, `bg-card`) → the film is hidden. This is a reading chapter.

All-solid hides the film completely; all-transparent is unreadable by the third paragraph. Anything
between works — trading off as you go down the page is a good default when the brief does not say.

---

## 9. THE ANTI-SLOP CHECKLIST

These are the tells. Each one alone is survivable; three of them and the site reads as machine
output. What makes a pattern slop is usually the **repetition**, so each entry carries the count at
which it becomes a defect.

1. **Pulsing / glowing / breathing indicators.** `@keyframes pulse`, `animate-pulse` on a status dot,
   an `infinite` scale or box-shadow loop. → **Flag any instance.** (Skeleton loaders excepted.)
2. **Uniform fade-in on everything.** Identical `opacity + translateY`, same duration, same curve.
   → **Flag at 4+** components sharing one enter animation. Use `<RevealGroup>` (§6) and vary
   `direction` / `pattern` / `distance` between sections.
3. **Stagger spam.** → **Flag at 2+** staggered lists in the same view. One is a moment; two is a
   habit.
4. **Hover-scale on everything.** → **Flag at 3+** components sharing `hover:scale-*`. Prefer
   `hover:-translate-y-1` on cards; reserve scale for one primary CTA. Never scale text.
5. **Blur-everywhere entrances.** → **Flag at 3+.** A blur-in materialises ONE hero element
   beautifully; on text it delays legibility, and `filter` is a paint property that janks in bulk.
6. **Bouncy springs on utility actions** (dropdown, toggle, modal, settings). → **Flag any.**
7. **Motion on static content** — `whileInView` on nav links, body paragraphs, an above-the-fold
   `<h1>`. Delays reading, buys nothing.
8. **Snapping instead of easing.** A default `linear`/`ease` cubic or an instant class swap on an
   entrance. → Always a named transition or a `--ease-*` variable.
9. **Hover states that do nothing.** Every interactive element needs a visible response:
   `transition-colors`, `hover:-translate-y-0.5`, `active:scale-[0.98]`, a border/bg shift. A card
   with no hover is a dead card. (The one item where the failure is *too little*.)
10. **Everything arrives at once.** A 3-card grid landing on the same frame looks like a page-load
    flash. Always `RevealGroup` for siblings.
11. **Ignoring `prefers-reduced-motion`.** Non-negotiable. Every library component handles it;
    anything you hand-write must too, and must render the FINAL VISIBLE state.
12. **Animating layout properties.** `width`, `height`, `top`, `left`, `margin`, `box-shadow` hit
    layout/paint and jank on the scroll thread. **Transform and opacity only.**
13. **Over-animation.** Parallax on every section, a counter on every number, a marquee in three
    places. Budget: **one** headline 3D moment, **one** scroll story, **one** marquee, **one**
    kinetic heading, per page.
14. **Generic "shadcn-sameness".** Neon-on-black glowing cards, `from-purple-600 to-indigo-600`
    gradients, three identical rounded cards with a thin icon on top, the same centred hero with the
    same two buttons. → Break the triptych, cap the palette at ~3 hues drawn from the product, and
    let the art direction dictate the section shapes.
15. **Fake 3D.** CSS translate-Z parallax or a rotating gradient card pretending to be depth. Either
    use real WebGL — `<Hero3D>` / `<Product3D>` for the brand moment, `<Scene3DStory>` for a
    sequence — or commit to flat and let the typography carry it. Half-3D reads as amateur.
16. **A boxed scene.** A `<Hero3D>` inside `rounded-xl border` is a screenshot of a scene (§8).
17. **Essays over a film.** If a section needs 300 words, it needs a solid background — or it needs
    to be shorter (§8).
18. **Motion with no meaning** (§1's purpose test). Not hierarchy, continuity or feedback → cut it.

---

## 10. Component catalog

Everything here already has `'use client'` where needed, sane zero-prop defaults, reduced-motion
handling and strict types. Import from the barrel or the exact module — both exist.

### 10.0 Root wiring (`app/layout.tsx`) — do this once

`layout.tsx` already mounts `MotionProvider` + `SmoothScroll` and stays a **Server Component**. Keep
the `export { metadata }` line and the `JSON_LD` script — `robots.ts`, `sitemap.ts` and
`opengraph-image.tsx` import from `./metadata`, so removing an export breaks the build. Add the
optional singletons around what is already there:

```tsx
import './globals.css';
import { metadata, JSON_LD } from './metadata';
import { MotionProvider } from '@/components/motion/MotionProvider';
import { SmoothScroll } from '@/components/motion/SmoothScroll';
import { PageTransition } from '@/components/motion/PageTransition';
import { ScrollProgress } from '@/components/motion/ScrollProgress';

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
`MotionProvider` mounts `LazyMotion(domAnimation, strict)` + `MotionConfig reducedMotion="user"`;
`SmoothScroll` owns the single Lenis instance and renders no wrapper element. All four are
**singletons** — mount them here, once, and never inside a page or a section. `SmoothScroll` needs a
plain document scroller: no `h-full overflow-auto` on `html`/`body`, no `scroll-behavior: smooth`.

### 10.1 Entrances

| Component | Key props | Notes |
|---|---|---|
| `<Reveal>` | `direction` `distance` `transition` `delay` `once` `amount` `margin` `as` `className` | one element |
| `<RevealGroup>` | `stagger` `pattern` `direction` `distance` `transition` `delay` `as` `itemAs` `itemClassName` `className` | choreographs its direct children |

```tsx
import { Reveal, RevealGroup } from '@/components/motion/Reveal';

<Reveal>
  <h2 className="text-3xl font-semibold tracking-tight">Built for speed</h2>
</Reveal>

<Reveal as="section" direction="left" distance="lg" delay={0.1}>
  <p className="text-muted-foreground">Everything you need, nothing you don&apos;t.</p>
</Reveal>
```

Defaults: `direction="up"`, `distance="md"` (16px), `transition="gentle"`, `once={true}`,
`amount="some"`, `margin="0px"`, `as="div"`. Leave `amount` alone — `"some"` is what an entrance
wants, and a higher threshold is unreachable for a target taller than ~3.3 viewports, which would
strand it invisible.

**Layout note:** the item wrappers are the grid/flex children — put the layout on the group,
per-cell classes on `itemClassName` (usually `h-full`). **Never nest `<Reveal>` inside
`<RevealGroup>`** — the child animates twice.

`as` / `itemAs` take a `RevealTag`, and that union is the whole list: `div` `section` `article`
`aside` `header` `footer` `main` `nav` `ul` `ol` `li` `p` `span` `figure` `blockquote`. Anything else
(`dl`, `dt`, `dd`, `table`, `h1`…) is a TS2322 that **fails the build**
(`next.config.mjs` sets `typescript.ignoreBuildErrors: false`). To animate a heading, wrap it.

### 10.2 Type & numbers

```tsx
import { KineticHeading } from '@/components/motion/KineticHeading';
import { AnimatedCounter } from '@/components/motion/AnimatedCounter';

<KineticHeading as="h1" by="char" className="text-6xl font-semibold tracking-tight">
  Design that moves
</KineticHeading>

<KineticHeading by="line" as="h2" className="text-5xl leading-[1.05]">
  {'Build once.\nShip everywhere.'}
</KineticHeading>

<AnimatedCounter value={99.9} suffix="%" />
<AnimatedCounter value={48000} prefix="$" separator="" duration={2} />
```

`KineticHeading` — `as` (`h1`…`h6` `p` `span` `div`, default `h2`), `by` (`word` default · `char` for
≤5-word display lines · `line` for `\n`-split editorial stacks), `transition`, `stagger`, `delay`,
`once`. It puts `aria-label` on the root and `aria-hidden` on every fragment, so screen readers read
the sentence, not the letters. Pass a **plain string**. **One kinetic heading per page**; if every
heading splits, none of them land, and it is never for body copy.

`AnimatedCounter` — `value`, `duration` (1.2s, `0` snaps), `from`, `decimals` (inferred), `separator`
(`,`; pass `''` to disable), `prefix`, `suffix`, `once`. It renders the FINAL number on the server
(crawler-correct, hydration-safe), formats without `toLocaleString`, and applies `tabular-nums`.

### 10.3 Scroll-driven

```tsx
import { ParallaxLayer } from '@/components/motion/ParallaxLayer';
import { StickyScrollSection, type ScrollStep } from '@/components/motion/StickyScrollSection';
import { ScrollProgress } from '@/components/motion/ScrollProgress';
import { Marquee } from '@/components/motion/Marquee';

<ParallaxLayer speed={0.35} className="absolute inset-0 -z-10 bg-muted" />
<ParallaxLayer speed={-0.15}>{/* leads the scroll instead of trailing it */}</ParallaxLayer>
```

`ParallaxLayer.speed` is a fraction of the layer's own height, clamped to `-1..1` (default `0.2`).
Backgrounds `0.2–0.4`, foreground content `0.05–0.15`, negative to lead. Above ~0.5 it detaches from
the page and looks broken. Transform only; fully static under reduced motion — parallax is a
vestibular trigger, which is why the component kills it.

`ScrollProgress` — `height` (2), `color`, `smooth` (true), `className`. Fixed, `aria-hidden`,
renders `null` under reduced motion.

`Marquee` — `speed` (seconds per loop, default `30`; **higher is slower**), `direction`
(`left`|`right`), `pauseOnHover` (true), `gap` (`2rem`). Renders two copies with the second
`aria-hidden`, and collapses to a single wrapped readable row under reduced motion.

`StickyScrollSection` — `steps: ScrollStep[]` (`{ title, description?, content? }`), `height`
(default `300vh`; `(steps + 1) × 100vh`), and `children` as the visual pinned beside the steps.
**No ancestor may set `overflow: hidden` / `overflow: clip`**, or CSS sticky silently stops working.
At most one pinned story per site.

### 10.4 Interaction

```tsx
import { MagneticButton } from '@/components/motion/MagneticButton';
import { CustomCursor } from '@/components/motion/CustomCursor';

<MagneticButton onClick={onStart}>Start a project</MagneticButton>
<MagneticButton type="submit" strength={0.5} className="border border-border bg-transparent">
  Send enquiry
</MagneticButton>

<CustomCursor size={22} color="hsl(var(--primary))" />
{/* opt any element into the hover swell */}
<div data-cursor="interactive">Drag me</div>
```

`MagneticButton` is a real `<button>` (all native props). `strength` (0–1, default `0.3`),
`maxOffset` (px, default `28`). Auto-disabled for reduced motion, coarse pointers and `disabled`.
Use it for the ONE hero CTA and maybe the closing CTA — not every button.

`CustomCursor` suits `kinetic` / `immersive-dark` only — wrong on `product`, `editorial` and
`minimal`, wrong on any site with forms or dense UI, and it renders nothing on touch or under
reduced motion. **When in doubt, don't.**

### 10.5 Navigation

```tsx
import { TransitionLink } from '@/components/motion/PageTransition';

<nav className="flex gap-6">
  <TransitionLink href="/work" className="text-muted-foreground transition-colors hover:text-foreground">
    Work
  </TransitionLink>
</nav>
```

`TransitionLink` must live under `<PageTransition>`. Customise the cross-fade in `globals.css` with
`::view-transition-old(root)` / `::view-transition-new(root)` — opacity and transform only, and keep
the exit shorter than the entrance (180ms out / 260ms in).

### 10.6 3D

Two entry points, and the difference is **whose timeline drives the scene**: a `<Hero3D>` (or
`<Product3D>`) loops on its own; a `<Scene3DStory>` is driven by the scroll and reverses when the
user scrolls back.

```tsx
import { Hero3D } from '@/components/three/Hero3DLoader';

<Hero3D scene="ParticleGalaxy" eager posterVariant="dark" className="h-[85vh]">
  <div className="flex h-full items-center justify-center">
    <h1 className="text-6xl font-semibold text-foreground">Sound, in motion</h1>
  </div>
</Hero3D>
```

```tsx
import { Scene3DStory } from '@/components/three/Scene3DStory';

<Scene3DStory
  scene="WireframeTerrain"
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
runway (~`100vh` per step plus one), so never put a height on its `className`. Give the story a
**different** scene from the hero. Never wrap either in a `rounded-* border` card (§8).

**Both entry points also take `params`** — one small brand object (`primary`, `accent`,
`background`, `density`, `speed`, `variant`) that all 28 scenes understand. Every field is optional,
and omitting `params` leaves the scene wearing the look it was designed with. Give the hero and the
story the SAME params so they read as one art direction:

```tsx
<Hero3D scene="FitnessRig" params={{ primary: '#ff4d00', density: 'dense' }} className="h-[80vh]" />
```

`<Product3D>` (the object centre stage, optionally drag-to-orbit) and `<Scene3DBackdrop>` (a scene as
the page's substrate) are the other two composables. Full rules, all 28 scenes (six subject, twelve
domain, ten abstract), the `params` precedence rule, the props tables and the contract for writing a
scroll-aware scene are all in the **react-three-fiber** skill.

### 10.7 Scroll-scrubbed video (`components/media`)

The Apple product-page move, and the one thing in this template that is neither DOM motion nor WebGL:
footage that advances and rewinds with the scroll wheel. The footage is a folder of pre-rendered
stills under `public/media/<slot>/` — `manifest.json`, `poster.webp` and `frame-0001.webp …` —
painted onto a 2D canvas, because seeking a compressed `<video>` stutters on every keyframe boundary.

**The DEFAULT composition is `<ScrollVideoBackground>` — the film is the page's backdrop.** The whole
page scrolls over it: a fixed full-viewport canvas behind everything, document scroll as the scrub,
and your sections deciding what shows (§8's transparent/scrim/solid rhythm).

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

### 10.8 GSAP escape hatch — inside `components/motion/` only

`import gsap from 'gsap'` in `app/` or in your own component folder is a `no-direct-gsap-import`
finding (§2). If a build genuinely needs GSAP, the new file goes in `components/motion/`, which the
gate exempts, and the page composes it.

```tsx
'use client';
// components/motion/HorizontalRail.tsx  ← the directory is what makes this legal
import gsap from 'gsap';
import { useGsapScope } from '@/components/motion/useGsapScope';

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

`useGsapScope` registers ScrollTrigger once at module scope, scopes selector strings to `scope`, and
auto-reverts every tween, timeline and trigger on unmount / dep change. Handlers created **after**
the initial run must go through `contextSafe()`. Never `gsap.registerPlugin` yourself.

---

## 11. Composition patterns

**A parts bin, not a page template.** Worked examples of how each pattern is composed *if* the brief
calls for it — not a section list and not an order. Build the sections the user asked for; come here
for how to build each one well.

### Hero (the one signature moment)

```tsx
import { Hero3D } from '@/components/three/Hero3DLoader';
import { RevealGroup } from '@/components/motion/Reveal';
import { MagneticButton } from '@/components/motion/MagneticButton';
import { Button } from '@/components/ui/button';

<Hero3D scene="GlassBlob" eager className="h-[88vh]">
  <div className="mx-auto flex h-full max-w-4xl items-center px-6">
    <RevealGroup className="flex flex-col items-start gap-6" distance="lg">
      <p className="text-sm uppercase tracking-widest text-muted-foreground">Introducing</p>
      <h1 className="text-5xl font-semibold tracking-tight sm:text-7xl">A faster way to ship</h1>
      <p className="max-w-prose text-lg text-muted-foreground">Design, build and launch in one place.</p>
      <div className="flex gap-3">
        <MagneticButton>Start free</MagneticButton>
        <Button variant="outline">Book a demo</Button>
      </div>
    </RevealGroup>
  </div>
</Hero3D>
```

Eyebrow leads, CTA row trails — that is the whole choreography, and it comes free. Full-bleed, no
card frame.

### Scroll-video hero (when the build staged a `/media/<slot>/`)

Same slot as the 3D hero, not an addition to it: if footage was prepared for this build, that is the
signature moment and the 3D scene belongs to a later section, or nowhere.

```tsx
import { ScrollVideoSection } from '@/components/media';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

<ScrollVideoSection
  src="/media/hero"
  eager
  eyebrow="Introducing"
  heading="Machined from a single billet"
  ariaLabel="A five-axis mill cutting an aluminium case"
>
  <p className="text-lg text-muted-foreground">Nine hours on the mill, then hand-finished.</p>
  <a href="#pricing" className={cn(buttonVariants({ size: 'lg' }), 'mt-6')}>See the range</a>
</ScrollVideoSection>
```

`eager` because it is above the fold. The copy is a plain child — no `<Reveal>` needed, the overlay
is already part of the composition — and no ancestor may have `overflow-hidden`.

### Feature grid

```tsx
<section className="py-24">
  <div className="mx-auto max-w-6xl px-6">
    <Reveal><h2 className="text-3xl font-semibold tracking-tight">Everything in one place</h2></Reveal>
    <RevealGroup className="mt-12 grid gap-6 md:grid-cols-3" itemClassName="h-full" stagger="tight">
      {features.map((f) => (
        <Card key={f.title} className="h-full transition-transform duration-200 hover:-translate-y-1">
          <CardHeader><f.icon className="h-5 w-5 text-primary" /><CardTitle>{f.title}</CardTitle></CardHeader>
          <CardContent className="text-muted-foreground">{f.body}</CardContent>
        </Card>
      ))}
    </RevealGroup>
  </div>
</section>
```

Heading reveals on its own, cards cascade after. `hover:-translate-y-1` is CSS — row 1 of the
decision tree, not a motion component. Break the three-identical-cards triptych when you can.

### Stats band

```tsx
<RevealGroup as="div" itemAs="div" className="grid grid-cols-2 gap-8 md:grid-cols-4" pattern="center-out">
  {stats.map((s) => (
    <div key={s.label}>
      <p className="text-4xl font-semibold tabular-nums">
        <AnimatedCounter value={s.value} prefix={s.prefix} suffix={s.suffix} />
      </p>
      <p className="mt-2 text-sm text-muted-foreground">{s.label}</p>
    </div>
  ))}
</RevealGroup>
```

`center-out` makes a symmetric row feel composed rather than swept.

**Not a `<dl>`:** `dl` is not in `RevealTag`, so `as="dl"` is a TS2322 that fails `npm run build`. It
would be wrong markup anyway — `RevealGroup` wraps every child in its own item element, so the
`dt`/`dd` would no longer be direct children of the `dl`. Use `div` + `p`.

### Testimonial marquee

One `<Marquee speed={45} pauseOnHover gap="1.5rem">` around a row of `w-[22rem] shrink-0` quote
cards (`figure` + `blockquote` + `figcaption`). Keep `pauseOnHover` on for anything readable; turn
it off only for a decorative logo strip. `speed` is seconds per loop — higher is slower. One
marquee per page.

### CTA

One `<Reveal as="section" distance="lg">` on the whole band — heading, one line of copy, and a
`<MagneticButton>`. If the hero has not already spent the 3D budget you may put a
`<Hero3D scene="ShaderGradient" className="absolute inset-0 -z-10 h-full" />` behind it; if it has,
use `<Poster variant="dark" />` instead. Do not stagger the inner copy — it is short, and
staggering it just delays the CTA.

### Scroll story

**If the tier is 3d and the steps are a real sequence, this is a `<Scene3DStory>` instead** — same
pinned two-column shape, but the canvas is scrubbed by the scroll rather than a static placeholder
(§10.6, and the **react-three-fiber** skill for everything else). The DOM version below is the right
call when there is no 3D tier, when the motion budget is `subtle`, or when each step needs its own
bespoke `content`.

```tsx
<StickyScrollSection
  height="400vh"
  steps={[
    { title: 'Capture', description: 'Everything lands in one inbox.' },
    { title: 'Shape', description: 'Turn raw notes into a plan.' },
    { title: 'Ship', description: 'Hand off with one link.', content: <Button>See how</Button> },
  ]}
>
  <div className="aspect-square w-full rounded-xl border border-border bg-card" />
</StickyScrollSection>
```

`height` sets the scroll runway: roughly `100vh` per step plus one, and under 700vh in total (§8).
Give it **as many steps as the sequence actually has** — two, three, five, whatever the brief
describes; there is no required step count, and if the brief describes no sequence there is no story
section either. **At most one per site** — a second is scroll-jacking, and that ceiling includes a
`<Scene3DStory>`.

### In-page interactive UI (CSS only, no motion import)

```tsx
{/* dropdown — grows out of its trigger */}
{open && (
  <div className="absolute left-0 top-full z-50 mt-2 w-56 origin-top-left rounded-lg border border-border
                  bg-popover p-1 shadow-md animate-in fade-in zoom-in-95 slide-in-from-top-1
                  duration-200 ease-out">
    …
  </div>
)}

{/* accordion — grid-rows interpolates, no measurement, no layout animation */}
<div className={cn('grid transition-[grid-template-rows] duration-300 ease-out',
                   open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]')}>
  <div className="overflow-hidden">{answer}</div>
</div>
```

Scale from `0.95`, never from `0`. Match `origin-*` to where the panel hangs (`origin-top-left`
below-left, `origin-bottom` above). Never `whileInView` on anything `display:none` — it never
intersects the viewport and stays invisible forever.

---

## 12. What LLMs get wrong — verify each of these

1. **Importing `motion`, `gsap` or `three` in page/section code.** The single most likely gate
   finding (§2). Compose the curated components instead. `framer-motion` is not installed at all —
   the package here is `motion`.
2. **`<motion.div>` under `LazyMotion strict`.** Inside `components/motion/` (the only place you may
   import motion at all), `MotionProvider`'s `strict` means any `motion.*` component throws at
   runtime. **Always** `import * as m from 'motion/react-m'` and use `<m.div>`. Hooks and types are
   unaffected: `useScroll`, `useInView`, `useSpring`, `useTransform`, `useMotionValue`, `Transition`,
   `Variants` all still come from `motion/react`.
3. **`layout`, `layoutId` and `drag` silently do nothing.** `MotionProvider` loads the `domAnimation`
   feature bundle — animations, variants, exit, hover/tap/focus gestures. Layout animations (FLIP)
   and drag live in `domMax`, which is not loaded. A `layoutId` tab indicator compiles, renders and
   never animates. Use a transform-driven indicator instead.
4. **Forgetting `'use client'`.** Any file touching hooks, handlers, `window`, motion, GSAP, Lenis or
   three is a Client Component and needs the directive as the **very first line**. Pages stay Server
   Components — put the directive on the leaf component, not on `page.tsx`.
5. **The reduced-motion hook path.** In THIS template it is
   `@/components/three/usePrefersReducedMotion` — **not** `@/components/motion/…` and not the
   `@/components/motion` barrel, which does not re-export it. (The base web templates are the other
   way round; do not copy an import across.)
6. **Expecting `AnimatePresence` to animate App Router route changes.** It does not — the App Router
   unmounts the old tree before the new one commits, so exit animations never run. Use
   `<PageTransition>` + `<TransitionLink>` (native View Transitions).
7. **A `useTransform` input range outside `[0, 1]`.** `scrollYProgress` is a 0..1 value, and motion
   forwards these breakpoints to the Web Animations API as keyframe **offsets**, which must sit
   inside `[0, 1]` and never decrease. A range like `[-1, -0.5, 1.5, 2]` — a tempting way to say
   "already visible before this section starts" — throws `Offsets must be monotonically
   non-decreasing` **during hydration**, which unmounts the whole React tree. The page goes blank in
   the browser while the server HTML, `tsc` and `npm run build` all stay green, so you will not see
   it unless you load the page. Clamp the input and express the intent in the **output**:
   ```tsx
   // WRONG — offsets outside [0,1] throw at mount
   const opacity = useTransform(progress, [-1, -0.5, 1.5, 2], [0, 1, 1, 0]);
   // RIGHT — clamp the input, hold the edges open with the output values
   const opacity = useTransform(progress, [0, 0, 0.9, 1], [1, 1, 1, 0]);
   ```
8. **GSAP without cleanup.** A bare `useEffect(() => { gsap.to(...) })` leaks a ScrollTrigger on
   every StrictMode double-mount and every HMR save — pins fire twice and scrub values fight.
   **Always** `useGsapScope()`; wrap late-created handlers in `contextSafe()`.
9. **Double-initialising Lenis.** `SmoothScroll` mounts it once in the layout. A second `new Lenis()`
   or a second `<ReactLenis>` anywhere gives you two RAF loops fighting over `scrollTop` —
   stuttering, wrong anchor offsets, broken ScrollTrigger. To scroll programmatically use
   `const lenis = useLenis(); lenis?.scrollTo(0)` (`lenis/react`).
10. **Splitting text without accessibility.** Per-character spans turn a heading into "D-e-s-i-g-n"
    for a screen reader. `KineticHeading` already puts `aria-label` on the root and `aria-hidden` on
    the fragments — if you hand-roll a split, do the same, and never split body copy.
11. **`overflow-hidden` on an ancestor of a pinned section.** CSS sticky silently stops working —
    `<StickyScrollSection>`, `<ScrollVideoSection>` and `<Scene3DStory>` all just scroll past.
12. **`tw-animate-css` / `@theme` / `@custom-variant`.** Those are Tailwind **v4**. This is Tailwind
    **3.4.13** with `tailwindcss-animate` — use `animate-in fade-in slide-in-from-bottom-2
    duration-500`, and extend `theme.extend` in `tailwind.config.ts`, not CSS-first config.
13. **Inventing colours.** Use the semantic tokens (`bg-background text-foreground bg-primary
    text-primary-foreground bg-muted text-muted-foreground bg-card border-border`). A class like
    `bg-primary-500` does not exist in this config and silently renders nothing.
14. **Any network request.** No `next/font/google`, no CDN, no remote images, no `fetch` at runtime.
    The sandbox is sealed — a remote fetch hangs forever with no error.
15. **`Math.random()` / `Date.now()` during render.** Server and client disagree → hydration
    mismatch. Use `stableHash()` from `@/lib/motion/presets` for deterministic variety, or move the
    non-deterministic read into `useEffect`.
16. **Adding a dependency.** Everything listed at the top is installed; nothing else is coming. No
    `framer-motion`, no `react-intersection-observer`, no `aos`, no `react-use-measure`.

---

## 13. Reduced motion & performance — non-negotiable

**Reduced motion.** `MotionConfig reducedMotion="user"` is a safety net, not a substitute. Anything
you hand-write inside `components/motion/` must check it and render the **final visible state**:

```tsx
'use client';
import { usePrefersReducedMotion } from '@/components/three/usePrefersReducedMotion';
import { REDUCED_MOTION_TRANSITION, transitions } from '@/lib/motion/theme';
import * as m from 'motion/react-m';

export function Badge() {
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

Two traps, both of which leave content permanently invisible — the worst failure mode in this system:

- **Never change the SHAPE of the motion props between renders.** `usePrefersReducedMotion` starts
  `false` (it can only read `matchMedia` after mount), so the first render commits `initial`. Motion
  snapshots that; if the props later collapse to `{}` the element is stranded at `opacity: 0` with
  nothing left to animate it. Fold `reduced` into the **values**, as above.
- **`opacity: 0` with a zero-duration transition is not "reduced motion".** Either `initial={false}`
  or animate to the visible state instantly.

For the CSS tier, the blanket guard is **already in `globals.css`** — it covers every hand-written
Tailwind transition and `@keyframes` you add, so do not duplicate it:

```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
```

Also kill autoplay, infinite loops and parallax under reduced motion; nothing may flash more than
3×/second; and treat large zooms, spins and parallax as vestibular triggers even when motion is not
reduced. Functional motion (something the user must understand happened) needs a non-motion
alternative, not just removal; decorative motion can simply go.

**Performance rules.**

- **Transform + opacity only.** Never animate `width`/`height`/`top`/`left`/`margin`/`box-shadow`.
  To "grow" a card, `scale`; to fake a shadow change, cross-fade two stacked layers. `filter:
  blur()` is a paint property — fine on ONE small element, never on many.
- **`will-change` discipline.** Only on an element *about* to animate, never on a static list of 50
  — each is a permanent compositor layer. Budget: 0–3 promoted elements free, 4–10 needs a look,
  10+ means the approach is wrong. `translateZ(0)` sprayed everywhere is a memory leak in disguise.
- **`content-visibility: auto`** + `contain-intrinsic-size` on tall offscreen sections (the `Hero3D`
  wrapper already does this).
- **Passive listeners** (`{ passive: true }`) — a non-passive scroll/touch listener blocks the
  compositor. Better: use the components and add no listener at all.
- **No layout thrash.** Never read `getBoundingClientRect()`/`offsetHeight` inside a scroll or
  `useFrame` callback and then write a style — that is a synchronous reflow every frame. Measure
  once in an effect (or on resize), cache it, mutate refs after that.
- **Never `setState` per frame.** Drive continuous values with `MotionValue`s or ref mutation; a
  `setState` in a scroll handler re-renders the subtree 60×/s.
- **Budget:** one headline 3D moment (`Hero3D` OR `Product3D`) + at most one `<Scene3DStory>`, ≤2
  scroll-linked sections (the story is one of them), ≤1 marquee, ≤1 kinetic heading per page, ≤3
  motion families per section.

---

## Pre-ship motion checklist

- Does the page's section list come from the BRIEF (and the user's answers), rather than from a
  default formula — nothing invented that nobody asked for, nothing dropped that they did?
- Zero imports of `motion/react`, `motion/react-m`, `framer-motion`, `gsap`, `@gsap/react`, `three`
  or `@react-three/*` outside `components/{motion,three,media}/` and `lib/motion/`? Zero
  `requestAnimationFrame`, zero lowercase `<canvas>` in a 3D file, zero `.currentTime` writes?
- Zero remote URLs, zero `next/font/google`, zero `<Environment preset>`, zero `useGLTF`/`useTexture`
  on a URL?
- One art direction, applied to type + rhythm + palette + motion intensity on every section?
- Siblings choreographed with `RevealGroup` (not N identical `Reveal`s), and no `Reveal` nested
  inside a `RevealGroup`?
- Every named transition semantic — no hand-written durations or beziers outside the `--ease-*`
  variables in `globals.css`? Exits shorter (~75%) and smaller than their enters?
- Every interactive element has a visible hover/focus/press response, and no pulsing/glowing loops
  anywhere?
- Exactly one headline moment; most of the page holds still; ≤3 motion families in any section?
- Copy under ~500 words page-wide and ~250 per section, with the film visible somewhere and at least
  one legible reading surface?
- No 3D scene inside a `rounded-* border` card; every pinned track 150–400vh per chapter and under
  700vh total; no more than 3 consecutive pins?
- If the page explains a sequence and the tier is 3d, is it a `<Scene3DStory>` rather than a
  text-only `<StickyScrollSection>` — and does scrolling it visibly drive the scene both ways?
- If footage was staged, is the page wrapped in `<ScrollVideoBackground src="/media/…">` (or a
  deliberate `<ScrollVideoSection>` chapter — never both on one `src`) with **no** existence check
  around it?
- Is the 3D scene wearing the brand via `params`, with the hero and the story sharing one set?
- `prefers-reduced-motion` renders the full, visible, final state everywhere?
- Transform/opacity only — grep the diff for animated `width`/`height`/`top`/`left`?
- No `overflow-hidden` above any pinned section?
- `MotionProvider`, `SmoothScroll`, `PageTransition`, `ScrollProgress` mounted exactly once, and
  `'use client'` on every file that needs it (and not on files that do not)?
- No new deps, no fonts, no network, no `Math.random()` in render?
- `npx tsc --noEmit` clean and `npm run build` green?
