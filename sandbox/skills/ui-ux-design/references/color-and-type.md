# Colour and type — the full ladders

> Depth behind `SKILL.md` §2 and §3.

## Typography
Constrained scale (px/rem, never em): **12·14·16·18·20·24·30·36·48·60·72** (= `text-xs…7xl`). Map
every element to a role below; don't invent in-between sizes.

**Web:** hero `text-4xl font-bold tracking-tight sm:text-5xl lg:text-6xl` · H1 `text-3xl font-bold
tracking-tight sm:text-4xl` · H2 `text-2xl font-semibold tracking-tight` · H3 `text-xl font-semibold`
· lead `text-lg leading-8 text-muted-foreground` · body `text-base leading-7` · meta `text-sm
text-muted-foreground`. **Mobile:** hero 30–34/`'800'`/`letterSpacing:-0.5` · H1 26–28/`'700'` · H2
22/`'700'` · H3 18–20/`'600'` · lead 17/`lineHeight:26` · body 15–16/`lineHeight:22` · meta 13.

- **Heading↔body jump ≥ one full step**, reinforced by weight + color: body 16 → H3 20–24 → H1
  32–48. Timid steps are the mistake. Display caps ~6rem.
- **Body ≥16px on web** — below 16px iOS Safari force-zooms a focused input and breaks the layout.
  Leading: body **1.5–1.6**, headings **1.1–1.25**. Tracking: tighten big headings, **floor −0.04em**
  (−0.02/−0.03em reads better); loosen all-caps; never track body. Numbers get `tabular-nums`,
  right-aligned in table columns.
- **Light-on-dark needs compensating on three axes:** slightly more line height, a touch more
  tracking, one step *less* weight. Thin light-on-dark smears.
- **Operate/Read want a fixed rem scale, a tighter ratio (1.125–1.2), one family**; fluid `clamp()`
  and display/body pairing belong to Persuade/Experience. **Two families max** (+ mono). If the text
  feels small the design isn't finished — cut content or add space rather than shrinking type.

## Colour
- Apply the §0 **strategy**. Let the strongest color own a deliberate **region or role** rather than
  scattering accents; never spend the accent on decoration — the primary action stays easiest to
  find. **One accent, locked page-wide.** A second color = a **tint of the accent** or a neutral,
  never a rival hue.
- **Hue from product meaning**, then derive the whole ramp from it (HSL, S ~60–80%, L ~45–55%).
  Category convention is a place to *depart* from — `design-and-style` has WCAG-audited palettes per
  vertical.
- **Greys:** 9 steps, never pure black/white, **tinted with the brand hue** at ~4–12% saturation.
  Darkest = text, mid = borders/secondary, lightest = surfaces. **Never grey text on a colored
  background** — derive it from that surface's own hue at lower lightness.
- **Roles, not swatches:** canvas · elevated surface · primary/secondary text · action ·
  focus/selection · border · success/warning/error/info. Every role is a **token, never raw hex** —
  web `bg-background`/`bg-card`/`text-muted-foreground` + a `--brand` accent (§B); mobile the
  constants from `@/lib/theme` (§C).
- **Elevation:** page = background; resting card = slightly lighter/tinted + soft shadow; higher =
  **lighter**, not darker. Shadows carry an offset AND a soft blur — a zero-offset colored halo is
  decoration.
- **Dark mode:** base **`#121212`-class, not `#000`**; elevated surfaces get *lighter*; text white at
  87% / 60% / 38%-disabled; **desaturate accents** so body clears 4.5:1. Never a mechanical inversion.

