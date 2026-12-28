# Composition — worlds, layout families and the slop tells

> Depth behind `SKILL.md` §4 Space and §5 Composition. The contract states the rules; this states
> why, and how to tell when one is being broken.

**Restraint + rhythm:** one type scale, one accent, one radius system, one focal point per screen.
When a screen feels off, **remove a decoration and add space**.

**Three tests, every screen.** **Squint** — blur it mentally: you should see ONE focal point and
distinct regions, not a field of identical boxes. **Skeleton** — strip the copy out: does the
structure still say what this section is, through hierarchy alone? If it only works once the words
return, the text size was carrying it. **Memory** — if someone left after one viewport, what would
they describe an hour later? "A mood" means nothing committed.


## Decide the world BEFORE you style

Skipping this is why generated apps look alike. Answer four questions, then hold to the answers.

**1. Visitor mode** — pick from the *surface*, not the company. **Persuade** — visitor decides and
acts (landing, pricing): expression and proof outrank density. **Operate** — completes a task (app,
dashboard, admin): scanability, consistency and familiar affordances outrank expression. **Read** —
understands something (docs, guides): structure and reading comfort win. **Experience** — is inside
the work (portfolio, gallery): the artifact leads, the interface recedes.

**2. Color strategy** — pick the dose before the hue. Color commits at **page scale**: fields owning
whole regions, not accents sprinkled on neutral. **Restrained** neutrals + one accent —
Operate/Read, the floor and safe default. **Committed** one saturated color owns 30–60% of the
surface — Persuade/Experience. **Full palette** 3–4 named roles, each with a job — editorial,
catalogs, categorized dashboards. **Drenched** the surface IS the color. If the brief allows
boldness, take it; the timid choice is the one every generator makes.

**3. Light or dark** — never by reflex. Write one sentence naming who uses this, where, under what
light, and let it decide.

**4. The rut** — name the page this category always ships and its predictable opposite, then build
neither. Subject association is not a reason: books→serif, tech→mono, eco→green are ruts. If someone
could guess your aesthetic from the category alone, rework it.

> **The AI clusters** — legitimate on request, a failed self-check by default: (a) warm cream +
> high-contrast serif + terracotta/red; (b) near-black + one neon accent + glow; (c) purple/blue glow
> + `slate-900` + Inter; (d) broadsheet hairlines + italic serif + tracked mono; (e) indigo→purple
> gradient hero. `art-direction` lists the exact banned hex values and the rotations to use instead.

Executable visual worlds: `art-direction`. Naming, wordmarks, logo marks: `brand-identity`. Token
ladders, audited palettes and layout archetypes: `design-and-style`.

---

## Slop tells — the giveaway and the fix

Three or more and it reads as generated.

1. **Default indigo/purple gradient hero.** → ~3 hues max; accent from the product's *meaning* (§5).
2. **Pure `#fff`/`#000`.** → Text = darkest grey; page bg = near-white tinted with the brand hue.
3. **Gradient text**, especially on metric numbers. → Emphasis is weight and size; numbers stay solid.
   Likewise mono as a costume for "technical" — mono is for code, data and measurement only.
4. **Three identical rounded cards in a row, thin icon on top.** → Cards are the lazy container.
   Break the triptych; never nest a card in a card.
5. **`rounded-2xl` + `shadow-lg` + a 1px gray border on everything.** → One radius system — set
   `--radius` once globally, not per component; pills only for small controls. Declare elevation
   **once**, border *or* shadow: a 1px border under a wide soft shadow is the ghost card. Separate
   regions in this order: **whitespace → a 3–5% lightness shift → soft shadow → a tinted border**.
6. **An eyebrow above every heading.** → Not a default; cap at `ceil(sections/3)` and only when it
   states a real fact. Same for `01 / 02 / 03` numbers, status dots, `BETA` chips, `↓ scroll` cues.
7. **Everything centered, symmetric, equal weight.** → One focal point; left-align multi-line body.
8. **Emoji or unicode glyphs as icons.** → Icons are drawn, one size and stroke. `lucide-react` on
   web; `lucide-react-native` on mobile (§C).
9. **Generic headline** ("Empower your workflow") + lorem ipsum. → Real copy a competitor couldn't
   reuse. Placeholder text is a bug.
10. **Fake screenshots built from styled `<div>`s** — dashboards, terminals, chat windows — plus
    invented stat columns ("99% satisfaction · ∞ scale") and sparklines standing in for content. The
    most recognizable tell: chrome wearing the shape of substance.
11. **Repeating one layout family.** → Max 2 consecutive zigzags; an 8-section page needs ≥4 distinct
    layout families; one marquee per page.


## Hierarchy
- Importance = **size + weight + color together**, but reserve "large AND bold AND darkest" for the
  **single** most important element per view. **De-emphasize to emphasize:** mute the neighbors
  instead of inflating the primary — if everything got louder, the screen got flatter.
- **Two weights only:** normal (400/500) and bold (600/700); never below 400.
- **Actions form a pyramid:** exactly **one** primary per view; secondary = outline/tonal; tertiary =
  ghost/link. Two equally-loud buttons = no hierarchy. In label–value pairs, emphasize the value.
- **≤4 items per decision point**; primary nav ~5 max.

## Spacing & layout
- One scale, multiples of 4: **4·8·12·16·24·32·48·64·96** (same numbers as DIPs on mobile). Never
  `p-[13px]`; no two values closer than ~25%.
- **Rhythm = deliberate contrast between tight and generous.** One value repeated everywhere gives
  every element equal weight — the same failure as no system at all. A dense passage earns a quiet one.
- **More space ABOVE a heading than below it** — it belongs to the content that follows.
- **Proximity beats borders.** More space around a group than within it: label 4–8px from its input,
  items in a card 8–16px, sections 24–48px. Reaching for a container to make a group read as a group
  means the proximity is wrong. Use `gap`/`space-y-*` on the parent, one gutter per grid.
- **Prose measure 45–75ch** (`max-w-2xl`/`max-w-prose`); wider lines need more leading.
- **Overflow guards:** flex/grid children need `min-w-0` or long content blows out the layout; wrap
  wide tables/code in `overflow-x-auto`; `break-words` for unbroken strings; the **page** never
  scrolls sideways. An absolute dropdown inside `overflow-hidden` gets clipped — use `fixed`.

