---
name: art-direction
description: Pick and commit to one of 12 fully-specified visual worlds (palette, type, radius, depth, density, motion). Load before any styling.
---

For interactive 3D builds, the brief-specific design plan takes precedence over the preset examples below. Author Layout:, Type:, Palette: and 3D direction: in DESIGN.md; no listed visual world, font pair or section sequence is mandatory. Use these references for craft and coherence, not as a menu of finished layouts.

Before choosing any unspecified palette, read
`../design-and-style/references/palette-selection.md`. Compare at least three brief-derived
candidates; a world specifies relationships and material behaviour, not a mandatory swatch. Exact
hex values below demonstrate contrast relationships and may not be copied merely because their
category label seems close.


# Art direction — pick a world and commit to it

The default generated look is not a style, it is the absence of one. This skill exists to replace
"tasteful" with **a named world, fully specified**, so a page reads as authored rather than assembled.

**The brief wins.** If the brief pins an aesthetic, era, palette, font or reference, execute that —
these worlds are for what the brief leaves open. A brief-pinned world pins the world, **not its
softest rendition**: the full material range of that world stays in play.

**Commit to exactly one world per project.** Do not alternate, do not blend two. A page that mixes
brutalist framing with soft glass has no position. When torn between refined and committed, commit —
the safe rendition is the known failure mode of unattended work.

---

## 1. Derive the world (5 minutes, before any styling)

1. **Name the mechanism.** What does this product actually do, in one sentence, that a competitor
   could not also say?
