# Interaction recipes — modals, menus, toasts, tabs, forms

Working patterns for the motion that makes an **app** feel built, as opposed to the scroll
choreography that makes a **page** feel designed. Every recipe here is built from what is installed:
Tailwind 3.4.13 + `tailwindcss-animate`, `motion 12.42.2` (`m.*` under `LazyMotion strict`), and
plain CSS. No new dependencies, no `react-use-measure`, no `usehooks-ts`.

Two constraints that shape everything below:

1. **`layout`, `layoutId` and `drag` do nothing here.** `MotionProvider` loads `domAnimation`, which
   has animations, variants, exit and hover/tap/focus gestures — but **not** layout (FLIP) or drag.
   Every recipe uses transforms instead.
2. **Anything toggled with `hidden` / `display:none` cannot use `whileInView`.** A hidden element
   never intersects the viewport and stays at `opacity: 0` forever. Use classes or `AnimatePresence`.

Curve variables (`--ease-ui`, `--ease-exit`, `--ease-gentle`, `--ease-sheet`, `--ease-snap`) come
from `references/timing-and-easing.md` §1 — declare them once in `app/globals.css`.

---

## 1. Button press

The cheapest quality signal in the entire system. Put it on every button.

```tsx
<button className="rounded-md bg-primary px-4 py-2 text-primary-foreground
                   transition-[transform,background-color] duration-100 ease-out
                   hover:bg-primary/90 active:scale-[0.97]
                   focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
  Save changes
</button>
```

- `0.97`, not `0.9` — a press is a nudge, not a squash.
- 100ms. Any slower and the button feels laggy under a fast click.
- The focus ring is not optional; keyboard users get the same feedback mouse users do.

---

## 2. Hover on a card

```tsx
<article className="group rounded-xl border border-border bg-card p-6
                    transition-[transform,border-color,box-shadow] duration-200 ease-out
                    hover:-translate-y-1 hover:border-foreground/20 hover:shadow-lg">
  <h3 className="font-medium">Title</h3>
  <p className="mt-2 text-sm text-muted-foreground">Body</p>
  <span className="mt-4 inline-flex items-center gap-1 text-sm text-primary">
    Read more
    <ArrowRight className="h-4 w-4 transition-transform duration-200 group-hover:translate-x-0.5" />
  </span>
</article>
```

- `-translate-y-1` (4px) reads better than `scale-105` on a card and does not blur the text.
- The nested `group-hover` arrow is what separates a designed card from a hovered rectangle.
- `box-shadow` is a paint property — animating it on ≤10 cards is fine; on a 50-item grid, swap to
  a stacked pseudo-element cross-fade or drop the shadow.

**Shadow instead of a border** works better on varied or image backgrounds, because shadows are
transparent and adapt:

```css
.card { box-shadow: 0 0 0 1px hsl(0 0% 0% / 0.06), 0 1px 2px -1px hsl(0 0% 0% / 0.06), 0 2px 4px hsl(0 0% 0% / 0.04); }
.card:hover { box-shadow: 0 0 0 1px hsl(0 0% 0% / 0.08), 0 1px 2px -1px hsl(0 0% 0% / 0.08), 0 2px 4px hsl(0 0% 0% / 0.06); }
```

In dark mode, keep the border — shadows barely register on a dark surface.

---

## 3. Dropdown / popover / context menu

Origin awareness is the whole recipe: the panel must grow out of the thing that opened it.

```tsx
{open && (
  <div
    role="menu"
    className="absolute left-0 top-full z-50 mt-2 w-56 origin-top-left rounded-lg border border-border
               bg-popover p-1 shadow-md
               animate-in fade-in zoom-in-95 slide-in-from-top-1 duration-200 ease-out"
  >
    …
  </div>
)}
```

| Panel position | `origin-*` |
|---|---|
| below, left-aligned | `origin-top-left` |
| below, right-aligned | `origin-top-right` |
| above | `origin-bottom` |
| to the right (submenu) | `origin-left` |
| centred modal | none — it has no trigger geometry |

With an exit animation (element must stay mounted while it leaves):

```tsx
'use client';
import { AnimatePresence } from 'motion/react';
import * as m from 'motion/react-m';

<AnimatePresence>
  {open && (
    <m.div
      role="menu"
      initial={{ opacity: 0, scale: 0.95, y: -4 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.98, y: -2 }}     // subtler than the enter
      transition={{ duration: 0.2, ease: [0.4, 0, 0.2, 1] }}
      className="origin-top-left …"
    >
      …
    </m.div>
  )}
</AnimatePresence>
```

Never a spring with `bounce > 0` on a menu. It is a utility action.

---

## 4. Dialog / modal

