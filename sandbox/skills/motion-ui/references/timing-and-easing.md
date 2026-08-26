# Timing & easing — the deep reference

Load this when SKILL.md's tables do not cover the case: an unusual curve, spring tuning, a pure-CSS
bounce, animating a CSS variable, or scroll-driven CSS.

Everything here works with what is installed — `tailwindcss 3.4.13` + `tailwindcss-animate`,
`motion 12.42.2`, `gsap 3.15.0`, `lenis 1.3.25`. Nothing here needs a new dependency.

---

## 1. Why easing matters more than duration

Easing is the single largest quality lever in motion. A mediocre animation on a good curve reads as
polished; a well-timed animation on `ease-in-out` reads as a default. The browser's built-in curves
(`ease`, `ease-in`, `ease-out`, `ease-in-out`) are deliberately weak so they never look wrong — and
"never looks wrong" is exactly what "never looks designed" means.

Use a named custom cubic-bezier or a spring. Always.

### What a cubic-bezier means

`cubic-bezier(x1, y1, x2, y2)` — two control points on a curve from (0,0) to (1,1).

- `(x1, y1)` shapes the **start**; `(x2, y2)` shapes the **end**.
- A low `x1` with a high `y1` (e.g. `0.16, 1`) means "leap forward immediately, then coast" — that
  is an expo-out, the classic *arrival* curve.
- A high `x2` with a low `y2` (e.g. `1, 1` reversed → `0.4, 0, 1, 1`) means "creep, then rush off" —
  an *ease-in*, the classic *departure* curve.
- Any `y` value **outside 0–1 overshoots**: `cubic-bezier(0.34, 1.56, 0.64, 1)` is a small bounce.
  Overshoot is a personality choice, not a default (see §4).

### The curve set

These are the only curves this codebase needs, and they are **already declared in
`app/globals.css`** — use them (`ease-[var(--ease-lead)]`), do not redeclare them:

```css
:root {
  --ease-snap:   cubic-bezier(0.2, 0, 0, 1);      /* 120ms feedback — matches transitions.snap   */
  --ease-ui:     cubic-bezier(0.4, 0, 0.2, 1);    /* 240ms UI       — matches transitions.ui     */
  --ease-gentle: cubic-bezier(0.22, 1, 0.36, 1);  /* 500ms reveal   — matches transitions.gentle */
  --ease-lead:   cubic-bezier(0.16, 1, 0.3, 1);   /* expo out — the biggest, slowest arrivals    */
  --ease-trail:  cubic-bezier(0.32, 0.94, 0.6, 1);/* the last item in a group — settles quicker  */
  --ease-exit:   cubic-bezier(0.4, 0, 1, 1);      /* accelerate away                             */
  --ease-sheet:  cubic-bezier(0.32, 0.72, 0, 1);  /* iOS drawer/sheet                            */
  --ease-back:   cubic-bezier(0.34, 1.56, 0.64, 1);/* deliberate small overshoot — playful only  */
}
```

`--ease-snap` / `--ease-ui` / `--ease-gentle` / `--ease-lead` / `--ease-trail` are the exact curves
`lib/motion/theme.ts` and `components/motion/Reveal.tsx` already use, so CSS-tier motion and
component-tier motion match by construction.

### Which curve, by job

| Job | Curve | Why |
|---|---|---|
| Something arriving (enter, reveal, open) | `--ease-gentle`, `--ease-lead` for the big one | decelerates into place; the eye tracks the settle |
| Something leaving (exit, close, dismiss) | `--ease-exit` | accelerates away; stops competing for attention |
| Something moving while it stays visible (a reorder, a slide) | `--ease-ui` | symmetric — no false emphasis on either end |
| Direct manipulation feedback (press, toggle, hover tick) | `--ease-snap` | so fast the curve barely matters; what matters is < 150ms |
| A continuous loop (marquee, progress, ambient) | `linear` | any curve produces a visible seam at the loop point |
| A sheet or drawer | `--ease-sheet` | matches the native platform feel users already know |
| A celebration, a kids' brand, a deliberate "boing" | `--ease-back` | overshoot = playfulness. Never on utility UI |

---

## 2. Duration, in full

Baseline rules, in priority order:

1. **User-initiated is faster than system-initiated.** A click must answer inside ~250ms. A scroll
   entrance the user did not request can take 500ms.
2. **Smaller travels faster.** A 16px badge at 150ms; a full-viewport panel at 400ms. Duration
   scales with distance, roughly linearly.
3. **Exit ≈ 0.75 × enter.** Always.
4. **Frequency caps duration.** Something a user triggers 100×/day gets 0ms. See the frequency gate
   in SKILL.md §1.

