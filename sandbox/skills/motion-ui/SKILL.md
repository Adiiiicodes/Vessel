---
name: motion-ui
description: The motion layer that ships in EVERY web template — should-this-animate-at-all (the frequency gate), the exact durations and easing curves to use for entrances/exits/hovers/modals, the decision tree (CSS → Reveal/RevealGroup → scroll-linked → GSAP), the semantic transition/stagger/distance vocabulary, the five art directions, the restraint rules for ordinary sites, the numeric anti-slop checklist, the full component catalog, recipes for interactive UI (modals, dropdowns, toasts, tabs, accordions, icon swaps), and the mistakes LLMs reliably make with motion/react, GSAP and Lenis.
---

# Motion UI — the motion system every web template ships with

Every base web template (`web-blank`, `web-dashboard`, `web-crud-db`) ships `components/motion/*`
and `lib/motion/*`. This is not an opt-in premium tier: the components are installed, typed,
SSR-safe, reduced-motion-safe and offline-safe in **every** website you generate. Your job is to
**compose** them, not to re-implement them and not to skip them.

**The one rule that matters:** motion must be *choreographed*, not *applied*. A page where every
element fades up 500ms in unison is the single loudest "an AI made this" tell there is. Sequence
it, vary it, and let **most of the page hold still**. A site with four well-placed moments reads
as designed; a site where everything moves reads as a template demo.

> **The best animation is the one that goes unnoticed.** If a user would say "nice animation!",
> it is probably too loud for production. The compliment you are aiming for is "this feels
> really nice" — and the test is: remove the animation, and does something feel *missing*?

Stack (already installed — never `npm install`, never add a dep):
`next 14.2.15` · `react 18.3.1` · `tailwindcss 3.4.13` + `tailwindcss-animate` ·
`motion 12.42.2` · `gsap 3.15.0` + `@gsap/react 2.1.2` · `lenis 1.3.25` ·
`next-view-transitions 0.3.5` · `lucide-react`.

There is **no three.js and no `components/three/`** in these templates. Anything that wants WebGL
is out of scope here — build depth with type, contrast, layering and parallax instead.

Import from the shipped barrels or the exact module — both work:

```ts
import { Reveal, RevealGroup, KineticHeading, AnimatedCounter } from '@/components/motion';
import { transitions, stagger, distance, ART_DIRECTIONS, pickArtDirection } from '@/lib/motion';
```

Deeper material lives beside this file — read it when the task is actually about that thing:

| File | Read it when |
|---|---|
| `references/timing-and-easing.md` | you need a curve or a duration this page does not name; spring tuning; `linear()`; `@property`; scroll-driven CSS |
| `references/interaction-recipes.md` | you are building a modal, drawer, toast, tab bar, accordion, command palette, multi-step form, icon swap, drag-to-dismiss |

---

## 0. Precedence — the brief wins

**The structure is not this skill's to decide.** Which sections a page has, how many, and in what
order comes from the build prompt and from the user's answers to its clarifying questions.
Everything here — the patterns, the section recipes, the step counts — is a **default for
whatever the brief leaves open**, never a required page shape. Where a default and the brief
disagree, **the brief wins**.

What is *not* negotiable is the craft: the budgets (§6), the anti-slop checklist (§7), reduced
motion, transform-and-opacity-only. Those are what keep a free page from becoming a bad one.

---

## 1. Should this animate at all?

Run this gate **before** writing a single `initial=` or `transition-`. Most bad motion is not
badly-tuned motion; it is motion that should not exist.

### The frequency gate

How often does one user trigger this interaction?

| Frequency | Treatment |
|---|---|
| Rare — once a session, onboarding, a landing page a visitor sees once | Expressive motion welcome. 300–600ms, a real curve, a signature moment |
| Occasional — a few times a day (opening a dialog, switching a tab) | Subtle and fast. 150–250ms |
| Frequent — dozens or hundreds of times (a dashboard row, a filter chip, a table sort) | **No animation.** Instant. A colour change at most |
| Keyboard-initiated — anything reached by a shortcut, Enter, or Tab | **Never animate.** The user asked for speed, not a show |

This is why a marketing hero can be cinematic and a dashboard must not be: a visitor sees the
hero once, and an operator sees the dashboard four hundred times.

### The purpose test

Every animation must name one of these three jobs. If you cannot name it, delete it.

