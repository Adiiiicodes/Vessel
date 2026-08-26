# Timing & easing — the deep reference

Load this when SKILL.md's tables do not cover the case: an unusual curve, a pure-CSS bounce,
animating a CSS variable, a `clip-path` reveal, or the difference between scroll-triggered and
scroll-linked motion.

> **Scope reminder.** In app code you compose the curated components and write plain CSS. Anything
> in this file that imports `motion/react` is only legal **inside** `components/motion/` — see
> SKILL.md §2. Every CSS technique here is legal everywhere.

---

## 1. Why easing matters more than duration

Easing is the single largest quality lever in motion. A mediocre animation on a good curve reads as
polished; a well-timed animation on `ease-in-out` reads as a default. The browser's built-in curves
(`ease`, `ease-in`, `ease-out`, `ease-in-out`) are deliberately weak so they never look wrong — and
"never looks wrong" is exactly what "never looks designed" means.

### What a cubic-bezier means

`cubic-bezier(x1, y1, x2, y2)` — two control points on a curve from (0,0) to (1,1).

- `(x1, y1)` shapes the **start**; `(x2, y2)` shapes the **end**.
- Low `x1` with high `y1` (e.g. `0.16, 1`) = "leap forward, then coast" — expo-out, the classic
  *arrival* curve.
- High `x2` with low `y2` = "creep, then rush off" — ease-in, the classic *departure* curve.
- Any `y` outside 0–1 **overshoots**: `cubic-bezier(0.34, 1.56, 0.64, 1)` is a small bounce.
  Overshoot is a personality choice, not a default.

### The curve set

**Already declared in `app/globals.css`** — use them, do not redeclare them. These values match
`lib/motion/theme.ts` and `components/motion/Reveal.tsx` exactly, so CSS-tier motion and
component-tier motion agree. (`--ease-back` is the one below that the template does NOT ship: add
it yourself only if the brand genuinely wants overshoot.)

```css
:root {
  --ease-snap:   cubic-bezier(0.2, 0, 0, 1);       /* 120ms feedback — transitions.snap   */
  --ease-ui:     cubic-bezier(0.4, 0, 0.2, 1);     /* 240ms UI       — transitions.ui     */
  --ease-gentle: cubic-bezier(0.22, 1, 0.36, 1);   /* 500ms reveal   — transitions.gentle */
  --ease-lead:   cubic-bezier(0.16, 1, 0.3, 1);    /* expo out — the biggest arrivals     */
  --ease-trail:  cubic-bezier(0.32, 0.94, 0.6, 1); /* the last item in a group            */
  --ease-exit:   cubic-bezier(0.4, 0, 1, 1);       /* accelerate away                     */
  --ease-sheet:  cubic-bezier(0.32, 0.72, 0, 1);   /* iOS drawer/sheet                    */
  --ease-back:   cubic-bezier(0.34, 1.56, 0.64, 1);/* deliberate overshoot — playful only */
}
```

| Job | Curve |
|---|---|
| Arriving (enter, reveal, open) | `--ease-gentle`; `--ease-lead` for the one big one |
| Leaving (exit, close, dismiss) | `--ease-exit` |
| Moving while it stays visible | `--ease-ui` |
| Direct feedback (press, toggle) | `--ease-snap` |
| Continuous loop (marquee, progress, ambient) | `linear` — any curve shows a seam at the loop point |
| Sheet or drawer | `--ease-sheet` |
| Celebration, kids, deliberately energetic brand | `--ease-back` |

---

## 2. Duration, in full

Rules, in priority order:

1. **User-initiated is faster than system-initiated.** A click answers inside ~250ms; a scroll
   entrance the user did not request can take 500ms.
2. **Smaller travels faster.** Duration scales roughly linearly with distance.
3. **Exit ≈ 0.75 × enter.** Always.
4. **Frequency caps duration.** Something triggered 100×/day gets 0ms.

