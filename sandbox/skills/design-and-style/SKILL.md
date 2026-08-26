---
name: design-and-style
description: Deep visual-design reference — design tokens for Tailwind v3, WCAG-audited color palettes by product vertical, type scale and font pairing without webfonts, spacing/radius/shadow/z-index ladders, layout and section archetypes, dark mode, responsive rules, dashboard and chart design, and recipes for the shadcn primitives this template does NOT ship. Load when styling a screen, choosing colors, building a component the template lacks, or reviewing a design.
---

# Design & style — the deep reference

`ui-ux-design` (always loaded) carries the bar and the decisions. This carries the *values*: exact
tokens, ramps, ladders, palettes, and build recipes. Load it when you are actually styling.

**The brief always wins.** Everything here is a default for what the brief leaves open. A pinned
palette, font, era or layout overrides any table below.

**Companion skills:** `art-direction` (choosing and executing a visual world), `brand-identity`
(naming, wordmark, logo mark, favicon), `shadcn-usage`, `motion-ui`, `expo-react-native`.

**Deep references in this folder** — read them when you need the detail:
- `references/palettes.md` — 30 WCAG-audited semantic palettes keyed to product vertical, ready to
  paste into `globals.css`.
- `references/component-recipes.md` — build recipes for the primitives the template does **not**
  vendor (Skeleton, Badge, Dialog, Tabs, Select, Toast, Tooltip, Switch, Accordion, Pagination).
- `references/layout-archetypes.md` — landing-page section orders, dashboard layouts, app shells.
- `references/review-rubric.md` — Nielsen heuristics scoring, cognitive-load checklist, persona
  red flags. Use before declaring a screen done.

---

## 1. The token system (Tailwind **v3.4** — not v4)

The templates ship semantic HSL tokens in `app/globals.css` and map them in `tailwind.config.ts`.
**Values are stored as space-separated HSL triplets without the `hsl()` wrapper** — that is what
makes the opacity modifier (`bg-primary/10`) work. Never store a wrapped `hsl(...)` or a hex.

```css
/* app/globals.css — inside the existing @layer base */
:root {
  --background: 0 0% 100%;
  --foreground: 240 10% 3.9%;
  --brand: 245 82% 58%;            /* the accent you add */
  --brand-foreground: 0 0% 100%;
  --radius: 0.5rem;
}
.dark {
  --brand: 245 90% 68%;            /* lift lightness in dark so it stays vivid */
  --brand-foreground: 245 40% 10%;
}
```

```ts
// tailwind.config.ts → theme.extend.colors
brand: {
  DEFAULT: 'hsl(var(--brand))',
  foreground: 'hsl(var(--brand-foreground))',
},
```

**Tokens that already exist:** `background`, `foreground`, `card`, `primary`, `secondary`, `muted`,
`accent` (each with a `-foreground` pair), `border`, `input`, `ring`, and `--radius`.

**Tokens that do NOT exist** — add them yourself before use, or `bg-destructive` / `bg-popover` will
fail to compile:
```css
--destructive: 0 84% 60%;  --destructive-foreground: 0 0% 98%;
--success: 142 71% 45%;    --warning: 38 92% 50%;   --info: 217 91% 60%;
--popover: 0 0% 100%;      --popover-foreground: 240 10% 3.9%;
```
Add the matching `theme.extend.colors` entries in the same edit.

### Three token layers
`primitive` (a raw value: `--blue-600: 217 91% 60%`) → `semantic` (a purpose:
`--primary: var(--blue-600)`) → `component` (a local override: `--button-bg: var(--primary)`).
Name them `--{category}-{item}-{variant}-{state}`. In practice: define primitives only when you have
a real ramp, always style through semantic tokens, and only add a component token when one component
genuinely diverges. **Theming = remapping semantic roles**, never rewriting components.

### v4 syntax that will NOT work here
`@import "tailwindcss"`, `@theme { --color-* }`, `@utility`, `@custom-variant`, `@container`/`@md:`.
This project is v3.4.13: config in `tailwind.config.ts`, `@tailwind base/components/utilities` in
CSS, custom utilities via a `plugin(({ addUtilities }) => …)` entry in `plugins: []`. Arbitrary
values (`text-[11px]`, `tracking-[0.18em]`, `min-h-[100dvh]`) are v3-native and fine.

