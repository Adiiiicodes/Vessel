---
name: react-three-fiber
description: How to add real 3D to a web-experience site — picking a scene that DEPICTS the product from the 28-scene set (six subject scenes, twelve domain scenes, ten abstract moods) instead of an abstract decoration, the SceneParams brand contract every scene accepts (including look, the cinematic grade) and its precedence rule, the four supported entry points (<Product3D> for the object centre stage, <Hero3D> for an ambient brand moment, <Scene3DStory> for scroll-driven 3D, <Scene3DBackdrop> for the scene as the whole page's surface), the frame='card'|'bleed' framing lever, the scroll-progress contract for writing a scrub-aware scene, the SSR 3-file pattern and why next/dynamic ssr:false is illegal in a Server Component, the OFFLINE table of drei APIs that silently hang forever in a sealed sandbox, the zero-fetch drei inventory, the performance/crash guardrails for R3F v8 + drei v9, why three/webgpu and three/tsl cannot run here, and the craft manuals in references/ — materials-and-light (the PBR parameter map and procedural lighting rigs), shader-recipes (GLSL, particles, the TSL translation table) and postprocessing-and-grade (the installed effect inventory).
---

# React Three Fiber — the sealed-sandbox rules

Load this when the workspace is the **web-experience** template and the task involves 3D.

**Before anything technical: the scene must DEPICT the product** (§1). Eighteen of the 28 scenes
model a real object — six SUBJECT scenes (a launch vehicle, a globe of routes, a keyboard, a
device, a city block, a skyline of metrics) and twelve DOMAIN scenes, one per industry (a gym
rig, a plated dish, a candlestick series, a horizon, a spectrum, cloth, a colonnade, a book
orbit, a helix, a voxel arena, a growing plant, a crystal). If one fits what the site sells, it
goes centre stage in a `<Product3D>`. 3D here is not only ever an ambient hero; an abstract
scene behind the copy is the fallback for a product you cannot show, not the default.

And every one of the 28 accepts `params` — one small brand/theme object (§1, step 3) that is the
difference between two sites built from the same scene and two sites that look the same. Two of
its levers decide whether the render reads as *cinema* or as a widget: `look` (the grade —
exposure, vignette, depth of field) and `frame` (`'card'` vs edge-to-edge `'bleed'`). Both are
optional, both default to exactly today's output, and both are picked from the brief.

Two facts drive everything below:

1. **The sandbox has NO internet.** Any drei helper that fetches a font, an HDRI, a matcap or a
   decoder will suspend forever — no error, no timeout, no console warning. Just a blank canvas.
   This is the #1 cause of a "working" 3D page rendering nothing.
2. **`next/dynamic({ ssr: false })` is ILLEGAL inside a Server Component in Next 14.** Three.js
   cannot server-render, so every 3D tree must sit behind a client-owned dynamic boundary.

Both are already solved by the template. Use it and you cannot hit either.

Scroll-driven 3D adds a third, and it only bites if you write a scene yourself: **React context
does not cross the `<Canvas>` boundary in R3F v8.** §2 shows how scroll progress reaches a scene
without it.

Versions (frozen, do not change): `three 0.170.0` · `@react-three/fiber 8.18.0` ·
`@react-three/drei 9.122.0` · `@react-three/postprocessing 2.19.1` · `postprocessing 6.39.3` ·
`three-stdlib 2.36.1` · `maath 0.10.8` · React 18.3.1.

---

## 1. Pick a scene that DEPICTS the product, then pick an entry point

### Step 1 — the scene. This is the decision that matters.

An abstract scene fits any company, which is exactly why a page wearing one reads as generated:
a keyboard studio with a glass blob and a rocket company with a glowing sphere are the same
page. **Eighteen of the 28 depict something; if one fits what the site sells, use it.** Fall
back to an abstract mood only when the product is not a thing you can show.

**SUBJECT scenes — check these first, every time.**

| Scene | What you see | Use it when the site sells |
|---|---|---|
| `RocketVehicle` | a launch vehicle: tapered airframe, gridfins, engine cluster, throttling plume and embers | rockets, launch, satellites, aerospace, aviation, drones |
| `GlobeNetwork` | a turning globe of land dots under a lat/long cage, route arcs flying between cities | logistics, shipping, freight, fleets, routes, delivery, telecom, travel, APIs |
| `KeyboardArray` | a modelled 60% mechanical keyboard: sculpted caps, anodised case, underglow | keyboards, keycaps, peripherals, machined hardware, a workshop |
| `DeviceShowcase` | a floating device slab, metal chassis, live procedural UI on the screen | an app, SaaS, a platform, a dashboard, devtools, phones, laptops |
| `CityGrid` | a city block on wet asphalt: towers, lit windows, moving traffic, reflections | property, real estate, construction, architecture, urban planning |
| `DataTowers` | extruded glass columns rising off a mirror plate — a skyline built out of metrics | analytics, metrics, business intelligence, telemetry, observability, AI/ML |

**DOMAIN scenes — twelve industries, each modelled as its own subject.** They exist so a gym, a
bakery and a clinic get three genuinely different pages instead of the same glowing blob in
three brand colours. Each understands its own `variant` strings; the first listed is what it
renders with no variant at all, and an unrecognised value is ignored rather than thrown.

| Scene | What you see | Use it when the site is about | `variant` |
|---|---|---|---|
| `FitnessRig` | a cast-iron kettlebell working an endless rep above a rubber mat, a loaded plate rack behind it | gyms, fitness, personal training, physio, supplements, activewear | `kettlebell` · `barbell` · `plates` |
| `CulinaryTable` | a plated dish on a dark table under a warm overhead, steam rising off it, garnish settling into place | restaurants, bakeries, cafés, chefs, catering, food and drink | `plate` · `bowl` · `board` |
| `FinanceFlow` | a candlestick time series marching left to right, moving-average ribbons carrying travelling pulses above it | fintech, banking, trading, investing, payments, accounting, insurance | `candles` · `ribbon` · `both` |
| `TravelHorizon` | receding flat-shaded low-poly ridges under a sun tracking its arc, the palette warming and cooling as it moves | travel, tours, hotels, resorts, expeditions, the outdoors | `dawn` · `dusk` · `alpine` |
| `AudioWaves` | a radial spectrum analyser built from real geometry — concentric rings of instanced bars around a pulsing core | music, audio, podcasts, labels, festivals, headphones | `radial` · `linear` · `sphere` |
| `FashionFabric` | a large sheet of satin flowing on travelling folds, its sheen sliding across the surface as it unfurls | fashion, apparel, textiles, tailoring, interiors, bedding | `silk` · `linen` · `velvet` |
| `ArchStructure` | a building's structural frame from inside — a colonnade of bays marching away, assembling one bay at a time as light rakes down | architecture, construction, contractors, renovation, interiors | `colonnade` · `truss` · `dome` |
| `EduOrbit` | a stack of books with rings of knowledge orbiting it, the top cover lifting open on its spine | schools, courses, e-learning, tutoring, universities, bootcamps | `library` · `atom` · `graduation` |
| `MedicalHelix` | a DNA double helix turning on its axis, base-pair rungs colour-coded, electron rings orbiting it | healthcare, clinics, dental, pharma, biotech, labs, telehealth | `dna` · `molecule` · `pulse` |
| `GameGrid` | a neon voxel arena: a floor of instanced cubes rolling on a wave under bloom, a bright player voxel running its lap | games, game studios, esports, arcades, streamers | `arena` · `tunnel` · `maze` |
| `EcoBloom` | a plant growing out of the ground — branches recursing outward, leaves unfurling and swaying on the wind | plants, gardens, florists, farming, sustainability, skincare | `sapling` · `vine` · `fern` |
| `LuxuryPrism` | faceted crystal on a polished plinth under a jewellery-counter light rig, glints travelling across the cuts | luxury, watches, jewellery, perfume, spirits, bespoke ateliers | `obelisk` · `cluster` · `facet` |

**ABSTRACT scenes — mood and atmosphere. Only when nothing above fits** (a law firm, a
consultancy, a personal site).

| Scene | What you see | Suits |
|---|---|---|
| `ShaderGradient` | flowing domain-warped colour field, vignetted + grained. Two triangles, one material — the cheapest scene | any · `minimal` · behind heavy copy |
| `FogFloor` | infinite hairline grid dissolving into haze with a few soft distorted solids above it | `product` · `editorial` · text-dense pages |
| `FloatingGrid` | lattice of polished rounded blocks drifting over a mirror floor under studio softboxes | `product` · `kinetic` |
| `GlassBlob` | thick sculpted glass blob refracting coloured glow orbs in a lightformer studio | `product` · premium landing |
| `ParticleGalaxy` | spiral galaxy of up to 16k additive stars, sparkles + deep-field, one bloom pass | `immersive-dark` |
| `EnergySphere` | noise-displaced orb with fresnel rim, plasma veins and a glowing core, lit by a live cube probe | `immersive-dark` |
| `RefractionGems` | slow-tumbling cut gemstones with real BVH refraction, dispersion and caustics | `product` (luxury) · `immersive-dark` |
| `WireframeTerrain` | glowing wireframe landscape undulating over an infinite ground grid | `kinetic` · `immersive-dark` |
| `AuroraWaves` | layered additive aurora curtains rippling over a star field. Lightest animated scene | `editorial` · `immersive-dark` |
| `CursorField` | thousands of GPU points swimming through curl noise, parting around the pointer | `kinetic` · `immersive-dark` · interactive hero |

**Where it goes.** A SUBJECT or DOMAIN scene belongs on a `<Product3D>` pedestal — that stage
exists to show the thing the site sells. Three of the domain scenes are environments rather than
objects and read better as an ambient `<Hero3D>`: `TravelHorizon`, `FashionFabric`, `GameGrid`.
An ABSTRACT scene is always a `<Hero3D>` — or a `<Scene3DBackdrop>` when it is the site's one
idea.

For the six SUBJECT scenes, pick deterministically instead of guessing — `pickSubjectScene()`
encodes them and defers to the art direction's mood pool only when the brief names nothing
showable:

```tsx
import { pickArtDirection, pickSubjectScene } from '@/lib/motion/presets';

const dir = pickArtDirection('kestrel', 'logistics');                        // 'product'
const scene = pickSubjectScene('route planning for delivery fleets', dir, 'kestrel');
// 'GlobeNetwork'.  pickSubjectScene('a neighbourhood bakery', 'editorial', 'crumb')
// matches nothing and falls back to pickScene() — an abstract scene.
```

It returns a `SceneName` — the classic sixteen — so it can never hand back a DOMAIN scene.
`AnySceneName` (from `@/components/three/scene-params`) is the union of both and is what `scene`
accepts; pick a domain name off the table above yourself, and if the build prompt already names
a scene and its `params`, use that verbatim.

Every scene works in **all four** entry points and every one is **scrub-aware**: standing alone
it runs its ambient loop, and given progress (scroll in a story, drag on a product stage) that
loop is blended with a real reveal. You never pick a "story scene" — you pick the scene that
depicts the product, then decide which entry point mounts it.

Every scene also accepts `intensity` (`'subtle' | 'medium' | 'high'`) and `color` (any CSS
colour) when rendered directly, and every one is 100% procedural — no textures, no fonts, no
HDRIs, no network. Layouts come from seeded PRNGs, so SSR/CSR and every rebuild agree.

### Step 3 — `params`: the brand contract every scene accepts

`<Hero3D>`, `<Product3D>`, `<Scene3DStory>` and `<Scene3DBackdrop>` all take a `params` prop, and
it reaches the scene unchanged. One small serialisable object, understood by all 28 scenes,
threaded down to materials, instance counts and animation rates — so a brand does not need a
forked scene.

**Every field is optional, and an absent field reproduces the scene's historical look exactly.**
`resolveSceneParams()` and `scaleMotion()` are written so that "no params" is a bit-for-bit
no-op: a params-aware scene renders the same frame it rendered before it learned about params.

| Field | Values | What it does |
|---|---|---|
| `primary` | any CSS colour string (`'#ff4d00'`, `'tomato'`, `'rgb(255,77,0)'`) | the brand colour, fed to `THREE.Color`. The scene derives its whole palette from it |
| `accent` | any CSS colour string | a second brand colour. Swatches a scene derives by SHIFTING the primary's hue are pulled toward this hue instead; swatches sitting ON the primary hue never move, so the primary stays the primary |
| `background` | any CSS colour string | the canvas clear colour. Omit — the default — and the canvas stays transparent |
| `density` | `'sparse'` · `'normal'` · `'dense'` | the instance/particle budget. Maps onto each scene's existing `intensity` ladder (`subtle`/`medium`/`high`), so it genuinely changes the geometry budget |
| `speed` | `'calm'` · `'normal'` · `'energetic'` | a multiplier on the scene's motion RATES (×0.62 / ×1 / ×1.55), never on its counts |
| `variant` | a scene-specific string | the alternates in the DOMAIN table. Three names are RESERVED across every scene and adjust the whole palette's saturation: `'mono'` (near-greyscale), `'soft'` (muted), `'vivid'` (punched up). An unrecognised value is ignored rather than thrown — a stale param can never blank a hero |
| `look` | `'natural'` · `'cinematic'` · `'noir'` · `'dreamy'` | **the GRADE.** Exposure, a vignette, a colour grade and real depth of field, layered over whatever the scene drew. Omit it (or say `'natural'`) and the render is bit-for-bit what it always was. An unrecognised value degrades to no grade |

**Precedence, deliberately: an explicit prop on the scene (`color`, `intensity`) beats `params`,
and `params` beats the scene's own default.** A page that art-directs one scene by hand is never
overruled by a site-wide brand object.

**`look` in one paragraph.** Depth of field is the strongest cinematic cue a real-time renderer
has, and no scene uses it on its own. `look` adds it — plus exposure and a vignette — **at the
canvas**, which is why one word works on all 28 without a single scene knowing it exists. Choose
it to DESCRIBE what the scene already shows: `'cinematic'` for luxury, product and landscape,
`'noir'` for night and nightlife, `'dreamy'` for wellness and soft-light work. **Leaving it off
is always a good answer** — a grade fighting its own scene is worse than no grade. Its depth of
field is skipped on a low-power device (coarse pointer, ≤4 cores) and on a scene that already
mounts its own `<EffectComposer>` (17 of the 28 do), where the exposure half is skipped too; the
vignette and colour grade still apply, so `look` is never a no-op. Its numbers:
`references/postprocessing-and-grade.md`.

```tsx
<Hero3D
  scene="FitnessRig"
  params={{ primary: '#ff4d00', accent: '#111827', density: 'dense', speed: 'energetic' }}
  className="h-[80vh]"
/>

// Graded and edge to edge: no border, no rounding, the stage runs the full width.
<Product3D
  scene="LuxuryPrism"
  frame="bleed"
  params={{ primary: '#c8a24a', density: 'sparse', speed: 'calm', variant: 'facet', look: 'cinematic' }}
  title="One stone, forty-one facets"
/>

// SAME params as the standing scene (one art direction), DIFFERENT scene (a new chapter).
<Scene3DStory
  scene="EcoBloom"
  params={{ primary: '#ff4d00', accent: '#111827', density: 'dense', speed: 'energetic' }}
  height="400vh"
  steps={[{ title: 'Plant it', description: 'One seed, one square metre.' }]}
/>
```

For a scene you write yourself, `params` arrives on `SceneComponentProps` and is folded with
your own props by `resolveSceneParams()` (see §2 and `components/three/scene-params.ts`). The
returned object is fresh on every call, so **destructure it** and depend on the primitive
fields — putting the object in a `useMemo` dependency array rebuilds geometry every render.
`scene-params.ts` is deliberately three.js-free (every page imports `Hero3D`, which imports it);
the `THREE.Color` half lives in `scene-params-three.tsx`, which only lazily-loaded scenes import.

### Step 2 — the entry point. Four, and none of them is a hand-written `<Canvas>`.

| Entry point | Whose timeline drives it | Reach for it when |
|---|---|---|
| `<Product3D scene="…">` | **its own**, plus **the pointer** — dragging the stage plays the scene's reveal | the scene is a SUBJECT scene. The object IS the section: centre stage, nothing painted over it, copy set around it |
| `<Hero3D scene="…">` | **its own** — the scene loops forever on its internal clock | the scene is ABSTRACT: an ambient brand moment behind hero copy |
| `<Scene3DStory scene="…" steps={…}>` | **the scroll** — the scene advances as the reader advances, and reverses when they scroll back | the BRIEF has a sequence to explain: a process, a journey, a product story. No sequence in the brief ⇒ no story section |
| `<Scene3DBackdrop scene="…">{page}</…>` | **the whole document's scroll** — the scene is pinned behind every section from the first pixel to the last | the scene is the site's ONE idea and there is no film |

The mental model in one line: **a product scene is the subject, a hero scene is the backdrop, a
story scene is DRIVEN by the scroll and reverses when the user scrolls back, and a backdrop scene
IS the page.**

**Page budget: ONE of `<Hero3D>` / `<Product3D>` / `<Scene3DBackdrop>`, plus at most one
`<Scene3DStory>`.** The hero, the product stage and the backdrop are the same slot — a page never
has two of them, and never two of any one. Two standing scenes means two WebGL contexts, two RAF
loops and neither one reading as *the* moment. If a page uses a stage **and** a story, give the
story a **different** scene so it reads as a new chapter rather than a repeat.

### Step 2b — `frame`: how much of the page the scene gets

`<Hero3D>`, `<Product3D>` and `<Scene3DStory>` each take `frame`, and it is the difference
between a canvas that reads as a component ON the page and one that reads as the page's surface.

| `frame` | What changes |
|---|---|
| `'card'` (default) | nothing at all — the measured, bordered, rounded block each entry point has always drawn |
| `'bleed'` | no border, no rounding, no panel; edge to edge and taller. `Hero3D` fills the viewport (`h-screen`, no `min-h-[420px]`), `Product3D`'s `center` stage breaks out of the container while the copy stays measured, `Scene3DStory` fills the pinned viewport and sets the chapters OVER it on a scrim |

`'bleed'` is a commitment, not an upgrade. It needs **short** copy — a headline and a CTA, not
three paragraphs — and it wants to sit **outside** any `container mx-auto px-6`, or it is
edge-to-edge everywhere except the edges. A section with real reading to do is better served by
`'card'`. Neither is a house rule: pick from the brief, like every other structural decision.

### `<Product3D>` — the object as the subject

The counterpart to `<Hero3D>`, and the inversion is the whole point. A hero uses the scene as
wallpaper: headline on top, poster gradient behind. `<Product3D>` gives the object the frame, a
border and real height (60–80vh), retires the poster the instant the scene paints, and makes the
words wait their turn beside or underneath. Nothing is ever laid over the product.

```tsx
// app/page.tsx — stays a SERVER Component. No 'use client' here.
import { Product3D } from '@/components/three/Product3D';

export default function Page() {
  return (
    <Product3D
      scene="KeyboardArray"
      eyebrow="TR-87 · Tactile"
      title="Machined from one billet"
      description="A 75% board with a gasket mount, hot-swap sockets and a 6.4 mm brass weight."
      highlights={[
        { label: 'Switch travel', value: '3.4 mm' },
        { label: 'Actuation', value: '45 g' },
        { label: 'Polling', value: '1000 Hz' },
        { label: 'Weight', value: '1.9 kg' },
      ]}
      ariaLabel="Aluminium mechanical keyboard, lit from above"
    />
  );
}
```

### `Product3DProps`

| Prop | Default | Notes |
|---|---|---|
| `scene` | `'ShaderGradient'` | pick a SUBJECT or DOMAIN scene — this stage exists to show the product |
| `params` | — | the brand object (§1 step 3): `primary` `accent` `background` `density` `speed` `variant` `look`. All optional; omit it and the scene wears its own designed look |
| `frame` | `'card'` | `'bleed'` drops the pedestal's border, rounding and panel; in `layout="center"` the stage also breaks out of the container. §1 step 2b |
| `title` | — | the section heading, rendered as an `<h2>`. Keep the page's `<h1>` above it if this opens the page |
| `eyebrow` | — | small uppercase kicker above the title |
| `description` | — | one or two sentences, set under (center) or beside (split) the object — never over it |
| `highlights` | — | `{ label, value }[]` spec callouts. Four reads best in `center`, two or four in `split`. `value` is set large, so keep it to a number and its unit |
| `layout` | `'center'` | `'center'` = object centre stage, copy above and below; `'split'` = object beside the copy |
| `interactive` | `true` | drag-to-turn on a fine pointer. Already off on touch and under reduced motion |
| `ariaLabel` | — | omit = decorative (`aria-hidden`); provide = `role="img"`. Name the product here — the stage is not decoration |
| `posterVariant` | `'brand'` | `'brand'` · `'dark'` · `'light'` |
| `className` | — | **no height class** — the stage sizes itself. It renders its own `<section>` and container |

It takes **no `children`**: the copy is props. It takes no `id` either — wrap it in a
`<div id="…">` if a nav link points at it.

**Drag-to-turn is not `<OrbitControls>`.** The scene owns its `<Canvas>`, so progress is the one
channel that crosses the boundary — the drag plays the *same* choreography the scroll plays in a
`<Scene3DStory>`: a real camera move on a real scene graph, not a CSS transform on the canvas.
`<OrbitControls>` swallows wheel events and traps the user on any scrolling page.

### `<Hero3D>` — the ambient brand moment

```tsx
// app/page.tsx — stays a SERVER Component. No 'use client' here.
import { Hero3D } from '@/components/three/Hero3DLoader';

export default function Page() {
  return (
    <Hero3D scene="ParticleGalaxy" eager posterVariant="dark" className="h-[85vh]">
      <div className="flex h-full items-center justify-center">
        <h1 className="text-6xl font-semibold text-foreground">Sound, in motion</h1>
      </div>
    </Hero3D>
  );
}
```

```tsx
// Mid-page: omit `eager` so the three.js chunk only downloads when the user scrolls near it.
<Hero3D scene="FogFloor" ariaLabel="Endless fog-lit plane" className="h-[60vh]" />
```

### `Hero3DProps`

| Prop | Default | Notes |
|---|---|---|
| `scene` | `'ShaderGradient'` | any `AnySceneName` — one of the 28 names above |
| `params` | — | the brand object (§1 step 3): `primary` `accent` `background` `density` `speed` `variant` `look`. All optional |
| `frame` | `'card'` | `'bleed'` swaps `h-[70vh] min-h-[420px]` for a full `h-screen`, edge to edge. §1 step 2b |
| `className` | `h-[70vh] min-h-[420px] w-full` | **always set a height here** |
| `ariaLabel` | — | omit = decorative (`aria-hidden`); provide = `role="img"` |
| `ambient` | scene decides | `true` = `frameloop="always"`, `false` = on demand |
| `poster` | `<Poster variant={posterVariant} />` | replaces the code-drawn fallback |
| `posterVariant` | `'brand'` | `'brand'` · `'dark'` · `'light'` |
| `eager` | `false` | skip the scroll gate — above-the-fold hero only |
| `rootMargin` | `'200px'` | how early the scroll gate fires |
| `children` | — | overlay content (headline, CTA), rendered above the canvas |

Copy overlaid on a hero needs a scrim
(`bg-gradient-to-r from-background via-background/85 to-transparent`) to stay readable. A
`<Product3D>` stage never gets one — the clear view *is* the section.

### `<Scene3DBackdrop>` — the scene as the page's surface

The fourth entry point, and the only one that is not a section. It takes **the whole page body**
as its children and pins the scene behind all of it in a `fixed inset-0` layer; the document's own
scroll from the very top to the very bottom scrubs the scene from its first pose to its last while
the content travels over it. It is the 3D twin of `<ScrollVideoBackground>` in
`components/media/`, deliberately down to the prop names.

```tsx
// app/page.tsx — stays a SERVER Component. Scene3DBackdrop owns the client boundary.
import { Scene3DBackdrop } from '@/components/three/Scene3DBackdrop';

export default function Page() {
  return (
    <Scene3DBackdrop scene="CityGrid" params={{ primary: '#7dd3fc', look: 'noir' }}>
      <section className="flex min-h-screen flex-col justify-end px-6 pb-24">…hero…</section>
      <section className="bg-background px-6 py-24">…features, on a solid panel…</section>
      <footer className="bg-background px-6 py-16">…</footer>
    </Scene3DBackdrop>
  );
}
```

| Prop | Default | Notes |
|---|---|---|
| `scene` | `'ShaderGradient'` | any of the 28 — the document scroll reaches it through the SAME progress channel a `<Scene3DStory>` uses, so every scene is already scrub-aware here |
| `params` | — | the brand object (§1 step 3). `look` matters more here than anywhere: this canvas IS the page, so its grade is the page's grade |
| `children` | — | **the whole page.** Sections render inside, unchanged |
| `overlay` | `'soft'` | scrim between the scene and the content: `'none'` · `'soft'` · `'strong'` — the same three names and values as `<ScrollVideoBackground>` |
| `ariaLabel` | — | omit = decorative (`aria-hidden`); provide = `role="img"` |
| `posterVariant` | `'brand'` | also the entire picture under `prefers-reduced-motion` |
| `className` / `contentClassName` | — | wrapper / content layer. **Never `overflow-*`** on either |

**THE SECTION CONTRACT is the same table as the film's**: the scene is behind everything, so each
section chooses for itself whether it shows it — transparent = the scene at full strength,
`bg-background/70 backdrop-blur` = softened behind the copy, `bg-background` = no scene at all.
Every section solid hides the scene; none of them solid is unreadable by the third paragraph.

Reach for it when the 3D is the site's one idea — including most B2B and SaaS briefs, where the
media planner correctly answers "no video". Reach for `<Hero3D>` or `<Product3D>` when the 3D is
one moment inside an otherwise normal page. **It is an option, not a page shape**: it does not
decide what sections the site has.

**When the build has BOTH footage and a 3D idea, compose them — film outside, scene inside:**

```tsx
<ScrollVideoBackground src="/media/hero" ariaLabel="A coastal road at dusk">
  <Scene3DBackdrop scene="LuxuryPrism" params={{ look: 'cinematic' }}>
    {/* the whole page */}
  </Scene3DBackdrop>
</ScrollVideoBackground>
```

The film is the ENVIRONMENT — a real place, filmed, under a real camera — and the scene is
geometry travelling through it. Pass nothing extra: the film announces itself and the scene layer
drops its own poster and scrim so it composites over the footage instead of covering it. Set
`overlay` on the FILM (the scene's is suppressed), and keep the SCENE SPARSE — a scene that fills
the frame hides the film that was paid for.

**That snippet is the whole contract.** Do not open `ScrollVideoBackground.tsx`,
`Scene3DBackdrop.tsx` or `ScrollVideoFrames.tsx` to verify it — they are frozen and fully
specified here. A build that reads them instead of writing its page runs out of time.

Two hard rules. **At most one of each** — never two films and never two 3D backdrops, and never a
`<Hero3D>` / `<Product3D>` nested inside a backdrop (that is a second WebGL context for one
picture). And **no `overflow-hidden`, `transform`, `filter` or `contain` on any ancestor**: the
first breaks sticky for every section inside, and the rest retarget the fixed layer's containing
block, which makes the "backdrop" scroll away with the page.

Under `prefers-reduced-motion` it renders the poster only — no canvas, no three.js chunk
requested. That is the honest reading of "reduce motion" when the motion is a full-viewport
scroll-driven render, and it matches what `<ScrollVideoBackground>` does with its film.

---

## 2. `<Scene3DStory>` — scroll-driven 3D

`<Hero3D>` gives you an object that moves and `<Product3D>` gives you one the *pointer* moves.
`<Scene3DStory>` gives you an object the **reader** moves: a tall section that pins the canvas,
scrubs the scene with the scroll, and cross-fades a column of chapters beside it. Scroll down and the camera flies in; scroll back up and it flies
back out. That reversibility is the whole feature — it is what separates a 3D *experience* from
a 3D ornament.

```tsx
// app/page.tsx — still a SERVER Component. No 'use client' here either.
import { Scene3DStory } from '@/components/three/Scene3DStory';

export default function Page() {
  return (
    <Scene3DStory
      scene="ParticleGalaxy"
      eyebrow="How a launch works"
      title="From ignition to orbit"
      ariaLabel="A galaxy of particles drawing inward as the launch proceeds"
      posterVariant="dark"
      height="400vh"
      steps={[
        { title: 'T-0: Ignition', description: 'Nine engines light in staggered pairs.' },
        { title: 'Max Q', description: 'Peak aerodynamic pressure, eighty seconds in.' },
        { title: 'Stage separation', description: 'The booster flips and burns back to the pad.' },
      ]}
    />
  );
}
```

### `Scene3DStoryProps`

| Prop | Default | Notes |
|---|---|---|
| `steps` | **required** | the chapters, in order. `{ title, description }` each. As many as the sequence in the brief actually has — no required count. Two to six fit the runway comfortably; past six the section outstays its welcome |
| `scene` | `'ShaderGradient'` | any of the 28 — all of them are scrub-aware. Give it a *different* scene from the page's `<Hero3D>` / `<Product3D>` |
| `params` | — | the brand object (§1 step 3). Give the story the SAME params as the page's standing scene so the two read as one art direction |
| `height` | `${(steps.length + 1) * 100}vh` | the scroll runway. Longer = slower and more cinematic, shorter = snappier |
| `eyebrow` | — | small uppercase label above the heading |
| `title` | — | section heading, rendered once above the chapters |
| `ariaLabel` | — | omit = decorative canvas (`aria-hidden`); provide = `role="img"` |
| `posterVariant` | `'brand'` | `'brand'` · `'dark'` · `'light'` — the fallback behind the canvas |
| `reverse` | `false` | canvas on the left, chapters on the right. Ignored under `frame="bleed"` |
| `frame` | `'card'` | `'bleed'` fills the pinned viewport with the canvas and sets the chapters over it on a scrim, single column. Needs short chapters. §1 step 2b |
| `className` | — | **do not put a height here** — `height` owns the runway |

No `eager` and no `rootMargin`: the section is mid-page by definition, so the three.js chunk
always loads on approach. It takes **no `children`** either — unlike `<Hero3D>` it is not a
wrapper, the chapters *are* the content.

### When to reach for it instead of `<Product3D>` / `<Hero3D>`

| The section is… | Use |
|---|---|
| the product itself, shown — the thing the site sells, centre stage | `<Product3D>` (a SUBJECT scene) |
| the first thing on the page — one headline over one moving image | `<Hero3D>` with `eager` and overlay `children` |
| "how it works" · "our process" · a timeline · a launch sequence · a spec walkthrough | `<Scene3DStory>` |
| a mid-page ambient panel behind copy, with nothing to explain | `<Hero3D>` without `eager` |
| a sequence to tell, but the tier is not 3D (or the motion budget is `subtle`) | `<StickyScrollSection>` — same pinning, DOM content instead of a canvas |

Reach for a story when the page has something genuinely **sequential** to say. Three chapters
that all say the same thing are worse than a static band: the scrub only earns its runway if
each beat is new information.

Guarantees you must not rebuild (§3): the three.js chunk stays off the initial paint; no WebGL,
a thrown scene or a still-loading chunk all fall back to the poster; the canvas is on-demand and
`aria-hidden` unless you name it; and `prefers-reduced-motion` drops the pin, laying the
chapters out as a plain two-column section with the scene on one fully-formed frame.

### How a scene reads the scroll — reference, not a licence to write one

All 28 shipped scenes already implement this, which is why any of them can be dropped into a
`<Scene3DStory>`, a draggable `<Product3D>` stage or a plain hero and behave correctly in all
three: they feed through the same progress channel. **You do not need to write any of this** —
the catalogue is frozen (§3) and there is no scene for you to author. It is documented so that
reading a shipped scene makes sense, and so the `progress === null` rule below is legible when
you are choosing between the entry points.

**Why the plumbing looks odd:** `<Canvas>` mounts its **own React reconciler**, and React context
does **not** cross that boundary in R3F v8. A `useContext` call from inside the canvas reads the
default value — `null` — no matter which provider wraps the scene. So progress is read *outside*
the canvas, in the scene component itself, and handed *in* as a plain prop.

```tsx
'use client';
import * as React from 'react';
import * as THREE from 'three';
import { useFrame } from '@react-three/fiber';
import type { MotionValue } from 'motion/react';

import { R3FCanvas } from '@/components/three/R3FCanvas';
import type { SceneComponentProps } from '@/components/three/Hero3DLoader';
import {
  useSceneProgress,
  useProgressReader,
  useInvalidateOnProgress,
  progressTo,
} from '@/components/three/scene-progress';

export default function MyScene({ ariaLabel, ambient, poster, onReady, className }: SceneComponentProps) {
  const progress = useSceneProgress();                  // OUTSIDE the canvas — correct
  return (
    <R3FCanvas
      className={className}
      poster={poster}
      onReady={onReady}                                  // MANDATORY — retires the poster
      ambient={ambient}
      camera={{ position: [0, 0, 8], fov: 45 }}
      {...(ariaLabel ? { ariaLabel } : {})}
    >
      <Contents progress={progress} />                   {/* INSIDE — receives it as a prop */}
    </R3FCanvas>
  );
}

function Contents({ progress }: { progress: MotionValue<number> | null }) {
  const mesh = React.useRef<THREE.Mesh>(null);
  const readProgress = useProgressReader(progress);      // stable getter, zero re-renders
  useInvalidateOnProgress(progress);                     // repaints an on-demand canvas while scrolling

  useFrame((state, delta) => {
    const p = readProgress();                            // 0..1 in a story, 0 standing alone
    state.camera.position.z = progressTo(p, 8, 3);       // the scroll flies the camera in
    if (!mesh.current) return;
    mesh.current.rotation.y += delta * 0.2 * (1 + p * 2); // ambient loop, amplified by the scroll
    mesh.current.scale.setScalar(progressTo(p, 1, 1.35)); // …plus one non-rotation change
  });

  return (
    <mesh ref={mesh}>
      <icosahedronGeometry args={[1.4, 4]} />
      <meshStandardMaterial color="#8ab4ff" roughness={0.2} metalness={0.85} />
    </mesh>
  );
}
```

Helpers, all in `components/three/scene-progress.ts`:

| Helper | Where it may be called | What it does |
|---|---|---|
| `useSceneProgress()` | scene component, **outside** its own canvas | the surrounding story's progress, or `null` when standalone |
| `useProgressReader(progress)` | inside the canvas | a stable `() => number` — read it in `useFrame` without subscribing React to it |
| `useInvalidateOnProgress(progress)` | inside the canvas (it uses `useThree`) | renders one frame per progress change, so a `demand` canvas tracks the scroll |
| `clampProgress(v)` | anywhere | 0..1 and NaN-safe |
| `progressTo(v, from, to)` | anywhere | map progress onto a band — `progressTo(p, 8, 2)` dollies z from 8 to 2 across the section |
| `stepProgress(v, n)` | anywhere | `{ index, local }` — run a per-chapter beat instead of one long sweep |

The contract every shipped scene already implements, and every one of these is load-bearing:

1. **`onReady` is forwarded** to `<R3FCanvas onReady={onReady}>`. Without it the poster behind
   the canvas never retires and its gradient bleeds through the finished render. It is already on
   `SceneComponentProps`, which every catalogue scene accepts.
2. **Call `useInvalidateOnProgress(progress)` inside the canvas.** A non-ambient scene runs
   `frameloop="demand"`: it renders once and then sleeps. Without this it freezes on frame one
   and never responds to the scroll at all — no error, no warning, just a dead canvas.
3. **`progress === null` means standalone** — a plain `<Hero3D>`, or a `<Product3D>` whose drag
   is off (touch, reduced motion). Behaviour must be identical to today's hero: write every
   progress-driven term so that `p = 0` cancels out exactly.
4. **Blend, don't switch.** Progress modulates the ambient motion, it never replaces it. A scene
   that stops looping the moment it enters a story looks broken at both ends of the runway.
5. **Never `setState` in `useFrame`** (§6). Mutate refs and uniforms only; build geometry and
   typed arrays in `useMemo`.
6. **Reduced motion wins**, exactly as the scene handles it today: a static, fully-formed,
   still-visible frame.
7. **Clamp.** Use `clampProgress` wherever a value could leave the band, and never divide by zero
   — one NaN in a position buffer blanks the whole scene.
8. **Type it `MotionValue<number> | null`** (`import type { MotionValue } from 'motion/react'`).
   Strict TypeScript must pass.
9. **Offline still applies** (§4): no new deps, no remote assets, no `<Environment preset>`, no
   drei `<Text>`, no `useGLTF` / `useTexture`.

**Make the scrub worth the runway.** A reviewer must be able to scroll and *see* the scene
change — which is a reason to pick a scene whose motion suits the story, and to give the story
only as many chapters as it genuinely has. The shipped scenes already do the work: they dolly in
while bands multiply, gems part, terrain amplifies, curtains shift hue. Choose the one whose
change means something for this brief, and remember the end state is read as often as the start,
because half the audience scrolls it backwards.

---

## 3. Why you must never write your own `<Canvas>`

### The SSR 3-file pattern

```
app/page.tsx                        SERVER component — renders <Product3D /> / <Hero3D /> / <Scene3DStory /> / <Scene3DBackdrop />, no 'use client'
components/three/Hero3DLoader.tsx   'use client' — owns next/dynamic({ ssr: false }) + the poster
components/three/Product3D.tsx      'use client' — the pedestal section; mounts scenes through that same loader
components/three/Scene3DStory.tsx   'use client' — the pinned section; mounts scenes through that same loader
components/three/Scene3DBackdrop.tsx 'use client' — the page-wide fixed layer; same loader again
components/three/scenes/X.tsx       the R3F tree — mounted only in the browser
```

In Next 14, `next/dynamic` with `ssr: false` **throws at build time inside a Server Component**
("`ssr: false` is not allowed with `next/dynamic` in Server Components"). The dynamic call must
live in a file that has `'use client'` at the top. `Hero3DLoader.tsx` is that file. Page files
stay Server Components — which is what keeps metadata, streaming and the RSC payload intact.

If you write your own `const Scene = dynamic(() => import('./Scene'), { ssr: false })` in
`app/page.tsx`, the build fails. If you drop `ssr: false`, three.js tries to server-render and
you get `ReferenceError: window is not defined` / `document is not defined`.

### What `R3FCanvas` already guarantees (so you don't rebuild it badly)

All four entry points mount scenes through the same lazy + poster path, ending in `R3FCanvas`.
That wrapper is the only place WebGL boilerplate lives, and it handles all of this:

- **WebGL availability probe** (`webglAvailable()`), client-side only → falls back to `<Poster>`
  instead of a blank rectangle. SSR always renders the poster, so there is never an empty frame.
- **DPR clamping** — `[1, 2]` normally, `[1, 1.5]` for ambient scenes. Uncapped DPR on a 3× phone
  is a 9× fill-rate bill and the classic cause of a hero that kills the framerate.
- **`frameloop`** — `'always'` for ambient scenes, `'demand'` otherwise (renders only when
  something invalidates). Reduced motion downgrades ambient to a single static frame.
- **Context-loss recovery** — `webglcontextlost` is `preventDefault`-ed (without that the browser
  never restores it), the poster is shown, and the canvas remounts on `webglcontextrestored`.
  All three listeners are removed on cleanup, which matters because StrictMode double-invokes
  effects.
- **Error boundary** — a scene that throws while rendering shows the poster instead of taking
  the whole page down.
- **Canvas ARIA** — decorative by default (`aria-hidden`, `tabIndex = -1`); pass `ariaLabel` to
  expose it as `role="img"`.
- **Scene-ready flag** — sets `window.__SCENE_READY__ = true` and `data-scene-ready="true"` on
  the canvas on the first frame that reaches the GPU. Verification polls this.
- **Lazy mounting without layout shift** — `Hero3D` reserves space with `content-visibility:
  auto` + `contain-intrinsic-size` and gates the three.js chunk on an IntersectionObserver;
  `Scene3DStory` does the same through `height`. `Scene3DBackdrop` mounts immediately, still
  behind the same `ssr: false` import, so three.js is never in the initial page bundle.
- **The grade (`params.look`)** — exposure, vignette, colour grade and depth of field, applied
  HERE rather than in any scene: an entry point publishes `params.look` on `SceneLookProvider`
  (`components/three/scene-look.ts`) and `R3FCanvas` reads it back. Absent look = the exact render
  the canvas always made. Never mount a second `<EffectComposer>` in a canvas that already has one.

### Do NOT write your own scene

> [!warning] The catalogue is frozen, and this is the rule with the most evidence behind it.
> A build asked to depict a car workshop found no workshop scene, wrote its own
> `components/three/scenes/VantageWorkshop.tsx` over six edits, and edited `scene-params.ts` and
> `Hero3DLoader.tsx` to register it. The result was hand-written WebGL that looked hand-written,
> in place of the footage that was meant to carry the page.

**There is no scene for every subject, and there does not need to be.** Eighteen of the 28 scenes
depict something; the other ten are abstract on purpose. When nothing matches your subject
exactly, the answer is the **closest scene, branded**, never a new one:

```tsx
// No "workshop" scene exists. This is right — not a reason to write one.
<Scene3DBackdrop
  scene="CityGrid"
  params={{ primary: '#e2510a', background: '#0a0a0b', look: 'noir', density: 'sparse' }}
>
```

`params` is what makes two brands with the same scene look nothing alike: `primary` / `accent` /
`background` set the palette, `look` sets the grade (exposure, vignette, depth of field),
`density` and `speed` set the mood, and `variant` picks the scene's own alternate form. An
abstract scene in the right palette and grade reads as deliberate art direction. A hand-authored
scene reads as broken, every time — and it costs you the build time you needed for the page.

So: **do not create anything under `components/three/scenes/`, do not add an entry to
`scene-params.ts` or `Hero3DLoader.tsx`, and do not hand-write geometry, materials, shaders or a
`<Canvas>`.** If the subject genuinely cannot be depicted, that is a signal the page should carry
it with a **scroll film** or photography instead — not with 3D you invented.

---

## 4. THE OFFLINE TABLE — banned APIs and what to use instead

**Read this before typing any drei import.** Offline, each left-hand API issues an HTTP request
that never resolves. React `<Suspense>` has no timeout, so the fallback stays forever: **a
silent blank screen with a green build and a clean console.** There is no error to debug. That
is why these are banned outright, not "used carefully".

| Banned (fetches remotely) | What it fetches | Use instead |
|---|---|---|
| `<Environment preset="city" \| "studio" \| …>` | HDRI from the pmndrs CDN | `<Environment>` with `<Lightformer>` **children** and **no `preset`/`files`** — procedural studio lighting. Or `<CubeCamera>` for live reflections. Or plain lights + `<ContactShadows>` |
| `useEnvironment({ preset })` | same HDRI CDN | same as above |
| `<Environment files="/hdr/x.hdr">` | a file that does not exist | same as above (there are **no asset files** in this template) |
| `useMatcapTexture()` | matcap PNG from a GitHub CDN | `<meshStandardMaterial>` / `<meshPhysicalMaterial>` with real lights, or a hand-written `ShaderMaterial` |
| `useNormalTexture()` | normal-map PNG from a CDN | procedural normals in a shader, or `MeshDistortMaterial` / `MeshWobbleMaterial` for surface interest |
| drei `<Text>` (no local font) | Inter/Roboto woff from a CDN | **Render text in the DOM** — over the canvas (`<Hero3D>{children}</Hero3D>`) or beside it (a `<Scene3DStory>` chapter). Crisper, selectable, accessible, free |
| `<Text3D>` / `useFont()` | a typeface JSON | same — DOM text over the canvas. There is no local font JSON to point at |
| `useGLTF()` / `<Gltf>` | the model URL **and** draco/meshopt decoders from `gstatic.com` | Build the form procedurally: `icosahedronGeometry`, `torusKnotGeometry`, `RoundedBoxGeometry` (three-stdlib), `<Instances>`, or a displaced plane/sphere in a vertex shader. Every shipped scene does this |
| `useTexture()` / `useKTX2()` | image / KTX2 files | `<GradientTexture>` (drei, code-only), a `DataTexture` built in `useMemo`, or a fragment shader |
| `useVideoTexture()` | a video file | a shader-animated material |
| `<Cloud>` / `<Clouds>` | `cloud.png` from a CDN — `Cloud` calls `useTexture(CLOUD_URL)` and a bare `<Cloud>` auto-wraps in `<Clouds>`, so even one standalone cloud fetches | additive `<Sparkles>` for drifting motes, or a shader plane (soft noise in the fragment shader) for volume and haze |
| `useCubeTexture()` | 6 cube-face images | `<CubeCamera>` (renders the live scene) or a code-built equirect `DataTexture` |
| `useFBX` / `useOBJ` / any loader with a URL | the asset | procedural geometry |
| `<Html>` pointing at a remote iframe/img | that URL | local DOM only |
| `next/font/google`, any `<link>` to a font/CSS CDN, any runtime `fetch()` | anything | nothing — offline means offline |

**How `EnergySphere` and `RefractionGems` get real reflections with zero files:** they build a
small equirectangular `DataTexture` in code, bind it as the scene background only while a
`<CubeCamera>` probe renders, and use the resulting cube map on the material. Copy that pattern
rather than reaching for an HDRI.

**Allowed shape of `<Environment>`:**

```tsx
// ✅ procedural studio — no preset, no files, only Lightformer children
<Environment resolution={256}>
  <Lightformer form="rect" intensity={2} position={[0, 4, -6]} scale={[10, 6, 1]} color="#ffffff" />
  <Lightformer form="circle" intensity={4} position={[-4, 1, 2]} scale={3} color="#6d5efc" />
</Environment>

// ❌ hangs forever, silently
<Environment preset="city" />
```

---

## 5. The SAFE, zero-fetch drei inventory

Everything here is code-only and verified safe offline.

**Layout / staging:** `Float` · `Center` · `Bounds` · `Backdrop` · `Stage`*
(*only without an `environment` preset — pass `environment={null}` and light it yourself).

**Atmosphere:** `Sparkles` · `Stars` · `Sky` · `Grid` · `GradientTexture`.
(`Cloud` / `Clouds` are NOT here — they load a CDN texture. See the banned table above.)

**Lighting & shadows:** `Environment` **with `Lightformer` children only** · `Lightformer` ·
`ContactShadows` · `AccumulativeShadows` + `RandomizedLight` · `SoftShadows` · `Caustics` ·
`CubeCamera`.

**Materials:** `MeshTransmissionMaterial` (thick glass) · `MeshDistortMaterial` ·
`MeshWobbleMaterial` · `MeshReflectorMaterial` (mirror floor) · `MeshRefractionMaterial`
(gemstones, needs a cube map — use `CubeCamera`) · `PointMaterial` · `shaderMaterial()` helper.
`MeshPhysicalMaterial` here supports `clearcoat` · `transmission` · `thickness` ·
`attenuationColor` · `ior` · `dispersion` · `iridescence` · `sheen` · `anisotropy` (verified
against `@types/three@0.170`). Which NUMBERS make a surface read as glass, brushed metal, car
paint, satin or a gemstone — and the `<Lightformer>` rigs that light them —
`references/materials-and-light.md`.

**Line / edge:** `Edges` · `Outlines` · `Wireframe` · `Line` · `QuadraticBezierLine`.

**Geometry & perf:** `RoundedBox` · `Instances` + `Instance` · `Merged` · `Bvh` · `Detailed`
(LOD) · `AdaptiveDpr` · `AdaptiveEvents` · `PerformanceMonitor` · `Preload`.

**Misc:** `Html` (DOM inside the scene — local content only) · `useCursor` · `useAspect` ·
`OrbitControls` (safe offline, but wrong on a scrolling page — `<Product3D>`'s drag is how a
scene becomes interactive here; see §6) · `PerspectiveCamera` / `OrthographicCamera`.

**Postprocessing** — the installed set of `@react-three/postprocessing` 2.19.1, verified
against `node_modules` and all code-only: `EffectComposer` + `Bloom` · `SelectiveBloom` (with
`Selection` / `Select`) · `GodRays` · `DepthOfField` · `Autofocus` · `TiltShift` · `N8AO` ·
`SSAO` · `ToneMapping` · `HueSaturation` · `BrightnessContrast` · `ColorAverage` · `Sepia` ·
`Vignette` · `Noise` · `ChromaticAberration` · `Scanline` · `DotScreen` · `Pixelation` ·
`ASCII` · `Glitch` · `ShockWave` · `Outline` · `SMAA` · `FXAA`. `LUT`, `Texture`, `Water` and
`LensFlare` each want an image file, so they are banned exactly like everything in §4, and
`SSR` needs a normal pass and is far too expensive.

**One `<EffectComposer>` per canvas**, and prefer one or two effects: each is a full-screen pass.
A mounted composer forces `gl.toneMapping = NoToneMapping`, so a scene that owns a composer and
wants the canvas's ACES back must add `<ToneMapping mode={ToneMappingMode.ACES_FILMIC} />`
(from `postprocessing`) as its LAST child. Per-effect parameters, ordering, selective bloom and
cost: `references/postprocessing-and-grade.md`.

**Also available:** `three-stdlib` (`RoundedBoxGeometry`, `MeshSurfaceSampler`, …) and
`maath` (`maath/random`, `maath/easing`) — both pure computation, no I/O.

---

## 6. Performance & crash guardrails

### Never `setState` in `useFrame`

A `setState` per frame re-renders the React tree 60×/second and will lock the tab. Mutate refs.

```tsx
// ❌ kills the page
useFrame((_, delta) => setRotation((r) => r + delta));

// ✅ mutate the object directly
const mesh = React.useRef<THREE.Mesh>(null);
useFrame((_, delta) => {
  if (!mesh.current) return;
  mesh.current.rotation.y += delta * 0.4;
});
```

The same applies to `useEffect` chains driven by frame data, and to zustand/context writes.

### `useMemo` every geometry, material, texture, array

Creating them inline means a **new GPU allocation on every render** — the classic R3F memory
leak. Anything that touches the GPU gets memoised (or is declared as a JSX child element, which
R3F caches for you).

```tsx
const geometry = React.useMemo(() => new THREE.IcosahedronGeometry(1.4, 6), []);
const positions = React.useMemo(() => fillFromSeededRng(new Float32Array(count * 3)), [count]);
```

### DPR, frameloop and `invalidate()`

- `R3FCanvas` clamps DPR (`[1,2]`, or `[1,1.5]` ambient). Never pass an uncapped `dpr`.
- `frameloop="demand"` renders only when something invalidates — correct for a static or
  interaction-driven scene, and it takes the GPU to ~0% when idle.
- Under `demand`, after mutating anything outside a `useFrame` (a pointer handler, a resize,
  a prop change) call `invalidate()` from `useThree()` or the frame will never be drawn.
- `useFrame` itself auto-invalidates, so a scene that animates continuously should declare
  `ambient` and let the wrapper set `frameloop="always"`.
- A scene being scrubbed by a `<Scene3DStory>` is that same rule in disguise: scroll progress
  changes outside the loop, so `useInvalidateOnProgress(progress)` (§2) is what keeps a `demand`
  canvas tracking the scroll instead of freezing on its first frame.

### Instancing over many meshes

Keep it around **≤1000 draw calls**; a few hundred is a healthier target. 30 separate `<mesh>`
elements = 30 draw calls; one `<Instances>` with 30 `<Instance>` children = **one**.
`FloatingGrid` renders up to 35 blocks in a single call this way. For tens of thousands use one
`<points>` with a custom shader (`ParticleGalaxy`, `CursorField`) so the per-particle work is on
the GPU, not in a JS loop — `references/shader-recipes.md` §4.

### Raycasting

Pointer events raycast against every mesh, every move. Wrap an interactive subtree in `<Bvh>`
for accelerated raycasting, and set `raycast={() => null}` on purely decorative meshes so they
are skipped entirely.

### Dispose on unmount

R3F disposes objects it created from JSX. Anything **you** created imperatively — a memoised
geometry/material, a `DataTexture`, a render target, an event listener, a `ResizeObserver` — is
yours to clean up:

```tsx
React.useEffect(() => () => {
  geometry.dispose();
  material.dispose();
  texture.dispose();
}, [geometry, material, texture]);
```

Missing this across route changes is how a site ends up with five leaked WebGL contexts and the
browser's "too many active contexts" warning.

### Determinism — no `Math.random()` / `Date.now()` during render

Non-deterministic render values cause hydration mismatches and make the composition change on
every rebuild. Every shipped scene uses a seeded **mulberry32** PRNG or `stableHash()` from
`@/lib/motion/presets`. Do the same:

```tsx
function makeRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
```

Time-based animation is fine — read it from `useFrame((state) => state.clock.elapsedTime)`,
which only runs in the browser.

### Reduced motion

Every scene must render a **fully-formed still frame** under `prefers-reduced-motion`, never a
blank canvas and never a hidden one:

```tsx
'use client';
import { usePrefersReducedMotion } from '@/components/three/usePrefersReducedMotion';

const reduced = usePrefersReducedMotion();
useFrame((state) => {
  if (reduced) return;               // hold the pose, keep it visible
  mesh.current.rotation.y = state.clock.elapsedTime * 0.2;
});
```

`R3FCanvas` also downgrades an ambient scene to `frameloop="demand"` when reduced motion is on.

### Other crash sources

- **A third canvas on one page** — every canvas is its own WebGL context and RAF loop. The
  budget is in §1: ONE standing scene plus at most one `<Scene3DStory>`. A hero *and* a product
  stage is already one canvas too many.
- **`OrbitControls` anywhere** — it swallows wheel events and traps the user, and in a story it
  fights the scrub for the camera. `<Product3D>`'s drag is the supported way to make a scene
  interactive.
- **Reading progress with `useContext` inside the canvas** — R3F v8 mounts its own reconciler, so
  it silently returns `null` and the scene never scrubs. Read it in the scene component and pass
  it down as a prop (§2).
- **A scrubbed scene with no `useInvalidateOnProgress`** — under `frameloop="demand"` it paints
  once and freezes. Looks like a broken build; it is a missing hook.
- **`shadows` + `AccumulativeShadows` + a big `EffectComposer`** together on a mid-range GPU.
  Pick one shadow strategy; `ContactShadows` is the cheap, good-looking default.
- **A `<Suspense>` around a fetching loader** — see §4. It will never resolve.

---

## 7. Version pinning — this is the React-18, WebGL-only line

`@react-three/fiber@8` + `@react-three/drei@9` + `@react-three/postprocessing@2` is the
**React 18** generation, and this canvas is **WebGL2**. R3F v9 / drei v10 (React 19) APIs **do
not exist here**. Do not `npm install`, do not upgrade, and do not copy v9-era snippets.

> [!warning] **`three/webgpu` and `three/tsl` are BANNED.** `three@0.170.0` does ship those entry
> points, so the import resolves and the build stays green — and then the page renders nothing.
> R3F v8's `<Canvas>` builds a `WebGLRenderer` and has no async `renderer.init()` path, so a
> `WebGPURenderer` never initialises; `postprocessing` v6 (the `look` grade, and 17 scenes) is
> WebGL-only; drei's transmission / reflector / refraction materials are GLSL `ShaderMaterial`s
> a WebGPU backend cannot compile; and all 28 scenes are GLSL. **Never import `three/webgpu` or
> `three/tsl`, and never write `WebGPURenderer`, a `*NodeMaterial`, `colorNode`/`positionNode`,
> `Fn()`, `instancedArray()`, `.compute()`, `oscSine` or `positionLocal`.** WebGL2 has no
> compute shaders either. Every TSL idea has a GLSL equivalent — translation table in
> `references/shader-recipes.md` §5.

Specifically:

- The React-19-only JSX namespace changes and `<Canvas>` prop renames of R3F v9 do not apply.
- drei v10 helper names/signatures may differ — check against the v9 API surface listed in §5.
- `postprocessing` v6 pairs with `@react-three/postprocessing` v2; the v3 effect API is absent.
- `@types/three@0.170.0` matches `three@0.170.0` — keep them in step (they already are).
- If a snippet references `useLoader` with an external URL, an HDRI preset, or a GLTF, it is
  from a networked tutorial. Rewrite it procedurally or drop it.

---

## 8. Deeper craft — the `references/` beside this file

SKILL.md is the contract; these are the craft manuals. Read the one you need. Every API in them
was verified against the pinned `node_modules`.

| File | Read it when |
|---|---|
| `references/materials-and-light.md` | a surface must read as a real material — the PBR parameter map with working numbers for metal, car paint, glass, satin, gemstone and iridescence, procedural `<Lightformer>` studio rigs, physically-correct light intensities, tone mapping, shadows |
| `references/shader-recipes.md` | you are writing GLSL — the house `ShaderMaterial` pattern (and the two `#include`s every custom shader must end with), hash/noise/fBm/domain-warp, fresnel, dissolve, displacement, triplanar and terminator recipes, particle craft, and the TSL→GLSL translation table |
| `references/postprocessing-and-grade.md` | you are mounting an `<EffectComposer>` — the installed effects with props and cost, ordering, bloom and depth-of-field tuning, selective bloom, and how a scene composer interacts with `params.look` |

---

## Pre-ship 3D checklist

- **Does the scene DEPICT the product?** If a SUBJECT or DOMAIN scene fits what the site sells,
  it is on a `<Product3D>` stage — an abstract scene is only there because nothing showable was
  on offer.
- Is the scene wearing the brand? `params` with at least a `primary`, and a `variant` the target
  scene actually lists (or one of the reserved `mono`/`soft`/`vivid`) — never an invented string.
- If a `look` is set, is it one of `natural` / `cinematic` / `noir` / `dreamy`, and does it
  DESCRIBE what the scene already shows rather than argue with it? No look is a fine answer.
- If a `frame="bleed"` or a `<Scene3DBackdrop>` is in play, is the copy over it short enough to
  read, and is it OUTSIDE any `container mx-auto px-6`?
- Page file is still a Server Component; the only `ssr: false` lives in `Hero3DLoader.tsx`?
- ONE standing scene — `<Hero3D>` (explicit height on `className`) **or** `<Product3D>` (no
  height, `ariaLabel` naming the product) **or** `<Scene3DBackdrop>` (wrapping the whole page),
  never two — plus at most one `<Scene3DStory>`
  (`height` runway, a *different* scene, 2–6 chapters that each say something new)?
- `eager` only if the scene is above the fold?
- Any scene you wrote or edited: `onReady` forwarded, `useInvalidateOnProgress` called inside the
  canvas, `progress === null` behaves exactly as it did standalone, and scrolling the story
  visibly moves the camera *and* changes a material or geometry?
- Zero banned APIs — grep the diff for `preset=`, `useGLTF`, `useTexture`, `useMatcapTexture`,
  `useNormalTexture`, `Text3D`, `useFont`, `useVideoTexture`, `.hdr`, `.glb`, `http`,
  `three/webgpu`, `three/tsl`, `NodeMaterial`?
- Any hand-written `ShaderMaterial`: does `main()` end with `#include <tonemapping_fragment>`
  and `#include <colorspace_fragment>`? Without them it will not match the materials beside it.
- All 3D text rendered as DOM over the canvas, not drei `<Text>`?
- No `setState` inside `useFrame`; geometries/materials/arrays memoised; imperative resources
  disposed on unmount?
- Deterministic layout (seeded PRNG or `stableHash`), no `Math.random()`/`Date.now()` in render?
- Reduced motion shows a complete, visible still frame?
- Draw calls in the hundreds, instancing used for repeated meshes, `Bvh` on interactive trees?
- Poster looks good on its own (it is the LCP element and the no-WebGL fallback) and actually
  retires once the scene paints?
- `npx tsc --noEmit` clean, `npm run build` green, and in `npm run dev` the standing scene
  renders (a `<Product3D>` stage also turns when you drag it) **and** the story scrubs both ways?