| Interaction | Duration |
|---|---|
| Micro-feedback (press, toggle, checkbox) | 100–150ms |
| Hover colour / border / opacity | 150ms |
| Hover lift / scale | 200ms |
| Tooltip in / out | 150 / 100ms |
| Dropdown, popover, select | 180–240 / 120–150ms |
| Dialog, modal | 200–250 / 150ms |
| Drawer, bottom sheet | 400–500 / 350ms |
| Toast in / visible / out | 300 / 4000 / 200ms |
| Accordion, disclosure | 200–300ms |
| Tab panel cross-fade | 150ms |
| Scroll entrance (`Reveal`) | 500ms |
| Hero entrance (once per page) | 600–900ms |
| Route/view transition | 180 out / 260 in |

Anything over ~600ms that a user is waiting on is too slow, whatever the curve. The only durations
above that in a whole site are the hero and ambient loops.

---

## 3. Stagger

| Situation | Step |
|---|---|
| Dense list, nav, chips, 6+ items | 40–60ms (`stagger.tight` = 50ms) |
| 3–5 cards, a feature grid | 70–90ms (`stagger.normal` = 80ms) |
| A few large editorial blocks | 110–130ms (`stagger.loose` = 120ms) |

Cap the **total**, not the step. `RevealGroup` compresses automatically so any group finishes inside
~0.9s. A 20-item list at a flat 80ms takes 1.6s, and the last item lands after the visitor has
scrolled past.

Pure-CSS stagger, for a list you are not putting in a `RevealGroup`:

```css
.item { animation: fade-up 400ms var(--ease-gentle) both; animation-delay: calc(var(--i) * 60ms); }
```

`both` (`animation-fill-mode: both`) is load-bearing: without `backwards`, a delayed element renders
at its **final** style, flashes, then jumps to the animation's start. That flash is one of the most
visible amateur tells there is.

**Negative delays** start an animation mid-flight — right for continuous, offset ambient loops, never
for entrances:

```css
.drifter { animation: drift 12s linear infinite; animation-delay: calc(var(--i) * -3s); }
```

---

## 4. Springs (inside `components/motion/` only)

Duration-based form first — far easier to reason about than raw physics:

```tsx
transition={{ type: 'spring', duration: 0.45, bounce: 0 }}     // production default
transition={{ type: 'spring', duration: 0.55, bounce: 0.15 }}  // a little life
```

`bounce` runs 0 (smooth deceleration, no overshoot) to 1. **`bounce: 0` is the default** for anything
a professional user touches repeatedly. Physics form: `stiffness` = how hard it pulls (higher =
snappier), `damping` = resistance (higher = fewer oscillations), `mass` = inertia.
`transitions.lively` is `{ stiffness: 300, damping: 24 }`.

Springs beat tweens for **interruptible** values — anything the user can re-target mid-flight (a
cursor follower, a dragged sheet). They are wrong for a scroll-linked value you want exactly
proportional to scroll: the lag makes the element drift behind the content it belongs to.

---

## 5. Pure-CSS bounce and elastic: `linear()`

`linear()` approximates any curve — including spring and bounce — with sampled points, in plain CSS,
no JS and no library import:

```css
:root {
  --ease-bounce: linear(
    0, 0.004, 0.016, 0.035, 0.063, 0.098, 0.141 13.6%, 0.25, 0.391, 0.563, 0.765,
    1, 0.891 40.9%, 0.848, 0.813, 0.785, 0.766, 0.754, 0.75, 0.754, 0.766, 0.785,
    0.813, 0.848, 0.891 68.2%, 1 72.7%, 0.973, 0.953, 0.941, 0.938, 0.941, 0.953,
    0.973, 1, 0.988, 0.984, 0.988, 1
  );
}
.pop { transition: transform 600ms var(--ease-bounce); }
```

Supported in all evergreen browsers. Use it only where the brand wants bounce — a `kinetic` art
direction, a celebration, a games or kids site. It is wrong on a dropdown.