```tsx
<AnimatePresence>
  {open && (
    <>
      <m.div
        className="fixed inset-0 z-50 bg-background/80"
        initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        transition={{ duration: 0.2 }}
        onClick={onClose}
      />
      <m.div
        role="dialog" aria-modal="true"
        className="fixed left-1/2 top-1/2 z-50 w-full max-w-lg -translate-x-1/2 -translate-y-1/2
                   rounded-xl border border-border bg-card p-6 shadow-xl"
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.98 }}
        transition={{ duration: 0.22, ease: [0.4, 0, 0.2, 1] }}
      >
        {children}
      </m.div>
    </>
  )}
</AnimatePresence>
```

- **Scale from 0.96, never 0.** `scale(0)` looks like a rendering bug.
- Backdrop and content share one duration so they read as one object.
- Focus the dialog **after** the enter finishes (~220ms) or focus jumps mid-animation:
  ```tsx
  useEffect(() => { if (open) { const t = setTimeout(() => ref.current?.focus(), 220); return () => clearTimeout(t); } }, [open]);
  ```
- Lock body scroll while open; do not animate the lock.
- CSS-only alternative when you do not need an exit:
  `animate-in fade-in zoom-in-95 duration-200` on the panel, `animate-in fade-in duration-200` on the
  backdrop.

---

## 5. Drawer / bottom sheet

```tsx
<m.div
  className="fixed inset-x-0 bottom-0 z-50 rounded-t-2xl border-t border-border bg-card"
  initial={{ y: '100%' }}
  animate={{ y: 0 }}
  exit={{ y: '100%' }}
  transition={{ duration: 0.45, ease: [0.32, 0.72, 0, 1] }}   /* the iOS sheet curve */
>
```

- 400–500ms — a sheet is a big object and reads wrong when it is fast.
- `--ease-sheet` (`cubic-bezier(0.32, 0.72, 0, 1)`) is the native curve users already know.
- `drag` is unavailable (`domAnimation`), so implement swipe-to-dismiss with pointer events and
  **velocity**, not distance:
  ```tsx
  const start = useRef({ y: 0, t: 0 });
  const onPointerDown = (e: React.PointerEvent) => { start.current = { y: e.clientY, t: performance.now() }; e.currentTarget.setPointerCapture(e.pointerId); };
  const onPointerMove = (e: React.PointerEvent) => {
    const dy = Math.max(0, e.clientY - start.current.y);
    // damp past the boundary: real things slow down before they stop
    el.current!.style.transform = `translateY(${dy > 0 ? dy : dy / 3}px)`;
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const dy = e.clientY - start.current.y;
    const velocity = dy / (performance.now() - start.current.t);   // px per ms
    if (velocity > 0.11 || dy > window.innerHeight * 0.4) onClose();
    else el.current!.style.transform = '';                          // snap back
  };
  ```
  Write `element.style.transform` **directly** during the drag — never `setState` per pointer move,
  and never a CSS custom property (it recalculates style for every descendant).

---

## 6. Toast / notification stack

```tsx
<div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-80 flex-col gap-2">
  <AnimatePresence initial={false}>
    {toasts.map((t) => (
      <m.div
        key={t.id}
        className="pointer-events-auto rounded-lg border border-border bg-card p-4 shadow-lg"
        initial={{ opacity: 0, y: 16, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, x: 24, scale: 0.98 }}
        transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
      >
        {t.message}
      </m.div>
    ))}
  </AnimatePresence>
</div>
```

- **4000ms** default visible duration — long enough to read, short enough not to nag.
- `initial={false}` on `AnimatePresence` so the already-present stack does not re-animate on every
  state change.
- Exit sideways: it distinguishes "dismissed" from "arrived".
- Pause the auto-dismiss timer when the tab is hidden (`document.visibilityState`) — otherwise every
  queued toast vanishes the moment the user comes back.
- The stack repositions itself via flex gap; that is a layout change, so keep the list short (≤3
  visible) rather than animating the reflow.

---

## 7. Tooltip, with the warm-group rule

The first tooltip in a group opens with a delay and an animation. While the group stays "warm"
(the pointer moved to a sibling within ~300ms), subsequent tooltips open **instantly** — the user
has already asked the question once.

```tsx
const [warm, setWarm] = useState(false);
// on show: if (!warm) wait 400ms; setWarm(true)
// on hide: window.setTimeout(() => setWarm(false), 300)
```

```tsx
<div data-instant={warm} className="tooltip">…</div>
```

```css
.tooltip { transition: opacity 150ms var(--ease-ui), transform 150ms var(--ease-ui); }
.tooltip[data-instant='true'] { transition-duration: 0ms; }
```

---

## 8. Tabs — indicator and panel

The indicator moves with a transform; `layoutId` is unavailable here (`domAnimation`), and a
transform is faster anyway.

