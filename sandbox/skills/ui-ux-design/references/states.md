# States, motion and accessibility

> Depth behind `SKILL.md` §7 and §8.

## Components & states — nothing is stateless
- **Design EVERY state:** default · **hover** (web) · **focus-visible** (web ring) · **pressed**
  (mobile `Pressable`) · selected · **disabled** (~50% opacity, not focusable) · **loading** (spinner
  replaces the label, footprint fixed, re-taps blocked). No feedback = feels broken.
- **Empty:** say what will appear, why it matters, give one action ("No entries yet — add your
  first"). First-use, no-results, no-permission and failed-to-load want different words. Never a
  blank box or a bare "Nothing here". **Loading:** skeletons matching the final layout, not a spinner
  floating in content.
- **Error:** name the field, state the problem plainly, suggest the fix, preserve what was typed.
- **Forms:** a persistent `<label>` above each field (placeholder ≠ label), one column, inline
  validation, one primary submit. Never size a control to its English label (+30–40% translated).
- **A modal is usually laziness** — and a hand-built one owes you focus-trap, Escape-to-close and
  focus returned to the trigger. Nothing gives you those free.
- **Real content always.** Believable copy and sample data (real names, dates, `$1,299.00`); handle
  edges (long names truncate, zero/huge values, 1000 items, emoji, RTL). Author demonstration data at
  full fidelity, but **never invent commercial claims** — prices, customers, benchmarks,
  certifications, capabilities the product lacks.

## Motion — one authored moment, not scattered effects
Depth: `motion` (web), `expo-react-native` (mobile).
- **Durations:** feedback **100–150ms** · state change **150–300ms** · layout/overlay **300–500ms** ·
  one authored focal entrance **500–800ms**. **Exits run ~60–70% of the entrance.**
- **Easing:** arrivals decelerate — `cubic-bezier(0.16, 1, 0.3, 1)`; exits accelerate. No bounce by
  reflex. Stagger siblings ~80ms, capped.
- **One signature moment per page, and it must belong to this product.** A generic fade-and-rise or
  scroll reveal is not a signature; don't turn every scrolled section into a staggered list. State in
  one sentence what an animation communicates, or drop it. **Operate/Read:** 150–250ms, state and
  feedback only, **no page-load choreography**.
- **Keep content visible by default** so a failed script never hides the page. Animate transform and
  opacity; never `width`/`height`/`top`/`left`.
- **Respect reduced motion** (`prefers-reduced-motion`; mobile `AccessibilityInfo`): crossfade
  instead of slide/zoom, no autoplay, nothing flashing >3×/sec.

## Accessibility (WCAG 2.2 AA)
**Contrast:** body **≥4.5:1**; large text (≥24px / ≥18.66px bold) **≥3:1**; borders, icons, input
outlines and focus rings **≥3:1** — keep `*-foreground`-on-`*` pairs together (they are tuned to
pass) and check placeholder, disabled and text-on-image too. **Never color alone.** **Visible focus**
(web) `focus-visible:ring-2` at 2px offset on `--ring`; never `outline-none` without a replacement.
**Targets ≥44×44pt / 48dp**, ≥8px apart. One `<h1>`/screen title, headings descending without
skipping, landmarks + skip link, every control labelled, real `alt` (`alt=""` if decorative), focus
order = reading order, `aria-live` for async changes, reflow to one column at 320px / 200% zoom.