| Interaction | Duration |
|---|---|
| Micro-feedback (press, toggle tick, checkbox) | 100–150ms |
| Hover colour / border / opacity | 150ms |
| Hover lift / scale | 200ms |
| Tooltip in / out | 150 / 100ms |
| Dropdown, popover, select | 180–240 / 120–150ms |
| Dialog, modal | 200–250 / 150ms |
| Drawer, bottom sheet, side panel | 400–500 / 350ms |
| Toast in / visible / out | 300 / 4000 / 200ms |
| Accordion, disclosure | 200–300ms |
| Tab panel cross-fade | 150ms |
| Scroll entrance (`Reveal`) | 500ms |
| Hero entrance (once per page) | 600–900ms |
| Route/view transition | 180 out / 260 in |
| Full-page loader → content | ≤ 400ms |

Anything over ~600ms that a user is waiting on is too slow, no matter how pretty the curve. The
only durations above that in a whole site are the hero and ambient loops.

---

## 3. Stagger

| Situation | Step |
|---|---|
| Dense list, nav, chips, 6+ items | 40–60ms (`stagger.tight` = 50ms) |
| 3–5 cards, a feature grid | 70–90ms (`stagger.normal` = 80ms) |
| A few large editorial blocks | 110–130ms (`stagger.loose` = 120ms) |

Cap the **total** sequence, not the step. `RevealGroup` compresses automatically so any group
finishes inside ~0.9s; if you hand-roll one, do the same: `step = min(base, 0.9 / itemCount)`.
A 20-item list at a flat 80ms takes 1.6s to arrive, and the last item lands after the user has
already scrolled past it.

Pure-CSS stagger, when you are not using `RevealGroup`:

```css
.item { animation: fade-up 400ms var(--ease-gentle) both; }
.item { animation-delay: calc(var(--i) * 60ms); }
```

```tsx
{items.map((item, i) => (
  <li key={item.id} className="item" style={{ '--i': i } as React.CSSProperties}>…</li>
))}
```

`both` (i.e. `animation-fill-mode: both`) is load-bearing: without `backwards`, an element with a
delay renders at its **final** style, flashes, then jumps to the start of the animation. That flash
is one of the most visible amateur tells there is.

**Negative delays** start an animation mid-flight — the right tool for continuous, offset ambient
loops (never for entrances):

```css
.blob { animation: drift 12s linear infinite; animation-delay: calc(var(--i) * -3s); }
```

---

## 4. Springs

### Duration-based (prefer this)

```tsx
transition={{ type: 'spring', duration: 0.45, bounce: 0 }}     // production default
transition={{ type: 'spring', duration: 0.55, bounce: 0.15 }}  // a little life
transition={{ type: 'spring', duration: 0.5,  bounce: 0.4 }}   // playful; kids/celebration only
```

`bounce` runs 0 (no overshoot, smooth deceleration) to 1 (maximum). **`bounce: 0` is the default
for anything a professional user touches repeatedly.**

### Physics-based

```tsx
{ type: 'spring', stiffness: 400, damping: 30 }  // snappy — small UI, cursor followers
{ type: 'spring', stiffness: 300, damping: 24 }  // = transitions.lively
{ type: 'spring', stiffness: 200, damping: 20 }  // gentle — larger panels
{ type: 'spring', stiffness: 300, damping: 10 }  // bouncy — playful only
```

| Parameter | Effect |
|---|---|
| `stiffness` | how hard it pulls toward the target. Higher = faster, snappier |
| `damping` | resistance. Higher = fewer oscillations; too high = sluggish |
| `mass` | inertia. Higher = slower start, more follow-through |

### When a spring beats a tween

- **Interruptible values.** Anything the user can re-target before it finishes — a cursor follower,
  a dragged sheet, a hover that fires twice. Springs blend from current velocity; tweens restart.
- **Anything tracking a pointer.** `useSpring(mouseX, { stiffness: 300, damping: 30 })` is the whole
  recipe for a smooth follower.
- Never on a scroll-linked value you want to be exactly proportional to scroll — a spring adds lag
  and the element drifts behind the content it belongs to.

---

## 5. Pure-CSS springs and bounces: `linear()`

`linear()` approximates any curve — including bounce and elastic — with a list of sampled points,
in plain CSS, with no JS:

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

Supported in all evergreen browsers. Use it only where the brand actually wants bounce — a
celebration, a kids' or games site, a deliberately energetic `kinetic` art direction. It is wrong
on a dropdown.

---

## 6. Animating CSS custom properties: `@property`

