# Composition patterns — worked examples

**A parts bin, not a page template.** These are worked examples of how each pattern is composed *if*
the brief calls for it — not a section list and not an order. Build the sections the user asked for;
come here for how to build each one well.

Props and defaults for every component used below are in `references/component-catalog.md`.

## What deserves motion — element to component

| Element | Treatment |
|---|---|
| Hero copy stack (eyebrow, headline, sub, CTA row) | ONE `<RevealGroup>` — lead/body/trail choreography comes free |
| Hero headline, once per site | `<KineticHeading by="word">` (`by="char"` only for <=5 words) |
| Section heading + its content | `<Reveal>` on the heading, `<RevealGroup>` on the siblings below it |
| Card / feature / pricing / logo grids | one `<RevealGroup>` around the grid, `stagger="tight"` |
| Stats and metrics | `<AnimatedCounter>` inside a `<RevealGroup pattern="center-out">` |
| Primary CTA (hero and closing band) | `<MagneticButton>` — one or two per page, not every button |
| Every interactive element | CSS hover/focus/press. Non-negotiable, and free |
| Logo strip / brand words | one `<Marquee>`, once |
| Long-form page top | one `<ScrollProgress />` |
| Multi-page site navigation | `<PageTransition>` + `<TransitionLink>` |

---

## The universal section recipe

Heading reveals on its own; its siblings cascade after. This is 80% of a good page:

```tsx
<section className={spec.rhythm.section}>
  <div className={spec.rhythm.container}>
    <Reveal><h2 className={spec.typeScale.h2}>Everything in one place</h2></Reveal>
    <RevealGroup className="mt-12 grid gap-6 md:grid-cols-3" itemClassName="h-full" stagger="tight">
      {/* siblings */}
    </RevealGroup>
  </div>
</section>
```

---

## Hero — the one signature moment

Baseline: a parallax band, a kinetic headline and one `RevealGroup` for the copy stack.

```tsx
import { RevealGroup, KineticHeading, MagneticButton, ParallaxLayer } from '@/components/motion';
import { Button } from '@/components/ui/button';

<section className="relative isolate flex min-h-[88vh] items-center overflow-hidden">
  <ParallaxLayer speed={0.3} className="absolute inset-0 -z-10 bg-muted" />
  <div className="mx-auto w-full max-w-4xl px-6">
    <RevealGroup className="flex flex-col items-start gap-6" distance="lg">
      <p className="text-sm uppercase tracking-widest text-muted-foreground">Introducing</p>
      <KineticHeading as="h1" by="word" className="text-5xl font-semibold tracking-tight sm:text-7xl">
        A faster way to ship
      </KineticHeading>
      <p className="max-w-prose text-lg text-muted-foreground">
        Design, build and launch in one place.
      </p>
      <div className="flex flex-wrap gap-3">
        <MagneticButton>Start free</MagneticButton>
        <Button variant="outline">Book a demo</Button>
      </div>
    </RevealGroup>
  </div>
</section>
```

Experience tier: the same copy stack, with a full-bleed scene behind it instead of the parallax band.

```tsx
import { Hero3D } from '@/components/three/Hero3DLoader';

<Hero3D scene="GlassBlob" eager className="h-[88vh]">
  <div className="mx-auto flex h-full max-w-4xl items-center px-6">
    <RevealGroup className="flex flex-col items-start gap-6" distance="lg">
      <p className="text-sm uppercase tracking-widest text-muted-foreground">Introducing</p>
      <h1 className="text-5xl font-semibold tracking-tight sm:text-7xl">A faster way to ship</h1>
      <p className="max-w-prose text-lg text-muted-foreground">Design, build and launch in one place.</p>
      <div className="flex gap-3">
        <MagneticButton>Start free</MagneticButton>
        <Button variant="outline">Book a demo</Button>
      </div>
    </RevealGroup>
  </div>
</Hero3D>
```

Eyebrow leads, CTA row trails — that is the whole choreography, and it comes free. Note the
`KineticHeading` is a *child* of the group, not wrapped in its own `Reveal`. Full-bleed, no card
frame.

---

## Scroll-video hero (when the build staged a `/media/<slot>/`)

Same slot as the 3D hero, not an addition to it: if footage was prepared for this build, that is the
signature moment and the 3D scene belongs to a later section, or nowhere.

```tsx
import { ScrollVideoSection } from '@/components/media';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

<ScrollVideoSection
  src="/media/hero"
  eager
  eyebrow="Introducing"
  heading="Machined from a single billet"
  ariaLabel="A five-axis mill cutting an aluminium case"
>
  <p className="text-lg text-muted-foreground">Nine hours on the mill, then hand-finished.</p>
  <a href="#pricing" className={cn(buttonVariants({ size: 'lg' }), 'mt-6')}>See the range</a>
</ScrollVideoSection>
```

`eager` because it is above the fold. The copy is a plain child — no `<Reveal>` needed, the overlay
is already part of the composition — and no ancestor may have `overflow-hidden`.

---

## Feature grid

```tsx
<section className="py-24">
  <div className="mx-auto max-w-6xl px-6">
    <Reveal><h2 className="text-3xl font-semibold tracking-tight">Everything in one place</h2></Reveal>
    <RevealGroup className="mt-12 grid gap-6 md:grid-cols-3" itemClassName="h-full" stagger="tight">
      {features.map((f) => (
        <Card key={f.title} className="h-full transition-transform duration-200 hover:-translate-y-1">
          <CardHeader><f.icon className="h-5 w-5 text-primary" /><CardTitle>{f.title}</CardTitle></CardHeader>
          <CardContent className="text-muted-foreground">{f.body}</CardContent>
        </Card>
      ))}
    </RevealGroup>
  </div>
</section>
```