---

## 2. Numeric ladders — use these exact values

**Spacing** (4px base). `1`=4 `2`=8 `3`=12 `4`=16 `5`=20 `6`=24 `8`=32 `10`=40 `12`=48 `16`=64
`20`=80 `24`=96. Semantic rollup: component padding xs/sm/md/lg = 4/8/12/16; section rhythm
sm/md/lg = 32/48/64; page gutter x = 16, y = 24.

**Type scale.** `xs .75rem/12` `sm .875/14` `base 1/16` `lg 1.125/18` `xl 1.25/20` `2xl 1.5/24`
`3xl 1.875/30` `4xl 2.25/36` `5xl 3/48` `6xl 3.75/60` `7xl 4.5/72`.
Line-height: `none 1 · tight 1.25 · snug 1.375 · normal 1.5 · relaxed 1.625 · loose 2`.
Letter-spacing: `tighter -.05em · tight -.025em · normal 0 · wide .025em · wider .05em`.
Weights: 400 / 500 / 600 / 700 only.

**Radius.** `sm 2px · default 4 · md 6 · lg 8 (= --radius) · xl 12 · 2xl 16 · 3xl 24 · full 9999`.
Pick ONE system per project: all-sharp (0), all-soft (12–16px cards), or all-pill (full radius, but
**only on small interactive controls** — never on a large container). Document the exceptions.

**Shadow ladder** (copy verbatim; one light source, top-down):
```
sm      0 1px 2px 0 rgb(0 0 0 / .05)
DEFAULT 0 1px 3px 0 rgb(0 0 0 / .1), 0 1px 2px -1px rgb(0 0 0 / .1)
md      0 4px 6px -1px rgb(0 0 0 / .1), 0 2px 4px -2px rgb(0 0 0 / .1)
lg      0 10px 15px -3px rgb(0 0 0 / .1), 0 4px 6px -4px rgb(0 0 0 / .1)
xl      0 20px 25px -5px rgb(0 0 0 / .1), 0 8px 10px -6px rgb(0 0 0 / .1)
```
Resting cards get `sm`; hover lifts to `md`. `2xl` reads cheap on a card — reserve it for overlays.

**Z-index.** Local stacking `0 10 20 30 40 50`; then `dropdown 1000 · sticky 1100 · modal 1200 ·
popover 1300 · tooltip 1400`. Never `z-[9999]`.

**Breakpoints.** `sm 640 · md 768 · lg 1024 · xl 1280 · 2xl 1536`. Use **2–3 per property**, not five.

**Motion.**

| Interaction | Duration | Easing |
|---|---|---|
| Color / background / opacity | 150ms | `ease-in-out` |
| Transform / shadow | 200ms | `ease-out` |
| Hover micro (button, <2px travel) | 150–200ms | `ease-out` |
| Card hover lift | 200–300ms | `cubic-bezier(.16,1,.3,1)` |
| Scroll reveal (translateY 8–16px) | 300–400ms | `cubic-bezier(.16,1,.3,1)` |
| Staggered list reveal | 400–600ms, 80ms apart | `ease-out` |
| Page / view transition | 300–500ms | `cubic-bezier(.16,1,.3,1)` |
| Authored focal entrance | 500–800ms | `cubic-bezier(.16,1,.3,1)` |
| Skeleton shimmer loop | 1200–1600ms | `ease-in-out` |

Exit ≈ **60–70%** of the entering duration. Nothing over 500ms for routine UI. Never animate
`width`, `height`, `top`, `left` or `margin` — use transforms.

---

## 3. Color

### Choosing
1. Pick the **strategy** (Restrained / Committed / Full palette / Drenched — see `ui-ux-design` §0).
2. Pick the **hue from product meaning**, not category reflex.
3. Derive the ramp: hold hue roughly constant, vary lightness, and **reduce saturation as you
   approach white and black** (holding chroma flat at the extremes is what makes a ramp look
   synthetic).
4. Audit every foreground/background pair for contrast and adjust the *accent*, not the text.

`references/palettes.md` has 30 ready-made, contrast-audited semantic palettes keyed to product
vertical (SaaS, fintech dashboard, healthcare, luxury commerce, cybersecurity, restaurant, legal,
streaming, education, real estate, …). Each is a drop-in set of `--background/--foreground/--primary/
--secondary/--accent/--muted/--border` values. Use one as a **starting point to depart from**, never
as the reason for a choice.