```tsx
<div className="relative grid grid-cols-3 rounded-lg bg-muted p-1">
  <div
    aria-hidden
    className="absolute inset-y-1 left-1 w-[calc(33.333%-0.25rem)] rounded-md bg-background shadow-sm
               transition-transform duration-200 ease-out"
    style={{ transform: `translateX(calc(${active * 100}% + ${active * 0.25}rem))` }}
  />
  {tabs.map((tab, i) => (
    <button key={tab.id} role="tab" aria-selected={active === i} onClick={() => setActive(i)}
            className="relative z-10 rounded-md py-1.5 text-sm transition-colors
                       aria-selected:text-foreground text-muted-foreground">
      {tab.label}
    </button>
  ))}
</div>
```

For variable-width tabs, measure the active button once in a `useLayoutEffect` (and on resize),
cache `{ left, width }`, and drive `translateX` + `scaleX` from it. Never measure inside a
transition.

The **panel** just cross-fades — 150ms, no travel, because the user is about to read it:

```tsx
<div key={active} className="animate-in fade-in duration-150">{panels[active]}</div>
```

A directional slide is only worth it in a *linear* flow (a wizard, an onboarding), not a tab bar:

```tsx
<AnimatePresence mode="wait" custom={direction} initial={false}>
  <m.div
    key={step}
    custom={direction}
    variants={{
      enter: (d: number) => ({ x: d > 0 ? 32 : -32, opacity: 0 }),
      center: { x: 0, opacity: 1 },
      exit: (d: number) => ({ x: d > 0 ? -24 : 24, opacity: 0 }),
    }}
    initial="enter" animate="center" exit="exit"
    transition={{ duration: 0.22, ease: [0.4, 0, 0.2, 1] }}
  >
    {steps[step]}
  </m.div>
</AnimatePresence>
```

`mode="wait"` keeps the two steps from overlapping. The exit travels less than the enter (24 vs 32).

---

## 9. Accordion / disclosure — animating height without animating height

`grid-template-rows` interpolates and needs no measurement:

```tsx
<button onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center justify-between py-4">
  <span>{question}</span>
  <ChevronDown className={cn('h-4 w-4 transition-transform duration-200', open && 'rotate-180')} />
</button>
<div className={cn('grid transition-[grid-template-rows] duration-300 ease-out',
                   open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]')}>
  <div className="overflow-hidden">
    <p className="pb-4 text-muted-foreground">{answer}</p>
  </div>
</div>
```

The `overflow-hidden` inner wrapper is required — without it the content spills while the row
collapses. Fallback if you cannot use grid: `max-height` to a generous ceiling (the curve is
imperfect but nothing breaks).

---

## 10. Icon / state swap

Instant swaps get missed. Cross-fade with scale, and keep it fast:

```tsx
<AnimatePresence mode="wait" initial={false}>
  <m.span
    key={copied ? 'check' : 'copy'}
    initial={{ opacity: 0, scale: 0.8 }}
    animate={{ opacity: 1, scale: 1 }}
    exit={{ opacity: 0, scale: 0.8 }}
    transition={{ duration: 0.12 }}
    className="inline-flex"
  >
    {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
  </m.span>
</AnimatePresence>
```

This is the one place a 4px `filter: blur()` is worth adding — a single tiny element materialising
reads as physical. Do not extend the trick to text, cards or sections (SKILL.md §7.5).

Keep the button's box size fixed so the swap does not reflow its neighbours.

---

## 11. Optical alignment (not motion, but the same category of polish)

Mathematically centred is not always visually centred.

- **Icon + label buttons**: shave 1–2px of padding on the icon side (`pl-3 pr-4` for a leading icon).
- **Play triangles**: the shape's mass is left of its bounding box; nudge it right by ~1px
  (`translate-x-[1px]`).
- **Chevrons and arrows** in circular buttons: same problem, same fix.

If it looks wrong while being mathematically right, trust your eyes.

---

## 12. Form feedback

Forms must not animate on entrance (SKILL.md §6). They *should* animate on **result**:

- **Validation error**: appear instantly (no slide), with a 150ms colour transition on the field
  border. An error the user must read now should never fade in over 300ms.
- **Submit button**: swap the label for a spinner via the icon-swap recipe; keep the button width
  fixed so the layout does not jump.
- **Success**: a toast, or a 1.2s row highlight (`bg-primary/10` → transparent) on the row that was
  created. Not a confetti burst, not a modal.
- **Never** disable a submit button without also explaining why — a dead button with a nice
  animation is still a dead button.

---

## 13. Reduced motion for every recipe above

Every one of these must degrade. The blanket CSS guard covers the class-based recipes:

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

For `m.*` recipes, `MotionConfig reducedMotion="user"` (already set in `MotionProvider`) drops
transform animation but keeps opacity — which is the right behaviour for all of the above. Where you
hand-write a variant, fold `reduced` into the **values**, never collapse the prop shape:

```tsx
initial={{ opacity: 0, y: reduced ? 0 : 16 }}
```

Never `initial={reduced ? {} : { … }}` — the first render already committed the other shape, and
the element can be stranded invisible.