Heading reveals on its own, cards cascade after. `hover:-translate-y-1` is CSS — row 1 of the
decision tree, not a motion component. Break the three-identical-cards triptych when you can:
`md:grid-cols-3` with one card spanning two columns reads far less generated.

---

## Stats band

```tsx
<RevealGroup as="div" itemAs="div" className="grid grid-cols-2 gap-8 md:grid-cols-4" pattern="center-out">
  {stats.map((s) => (
    <div key={s.label}>
      <p className="text-4xl font-semibold tabular-nums">
        <AnimatedCounter value={s.value} prefix={s.prefix} suffix={s.suffix} />
      </p>
      <p className="mt-2 text-sm text-muted-foreground">{s.label}</p>
    </div>
  ))}
</RevealGroup>
```

`center-out` makes a symmetric row feel composed rather than swept.

> [!warning]
> **Not a `<dl>`.** `dl` is not in `RevealTag`, so `as="dl"` is a TS2322 that fails `npm run build`.
> It would be wrong markup anyway — `RevealGroup` wraps every child in its own item element, so the
> `dt`/`dd` would no longer be direct children of the `dl`. Use `div` + `p`.

---

## Testimonial / logo marquee

One `<Marquee speed={45} pauseOnHover gap="1.5rem">` around a row of `w-[22rem] shrink-0` quote
cards (`figure` + `blockquote` + `figcaption`). For a logo strip:
`speed={45} direction="right" pauseOnHover={false} gap="4rem"` with plain text or `lucide-react`
marks — no remote images, ever. Keep `pauseOnHover` on for anything readable. One marquee per page.

---

## Closing CTA

One `<Reveal as="section" distance="lg">` on the whole band — heading, one line of copy, and a
`<MagneticButton>` — optionally over a
`<ParallaxLayer speed={0.25} className="absolute inset-0 -z-10 bg-primary/5" />`. On the experience
tier, if the hero has not already spent the 3D budget you may put a
`<Hero3D scene="custom" className="absolute inset-0 -z-10 h-full" />` behind it instead; if
it has, use `<Poster variant="dark" />`. Do not stagger the inner copy — it is short, and staggering
it just delays the CTA.

---

## Scroll story (only when there is a real sequence)

**If the tier is 3d and the steps are a real sequence, this is a `<Scene3DStory>` instead** — same
pinned two-column shape, but the canvas is scrubbed by the scroll rather than a static placeholder
(see the catalog, and the **react-three-fiber** skill for everything else). The DOM version below is
the right call when there is no 3D tier, when the motion budget is `subtle`, or when each step needs
its own bespoke `content`.

```tsx
<StickyScrollSection
  height="400vh"
  steps={[
    { title: 'Capture', description: 'Everything lands in one inbox.' },
    { title: 'Shape', description: 'Turn raw notes into a plan.' },
    { title: 'Ship', description: 'Hand off with one link.', content: <Button>See how</Button> },
  ]}
>
  <div className="aspect-square w-full rounded-xl border border-border bg-card p-8">
    {/* a static visual: a mock UI, a diagram, a big number — built from tokens, no remote assets */}
  </div>
</StickyScrollSection>
```

`height` sets the scroll runway: roughly `100vh` per step plus one, and under 700vh in total. Give it
**as many steps as the sequence actually has** — two, three, five, whatever the brief describes;
there is no required step count, and if the brief describes no sequence there is no story section
either. If the "sequence" is really just a list of features, use a feature grid instead; a pinned
section that explains nothing is scroll-jacking. **At most one per site** — a second is
scroll-jacking, and that ceiling includes a `<Scene3DStory>`.

---

## In-page interactive UI (CSS only, no motion import)

Modals, menus, tabs, accordions and toasts are **CSS at page level**. `AnimatePresence` would need a
`motion/react` import, which is a gate finding outside the curated directories, so reach for
`tailwindcss-animate`: `animate-in` / `animate-out`, `fade-in` / `fade-out`, `zoom-in-95` /
`zoom-out-95`, `slide-in-from-{top,bottom,left,right}-{1..8}`, `duration-*`, `ease-*`, `delay-*`.
That covers essentially everything a page needs, is `display:none`-safe, and costs nothing.

Three rules decide whether the result feels professional:

- **Origin awareness.** Motion must originate from its logical source: a menu grows out of its
  trigger, not out of the middle of the screen. A centred modal has no trigger geometry, so it just
  scales up behind a fading backdrop.
- **Scale from `0.95`–`0.96`, never from `0`** — `scale(0)` looks like a rendering bug. Press
  feedback is `active:scale-[0.97] transition-transform duration-100` and belongs on every button.
  Never scale text; it resamples and blurs.
- **Toggled panels use classes, not `whileInView`.** A `display:none` element never intersects the
  viewport, so a scroll reveal strands it invisible forever.

Working code for every one of these — button press, card hover, dropdown, dialog, drawer with
pointer-event drag, toast stack, warm-group tooltip, tabs and the sliding indicator, accordion
height, wizard step, icon swap, form feedback, optical alignment — is in
`references/interaction-recipes.md`.