---

## 6. Animating CSS custom properties: `@property`

A plain custom property is a *string*, so it snaps rather than interpolating. Declaring its type
unlocks a smooth transition:

```css
@property --shine { syntax: '<percentage>'; initial-value: 0%; inherits: false; }

.card {
  background: linear-gradient(100deg, transparent var(--shine), hsl(var(--primary) / 0.15), transparent calc(var(--shine) + 20%));
  transition: --shine 600ms var(--ease-gentle);
}
.card:hover { --shine: 100%; }
```

Types: `<length>`, `<number>`, `<percentage>`, `<color>`, `<angle>`, `<time>`, `<integer>`,
`<transform-list>`.

**Decomposed transforms** are the other trick this unlocks — a monolithic `transform` interpolates in
a straight line, two typed properties can arc:

```css
@property --x { syntax: '<percentage>'; initial-value: 0%; inherits: false; }
@property --y { syntax: '<percentage>'; initial-value: 0%; inherits: false; }
.ball { transform: translateX(var(--x)) translateY(var(--y)); animation: throw 1s var(--ease-ui) both; }
@keyframes throw { 0% { --x: -500%; } 50% { --y: -250%; } 100% { --x: 500%; } }
```

Keep `inherits: false` and scope it tightly — a transitioning custom property recalculates style for
everything that inherits it.

---

## 7. Transitions vs keyframes

| | `transition` | `@keyframes` |
|---|---|---|
| Interruptible | **yes** — retargets from the current value | no — jumps or queues |
| Multi-step | no | yes |
| Loops | no | yes |
| Driven by state/class | yes | awkward |

**Anything the user can re-trigger uses a transition.** Keyframes are for loops and for one-shot
entrances nobody can interrupt.

---

## 8. Clip-path — reveals without layout cost

Composited, no layout shift, no extra DOM. The right tool for a masked image or text reveal, and it
needs no library:

```css
.reveal { clip-path: inset(0 0 100% 0); animation: wipe 800ms var(--ease-lead) both; }
@keyframes wipe { to { clip-path: inset(0 0 0 0); } }
```

Shapes: `inset(top right bottom left)` · `circle(r at x y)` · `polygon(…)`. Interpolation only works
between the **same** shape function with the **same** argument count — `circle()` cannot animate to
`polygon()`. Under `prefers-reduced-motion`, render the final state directly.

---

## 9. Scroll-triggered vs scroll-linked

Two different things, and confusing them is a common defect:

- **Scroll-triggered** — the scroll position *starts* a fixed-duration animation. This is what an
  entrance wants: it plays at its own pace no matter how fast the visitor scrolls. `<Reveal>` and
  `whileInView` do this.
- **Scroll-linked (scrubbed)** — the animation's progress *is* the scroll position. This is what a
  parallax layer, a pinned story or a scroll-video wants. `<ParallaxLayer>`,
  `<StickyScrollSection>`, `<Scene3DStory>`, `<ScrollVideoBackground>`.

Using scroll-linked for an entrance is the classic mistake: a slow scroller sees the text creep in
over ten seconds, and a fast scroller never sees it at all.

`animation-timeline: scroll()` / `view()` is Chromium-only at the versions this template targets —
there is no reason to reach for it when `<Reveal>` exists.

**Pinned-track sizing:** 150–400vh per chapter, `(steps + 1) × 100vh` for a stepped component, under
700vh total, at most 3 consecutive pins. Below ~100vh an element is not a scroll track at all.

---

## 10. When not to animate

- Loading states that block interaction — show the skeleton instantly.
- Error and validation messages — they need to be read now.
- Anything triggered by a keyboard shortcut.
- Anything a visitor does dozens of times a session.
- Any case where you cannot name the purpose (hierarchy, continuity, feedback).
- Under `prefers-reduced-motion`, for anything decorative.
