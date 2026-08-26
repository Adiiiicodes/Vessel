---
name: brand-identity
description: Give a generated product a real identity — name treatment, wordmark and logo mark built from inline SVG and CSS (no image tools needed), favicon and OG image via Next.js file routes, voice and tone, and the identity tokens that keep header, footer, empty states and metadata consistent. Load when a product needs a logo, a wordmark, a name in the header, a favicon, an OG image, or a consistent voice.
---

# Brand identity — build it from code

Every generated product needs a mark, a name treatment and a voice. There is no image generator and
no network here, so identity is made from **inline SVG, CSS, type and color** — which is how most
good marks are made anyway.

**A brand kit is not decoration. It is a visual argument for why the product exists.**

**The brief wins.** If the brief supplies a name, colors, a logo or a tone, use them exactly. This is
for what it leaves open.

Related: `art-direction` (the visual world the identity lives in), `design-and-style` (tokens,
palettes), `copywriting` (long-form product copy).

---

## 1. Decide the identity in five answers

Write these down before drawing anything. Each should be one line.

1. **What does the product represent?** Not what it does — what it stands for.
2. **What is its core metaphor?** One concrete thing: a path, a lens, a ledger, a signal, a seed.
3. **How does the mark express that metaphor** without illustrating it literally?
4. **How does the system scale** — from a 16px favicon to a full-width header?
5. **Why is it ownable?** What stops a competitor using it unchanged?

If answer 5 is weak, the mark is a shape, not an identity.

### Category → ideas → symbol logic

A starting point for step 2 — and, like every table here, something to depart from rather than obey.

| Category | Core ideas | Symbol logic that tends to work |
|---|---|---|
| Developer tool | precision, speed, construction | cursor, bracket, frame, scaffold, grid, bolt |
| AI / assistant | delegation, clarity, intelligence | spark, orbit, node, path, signal |
| Security | protection, vigilance, custody | shield, seal, eye, lock, perimeter |
| Fintech | trust, flow, accounting | ledger line, arc, aperture, coin edge, chart tick |
| Health / wellness | care, rhythm, balance | pulse, leaf, drop, circle pair |
| Productivity | focus, momentum, order | check, block, path, calendar cell, arrow |
| Commerce | exchange, selection, delivery | bag, tag, box, arrow loop |
| Education | growth, structure, discovery | book edge, step, seed, compass |
| Media / creative | frame, play, composition | aperture, waveform, frame corner, play triangle |

**Do not pick a symbol randomly.** The mark should feel like it came from research and reduction. And
avoid: lightning bolts without a speed/energy claim, random animals, fake heraldic crests, sparkles
meaning "AI", and anything recognizably borrowed from a famous mark.

---

## 2. Choose the logo type

Pick one. Combining two is possible but rarely necessary.

| Type | What it is | Best when |
|---|---|---|
| **Wordmark** | the name, set with intent | The name is short, distinctive and the whole point. **The correct default here** — it needs no drawing and never looks amateur. |
| **Lettermark** | 1–2 letters as a constructed form | The name is long or multi-word; you need a compact avatar/favicon. |
| **Pictorial mark** | a simplified real object | The metaphor is concrete and instantly readable at 16px. |
| **Abstract mark** | a geometric form carrying an idea | The product is abstract; the form must then be *very* well constructed. |
| **Combination** | mark + wordmark locked together | You need both a compact and a full expression. Define the lockup and its spacing once. |

**When in doubt, ship a wordmark.** A well-set wordmark with a considered detail beats a mediocre
abstract mark every time, and it cannot fail at small sizes.

---

## 3. Build the wordmark

Voice comes from weight, tracking, case, and one considered detail — not from a font you cannot fetch.

```tsx
// components/brand/wordmark.tsx
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={`inline-flex items-baseline font-display text-xl font-bold tracking-[-0.03em] ${className ?? ''}`}>
      Meridian
      <span className="ml-[0.1em] h-1.5 w-1.5 self-center rounded-full bg-brand" aria-hidden />
    </span>
  );
}
```

Techniques that give a system-font wordmark a point of view:
- **Tracking** — `tracking-[-0.04em]` reads modern and dense; `tracking-[0.2em]` with `uppercase` and
  a small size reads luxury/editorial.
- **Weight split** — set one half of a compound name at 400 and the other at 800
  (`<span className="font-normal">open</span><span className="font-extrabold">ledger</span>`).
- **Case** — all-lowercase reads contemporary; all-caps with wide tracking reads institutional.
- **One detail** — a colored period, a dot, a single-letter accent color, a baseline rule, a
  ligature-like tightening between two letters. Exactly one; two details is a logo with an argument.
- **Optical alignment** — a mark beside text almost always needs 1–2px of manual nudging to look
  centered. Trust your eye over the box.

Never: gradient text, a drop shadow, an outline, or three different treatments in one wordmark.

---

## 4. Build the mark in SVG

Geometry only — crisp shapes a session can specify exactly. Keep it on a **24×24 grid**, one stroke
width, `currentColor` so it inherits and themes correctly.

```tsx
// components/brand/mark.tsx — an aperture/lens built from arcs
export function Mark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden className={className}>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" />
      <path d="M12 3v9l6.4 6.4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
```

Construction rules:
- **One stroke width** across the whole mark (2px on a 24 grid). Mixed weights read as a mistake.
- **Align to the grid**, and give the form a consistent optical weight — a circle needs to overshoot
  a square slightly to look the same size.
- **Test at 16px.** If it turns to mud, remove a element. Marks fail small, never large.
- **Works in one color.** If it needs two colors to be legible, it is an illustration.
- **`currentColor`**, so `text-brand` / `text-foreground` drive it and dark mode is free.
- Negative space is a legitimate device but must survive at 16px — usually it does not.

