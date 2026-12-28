# Section patterns - compose the kit into a page that is not the default page

Recipes, not code dumps. Build each from `components/ui` + tokens + `components/motion` (`Reveal`, `RevealGroup`). Pick
patterns from the brief, vary the family from section to section (never 3 equal cards in a row twice), use each shape once.
All colours, shadows, gradients and radii come from tokens (`bg-gradient-hero`, `shadow-elevated`, `rounded-xl`).
Real copy and real imagery only: a hero is never a grey box, never a CSS gradient standing in for a photo.

## Page frame (every page)
- **Header = `SiteHeader`** (`components/ui/site-header.tsx`): brand + `NAV` + actions; below 768px the links live behind a
  menu button named "Open menu" that opens a sheet. NEVER a horizontal nav row on a phone. Mount once.
- `<main>` holds the sections; one `<h1>`; sections alternate rhythm (`py-16 md:py-24` dense, `py-24 md:py-40` airy).
- **Media stays inside its column.** Images and video go in `AspectImage` / `MediaFrame` (fixed ratio, `object-cover`,
  rounded token, `min-w-0 max-w-full`). No fixed-pixel widths, no `w-[110%]`, no negative margins that push media past the
  container, and the grid column that holds media gets `min-w-0`. Check: no horizontal scroll at 390px.
- Footer last: brand line, 2-3 link groups, legal + `/privacy` link (see Footer).

## Hero (pick ONE; the first viewport demonstrates the mechanism)
- **Split media**: `grid md:grid-cols-12 gap-10 items-center`; copy `md:col-span-6` (eyebrow, h1 `text-balance`, one sentence,
  primary + secondary CTA, a proof line), media `md:col-span-6 min-w-0` as `AspectImage ratio="standard" rounded="2xl" shadow="elevated"`.
  Stacks media under copy below md (copy first). Offset the media with `md:translate-y-6` for variance, never wider than the column.
- **Centered with mesh**: one centered column `max-w-3xl`, display type `text-5xl md:text-7xl tracking-tight`, a short sub, CTAs;
  the ground is `bg-gradient-mesh` or `bg-gradient-hero` on an `overflow-hidden relative` section; add a product shot or
  proof strip below the fold line. Remap `--gradient-*` to the world instead of adding blobs.
- **Bento hero**: short headline row, then a 6-8 tile grid of mixed span (`col-span-2 row-span-2` feature, `col-span-2` wide,
  1x1 stat tiles) on `Card variant="elevated|glass"`; one fact per tile.
- **Poster**: a single enormous word/phrase (`text-[clamp(3rem,14vw,11rem)] leading-[0.9] tracking-tighter`), everything else whispers.
- Hero CTA: `Button variant="gradient" size="xl"` (or `default` in restrained worlds); a text link as the second action.

## Feature grids
- **Alternating rows** (max 2 in a row): `AspectImage` + heading + 2 sentences + a link, flip sides.
- **Icon list**: 2-column definition list, icon (lucide, one stroke width) + term + one line; no cards.
- **Bento**: see hero. **Numbered steps**: `01 / 02 / 03` display numerals, hairline connectors, `Reveal`-staggered.
- **Comparison**: `Table` with your row highlighted (`bg-accent`), their rows honest.

## Proof / testimonial
- One large quote (display serif/sans at `text-2xl md:text-4xl`), `Avatar` + name + role beneath; or a 3-quote masonry
  (`columns-1 md:columns-3`) of `Card variant="outline"`; or a logo/stat strip (`grid grid-cols-2 md:grid-cols-4`, `AnimatedCounter`).
- Quotes must read as a person wrote them; no "Amazing product!".

## Pricing
- 2-4 plans in `grid md:grid-cols-3 gap-6 items-stretch`; the recommended plan is `Card variant="elevated"` with
  `ring-1 ring-primary` and a `Badge` ("Most popular"); price in `text-4xl tabular-nums`; feature list with check icons; one
  `Button` per card (`gradient` or `default` on the recommended, `outline` on the rest). A billing toggle uses `Switch` + `Label`.

## FAQ
- `<details>` list (see component-recipes Accordion), 5-7 real objections, one column `max-w-2xl`.

## CTA band
- Full-width section on `bg-primary text-primary-foreground` or `bg-gradient-primary`, one sentence at display size, one
  button inverted (`Button variant="secondary"`), nothing else. The page ends here or on the footer.

## Footer
- Brand + one-line promise, 2-3 groups of links from `NAV`, social/contact line, `(c) year`, **`/privacy` link** (required),
  `Separator` between bar and legal row. Mobile: groups stack, 44px tap targets.

## Forms and data
- Field = `Label` + `Input`/`Select`/`Textarea` + one-line error with `aria-invalid`; submit `Button loading={pending}`;
  success as `Alert variant="success"` or `toast`; lists have `EmptyState` and `Skeleton` states.
- Dialog for confirm/edit, `Sheet` for filters and detail panes, `Tabs` for views of the same data, `Tooltip` only for hints.