### Neutrals
Build 9 steps. **Tint them with the brand hue at 4–12% saturation** so the whole UI feels of one
piece. Darkest = body text (never `#000`; `#111`-class or the darkest tinted grey). Lightest =
surfaces (never `#fff`; a near-white carrying the brand hue). Mid = borders and secondary text.
A neutral grey with zero tint is a legitimate choice — but make it a choice.

### Roles
canvas · elevated surface · primary text · secondary text · action · focus/selection · border ·
success / warning / error / info · data-series colors. Keep every meaning stable across the app.
Default status hues: success `142 71% 45%`, warning `38 92% 50%`, error `0 84% 60%`, info
`217 91% 60%` — but respect domain conventions (in finance, red/green mean loss/profit, not
error/success).

### Contrast
Body ≥ 4.5:1 · large text (≥24px, or ≥18.66px bold) ≥ 3:1 · UI borders, icons, focus rings ≥ 3:1.
Check **placeholder, disabled, text-on-image, and both themes**. Where an accent fails on its
background, darken the accent and record what you changed — do not lighten the text.
Information carried by color also needs text, icon, shape or position.

### Dark mode
Compose it; never invert. Base surface `#121212`-class. Elevation goes **lighter** (a white overlay
whose opacity grows with elevation), never darker. Text is white at 87% / 60% / 38%-disabled, not
pure white. Desaturate accents so body text still clears 4.5:1. Light text on dark also needs
slightly more line-height, a touch more tracking, and one step *less* weight.

---

## 4. Typography

### The scale
Use §2's scale. Map every element to a role; never invent an in-between size. Heading-to-body jump
is at least one full step, reinforced by weight and color. Display caps around 6rem.

- **Measure 45–75ch** for prose; wider lines need more leading. Tables and dense data may run to 120ch.
- **Body ≥ 16px on web.** Below 16px, iOS Safari force-zooms a focused input and breaks the layout.
- Tracking floor **−0.04em**; −0.02 to −0.03em usually reads better. Loosen all-caps labels
  (`.05em`–`.18em`). Never track body copy.
- Product UI (Operate/Read): fixed rem scale, ratio **1.125–1.2**, one family. Marketing
  (Persuade/Experience): bigger jumps, ratio 1.25–1.333, and fluid display type is fine —
  `text-[clamp(2.25rem,6vw,4rem)]`.
- Paragraph rhythm: spacing **or** first-line indent, never both.
- Numbers: `tabular-nums`, right-aligned in table columns.

### Fonts — offline, no exceptions
`next/font/google` **downloads at build time and will fail the build.** So will `@import url()` and
a CDN `<link>`. Use system stacks, which render instantly and cost nothing:

```css
:root {
  --font-sans: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
  --font-display: 'SF Pro Display', 'Segoe UI', ui-sans-serif, system-ui, sans-serif;
  --font-serif: ui-serif, Georgia, Cambria, 'Times New Roman', serif;
  --font-mono: ui-monospace, 'SF Mono', 'Cascadia Code', Menlo, Consolas, monospace;
}
```
Expose as `theme.extend.fontFamily = { sans: ['var(--font-sans)'], display: ['var(--font-display)'],
serif: ['var(--font-serif)'], mono: ['var(--font-mono)'] }`, then use `font-display` on headings.

**Pairing:** one display family for headings + one neutral sans for body is plenty. Contrast the
*roles*, not five families. Two similar sans-serifs read as an accident. Max two families + mono.
A serif display over a clean sans reads editorial; a grotesk display over the same sans reads
technical. Since you cannot fetch a distinctive face, **create voice through weight, size, tracking,
case and measure** instead — a system grotesk at 800 weight with −0.03em tracking at 72px has plenty
of personality.

If a `.woff2`/`.ttf` file already exists in the repo, you may self-host it via `next/font/local`
(build-time, no network) — check the file exists first, and fall back to the system stack if not.
React Native has **no `expo-font`** installed: mobile gets the platform face, full stop.

---

## 5. Layout