Lockup: mark and wordmark share a baseline or an optical center, separated by `0.5em` of the
wordmark's size. Define the gap once as a component; never re-space it per placement.

---

## 5. Favicon and OG image — Next.js file routes, zero assets

The templates already have `app/icon.svg` and `app/opengraph-image.tsx`. **Edit them; do not add a
static image.** Both are generated at build time with no network access.

`app/icon.svg` — hand-write the SVG, same geometry as the mark, with explicit colors (a favicon has
no `currentColor` context):

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
  <rect width="24" height="24" rx="5" fill="#4F46E5"/>
  <path d="M12 4v8l5.5 5.5" stroke="#fff" stroke-width="2.5" stroke-linecap="round" fill="none"/>
</svg>
```
Simplify hard: at 16px a favicon holds **one** shape. A wordmark's first letter on a brand-colored
rounded square is a perfectly good favicon and is often the right answer.

`app/opengraph-image.tsx` uses `next/og`, which ships its **own bundled font read from disk** — so it
builds fine with no network. Three hard constraints:

1. **Keep every rendered character ASCII/Latin.** A non-Latin glyph or an emoji makes `next/og` try
   to fetch a matching font at build time, which **fails offline and breaks the build**.
2. It supports only a **subset of CSS**: flexbox only (no grid), and any element with more than one
   child needs an explicit `display: 'flex'`.
3. Next auto-wires `og:image`/`twitter:image` from this file — **do not also set
   `openGraph.images` for `/`**, or the image is duplicated.

The template ships a placeholder that just centers `SITE_NAME`. Replace it: 

```tsx
import { ImageResponse } from 'next/og';
import { SITE_NAME } from './metadata';

export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const alt = SITE_NAME;

export default function Image() {
  return new ImageResponse(
    (
      <div style={{
        width: '100%', height: '100%', display: 'flex', flexDirection: 'column',
        justifyContent: 'space-between', padding: 80, background: '#0B1120', color: '#F8FAFC',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: 28, letterSpacing: -0.5 }}>
          <div style={{ width: 36, height: 36, borderRadius: 10, background: '#4F46E5' }} />
          Meridian
        </div>
        <div style={{ fontSize: 68, fontWeight: 700, letterSpacing: -2.5, lineHeight: 1.05, maxWidth: 900 }}>
          Close the books in an afternoon, not a fortnight.
        </div>
      </div>
    ),
    { ...size },
  );
}
```
Put the **real headline** in it — the OG image is the product's most-seen surface and a generic one
is a wasted impression.

---

## 6. Identity tokens

Register the identity once so every surface agrees:

- `--brand` / `--brand-foreground` in `globals.css` (both `:root` and `.dark`) plus the
  `theme.extend.colors.brand` entry — see `design-and-style` §1.
- The product **name string** in one place. The templates already have two: `SITE_NAME` in
  `app/metadata.ts` and `BRAND` in `lib/seo.ts` (it ships as the literal `'App'`). **Set both to the
  real name** — a generated site still saying "App" in its `<title>` is the most visible miss there
  is. Never retype the name anywhere else.
- `<Mark />` and `<Wordmark />` as components, never re-drawn inline per page.
- Metadata built through `buildMeta()` from `lib/seo.ts` — never hand-rolled `<title>`/`<meta>` in JSX.

Then use them consistently: header lockup, footer lockup (usually mark-only, muted), favicon, OG
image, empty-state illustration (the mark at low opacity is a clean, honest choice), and loading
states.

**Off-palette tolerance ~20%.** If more than a fifth of the interface's color is outside the
identity, there is no identity.

---

## 7. Voice

Pick three adjectives and one anti-adjective ("confident, plain, dry — never cute"). Then apply them
to the places users actually read:

| Surface | Rule |
|---|---|
| Buttons | Name the action, not the mechanism: "Create invoice", not "Submit" |
| Empty states | What appears here, why it matters, one action |
| Errors | The specific problem, then the recovery. Never "Something went wrong" alone |
| Confirmations | State what happened, in the product's own nouns |
| Tooltips | Add information; never restate the label |
| Loading | Say what is loading if it takes over ~1s |

- **Use the product's own nouns everywhere.** If the UI calls them "runs", the empty state, the
  error, and the docs all say "runs".
- **Cut every sentence in half, then check it still says the thing.** Active voice.
- **AI-generated cute copy is worse than boring copy.** Whimsy that says nothing ("Oopsie! Our
  hamsters dropped the ball") reads as filler and ages badly. Warmth is fine; jokes about lost data,
  money, privacy or blocked work are not.
- **Never invent claims.** No prices, customers, benchmarks, certifications, awards, or capabilities
  the product does not have. Demonstration data may be authored at full fidelity, but a commercial
  claim must come from the brief or ship as a clearly marked placeholder.
- **Taglines:** concrete and short beats aspirational. "Nothing random." / "On guard." /
  "What will you build today?" beat "Empowering tomorrow's innovation, today."

---

## Verify

- The mark reads at 16px and in a single color.
- One stroke width, one radius language, `currentColor` where it can theme.
- Wordmark has exactly one considered detail — no gradient, no shadow, no outline.
- Favicon, OG image, header and footer all use the same geometry and the same name string.
- `--brand` defined in both `:root` and `.dark` and wired into `tailwind.config.ts`.
- Voice adjectives are visible in button labels, empty states and errors — not just the hero.
- No invented commercial claims anywhere.
- Nothing fetched: no remote fonts, no CDN, no image URLs you were not given.