2. **Name the audience's scene.** Who uses it, where, under what light, in what mood.
3. **Name the rut.** The page this category always ships — *and its predictable opposite*. Both are
   now off the table. (Fintech's rut is navy-and-charts; its opposite, "playful fintech with a
   mascot", is equally a rut.)
4. **List 5 concrete visual systems the audience already knows by heart** — from their world, not the
   product's category. Include graphic traditions, not just objects: the notation, publications,
   signage, packaging, instruments, identity programs and interfaces they read daily. If more than
   three share one material family, you stopped at the obvious artifact; dig further.
5. **Pick the one that can carry the mechanism** and still make the offer and the primary action
   legible. Then take a world from §3 that is nearest to it, and bend that world's spec toward your
   candidate.

**Subject association is not a derivation.** Books→serif, tech→mono, eco→green, luxury→gold are the
associations this step exists to break. A bookish or child-facing subject does not mandate softness:
book cloth, thread, jackets and shelf ephemera span the whole saturated spectrum.

**Write the decision down** as a comment at the top of the root layout, five lines, before you code.
It is what you re-read on every subsequent edit:

```
THESIS:    the one idea this surface owns, and the arrangement it refuses
WORLD:     palette + component language, recognizable with all content removed
STORY:     what the visitor understands, believes, and does
VIEWPORT:  the exact first-screen composition and where the primary action sits
FINISH:    unreviewed is unfinished — this build ends with the review pass
```
If any line reads like a mood rather than a decision, the direction is not chosen yet.

---

## 2. The three dials

Set all three before styling. They are what keep a world consistent across sections, and they are
the fastest way to make two pages feel like one product.

**Density** (1–10) — how much air.
- 1–3 *gallery*: `py-32`–`py-48` sections, one idea per viewport, huge type, most of the screen empty.
- 4–7 *product*: `py-16`–`py-24`, conventional rhythm, comfortable reading.
- 8–10 *cockpit*: tight, no decorative cards, 12–14px text, `tabular-nums` on every figure.

**Variance** (1–10) — how much the layout departs from the grid.
- 1–3: symmetric 12-column, equal fractions, everything aligned.
- 4–7: deliberate offsets (`-mt-8` overlaps), mixed aspect ratios (4:3 beside 16:9), asymmetric splits.
- 8–10: masonry, `grid-template-columns: 2fr 1fr 1fr`, large indents (`pl-[20vw]`), overlapping layers.

**Motion** (1–10) — see `motion` for the implementations.
- 1–3: CSS hover/active only, no scroll animation.
- 4–7: one entrance treatment (`transition duration-300 ease-[cubic-bezier(.16,1,.3,1)]`), one
  authored moment.
- 8–10: orchestrated scroll choreography (GSAP ScrollTrigger, one pinned section maximum).

A page that *claims* motion 8 and ships static is as broken as one that claims 2 and animates
everything. Match the dials you set.

---

## 3. The worlds

Each is executable with **Tailwind v3 and the offline font pairings** in `lib/fonts.ts` (13 families bundled; no
network, no fetch). Each world names its **pairing**; run `npm run pairing -- <name>` once and use `font-display` for
headings. Voice also comes from **weight, size, tracking, case and measure**: a grotesk at 800 / 72px / -0.03em has
plenty of personality. Pairings by world (one commit per project, never mix two worlds' pairings):

| World | Pairing | Display + body |
|---|---|---|
| 1 Swiss Editorial, 8 Technical Blueprint, 9 Archive/Index | `swiss-grotesk` | Space Grotesk + Geist |
| 2 Brutalist Print, 11 Poster/Kinetic | `poster-kinetic` | Bricolage Grotesque + Geist |
| 3 Terminal/Telemetry | `terminal-mono` | JetBrains Mono + Geist |
| 4 Warm Minimal | `instrument-minimal` | Instrument Serif + Geist |
| 5 Monolithic Dark | `tech-wide` | Sora + Geist |
| 6 Editorial Luxury | `luxury-serif` | Cormorant Garamond + Manrope |
| 7 Soft Structuralism | `soft-geometric` | Outfit + DM Sans |
| 10 Botanical/Organic | `botanical-soft` | Fraunces + Plus Jakarta Sans |
| 12 Utility Console | `utility-console` | Manrope + Geist |
| editorial magazine / essays / books | `editorial-serif` | Fraunces + Newsreader |
| heritage, hospitality, law | `classic-serif` | Playfair Display + DM Sans |
| education, community, health, kids | `humanist-friendly` | Plus Jakarta Sans + DM Sans |

The brief wins: a pinned face or era overrides the table. The assigned page archetype's `Type:` line (system serif / Geist /
Geist Mono) is a floor: a named pairing that keeps its role (serif display + clean body, grotesk display, mono display) is
an upgrade, not a deviation. Web + mobile products use the host's shared fonts instead.

Each world also names a **preset** - the `ArtDirection` in the web templates'
`lib/motion/presets.ts` (`editorial`, `kinetic`, `immersive-dark`, `product`, `minimal`) that
carries this world's type scale, rhythm and motion budget in code. The WORLD is the decision;
the preset is how you spell it. Several worlds share a preset - that is expected, and the
world's own palette, radius and structural signature are what tell them apart. Never pick a
preset independently of a world: there is exactly ONE art-direction decision.

### 1. Swiss Editorial
**Preset:** `editorial`
Grid discipline, ink on paper, typography carries everything.
Palette: paper `#FFFDF8`, ink `#111111`, one signal red `#B91C1C`. Type: `font-display` at 700–800,
`tracking-tight`, huge size jumps; body serif or grotesk at 16–18px, measure 65ch. Radius **0**.
Borders: hairline `1px` rules as structure, not decoration. Depth: none. Density 3–5, variance 2–4,
motion 2–3. Signature: a rule-and-column system you can see with the text removed.

### 2. Brutalist Print
**Preset:** `editorial`
Raw structure, oversized type, deliberate roughness.
Palette: newsprint `#F4F4F0`/`#EAE8E3`, near-black `#050505`, ONE red `#E61919`. Type: heaviest
available weight, `text-[clamp(3rem,12vw,9rem)]`, `tracking-[-0.04em]`, `leading-[0.9]`, uppercase.
Radius **0**. Borders: heavy `2px`–`4px` solids; `grid gap-[1px] bg-foreground` for razor dividers.
Depth: none, or a hard offset shadow **only if** the world is genuinely neobrutalist. Density 6–8
(bimodal: dense mono metadata beside vast empty space), variance 6–9, motion 1–3.

### 3. Terminal / Telemetry
**Preset:** `immersive-dark`
Instrumentation, dark, monospace as the actual voice.
Palette: `#0A0A0A` ground, `#E5E5E5` text, one readout green `#22C55E` or amber `#FBBF24`, alert
`#EF4444`. Type: `font-mono` throughout, uppercase labels at 11–12px with `tracking-[0.1em]`; body
14px. Radius 0–2px. Borders: 1px `#262626`, bracketed labels `[ STATUS ]`. Density 8–10, variance
2–4, motion 2–4 (state changes only). Rule: mono earns its place here because the content *is* data —
never as a costume elsewhere.

### 4. Warm Minimal
**Preset:** `minimal`
Quiet, generous, confident restraint.
Palette: `#FBFBFA` ground, `#111111` text, `#787774` secondary, borders `#EAEAEA`, one muted accent.
Type: one family, 400/600, generous leading (`leading-7`), measure 65ch. Radius 8–12px cards. Borders
1px, shadows near-invisible (`shadow-sm` or none). Density 2–4, variance 1–3, motion 3–4
(fade + `translateY(12px)` over 600ms, 80ms stagger). Risk: this is one step from the AI cream
cluster — keep the ground *neutral-warm*, not cream, and let the accent be something other than
terracotta.

### 5. Monolithic Dark
**Preset:** `immersive-dark`
One near-black field, one high-chroma accent, mass as the effect.
Palette: a tinted near-black ground, high-contrast off-white text and one high-chroma accent selected
from the brief after comparing different hue families. No accent hue is the default; neon lime on
black is specifically an overused reflex, not a recommendation. Type: large, tight, 600–800. Radius 0–8px.
Depth: elevation by *lighter surface*, not shadow. Density 3–5, variance 3–5, motion 4–6.
Warning: near-black + neon glow + bloom is cluster (b). Skip the glow and it works.

### 6. Editorial Luxury
**Preset:** `editorial`
Restraint reading as expense.
Palette: bone `#FAFAF9`, near-black `#1C1917`, one metal `#A16207`. Type: high-contrast serif display
(`font-serif` at 300–400 weight, large), grotesk body at 15–16px, wide-tracked small caps for labels
(`text-[11px] uppercase tracking-[0.18em]`). Radius 0–4px. Depth: minimal, wide soft shadow only on
overlays. Density 2–4, variance 3–5, motion 3–5 (slow, 600–800ms). Nothing is crowded and nothing
shouts.

### 7. Soft Structuralism
**Preset:** `product`
Diffuse light, large forms, calm.
Palette: `#F7F7F8` ground, `#FFFFFF` surfaces, `#1F2937` text, muted accent. Type: large bold
grotesk headings, ordinary body. Radius **large and consistent** — `rounded-2xl`/`rounded-[2rem]`.
Depth: broad, very soft, low-opacity shadows (`0 20px 40px -20px rgb(0 0 0 / .12)`), no hard borders.
Density 3–5, variance 2–4, motion 4–6 (springy, `cubic-bezier(.16,1,.3,1)`). Discipline: pick the
large radius everywhere, including buttons — mixed radii kill this world instantly.

### 8. Technical Blueprint
**Preset:** `product`
Measurement, annotation, systems drawing.
Palette: `#0B1120` or paper `#F8FAFC`, one cyan `#38BDF8`, hairlines everywhere. Type: grotesk
headings, mono for all numerals and labels. Radius 0–2px. Signature: a visible measurement system —
1px grid overlay (only where a drawing surface is implied), corner ticks, dimension labels, numbered
callouts that carry real information. Density 6–8, variance 4–6, motion 2–4. Rule: the grid must mean
something; a decorative grid overlay is chrome.

### 9. Archive / Index
**Preset:** `minimal`
The content is the product; the interface is a catalogue.
Palette: paper ground, ink text, one accent for interactive only. Type: one family, tight scale
(1.125 ratio), heavy use of `tabular-nums` and aligned columns. Radius 0. Borders: `divide-y
divide-border` lists rather than cards. Density 7–9, variance 1–3, motion 1–3. Signature: dense,
scannable, beautifully aligned rows; typographic hierarchy alone does the work.

### 10. Botanical / Organic
**Preset:** `editorial`
Natural material, asymmetry, growth.
Palette: deep green `#166534`, bone `#F7F9F5`, harvest `#CA8A04`, earth `#78350F`. Type: humanist
sans or a soft serif display; sentence case, relaxed leading. Radius: **irregular** —
`rounded-[40%_60%_55%_45%/50%_45%_55%_50%]` on decorative shapes, conventional on controls.
Depth: soft, warm-tinted shadows. Density 3–5, variance 5–7, motion 4–6 (slow drift, 20s+ loops at
low opacity). Signature: organic blob shapes in CSS, never stock leaf clip-art.

### 11. Poster / Kinetic
**Preset:** `kinetic`
Type as image, high contrast, one loud gesture.
Palette: two flat colors and one break color; commit hard (Drenched or Committed strategy). Type:
one enormous headline set at `clamp(3rem, 14vw, 11rem)`, `leading-[0.85]`, `tracking-[-0.045em]`,
possibly rotated or overlapping the artifact. Radius 0. Density 1–3, variance 7–9, motion 5–8
(marquee — one per page — or a kinetic headline). Everything else on the page whispers so the one
gesture reads.

### 12. Utility Console
**Preset:** `product`
Familiar, dense, trustworthy — the Operate default done well.
Palette: neutral ground, a second neutral layer for sidebar/toolbar, one accent used **only** for
primary action, current selection and state. Type: one system sans, ratio 1.125–1.2, fixed rem scale
(never fluid). Radius 6px. Borders 1px, shadow `sm` at most. Density 7–9, variance 1–3, motion 2–3
(150–250ms, state only, no page-load choreography). The bar is *earned familiarity*: a
category-fluent user should never pause at an off-spec control.

---

## 4. Executing a world without losing it

**Commit every atom.** Nav, buttons, inputs, links, empty states and error states are all rebuilt in
the world's vocabulary. A stock-looking control inside a committed world is the lapse that makes the
whole thing read as a theme rather than a design.

**Amplify what the system owns.** When a section reads flat, it is usually opting out of the world's
own strongest moves — the display type at full strength, the signature structural device, the
density shift. Bring it up in the world's vocabulary rather than inventing a new one for it.

**Commit, then clarify.** Make one decisive move completely, then quiet everything around it. If
every element got louder, the section got flatter.

**The skeleton test.** Strip the copy out. Does the bare structure still say what this section is,
through hierarchy and the world's devices alone? If it only works with the words back, the boldness
was in the font size.

---

## 5. The clusters — what "default" looks like in 2026

Legitimate when a brief asks for them. Landing in one **by default** means the self-check failed. If
someone could guess your aesthetic from the category alone, or from category-plus-avoidance, rework.

| Cluster | Signature | Exact values to avoid as defaults |
|---|---|---|
| (a) Premium consumer | warm cream ground, high-contrast serif display, terracotta/signal accent | grounds `#f5f1ea #f7f5f1 #fbf8f1 #efeae0 #ece6db #faf7f1 #e8dfcb`; accents `#b08947 #b6553a #9a2436 #9c6e2a #bc7c3a #7d5621`; text `#1a1714 #1a1814 #1b1814` |
| (b) Neon dark | near-black, one neon accent, glowing edges, bloom | violet/electric-blue accent + `box-shadow` glow on everything |
| (c) AI purple | purple→blue gradient, `slate-900`, Inter, glass cards, ambient blobs | `from-blue-600 to-indigo-700`, `violet-500` bloom |
| (d) Broadsheet | hairline rules, italic display serif, small tracked mono labels | the trio arriving together with no reason |
| (e) Gradient hero | indigo→purple gradient headline on white, three equal cards below | gradient text of any kind on a heading or a number |

**Rotations that are not the rut:** cold silver / chrome / smoke · forest + bone + amber ·
black + tan · cobalt + cream · terracotta + slate · olive + brick + paper · pure monochrome with one
pop · oxblood · deep teal + sand.

**Faces that signal "stopped looking" when used by reflex:** Inter-as-display, Space Grotesk, Playfair Display, Fraunces,
Poppins, Roboto, Lato, Open Sans, system UI as the display face. They are in or out of reach by choice now: pick a pairing
because the WORLD needs it (the table above), never because it is the first serif or grotesk that comes to mind; two builds in a
row should not share a display face unless the brief pins it.

---

## 6. Authoring the visuals in code

You will usually have **no image assets**. Author them; never ship a grey placeholder box, and never
hotlink a random host. Only image URLs handed to you in the prompt may be used.

- **Mesh / aurora ground** — 2–3 large radial-gradient `div`s, `blur-3xl`, 10–25% opacity, inside an
  `overflow-hidden relative` section at `-z-10`. Optional 20s+ drift. Keep them clipped to the
  section; a blob escaping its section is the tell.
- **Flat color fields** — the strongest zero-asset move there is. Let one color own a whole region
  (Committed/Drenched strategy) rather than tinting everything slightly.
- **Geometry in inline SVG** — crisp vector shapes, diagrams, animated linework, rule systems,
  patterns. First-class. What reads amateur is SVG *imitating a picture*: sketch scenes, doodles,
  hand-drawn "illustrations", `feTurbulence` used as fake watercolor.
- **Grain** — an `feTurbulence` overlay at ~0.03 opacity is a specific effect for a specific world
  (print, film, paper), not a default texture.
- **Glass / `backdrop-blur`** — an effect for a specific material story, not decoration. If
  everything is glass, nothing is.
- **Never** build fake screenshots, dashboards, terminals or chat windows out of styled `<div>`s.
  That is the single most recognizable generated-UI tell. Show the real component, or show nothing.
- **Icons** are drawn at one size and one stroke: `lucide-react` on web. On mobile: `lucide-react-native` via the kit `Icon` / `IconTile`. Never emoji or unicode glyphs as an icon system.

---

## Verify

- The world is nameable, and recognizable with all content removed.
- The three dials are set, and every section honors them.
- Nav, buttons, inputs and states all speak the world's vocabulary — no stock control survives.
- The first viewport demonstrates the mechanism, not just a headline over a gradient.
- Skeleton test passes; the page ends on a real close.
- No cluster values, no fetched fonts, no invented image URLs, no `<div>` screenshots.
- Contrast, focus, targets and reduced-motion still pass — a world never overrides the floor.