A plain custom property is a *string* to the browser, so it cannot interpolate — it snaps. Declaring
its type unlocks smooth transitions:

```css
@property --shine {
  syntax: '<percentage>';
  initial-value: 0%;
  inherits: false;
}

.card {
  background: linear-gradient(100deg, transparent var(--shine), hsl(var(--primary) / 0.15), transparent calc(var(--shine) + 20%));
  transition: --shine 600ms var(--ease-gentle);
}
.card:hover { --shine: 100%; }
```

Types: `<length>`, `<number>`, `<percentage>`, `<color>`, `<angle>`, `<time>`, `<integer>`,
`<transform-list>`.

**Decomposed transforms** are the other trick this unlocks — a monolithic `transform` interpolates
in a straight line, but two typed properties can arc:

```css
@property --x { syntax: '<percentage>'; initial-value: 0%; inherits: false; }
@property --y { syntax: '<percentage>'; initial-value: 0%; inherits: false; }
.ball { transform: translateX(var(--x)) translateY(var(--y)); animation: throw 1s var(--ease-ui) both; }
@keyframes throw { 0% { --x: -500%; } 50% { --y: -250%; } 100% { --x: 500%; } }
```

Caveat: a transition on a custom property recalculates style for every element that inherits it.
Keep `inherits: false` and scope it to the smallest element that needs it.

---

## 7. Transitions vs keyframes

| | `transition` | `@keyframes` |
|---|---|---|
| Interruptible | **yes** — retargets from the current value | no — jumps or queues |
| Multi-step | no (two states only) | yes |
| Loops | no | yes |
| Driven by state/class | yes | awkward |

Rule: **anything the user can re-trigger uses a transition.** A toast that can be dismissed and
re-shown, a menu that can be spammed, a hover on a fast-moving cursor. Keyframes are for loops and
for one-shot entrances nobody can interrupt.

The state-driven transition pattern (no keyframes, fully interruptible):

```tsx
const [mounted, setMounted] = useState(false);
useEffect(() => setMounted(true), []);
```

```css
.panel { transform: translateY(12px); opacity: 0; transition: transform 300ms var(--ease-gentle), opacity 300ms var(--ease-gentle); }
.panel[data-mounted='true'] { transform: none; opacity: 1; }
```

---

## 8. Clip-path — reveals without layout cost

`clip-path` is composited, causes no layout shift, and needs no extra DOM. It is the right tool for
a masked image or text reveal:

```css
.reveal { clip-path: inset(0 0 100% 0); animation: wipe 800ms var(--ease-lead) both; }
@keyframes wipe { to { clip-path: inset(0 0 0 0); } }
```

Shapes: `inset(top right bottom left)` · `circle(r at x y)` · `polygon(…)`. Interpolation only works
between the **same** shape function with the **same** number of arguments — you cannot animate
`circle()` to `polygon()`.

Scroll-linked variant:

```tsx
const y = useTransform(scrollYProgress, [0, 1], ['100%', '0%']);
const clipPath = useMotionTemplate`inset(0 0 ${y} 0)`;
```

Under `prefers-reduced-motion`, render the final `inset(0 0 0 0)` state directly.

---

## 9. Scroll-driven motion

Two different things, and confusing them is a common defect:

- **Scroll-triggered** — the scroll position *starts* a fixed-duration animation. This is what an
  entrance wants: it plays at its own pace no matter how fast the user scrolls. `<Reveal>` and
  `whileInView` do this.
- **Scroll-linked (scrubbed)** — the animation's progress *is* the scroll position. This is what a
  parallax layer or a pinned story wants. `useScroll` + `useTransform`, `<ParallaxLayer>`,
  `<StickyScrollSection>`.

Using scroll-linked for an entrance is the classic mistake: a slow scroller sees the text creep in
over ten seconds, and a fast scroller never sees it at all.

`animation-timeline: scroll()` / `view()` (CSS scroll-driven animations) is supported in Chromium
but not in Safari/Firefox at the versions this template targets — do not rely on it without an
`IntersectionObserver` fallback, and in practice there is no reason to when `<Reveal>` exists.

Pinned-section sizing: give a pinned track **150–400vh per chapter**. Shorter and the pin does
nothing; longer and the page feels frozen. A multi-step component wants `(steps + 1) × 100vh`.

---

## 10. When not to animate

- Loading states that block interaction — show the skeleton instantly.
- Error and validation messages — they need to be read now.
- Anything triggered by a keyboard shortcut.
- Anything a user does dozens of times a session.
- Any case where you cannot name the purpose (hierarchy, continuity, feedback).
- Under `prefers-reduced-motion`, for anything decorative.