- **One focal point per screen.** Reading order top-left → down, or a centered hero.
- **Rhythm** = deliberate contrast between tight and generous intervals. More space above a heading
  than below it. A dense passage earns a quiet one.
- **Proximity before containers.** If you need a box to make a group read as a group, fix the spacing.
- **Alignment:** everything shares the container edge. Ragged left edges read as broken. Fix optical
  alignment as well as mathematical — icons beside text, glyphs inside circles, and text in buttons
  often need a 1–2px nudge.
- **Shell:** `mx-auto max-w-7xl px-4 sm:px-6 lg:px-8` or the preconfigured `container`.
  Section rhythm `py-16` (compact) → `py-24` → `py-32` (spacious).
- **Alternate section backgrounds** (`bg-background` ↔ `bg-muted/40`) to separate zones without
  borders. A single dark section in an otherwise light page reads as a copy-paste accident — commit
  to a rhythm.
- **Vary the layout family.** Max 2 consecutive left/right zigzags; an 8-section page wants ≥4
  distinct families; one marquee per page; bento grids get exactly as many cells as you have real
  content items.
- **Overflow:** `min-w-0` on flex/grid children, `overflow-x-auto` around wide tables and code,
  `break-words` on unbroken strings, `line-clamp` for multi-line truncation. An absolutely positioned
  dropdown inside an `overflow-hidden`/`auto` ancestor is clipped — use `fixed`.

Section orders, dashboard layouts and app shells: `references/layout-archetypes.md`.

### Responsive
Design the narrow layout first, then expand. Reliable patterns: type `text-3xl sm:text-4xl
lg:text-5xl`; padding `py-12 sm:py-20 lg:py-28`; stack→row `flex flex-col gap-3 sm:flex-row`; columns
`grid gap-6 sm:grid-cols-2 lg:grid-cols-3`; desktop nav `hidden md:flex` with a `md:hidden` menu
button. Make responsive behavior **structural** (reorder, collapse, reveal), not just fluid type.
Verify at 375px, at 200% zoom, and with the longest string your content can produce.

---

## 6. Components

Only `Button` and `Card` are vendored everywhere (`Table` in the dashboard template;
`Input`/`Label`/`Textarea` in the CRUD template). **Everything else you build yourself** —
`references/component-recipes.md` has copy-ready recipes for Skeleton, Badge, Dialog, Tabs, Select,
Toast, Tooltip, Switch, Accordion and Pagination, including the keyboard and focus behavior you must
implement by hand because there is no Radix here.

### State specs
Precedence when several apply: **disabled > loading > active > focus > hover > default.**

| Element | Default | Hover | Focus-visible | Disabled |
|---|---|---|---|---|
| Button (primary) | `bg-primary text-primary-foreground` | `bg-primary/90` | `ring-2 ring-ring ring-offset-2` | `opacity-50 pointer-events-none` |
| Input | `border-input` | `border-input/80` | `border-ring ring-2 ring-ring/20` | `bg-muted cursor-not-allowed` |
| Card (interactive) | `border shadow-sm` | `shadow-md` | ring on the anchor inside | — |
| Row (table) | `bg-background` | `bg-muted/50` | — | — |

Focus ring, the exact shape to reproduce:
`box-shadow: 0 0 0 2px hsl(var(--background)), 0 0 0 4px hsl(var(--ring));` — i.e. Tailwind's
`focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2`.

Button sizes: `sm` 36px tall / 12px pad / 14px text · `default` 40 / 16 / 14 · `lg` 44 / 24 / 16 ·
`icon` 40×40. Card padding: header `24px 24px 0`, content `24px`, footer `0 24px 24px`.
Table: cell padding `12px 16px`; row height compact 40 / default 48 / comfortable 56; numbers
right-aligned, text left, status centered, actions right.

### Every screen needs its non-happy states
- **Empty** — what appears here, why it matters, one action. Distinguish first-use (teach + offer a
  template), user-cleared (light touch), no-results (suggest a different query, offer to clear
  filters), no-permission (explain and say how to get access), failed-to-load (explain + retry).
- **Loading** — skeletons that match the final layout's boxes and text-line widths. Never a spinner
  floating in content; never a layout jump when data arrives.
- **Error** — plain language, name the specific problem ("Email is missing an @"), suggest the fix,
  preserve the user's input, place it next to the source.