1. **Hierarchy** — what arrived first matters most (a hero's eyebrow → headline → CTA).
2. **Continuity** — where this thing came from (a dropdown grows out of its trigger; a modal
   scales up from 0.96 rather than sliding in from an unrelated edge).
3. **Feedback** — your input registered (press-scale, hover lift, focus ring, a toast appearing).

Decoration is not on the list. "It looked a bit empty" is not a purpose.

### Motion that should never exist here

- **Looped attention-seeking motion.** No pulsing dots, glowing "live" rings, breathing CTAs,
  throbbing badges, `animate-pulse` on a status indicator. It ages badly, it hurts users with
  vestibular sensitivity, and it is the single most recognisable AI-slop tell in 2026. A static
  coloured dot says "online" perfectly well. (Skeleton loaders are the one exception —
  `animate-pulse` on a loading placeholder is fine, because it means "not real yet".)
- **Motion on anything the user is reading, typing into, or about to click** (§6).
- **Motion that delays first paint.** A hero that fades in over 800ms before anyone can read it
  is slower than no motion at all.

---

## 2. Decision tree — pick the CHEAPEST technique that lands the effect

Work down this list. Stop at the first row that does the job. Reaching for row 4 when row 1 would
do is how pages get slow and cheap-looking at the same time.

| # | Technique | Use it for | Cost |
|---|---|---|---|
| 1 | **CSS / Tailwind** — `transition-colors`, `hover:-translate-y-0.5`, `active:scale-[0.98]`, `focus-visible:ring-2`, `animate-in fade-in slide-in-from-bottom-2` (tailwindcss-animate) | hover, focus, press, accordions, tooltips, dropdowns, badges, tab panels, anything driven by user input or toggled with `hidden` | ~0 |
| 2 | **`<Reveal>` / `<RevealGroup>`** | content entering on scroll: section headings, intro paragraphs, cards, lists, stats, logo walls | ~4.6kb once |
| 3 | **Scroll-linked** — `<ParallaxLayer>`, `<StickyScrollSection>`, `<ScrollProgress>`, `<Marquee>` | depth on a hero band, a pinned "how it works" story, a reading indicator, a running strip of logos or words | small, per-section |
| 4 | **`useGsapScope()`** | only when 1–3 genuinely cannot express it: real pinning with horizontal scrub, complex timeline sequencing, SVG path work | GSAP + your own cleanup discipline |

Corollaries:

- **Never hand-roll a `<m.div>` with `initial`/`whileInView` when `<Reveal>` does it.** `Reveal`
  already handles reduced motion, viewport config, tall-target thresholds and the
  missing-provider case. Hand-rolled reveals are where "content permanently invisible" bugs come
  from.
- **Never hand-write a duration or a cubic-bezier in a component.** Name a purpose from
  `transitions` (§3.1). Raw numbers belong in one place — CSS custom properties in `globals.css`
  (§3.2) — and nowhere else.
- **Row 1 is not a consolation prize.** A hover lift on a card and a focus ring on an input do
  more for perceived quality than any scroll effect. Do those first, on every interactive
  element, on every page.
- **CSS transitions beat CSS keyframes for anything re-triggerable.** A `@keyframes` animation
  cannot retarget mid-flight: click twice quickly and it jumps. A `transition` between two class
  states blends smoothly. Reserve `@keyframes` for loops and one-shot entrances that nobody can
  interrupt.

---

## 3. Timing & easing — the actual numbers

### 3.1 The semantic vocabulary — `lib/motion/theme.ts`

Components name a **purpose**, never a number. This is what makes an entire site feel like one
hand made it.

```ts
import { transitions, stagger, distance } from '@/lib/motion';
```

| Token | Exact value | Use for |
|---|---|---|
| `snap` | 120ms · `cubic-bezier(0.2, 0, 0, 1)` | instant feedback — press states, cursor followers, hover ticks, an exit that must get out of the way |
| `ui` | 240ms · `cubic-bezier(0.4, 0, 0.2, 1)` | anything the user directly drives — buttons, tabs, menus, accordions, filters, dialogs |
| `gentle` | 500ms · `cubic-bezier(0.22, 1, 0.36, 1)` | **the default.** Content reveals, scroll-in, page-in. Fast out, long settle |
| `lively` | spring · stiffness 300 / damping 24 | playful cards, badges, pills — slight controlled overshoot. Never on body copy |
| `ambient` | 1.2s · `linear` | background loops only. Linear so a repeat has no visible seam |

**Choosing:** if the *user* caused it → `snap` or `ui`. If the *viewport* caused it → `gentle`. If
*nothing* caused it (it just loops) → `ambient`. `lively` is a flavour choice; use it sparingly
and never on anything a user must read immediately.

Why `gentle` is 500ms when UI motion "should be under 300ms": a scroll entrance is
system-initiated and the user is not waiting on it, so it can take its time. A dialog the user
just clicked open is user-initiated and must not — that is `ui` at 240ms.

### 3.2 Raw numbers — for the CSS tier only

Row 1 of the decision tree is plain CSS, and the theme tokens do not reach it. **These variables
are ALREADY declared in `app/globals.css`** — use them, do not redeclare them, and never scatter
raw beziers. Reach for one with a Tailwind arbitrary value:
`className="transition-transform duration-200 ease-[var(--ease-gentle)]"`. The values match the
tokens above, so CSS-tier motion and component-tier motion feel like the same hand:

```css
:root {
  --ease-snap:   cubic-bezier(0.2, 0, 0, 1);      /* = transitions.snap   */
  --ease-ui:     cubic-bezier(0.4, 0, 0.2, 1);    /* = transitions.ui     */
  --ease-gentle: cubic-bezier(0.22, 1, 0.36, 1);  /* = transitions.gentle */
  --ease-lead:   cubic-bezier(0.16, 1, 0.3, 1);   /* expo out — big, slow, deliberate arrivals */
  --ease-trail:  cubic-bezier(0.32, 0.94, 0.6, 1);/* a group's last item — settles quicker */
  --ease-exit:   cubic-bezier(0.4, 0, 1, 1);      /* accelerate away */
  --ease-sheet:  cubic-bezier(0.32, 0.72, 0, 1);  /* iOS sheet/drawer curve */
}
```

Two of these you rarely need to spell out: Tailwind's default `transition` timing function is
already `cubic-bezier(0.4, 0, 0.2, 1)` (= `--ease-ui`) and its `ease-in` is
`cubic-bezier(0.4, 0, 1, 1)` (= `--ease-exit`), so `transition-colors duration-150` and
`ease-in` are correct out of the box. The curves a variable genuinely buys you are the expo-out
arrivals — `--ease-gentle` and `--ease-lead` — which Tailwind has no utility for.

Then the duration table. These are the numbers to type when there is no token (per-component
in/out timings for dialogs, menus, toasts and drawers are in §10):

| What | Duration | Curve |
|---|---|---|
| Press / active feedback | **100ms** | `--ease-snap` |
| Hover / focus colour, border, opacity | **150ms** | `--ease-ui` |
| Hover lift or scale on a card | **200ms** | `--ease-gentle` |
| Any panel opening (menu, popover, dialog) | **200–240ms** | `--ease-ui` |
| The same panel closing | **130–150ms** | `--ease-exit` |
| Accordion / height change | **200–300ms** | `--ease-ui` |
| Scroll-entrance (a `Reveal`) | **500ms** | `--ease-gentle` |
| Hero entrance, once per page | **600–900ms** | `--ease-lead` |
| Route / view transition | **180ms out, 260ms in** | `--ease-exit` / `--ease-gentle` |

**Never use bare `ease`, `ease-in-out` or `linear` for an entrance.** The built-in curves are
weak — they are what "default" looks like, and default is what generated sites look like. The one
legitimate `linear` is a continuous loop (a marquee, a progress bar), where any curve would show a
seam.

### 3.3 Enter vs exit — they are not the same animation

This is the most-missed rule in the whole file, and it costs nothing to get right.

- **Exits run at ~75% of the enter duration.** Enter 240ms → exit 150–180ms.
- **Exits travel less.** If it entered from 16px below, it leaves 6–8px up — not 16px back down.
  The user's attention has already moved to whatever is next; a full-weight exit competes with it.
- **Entrances decelerate, exits accelerate.** `--ease-gentle` / `--ease-ui` in, `--ease-exit` out.

```tsx
// Enter: 240ms, travels 16px.  Exit: 150ms, travels 8px the other way.
initial={{ opacity: 0, y: 16 }}
animate={{ opacity: 1, y: 0 }}
exit={{ opacity: 0, y: -8 }}
```

Exceptions — give the exit full weight when the exit **is** the message: deleting an item,
clearing an error, dismissing something the user deliberately threw away.

### 3.4 Springs

`transitions.lively` (stiffness 300 / damping 24) is the only spring in the vocabulary and it is
deliberately restrained. When you need another one, use the duration-based form — it is far
easier to reason about than raw physics:

```tsx
transition={{ type: 'spring', duration: 0.45, bounce: 0 }}    // production default: smooth, no overshoot
transition={{ type: 'spring', duration: 0.55, bounce: 0.15 }} // a little life — cards, badges, pills
```

**`bounce: 0` is the production default.** Bounce above zero reads as playful; it belongs on a
kids' site, a celebration moment or a deliberately energetic brand, and it is wrong on a
dropdown, a toggle, a modal, a settings panel or anything in a bank/health/enterprise context.

Springs are also the right answer for anything **interruptible** — a value the user can re-target
mid-flight (a cursor follower, a dragged sheet, a hover that fires again before the last one
finished). Springs blend; tweens queue and jump. Test by clicking rapidly.

---

## 4. Choreography — the difference between designed and generated

### The lead / body / trail rule

`<RevealGroup>` does this automatically, and it is exactly why you should use it instead of N
identical `<Reveal>`s. The three roles are not decoration — they are what a human designer does
by hand:

| Role | Travel | Duration | Curve |
|---|---|---|---|
| **lead** — the first child | **1.6×** the base distance | **1.2×** the base duration | `cubic-bezier(0.16, 1, 0.3, 1)` |
| **body** — the middle children | 1× | 1× | `cubic-bezier(0.22, 1, 0.36, 1)` |
| **trail** — the last of 3+ | **0.55×** | **0.78×** | `cubic-bezier(0.32, 0.94, 0.6, 1)` |

The eye reads that as *emphasis, then support, then settle*. Uniform timings read as a machine.

`RevealGroup` also compresses the per-item step so the **whole sequence finishes inside ~0.9s**,
however many children there are — a 20-item list does not take 1.6 seconds to arrive. Never fight
that with hand-written per-item `delay` props.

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

Travel further than 40px reads as cheap. Smaller elements move less and faster; larger elements
move further and slower. That is the whole scaling rule.

Also exported and occasionally useful when you hand-write a one-off:
`revealVariants(direction, dist, transition)`, `staggerContainerVariants(step, delayChildren)`,
`getTransition(name)`, `getStagger(name)`, `REDUCED_MOTION_VARIANTS`, `REDUCED_MOTION_TRANSITION`.

### Vary between sections

Even perfect choreography becomes wallpaper if every section does it identically. Between
sections, change at least one of: `direction`, `pattern`, `distance`, or drop the reveal entirely
on the quieter ones. By the fourth identical fade-up, motion has become noise.

---

## 5. Art direction — pick ONE, derive everything from it

`lib/motion/presets.ts` ships five **coordinated** directions. Each bundles a type scale, a
spacing rhythm, a motion budget and a colour instruction. Picking one and applying it *everywhere*
is the difference between "art-directed" and "a pile of default components".

| Direction | Feel | Type | Rhythm | Motion budget |
|---|---|---|---|---|
| `editorial` | print, literary, unhurried | serif display, narrow measure (`max-w-3xl`) | `py-24 → py-40` | **subtle** · `gentle` · `loose` |
| `kinetic` | brutalist, loud, grid-locked | black uppercase sans, tight leading | `py-16 → py-24`, `max-w-7xl` | **high** · `lively` · `tight` |
| `immersive-dark` | cinematic, nocturnal, premium | large semibold sans, dark canvas | `py-28 → py-44`, `max-w-6xl` | **high** · `gentle` · `normal` |
| `product` | crisp, engineered, trustworthy | clean semibold sans, light base | `py-20 → py-28`, `max-w-6xl` | **medium** · `ui` · `tight` |
| `minimal` | quiet, gallery-like, spare | medium weight, huge whitespace (`max-w-2xl`) | `py-32 → py-40` | **subtle** · `gentle` · `loose` |

### Industry → direction

- finance · fintech · SaaS · dashboard · analytics · devtool · B2B · health · logistics → **product**
- music · art · gaming · agency · studio · film · fashion · crypto · photography → **immersive-dark** or **kinetic**
- blog · news · magazine · law · nonprofit · education · restaurant · winery → **editorial**
- portfolio · personal · docs · handbook → **minimal**

`pickArtDirection` already encodes this mapping — pass the brief as the hint rather than
hard-coding a direction.

**Easing has a personality, and the direction chooses it.** You would not use an elastic overshoot
on a bank; you might on an energetic site for children. `product` and `editorial` want `ui` /
`gentle` and `bounce: 0`. `kinetic` is the only one where `lively` is the house default.

### Applying it

```tsx
import { ART_DIRECTIONS, pickArtDirection } from '@/lib/motion';

const direction = pickArtDirection('acme-coffee', 'specialty coffee roaster'); // deterministic
const spec = ART_DIRECTIONS[direction];

<section className={spec.rhythm.section}>
  <div className={spec.rhythm.container}>
    <h1 className={spec.typeScale.display}>Roasted this morning</h1>
    <p className={spec.typeScale.body}>Single-origin beans, shipped the day they cool.</p>
  </div>
</section>
```

Then **derive, don't re-decide**:

- **Palette** comes from `spec.accents` — e.g. `editorial` = near-monochrome, spend the single
  accent on a rule or a link underline; `kinetic` = whole panels of `bg-primary
  text-primary-foreground` colliding with plain ones; `product` = light neutral base, accent only
  on the primary CTA and active states.
- **Type** comes from `spec.typeScale` — use those class strings verbatim on every page
  (`display` / `h1` / `h2` / `body`).
- **Rhythm** comes from `spec.rhythm` — the same `section` padding and `container` on *every*
  section, so the page has a pulse.
- **Motion intensity** comes from `spec.motion.intensity`:
  - `subtle` → `Reveal`/`RevealGroup` only. No parallax, no marquee, no sticky story. At most one
    `KineticHeading`, on the hero.
  - `medium` → reveals + micro-interactions + **one** of {a parallax hero band, a marquee, a
    kinetic hero heading}. Nothing else moves.
  - `high` → reveals + a kinetic hero heading + **one** parallax section + **one** marquee, and
    optionally **one** `StickyScrollSection` if the page has a genuine sequence to explain. Still
    not everything.
- Pass the tokens through so sections inherit the direction:
  `<RevealGroup transition={spec.motion.defaultTransition} stagger={spec.motion.defaultStagger}>`.

`pickArtDirection` is deterministic (FNV-1a `stableHash`, no `Math.random`), so a rebuild never
re-skins the site and SSR never mismatches. Do not replace it with a random pick, and do not call
it during render with a seed that changes per render.

---

## 6. RESTRAINT — the rule for ordinary sites

This layer ships everywhere now, which makes over-use the likeliest failure. A marketing page
should have roughly **one motion moment per viewport of scroll**, and an app surface (dashboard,
CRUD screen) should have far fewer.

### What deserves motion

| Element | Treatment |
|---|---|
| Hero copy stack (eyebrow → headline → sub → CTA row) | ONE `<RevealGroup>` — lead/body/trail choreography comes free |
| Hero headline, once per site | `<KineticHeading by="word">` (`by="char"` only for ≤5 words) |
| Section heading + its content | `<Reveal>` on the heading, `<RevealGroup>` on the siblings below it |
| Card / feature / pricing / logo grids | one `<RevealGroup>` around the grid, `stagger="tight"` |
| Stats and metrics | `<AnimatedCounter>` inside a `<RevealGroup pattern="center-out">` |
| Primary CTA (hero and closing band) | `<MagneticButton>` — one or two per page, not every button |
| Every interactive element | CSS hover/focus/press (row 1). Non-negotiable, and free |
| Logo strip / brand words | one `<Marquee>`, once |
| Long-form page top | one `<ScrollProgress />` |
| Multi-page site navigation | `<PageTransition>` + `<TransitionLink>` |

### What must NOT move

- **Navigation and header.** Persistent chrome. It is already there when the page loads; a fading
  nav reads as broken. Hover/focus colour changes only.
- **Body paragraphs mid-page.** Reveal the *block*, never the paragraphs one at a time. A reader
  who scrolls at their own pace must never wait for text to arrive. Never `KineticHeading` on body
  copy.
- **Forms and inputs.** Labels, fields, selects, checkboxes, validation messages, submit buttons:
  visible and focusable immediately. No reveal, no stagger, no travel. A field that animates while
  someone is tabbing into it is a bug, not a delight.
- **Tables, data grids, dashboard rows, chart contents.** No per-row stagger, no counters on live
  values. Reveal the card/panel *around* the table once, if at all. Anything that re-renders on
  data change must not re-animate.
- **Anything toggled with `hidden` / `display:none`** — tab panels, accordion bodies, modal
  contents, mobile menus. An element that is `display:none` never intersects the viewport, so a
  `whileInView` reveal can strand it at `opacity: 0` forever. Use `animate-in fade-in
  slide-in-from-bottom-2 duration-200` from tailwindcss-animate instead.
- **Anything the user can click within ~100ms of it appearing** — sticky CTA bars, cookie bars,
  toolbars. Movement under a cursor causes mis-clicks.
- **Error, empty and loading states.** They should be instantly legible, not choreographed.
- **Anything below the third fold that repeats the same trick.** Vary it or drop it.

### Per-template defaults

- **`web-blank` (marketing / brochure sites)** — the full budget above applies. This is where the
  layer earns its keep.
- **`web-crud-db`** — motion on the marketing shell and page headers only. Zero motion on forms,
  lists that mutate, and anything rendered after a server action. The one place to spend motion is
  *feedback*: a toast confirming a save, a 150ms row highlight on a successful create.
- **`web-dashboard`** — entrance reveal on the page shell / KPI row once, `AnimatedCounter` on
  static summary figures only. Charts, tables, filters and live values stay still. Everything here
  is a high-frequency interaction, and the frequency gate (§1) says: instant.

Rule of thumb: if removing an animation loses nothing, it was decoration — delete it.

---

## 7. THE ANTI-SLOP CHECKLIST

These are the tells. Each one alone is survivable; three of them and the site reads as machine
output. What makes a pattern slop is usually not the pattern — it is the **repetition**. Each
entry below carries the count at which it becomes a defect. Audit against this before you claim
done.

1. **Pulsing / glowing / breathing indicators.** `@keyframes pulse`, `animate-pulse` on a status
   dot, an `infinite` scale or box-shadow loop on a badge or CTA.
   → **Flag any instance.** Static treatment instead. (Skeleton loaders excepted.)
2. **Uniform fade-in on everything.** Identical `opacity + translateY`, same duration, same curve.
   → **Flag at 4+ components sharing one enter animation.** Use `<RevealGroup>` (§4) and vary
   `direction` / `pattern` / `distance` between sections.
3. **Stagger spam.** Every list, grid and repeated block gets a staggered entrance.
   → **Flag at 2+ staggered lists in the same view.** One is a moment; two is a habit. Search
   results, settings rows and table rows never stagger.
4. **Hover-scale on everything.** `hover:scale-105` on every card, button and image.
   → **Flag at 3+ components sharing the same hover scale.** Prefer `hover:-translate-y-1` on
   cards and reserve scale for one primary CTA. Never scale text — it resamples and looks blurry.
5. **Blur-everywhere entrances.** `filter: blur(4px)` on every entering element.
   → **Flag at 3+.** A blur-in is a lovely *materialising* effect on ONE hero element or an icon
   swap; on text it delays legibility and on a page it is mush. Also: `filter` is a paint
   property — one element is fine, twenty is jank.
6. **Bouncy springs on utility actions.** `bounce > 0` on a dropdown, toggle, menu, modal or
   settings panel. → **Flag any.** Bounce is for celebration and play, not for productivity UI.
7. **Motion on static content.** `whileInView` on nav links, body paragraphs, `<h1>`s that are
   already above the fold. → Delays reading, buys nothing.
8. **Snapping instead of easing.** A default `linear`/`ease` cubic, or an instant class swap on an
   entrance. → Always a named transition or a `--ease-*` variable.
9. **Hover states that do nothing.** Every interactive element needs a visible response:
   `transition-colors`, `hover:-translate-y-0.5`, `active:scale-[0.98]`, a border/bg shift. A card
   with no hover is a dead card. (This is the one item where the failure is *too little*.)
10. **Everything arrives at once.** A 3-card grid landing on the same frame looks like a page-load
    flash, not choreography. Always `RevealGroup` for siblings.
11. **Ignoring `prefers-reduced-motion`.** Non-negotiable. Every library component handles it;
    anything you hand-write must too, and must render the FINAL VISIBLE state (opacity 1, no
    offset) — never hide content from a reduced-motion user.
12. **Animating layout properties.** `width`, `height`, `top`, `left`, `margin`, `box-shadow` all
    hit layout/paint and jank on the scroll thread. **Transform and opacity only.**
13. **Over-animation.** Parallax on every section, an animated background behind every band, a
    counter on every number, a marquee in three places. Budget: **one** hero moment, **one** scroll
    story, **one** marquee, **one** kinetic heading, per page.
14. **Generic "shadcn-sameness".** Neon-on-black glowing cards, `from-purple-600 to-indigo-600`
    gradients, three identical rounded cards with a thin icon on top, the same centred hero with
    the same two buttons. → Break the triptych (2 + 1, or an asymmetric 5/7 split), cap the palette
    at ~3 hues chosen from the product's meaning, and let the art direction dictate section shapes.
15. **Faux depth.** Floating blurred gradient blobs, a rotating conic-gradient "card", CSS
    `translateZ` pretending to be a 3D scene. These templates have no WebGL — commit to flat and
    let typography, scale contrast, real overlap and one `ParallaxLayer` carry the depth.
16. **Motion with no meaning** (§1's purpose test). Anything that is not hierarchy, continuity or
    feedback is decoration — cut it.

---

## 8. Component catalog

Everything here already has `'use client'` where needed, sane zero-prop defaults, reduced-motion
handling and strict types. Import with the `@/` alias.

### 8.0 Root wiring (`app/layout.tsx`) — do this once

The template's `layout.tsx` is a **Server Component** and stays one. If the providers are not
already there, add them around what exists — and keep the `export { metadata }` line and the
`JSON_LD` script exactly as they are: `robots.ts`, `sitemap.ts` and `opengraph-image.tsx` import
from `./metadata`, so removing an export breaks the build.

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
  It is the reason `<m.*>` is mandatory (§11.2) **and the reason `layout` / `layoutId` / `drag` do
  not work** (§11.6).
- `SmoothScroll` owns the single Lenis instance, renders **no** wrapper element, and disables
  itself entirely under reduced motion. `enabled={false}` opts a build out. It needs a plain
  document scroller — no `h-full overflow-auto` on `html`/`body`, no `scroll-behavior: smooth`.
- `ScrollProgress` and `PageTransition` are optional. Add `ScrollProgress` for long/editorial
  pages; skip it on a one-screen site. Add `PageTransition` when the site has more than one route.
- All four are **singletons** — mount them here, once, never inside a page or a section.
- `CustomCursor` (if used at all) also mounts here, once.

A section still animates if someone forgets `MotionProvider` — every component wraps itself in
`MotionFeatures`, which supplies a bundle when none is above it. Wire the layout anyway; the
fallback exists so the worst case is a slightly bigger tree, never a blank section.

### 8.1 Entrances — the workhorses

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
`amount="some"`, `margin="0px"`, `as="div"`. Leave `amount` alone unless you have a reason —
`"some"` (threshold 0) is what an entrance wants, and a higher threshold is unreachable for a
target taller than ~3.3 viewports, which would strand it invisible.

`pattern` on `RevealGroup`: `cascade` (first→last, default) · `center-out` (middle first, rippling
out) · `edges-in` (both ends closing in). Use `center-out` for logo walls and symmetric stat rows,
`edges-in` for a pair of columns, `cascade` for everything else.

**Layout note:** the item wrappers are the grid/flex children — put the layout classes on the group
and per-cell classes on `itemClassName` (usually `h-full`).
**Never nest `<Reveal>` inside `<RevealGroup>`** — the child animates twice.

`as` / `itemAs` take a `RevealTag`, and that union is the whole list: `div` `section` `article`
`aside` `header` `footer` `main` `nav` `ul` `ol` `li` `p` `span` `figure` `blockquote`. Anything
else (`dl`, `dt`, `dd`, `table`, `h1`…) is a TS2322 that **fails `npm run build`**
(`next.config.mjs` sets `typescript.ignoreBuildErrors: false`). To animate a heading, wrap it:
`<Reveal><h2>…</h2></Reveal>`.

### 8.2 Type & numbers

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
unanimated. **One kinetic heading per page**; if every heading splits, none of them land, and it
is never for body copy.

`AnimatedCounter` — `value`, `duration` (1.2s, `0` snaps), `from`, `decimals` (inferred from
`value`, so `99.9` keeps its `.9`), `separator` (`,`, pass `''` to disable), `prefix`, `suffix`,
`once`. It renders the FINAL number on the server (crawler-correct, hydration-safe), formats
without `toLocaleString`, and already applies `tabular-nums` so digits don't jitter. Never put one
on a live/changing value — only on a static summary figure.

### 8.3 Scroll-driven

```tsx
import { ParallaxLayer, StickyScrollSection, ScrollProgress, Marquee } from '@/components/motion';
import type { ScrollStep } from '@/components/motion';

<section className="relative isolate overflow-hidden py-40">
  <ParallaxLayer speed={0.35} className="absolute inset-0 -z-10 bg-muted" />
  <ParallaxLayer speed={0.1} className="mx-auto max-w-3xl px-6">
    <h1 className="text-6xl font-semibold tracking-tight">Depth, on scroll</h1>
  </ParallaxLayer>
</section>
```

`ParallaxLayer.speed` is a fraction of the layer's own height, clamped to `-1..1` (default `0.2`).
Backgrounds `0.2–0.4`, foreground content `0.05–0.15`, negative to lead the scroll. Above ~0.5 it
detaches from the page and looks broken. Transform only; fully static under reduced motion —
parallax is a vestibular trigger, which is exactly why the component kills it.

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
renders every step stacked in normal flow, nothing pinned. **No ancestor may set `overflow:
hidden` / `overflow: clip`**, or CSS sticky silently stops working. At most one per site — a
second one is scroll-jacking. Keep a pin between **150vh and 400vh per chapter**: shorter and
nothing happens, longer and the page feels frozen.

### 8.4 Interaction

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

### 8.5 Navigation

```tsx
import { TransitionLink } from '@/components/motion';

<nav className="flex gap-6">
  <TransitionLink href="/work" className="text-muted-foreground transition-colors hover:text-foreground">
    Work
  </TransitionLink>
</nav>
```

`TransitionLink` is `next/link`'s API and must live under `<PageTransition>`. Browsers without the
View Transitions API degrade to a normal navigation — no fallback to write. Customise the
cross-fade in `globals.css` with `::view-transition-old(root)` / `::view-transition-new(root)`,
opacity and transform only, and keep the exit shorter than the entrance:

```css
::view-transition-old(root) { animation: 180ms cubic-bezier(0.4, 0, 1, 1) both vt-out; }
::view-transition-new(root) { animation: 260ms cubic-bezier(0, 0, 0.2, 1) both vt-in; }
@keyframes vt-out { to { opacity: 0; transform: translateY(-8px); } }
@keyframes vt-in  { from { opacity: 0; transform: translateY(8px); } }
```

### 8.6 Programmatic scrolling

```tsx
'use client';
import { useLenis } from 'lenis/react';

export function BackToTop() {
  const lenis = useLenis();
  return <button onClick={() => lenis?.scrollTo(0)}>Back to top</button>;
}
```

Never `new Lenis()` and never a second `<ReactLenis>` (§11.9). `lenis?.scrollTo('#pricing')` works
for anchors too.

### 8.7 GSAP escape hatch

```tsx
'use client';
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

`useGsapScope(callback, deps?)` returns `{ scope, contextSafe, context }`. It registers
ScrollTrigger once at module scope, scopes selector strings to `scope`, contains a throwing
callback, and auto-reverts every tween, timeline and trigger on unmount / dep change. Handlers
created **after** the initial run must go through `contextSafe()`. **Never** `import {
ScrollTrigger }` and `gsap.registerPlugin` yourself.

---

## 9. Composition patterns

**A parts bin, not a page template.** These are worked examples of how each pattern is composed
*if* the brief calls for it — not a section list and not an order.

### The universal section recipe

Heading reveals on its own; its siblings cascade after. This is 80% of a good page:

```tsx
<section className={spec.rhythm.section}>
  <div className={spec.rhythm.container}>
    <Reveal><h2 className={spec.typeScale.h2}>Everything in one place</h2></Reveal>
    <RevealGroup className="mt-12 grid gap-6 md:grid-cols-3" itemClassName="h-full" stagger="tight">
      {/* siblings */}
    </RevealGroup>
  </div>
</section>
```

### Hero (the one signature moment)

```tsx
import { RevealGroup, KineticHeading, MagneticButton, ParallaxLayer } from '@/components/motion';
import { Button } from '@/components/ui/button';

<section className="relative isolate flex min-h-[88vh] items-center overflow-hidden">
  <ParallaxLayer speed={0.3} className="absolute inset-0 -z-10 bg-muted" />
  <div className="mx-auto w-full max-w-4xl px-6">
    <RevealGroup className="flex flex-col items-start gap-6" distance="lg">
      <p className="text-sm uppercase tracking-widest text-muted-foreground">Introducing</p>
      <KineticHeading as="h1" by="word" className="text-5xl font-semibold tracking-tight sm:text-7xl">
        A faster way to ship
      </KineticHeading>
      <p className="max-w-prose text-lg text-muted-foreground">
        Design, build and launch in one place.
      </p>
      <div className="flex flex-wrap gap-3">
        <MagneticButton>Start free</MagneticButton>
        <Button variant="outline">Book a demo</Button>
      </div>
    </RevealGroup>
  </div>
</section>
```

Eyebrow leads, CTA row trails — that is the whole choreography, and it comes free. Note the
`KineticHeading` is a *child* of the group, not wrapped in its own `Reveal`.

### Feature grid

```tsx
<RevealGroup className="mt-12 grid gap-6 md:grid-cols-3" itemClassName="h-full" stagger="tight">
  {features.map((f) => (
    <Card key={f.title} className="h-full transition-transform duration-200 hover:-translate-y-1">
      <CardHeader>
        <f.icon className="h-5 w-5 text-primary" />
        <CardTitle>{f.title}</CardTitle>
      </CardHeader>
      <CardContent className="text-muted-foreground">{f.body}</CardContent>
    </Card>
  ))}
</RevealGroup>
```

`hover:-translate-y-1` is CSS — row 1 of the decision tree, not a motion component. Break the
three-identical-cards triptych when you can: `md:grid-cols-3` with one card spanning two columns
reads far less generated.

### Stats band

```tsx
<RevealGroup as="div" itemAs="div" className="grid grid-cols-2 gap-8 md:grid-cols-4" pattern="center-out">
  {stats.map((s) => (
    <div key={s.label}>
      <p className="text-4xl font-semibold tracking-tight">
        <AnimatedCounter value={s.value} prefix={s.prefix} suffix={s.suffix} />
      </p>
      <p className="mt-2 text-sm text-muted-foreground">{s.label}</p>
    </div>
  ))}
</RevealGroup>
```

`center-out` makes a symmetric row feel composed rather than swept. **Not a `<dl>`:** `dl` is not
in `RevealTag`, so `as="dl"` fails the build — and it would be wrong markup anyway, since every
child gets its own wrapper element and the `dt`/`dd` would no longer be direct children.

### Testimonial / logo marquee

One `<Marquee speed={45} pauseOnHover gap="1.5rem">` around a row of `w-[22rem] shrink-0` quote
cards (`figure` + `blockquote` + `figcaption`). For a logo strip:
`speed={45} direction="right" pauseOnHover={false} gap="4rem"` with plain text or `lucide-react`
marks — no remote images, ever. One marquee per page.

### Closing CTA

One `<Reveal as="section" distance="lg">` on the whole band — heading, one line of copy, and a
`<MagneticButton>` — optionally over a
`<ParallaxLayer speed={0.25} className="absolute inset-0 -z-10 bg-primary/5" />`. Do not stagger
the inner copy: it is short, and staggering it just delays the CTA.

### Scroll story (only when there is a real sequence)

```tsx
<StickyScrollSection
  height="400vh"
  steps={[
    { title: 'Capture', description: 'Everything lands in one inbox.' },
    { title: 'Shape', description: 'Turn raw notes into a plan.' },
    { title: 'Ship', description: 'Hand off with one link.', content: <Button>See how</Button> },
  ]}
>
  <div className="aspect-square w-full rounded-xl border border-border bg-card p-8">
    {/* a static visual: a mock UI, a diagram, a big number — built from tokens, no remote assets */}
  </div>
</StickyScrollSection>
```

As many steps as the sequence has (no required count), `height ≈ (steps + 1) × 100vh`, at most one
per site — and none at all when the brief describes no sequence. If the "sequence" is really just
a list of features, use a feature grid instead; a pinned section that explains nothing is
scroll-jacking.

---

## 10. Interactive UI motion — modals, menus, toasts, tabs

Scroll entrances are only half the job. On a dashboard or a CRUD app they are almost the *wrong*
half: what makes those feel built is the motion on things the user opens, closes, switches and
dismisses. **Working code for every pattern below is in `references/interaction-recipes.md`** —
button press, card hover, dropdown, dialog, drawer with pointer-event drag, toast stack,
warm-group tooltip, tabs, accordion, multi-step wizard, icon swap, form feedback, optical
alignment. These are the rules that decide whether the result feels professional.

**Origin awareness.** Motion must originate from its logical source: a menu grows out of its
trigger, not out of the middle of the screen. Below-left → `origin-top-left`; below-right →
`origin-top-right`; above → `origin-bottom`; submenu → `origin-left`. A centred modal has no
trigger geometry, so it just scales up behind a fading backdrop.

**Scale rules.** Never animate from `scale(0)` — it looks like a rendering bug. Start at
`0.95`–`0.96` paired with opacity (`zoom-in-95`, or `{ scale: 0.96, opacity: 0 }`). Press feedback
is `active:scale-[0.97] transition-transform duration-100` and belongs on every button. Never scale
text — it resamples and blurs.

**Toggled panels use classes, not `whileInView`.** Anything mounted/unmounted or `hidden`-toggled —
dialog, popover, tab panel, mobile menu — must animate with tailwindcss-animate, because a
`display:none` element never intersects the viewport and a scroll reveal strands it invisible
forever:

```tsx
{open && <div className="origin-top-left animate-in fade-in zoom-in-95 slide-in-from-top-1 duration-200 ease-out">…</div>}
```

Available: `animate-in` / `animate-out`, `fade-in` / `fade-out`, `zoom-in-95` / `zoom-out-95`,
`slide-in-from-{top,bottom,left,right}-{1..8}`, `duration-*`, `ease-*`, `delay-*`. That covers
nearly every panel without touching motion at all. A real **exit** animation needs `AnimatePresence`
(from `motion/react`) wrapping an `<m.div>` with `initial` / `animate` / `exit` — and the exit must
be subtler than the enter (§3.3). `AnimatePresence` is for in-page UI only; it cannot animate App
Router route changes (§11.5).

### Timing, by component

| Component | In | Out | Notes |
|---|---|---|---|
| Tooltip | 150ms | 100ms | first in a group gets a ~400ms delay; while the group is "warm", later ones open **instantly** (`transition-duration: 0ms` via a `data-instant` attribute) |
| Dropdown / popover / menu | 200ms | 130ms | `origin-*` matching the trigger |
| Dialog / modal | 200–250ms | 150ms | backdrop fades over the same window; focus the panel *after* the enter (~220ms) |
| Drawer / bottom sheet | 400–500ms, `--ease-sheet` | 350ms | swipe-to-dismiss on **velocity** (`> 0.11 px/ms`), never distance; damp past the boundary |
| Toast | 300ms in, 4000ms visible | 200ms | exit sideways; ≤3 visible; pause the timer when the tab is hidden |
| Accordion | 200–300ms | same | see below |
| Tab panel swap | 150ms cross-fade | — | the *indicator* moves with transform; the panel just fades |

### Height, the one layout property you cannot avoid

`grid-template-rows` interpolates, with no measurement and no JS:

```tsx
<div className={cn('grid transition-[grid-template-rows] duration-300 ease-out',
                   open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]')}>
  <div className="overflow-hidden">{children}</div>
</div>
```

The inner `overflow-hidden` wrapper is required. Fallback: `max-height` to a known ceiling. Do
**not** animate `height: auto`, and never call `getBoundingClientRect` inside a transition.

### Sliding tab indicator — without `layoutId`

`layoutId` does **not work here** (§11.6). Drive an absolutely-positioned indicator with
`transform: translateX(calc(index * 100% + index * gap))` and a 200ms transition — faster anyway,
and no measurement is needed when the tabs are equal width. For variable widths, measure the active
button once in a `useLayoutEffect` (and on resize), cache `{ left, width }`, and drive `translateX`
+ `scaleX` from it. Never measure inside the transition.

### Icon and state swaps

A copy→check or play→pause swap that happens instantly gets missed. Cross-fade opacity + scale
(0.8 → 1) at ~120ms inside `<AnimatePresence mode="wait" initial={false}>` — `mode="wait"` matters,
or both icons occupy the box at once and it jitters. This is the ONE place a small `blur(4px)` earns
its keep, because it is a single tiny element. Keep the button's width fixed so the swap does not
reflow its neighbours.

---

## 11. What LLMs get wrong — verify each of these

1. **`import { motion } from 'framer-motion'`.** Wrong package entirely. It is `motion/react`
   here. `framer-motion` is not installed and will not resolve.
2. **`<motion.div>` under `LazyMotion strict`.** `MotionProvider` sets `strict`, so any `motion.*`
   component throws at runtime ("You have rendered a `motion` component within a `LazyMotion`
   component"). **Always** `import * as m from 'motion/react-m'` and use `<m.div>`. Hooks and types
   are unaffected: `useScroll`, `useInView`, `useSpring`, `useTransform`, `useMotionValue`,
   `useMotionValueEvent`, `AnimatePresence`, `Transition`, `Variants` all still come from
   `motion/react`.
3. **Importing the reduced-motion hook from `@/components/three/…`.** That folder does not exist in
   these templates. It is
   `import { usePrefersReducedMotion } from '@/components/motion/usePrefersReducedMotion';` (or from
   the `@/components/motion` barrel). A `components/three` import is an instant build failure —
   grep for it before you finish.
4. **Forgetting `'use client'`.** Any file touching hooks, handlers, `window`, motion, GSAP or
   Lenis is a Client Component and needs the directive as the **very first line**. Pages stay Server
   Components — put the directive on the leaf component, not on `page.tsx`. (The library components
   already have it; a page can render `<Reveal>` from a Server Component.)
5. **Expecting `AnimatePresence` to animate App Router route changes.** It does not — the App Router
   unmounts the old tree before the new one commits, so exit animations never run. Use
   `<PageTransition>` + `<TransitionLink>` (native View Transitions). `AnimatePresence` is still
   correct for *in-page* conditional UI (modals, toasts, tab panels).
6. **`layout`, `layoutId` and `drag` silently do nothing.** `MotionProvider` loads the
   `domAnimation` feature bundle — animations, variants, exit, hover/tap/focus gestures. Layout
   animations (FLIP) and drag live in `domMax`, which is **not** loaded. A `<m.div layoutId="tab">`
   compiles, renders, and simply never animates; a `drag` prop does nothing. Do not switch the
   provider to `domMax` (it triples the bundle and is not the template's contract) — build the
   effect with transforms instead (§10, sliding tab indicator).
7. **A `useTransform` input range outside `[0, 1]`.** `scrollYProgress` is a 0..1 value, and motion
   forwards these breakpoints to the Web Animations API as keyframe **offsets**, which must sit
   inside `[0, 1]` and never decrease. A range like `[-1, -0.5, 1.5, 2]` — a tempting way to say
   "already visible before this section starts" — throws `Failed to execute 'animate' on 'Element':
   Offsets must be monotonically non-decreasing` **during hydration**, which unmounts the whole
   React tree. The page then goes blank in the browser while the server HTML, `tsc` and `npm run
   build` all stay perfectly green, so you will not see it unless you actually load the page.
   Clamp the input and express the intent in the **output**:
   ```tsx
   // WRONG — offsets outside [0,1] throw at mount
   const opacity = useTransform(progress, [-1, -0.5, 1.5, 2], [0, 1, 1, 0]);
   // RIGHT — clamp the input, hold the edges open with the output values
   const opacity = useTransform(progress, [0, 0, 0.9, 1], [1, 1, 1, 0]);
   ```
8. **GSAP without cleanup.** A bare `useEffect(() => { gsap.to(...) })` leaks a ScrollTrigger on
   every StrictMode double-mount (`reactStrictMode: true` here) and every HMR save — pins fire twice
   and scrub values fight. **Always** `useGsapScope()`; wrap late-created handlers in
   `contextSafe()`.
9. **Double-initialising Lenis.** `SmoothScroll` mounts it once in the layout. A second
   `new Lenis()` or a second `<ReactLenis>` anywhere gives you two RAF loops fighting over
   `scrollTop` — stuttering, wrong anchor offsets, broken ScrollTrigger. Do not pump Lenis from a
   `gsap.ticker` either. To scroll programmatically use `useLenis()` (§8.6).
10. **Splitting text without accessibility.** Per-character spans turn a heading into "D-e-s-i-g-n"
    for a screen reader. `KineticHeading` already puts `aria-label` on the root and `aria-hidden` on
    the fragments — if you hand-roll a split, do the same, and never split body copy.
11. **Nesting `Reveal` inside `RevealGroup`,** or wrapping an entire page in one `<Reveal>`. The
    first double-animates; the second delays everything above the fold and defeats the point. One
    `Reveal`/`RevealGroup` per *section*.
12. **Using a tag outside `RevealTag`** (`as="h2"`, `as="dl"`, `as="table"`). TS2322, and the build
    fails. Wrap the element instead of rendering as it.
13. **`tw-animate-css` / `@theme` / `@custom-variant`.** Those are Tailwind **v4**. This is Tailwind
    **3.4.13** with `tailwindcss-animate` — use `animate-in fade-in slide-in-from-bottom-2
    duration-500`, and extend `theme.extend` in `tailwind.config.ts`, not CSS-first config.
14. **Inventing colours.** Use the semantic tokens (`bg-background text-foreground bg-primary
    text-primary-foreground bg-muted text-muted-foreground bg-card border-border ring-ring`). A
    class like `bg-primary-500` does not exist in this config and silently renders nothing.
15. **Any network request.** No `next/font/google`, no CDN, no remote images, no runtime `fetch`.
    The sandbox is sealed — a remote fetch hangs forever with no error. Keep `opengraph-image.tsx`
    text ASCII/Latin for the same reason.
16. **`Math.random()` / `Date.now()` during render.** Server and client disagree → hydration
    mismatch. Use `stableHash()` from `@/lib/motion` for deterministic variety, or move the
    non-deterministic read into `useEffect`.
17. **Adding a dependency.** `motion`, `gsap`, `@gsap/react`, `lenis` and `next-view-transitions`
    are installed; nothing else is coming. No `framer-motion`, no `react-intersection-observer`, no
    `aos`, no `three`, no `react-use-measure`, no `usehooks-ts`. Build it from what is here.

---

## 12. Reduced motion & performance — non-negotiable

**Reduced motion.** `MotionConfig reducedMotion="user"` is a safety net, not a substitute. Anything
you hand-write must check it and render the **final visible state**:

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

Two traps, both of which produce permanently invisible content — the worst failure mode in this
system:

- **Never change the SHAPE of the motion props between renders.** `usePrefersReducedMotion` starts
  `false` (it can only read `matchMedia` after mount), so the first render commits `initial`. Motion
  snapshots that; if the props later collapse to `{}` the element is stranded at `opacity: 0` with
  nothing left to animate it. Keep the same keys and fold `reduced` into the **values** (as above),
  exactly like `Reveal` does.
- **`opacity: 0` with a zero-duration transition is not "reduced motion".** Either `initial={false}`
  or animate to the visible state instantly.

For CSS-tier work, the blanket guard is **already in `globals.css`** — it covers every
hand-written Tailwind transition and `@keyframes` you add, so do not duplicate it:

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

Functional motion (something the user must understand happened) needs a non-motion alternative —
an instant state change, a colour, a label — not just removal. Decorative motion can simply go.
Also kill autoplay, infinite loops and parallax under reduced motion; nothing may flash more than
3×/second; and treat large zooms, spins and parallax as vestibular triggers even when motion is not
reduced.

**Performance rules.**

- **Transform + opacity only.** Never animate `width`/`height`/`top`/`left`/`margin`/`box-shadow`.
  To "grow" a card, `scale`; to fake a shadow change, cross-fade two stacked layers. `filter:
  blur()` is a paint property — fine on ONE small element, never on many.
- **`will-change` discipline.** Only on an element *about* to animate, never on a static list of 50
  — each is a permanent compositor layer. Budget: 0–3 promoted elements free, 4–10 needs a look,
  10+ means the approach is wrong. `translateZ(0)` sprayed everywhere is a memory leak in disguise.
- **`content-visibility: auto`** + `contain-intrinsic-size` on tall offscreen sections.
- **Passive listeners** (`{ passive: true }`) — a non-passive scroll/touch listener blocks the
  compositor. Better: use `useScroll` / `useLenis` and add no listener at all.
- **No layout thrash.** Never read `getBoundingClientRect()` / `offsetHeight` inside a scroll
  callback and then write a style — that is a synchronous reflow every frame. Measure once in an
  effect (or on resize), cache it, mutate refs after that.
- **Never `setState` per frame.** Drive continuous values with `MotionValue`s (`useTransform`,
  `useSpring`) or ref mutation. For drag, write `element.style.transform` directly — a CSS custom
  property recalculates style for every descendant.
- **Budget per page:** ≤2 scroll-linked sections (a `StickyScrollSection` counts as one), ≤1
  marquee, ≤1 kinetic heading, ≤2 magnetic buttons, 0–1 custom cursor per *site*.

---

## Pre-ship motion checklist

- Did the page's section list come from the BRIEF, not from a default formula?
- Did every animation pass the frequency gate and name a purpose (hierarchy / continuity /
  feedback)?
- One art direction, applied to type + rhythm + palette + motion intensity on every section?
- Siblings choreographed with `RevealGroup` (not N identical `Reveal`s), and no `Reveal` nested
  inside a `RevealGroup`?
- Every named transition semantic — no hand-written durations or beziers outside the `--ease-*`
  variables in `globals.css`?
- Exits shorter (~75%) and smaller than their enters?
- Every interactive element has a visible hover/focus/press response, and every button an
  `active:scale-[0.97]`?
- Zero pulsing/glowing/breathing loops anywhere?
- Exactly one signature moment, and **most of the page holds still**?
- Nothing animating that the user reads or types into — nav, body paragraphs, forms, tables, live
  values, `display:none` panels?
- `prefers-reduced-motion` renders the full, visible, final state everywhere (no prop-shape
  collapse, no `opacity: 0` left behind)?
- Transform/opacity only — grep the diff for animated `width`/`height`/`top`/`left`?
- Zero uses of `layout` / `layoutId` / `drag` (they do nothing under `domAnimation`)?
- `import * as m from 'motion/react-m'` everywhere (zero `motion.div`, zero `framer-motion`)?
- Zero imports from `@/components/three` (that folder does not exist here)?
- `MotionProvider`, `SmoothScroll`, and any `PageTransition` / `ScrollProgress` / `CustomCursor`
  mounted exactly once, in `app/layout.tsx`, with `export { metadata }` and the JSON-LD script
  still intact?
- `'use client'` on every file that needs it, and NOT on files that don't?
- No new deps, no fonts, no network, no `Math.random()` in render?
- `npx tsc --noEmit` clean and `npm run build` green?
