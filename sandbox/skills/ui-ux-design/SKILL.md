---
name: ui-ux-design
description: The binding design contract - art direction, type pairing, scale, palette, spacing, composition, imagery, states, semantics, contrast.
---

# Design contract

Binding on every screen, one checkable rule per line. Depth: `references/*.md` beside this file.
What is installed and which tokens compile is the workspace `CONTRACT.md`'s job.

**The brief wins.** Every rule here is a DEFAULT for what the brief leaves open; where it pins an
aesthetic, palette, font, layout or section list, execute that instead.

## 1. Commit before you build

Before you create ANY page or component, write `/app/DESIGN.md`, ≤ 40 lines, then build against it.
A post-build gate reads it.

```
World: <named world from the art-direction skill> / <its lib/motion/presets.ts preset>
Archetype: <the id your build prompt assigned>         # copy it verbatim; a gate reads this line
Palette: primary #RRGGBB, accent #RRGGBB, tint #RRGGBB, canvas #RRGGBB, ink #RRGGBB
Palette basis: <one brief-specific sentence explaining why this candidate beat the alternatives>
Type: display <face> / text <face> / h1 <px>, h2 <px>, body <px>
Space: base <4|8>px, section padding <px>
Object: <the product the 3D scene must read as>        # 3D builds only
3D direction: <camera> / <motion> / <accent> / <stage> # 3D builds only, as assigned
Sections:
  hero: split 55/45, image right, dark tint
  <one line per section: name — layout — tint>
Images:
  <filename or URL> — <section>                        # no image appears twice
```

## 2. Type

- **Two families, never one.** Declare `fontFamily.display` in `tailwind.config.ts`; it must not
  resolve to the same stack as `fontFamily.sans`. Headings `font-display`, body the text face.
- **Offline pairings, all shipped** (`lib/fonts.ts`): 12 named pairings over 13 families (Geist, Space Grotesk, Fraunces,
  Cormorant Garamond, Playfair Display, Instrument Serif, Newsreader, Manrope, Plus Jakarta Sans, DM Sans, Outfit, Sora, Bricolage
  Grotesque, JetBrains Mono) mapped to the art-direction worlds in `art-direction` §3. Choose by name: `npm run pairing -- <name>`.
  The default (system serif + Geist) is a fallback, not a decision.
- NEVER `next/font/google`, `@import url()`, a CDN `<link>` or `npm install` a font: no network.
- Scale: h1 **≥ 48px desktop** (`text-5xl`+, hero `text-6xl`/`7xl`), h2 30–36, body **16–18**, meta
  13–14; heading to body at least one full step, reinforced by weight and colour.
- Measure **60–75ch** (`max-w-prose`); never centre long body copy. Tighten display tracking.

## 3. Palette

- When the brief does not supply brand colours, read
  `design-and-style/references/palette-selection.md`. Develop at least three candidates with
  meaningfully different hue families and compare them against this exact audience, subject,
  imagery or 3D materials, hierarchy and emotional objective. The tables are references, never a
  menu whose first plausible row wins. Record the selected roles and a one-sentence basis in
  `DESIGN.md`; do not expose hidden chain-of-thought.
- Exactly **1 primary + 1 accent + 1 tint** (a desaturated shade of one), plus canvas and ink. A
  fourth brand hue is a defect. All five as hex in `DESIGN.md` and as Tailwind tokens.
- **`--primary`, `--accent` and the display font token must DIFFER from the values the starter
  shipped.** A gate reads the template's own `app/globals.css` and compares; transcribing the stock
  scale into `DESIGN.md` is not a palette decision, it is a description of someone else's.
- **Every colour, space and type value comes from a token** — no raw hex, no `p-[13px]`. Greys are
  tinted with the brand hue, never pure `#fff`/`#000`.
- **At least one tinted or dark section per page** — alternate canvas, tint, canvas so sections read
  as separate places.
- Contrast **≥ 4.5:1** body and **≥ 3:1** large text, borders, icons and focus rings, including over
  an image or 3D scene. Never colour alone.
- If the build prompt supplies recent palette evidence, treat it as an exclusion list. Unless the
  user supplied brand colours, changing only a repeated accent's hex, saturation or lightness is
  still a repeat; select a perceptually different hue family and recheck all contrast pairs.

## 4. Space

- One base unit (4 or 8), one scale: 4-8-12-16-24-32-48-64-96; no two values within ~25%.
- Section padding **96–160px desktop** (`py-24`–`py-40`). Rhythm is deliberate contrast between
  tight and generous; one value everywhere is no system at all.
- More space **above** a heading than below, and more around a group than within it. `min-w-0` on
  flex/grid children, `overflow-x-auto` on wide tables; the page never scrolls sideways.

## 5. Composition

- **Hero: split or offset, not centred overlay** — image one side and copy the other, or copy offset
  against a full-bleed field — unless the brief asks otherwise.
- **A 3D hero canvas is ALWAYS full-bleed** (100vw × ≥ 80vh, no border, no rounding, no card), never
  framed or boxed into a column. The split/offset rule above is about non-3D heroes only.
- A hero image is **never faded below 60%**. If copy will not read on it, move the copy off the
  image or veil a narrow column — do not wash the photo out.
- **One focal point and one primary action per screen**, reached by muting the neighbours.
- A long page needs **≥ 4 distinct layout families**, ≤ 2 consecutive of one. Three equal cards in a
  row is earned, never the default.

## 6. Imagery

- **Never use the same image twice on a page.**
- Use supplied image URLs verbatim; never invent one, never hotlink, never ship a grey placeholder.
- **Every URL supplied under REAL IMAGES must appear in the shipped code.** Authoring an `.svg`, a
  gradient or a coloured box in a slot a supplied photo was matched to is a defect, not a fallback —
  a gate greps for the URLs and every miss costs a repair turn.
- With none supplied, author the visual in code: type, colour fields, gradients, inline SVG. Icons
  are drawn (`lucide-react`), never emoji.

## 7. States

- Every interactive element: default, hover, `focus-visible` ring, pressed, selected, disabled
  (~50%, not focusable), loading (label replaced, footprint fixed).
- Every data view: **loading** skeleton matching the final layout, **empty** saying what appears
  plus one action, **error** naming the problem and preserving input.
- Real content always: no lorem ipsum, no "TODO", no invented price, customer or benchmark.

## 8. Semantics

- Exactly **one `<h1>` per page**, headings descending without skipping, landmarks, skip link.
- A `<label>` on every control, real `alt` (`alt=""` if decorative), focus order = reading order.
  Targets ≥ 44×44px; reflow to one column at 320px.

Depth, read on demand from `/opt/resources/skills/ui-ux-design/references/`: `composition.md`
(layout families, slop tells), `color-and-type.md`, `states.md`, `platform-web.md`,
`platform-mobile.md`. Executable worlds: the `art-direction` skill.