- **Success** — proportionate. A routine save should feel certain, not celebrated.

### Forms
Persistent `<label>` above the field (a placeholder is not a label), one column, ~16px between
fields, required marked beyond color, inline validation on blur, one primary submit. Disable the
submit while in flight to prevent double-posting. Accept messy input (spaces in card and phone
numbers) and normalize silently. Never fix a control's width to its English label — translations run
30–40% longer. Give inputs `type`, `inputmode` and `autocomplete` so mobile keyboards and password
managers behave.

---

## 7. Dashboards and data

The dashboard template ships **`recharts` 2.13 and `date-fns` 4.1** plus a vendored `Table`. Design
Operate-mode: familiar, dense where it earns it, and quiet.

- **Layout:** 12-column grid, `gap-4`, sidebar 240–260px, header 56–64px, table rows 36–48px.
  Executive views: 4–6 large KPI cards (48px numerals) + trend; analyst views: dense tables, 12–14px.
- **A second neutral layer** for sidebars, toolbars and panels — slightly cooler or warmer than the
  content surface — is what makes a dashboard read as a product rather than a page.
- **KPI cards:** value dominant and solid-colored (never gradient), label muted above or below, delta
  with an arrow **and** a sign, sparkline optional and subordinate. Always `tabular-nums`.
- **Status colors:** green `#22C55E`, amber `#F59E0B`, red `#EF4444` — plus an icon or label, because
  8% of men cannot separate the first from the third.
- **Chart choice:** trend over time → line (or area if the total matters); comparison across
  categories → horizontal bar (labels stay readable); part-to-whole → stacked bar, **not** a pie
  unless there are ≤6 slices; correlation → scatter; distribution → histogram.
  **Never** a 3D chart. Word clouds and network graphs need a list or table alternative.
- **Chart styling:** one hue ramp for sequential data, a diverging ramp only around a true midpoint,
  ≤6 categorical colors distinguished by lightness as well as hue. Label axes and units. No chart
  junk, no drop shadows on data marks, and start bar-chart axes at zero.
- Charts need a text alternative: a caption stating the takeaway, or an adjacent data table.

---

## 8. Depth, texture and decoration without assets

When no image URLs are supplied, author the visual in code — never ship a grey placeholder box.

- A whisper-soft brand wash: `bg-gradient-to-b from-brand/5 to-transparent`.
- A `bg-muted/40` band to separate a zone.
- A mesh/aurora background: 2–3 large radial-gradient blobs in `absolute` divs inside an
  `overflow-hidden` section, blurred (`blur-3xl`) at 10–25% opacity, optionally drifting over 20s+.
  Keep them clipped to the section and behind the content (`-z-10`).
- Geometry, diagrams and crisp vector shapes in inline SVG are first-class. What reads amateur is SVG
  *imitating a picture* — sketch-style scenes, doodles, hand-drawn "illustrations".
- Grain via an SVG `feTurbulence` overlay at ~0.03 opacity is a specific effect for a specific world,
  not a default texture. Same for glass/`backdrop-blur`: an effect, not decoration.
- **Never** build fake screenshots, dashboards, terminals or chat windows out of styled `<div>`s.
  That is the most recognizable generated-UI tell there is.

`art-direction` carries full recipes per visual world.

---

## 9. Before you call it done

Run `references/review-rubric.md` — Nielsen's 10 heuristics scored 0–4, the 8-item cognitive-load
checklist, and the persona red-flag pass (power user, first-timer, screen-reader user, stress
tester, distracted mobile user). Fix in this order:

1. Broken or blocked tasks, data loss, misleading state, inaccessible paths.
2. Missing loading / empty / error / disabled / permission states.
3. Flow, hierarchy, responsive and design-system drift.
4. Visual and motion inconsistencies.
5. Dead code, unused imports, orphaned styles.

Do not perfect one corner while the rest sits below the same bar. Then stop — a second full polish
pass costs more than it returns.

**Quick self-check:** one accent locked page-wide · type scale with real jumps · prose ≤75ch ·
sections breathe · exactly one primary action · every `*-foreground` on its matching `*` · focus
visible · targets ≥44px · semantic headings in order · nothing overflows at 375px · no
`next/font/google`, no remote fonts, no CDN, no new deps, no raw hex where a token fits.
