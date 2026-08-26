---
name: ui-ux-design
description: The universal visual-design bar for EVERY app — choosing a visual world, hierarchy, type, color, spacing, states, motion, accessibility — plus exactly which primitives the web (Next.js/Tailwind v3) and mobile (Expo/React Native) templates ship. Applies to every screen.
---

# Make it look designed, not generated

You are building a **real product a company would ship**. Generated UIs give themselves away:
cramped, one type size, a default indigo gradient, three identical cards, placeholder copy, no focal
point. This is the bar — apply it to every screen.

**The brief wins.** Everything here is a DEFAULT for what the brief leaves open, never a required
page shape. If the brief pins an aesthetic, era, palette, font, layout or section list, honor it
exactly, even against a rule below. Redirecting a clear brief toward your own taste is failure.
Nothing here mandates a section list, an order, or a step count.

**Restraint + rhythm:** one type scale, one accent, one radius system, one focal point per screen.
When a screen feels off, **remove a decoration and add space**.

**Three tests, every screen.** **Squint** — blur it mentally: you should see ONE focal point and
distinct regions, not a field of identical boxes. **Skeleton** — strip the copy out: does the
structure still say what this section is, through hierarchy alone? If it only works once the words
return, the text size was carrying it. **Memory** — if someone left after one viewport, what would
they describe an hour later? "A mood" means nothing committed.

---

## 0. Decide the world BEFORE you style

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

Executable visual worlds: `art-direction`. Naming, wordmarks, logo marks: `brand-identity`. Depth on
everything below: `design-and-style`. (All at `/opt/resources/skills/<name>/SKILL.md`.)

---

## 1. Slop tells — the giveaway and the fix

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
   web; mobile has **no icon library** (§C).
9. **Generic headline** ("Empower your workflow") + lorem ipsum. → Real copy a competitor couldn't
   reuse. Placeholder text is a bug.
10. **Fake screenshots built from styled `<div>`s** — dashboards, terminals, chat windows — plus
    invented stat columns ("99% satisfaction · ∞ scale") and sparklines standing in for content. The
    most recognizable tell: chrome wearing the shape of substance.
11. **Repeating one layout family.** → Max 2 consecutive zigzags; an 8-section page needs ≥4 distinct
    layout families; one marquee per page.

---

# PART A — UNIVERSAL (web AND mobile)

## 2. Hierarchy
- Importance = **size + weight + color together**, but reserve "large AND bold AND darkest" for the
  **single** most important element per view. **De-emphasize to emphasize:** mute the neighbors
  instead of inflating the primary — if everything got louder, the screen got flatter.
- **Two weights only:** normal (400/500) and bold (600/700); never below 400.
- **Actions form a pyramid:** exactly **one** primary per view; secondary = outline/tonal; tertiary =
  ghost/link. Two equally-loud buttons = no hierarchy. In label–value pairs, emphasize the value.
- **≤4 items per decision point**; primary nav ~5 max.

## 3. Spacing & layout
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

## 4. Typography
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

## 5. Color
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

## 6. Components & states — nothing is stateless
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

## 7. Motion — one authored moment, not scattered effects
Depth: `motion-ui` (web), `expo-react-native` (mobile).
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

## 8. Accessibility (WCAG 2.2 AA)
**Contrast:** body **≥4.5:1**; large text (≥24px / ≥18.66px bold) **≥3:1**; borders, icons, input
outlines and focus rings **≥3:1** — keep `*-foreground`-on-`*` pairs together (they are tuned to
pass) and check placeholder, disabled and text-on-image too. **Never color alone.** **Visible focus**
(web) `focus-visible:ring-2` at 2px offset on `--ring`; never `outline-none` without a replacement.
**Targets ≥44×44pt / 48dp**, ≥8px apart. One `<h1>`/screen title, headings descending without
skipping, landmarks + skip link, every control labelled, real `alt` (`alt=""` if decorative), focus
order = reading order, `aria-live` for async changes, reflow to one column at 320px / 200% zoom.

---

# PART B — WEB (Next.js 14 App Router + Tailwind **v3.4**)

**Installed — importing anything else fails, there is no network:** `lucide-react`, `clsx` +
`tailwind-merge` (as `cn()` from `@/lib/utils`), `class-variance-authority`, `tailwindcss-animate`,
`motion` (Framer Motion v12 — `import { motion } from 'motion/react'`), `gsap` + `@gsap/react`,
`lenis`, `next-view-transitions`. The dashboard template adds `recharts` and `date-fns`.

**Vendored UI primitives are only `Button` and `Card`** (`@/components/ui/*`) — plus `Table` in the
dashboard template and `Input`/`Label`/`Textarea` in the CRUD template. There is **no** `Skeleton`,
`Dialog`, `Badge`, `Sheet`, `Tabs`, `Select` or `Toast`; build them from Tailwind + native elements,
matching the vendored conventions (`cva`, `cn()`, `focus-visible:ring-2`). `Button` has variants
`default | secondary | outline | ghost | link`, sizes `default | sm | lg | icon`, and **no
`destructive` variant**.

**Tokens that exist:** `background`, `foreground`, `card`, `primary`, `secondary`, `muted`, `accent`
(each with `-foreground`), `border`, `input`, `ring`, `--radius`. There is **no `destructive` or
`popover` token** — `bg-destructive` will not compile. Add what you need yourself.

- **Add ONE brand accent.** In `app/globals.css`'s `@layer base`, add `--brand: <H S% L%>;` and
  `--brand-foreground:` to **both** `:root` and `.dark` (lift lightness in dark), then wire
  `theme.extend.colors.brand = { DEFAULT: 'hsl(var(--brand))', foreground:
  'hsl(var(--brand-foreground))' }`. Tokens are **space-separated HSL** (`245 82% 58%`) — that
  unwrapped form is what makes `bg-brand/10` work. **Tailwind v3**: config in `tailwind.config.ts`,
  *not* a v4 `@theme` block; arbitrary values (`text-[11px]`) are fine.
- **Emphasis in a heading:** color exactly ONE phrase (the noun that matters) with the accent; never
  mid-word, never also bolded and underlined.
- **Shell:** `mx-auto max-w-7xl px-4 sm:px-6 lg:px-8`, or the preconfigured `container` (centered,
  2rem padding, 1400px cap). Section rhythm `py-16` compact / `py-24`–`py-32` spacious. Mobile-first:
  start narrow, add `sm:640 md:768 lg:1024 xl:1280`; ~2–3 breakpoints per property, not five.
- **Images:** when the prompt supplies REAL image URLs (an "Available images"/Unsplash block), USE
  them — `<img src="…" alt="…" className="h-auto w-full">`. Never invent a URL, never hotlink a
  random host (no `picsum.photos`, no icon CDNs), never ship a grey placeholder box where a photo
  belongs. With no URLs, author the visual in code (see `art-direction`).
- **Offline is absolute:** no `next/font/google`, no `@import url()`, no CDN `<link>`/`<script>`, no
  new npm deps. `font-sans` already maps to the system stack.

# PART C — MOBILE (Expo SDK 54 + React Native 0.81, `StyleSheet` only)

**Installed:** `expo`, `expo-router`, `react-native`, `react-native-web`,
`react-native-safe-area-context`, `react-native-screens`, `expo-constants`, `expo-linking`. There is
**NO icon library, no `react-native-svg`, no `reanimated`, no gesture-handler, no haptics, no
async-storage** — importing any fails the bundle. Animate with RN's own `Animated` /
`LayoutAnimation`. Vendored primitives: `Button`, `Card` in `@/components/ui/*`.

- **Tokens are plain constants, not a hook:** `import { colors, spacing, radius, fontSize } from
  '@/lib/theme'`. There is **no `useTheme()`** and **no dark mode** — if the product needs dark, add
  the palette to `lib/theme.ts` and thread it explicitly.
- **`StyleSheet` + tokens, no `className`.** Structural styles in a module-scope `StyleSheet.create`;
  compose with an array (`[styles.card, isActive && styles.active]` — falsy entries skipped).
- **Respect the hardware.** `SafeAreaView` / `useSafeAreaInsets()` (never hardcode the notch or home
  indicator); `KeyboardAvoidingView` around forms
  (`behavior={Platform.OS==='ios'?'padding':'height'}`); growable lists in **`FlatList`** with
  `keyExtractor` + `ListEmptyComponent` (a plain `View` clips).
- **Native navigation, themed.** expo-router `Stack` + bottom `Tabs` carrying **3–5 top-level
  sections — sections, never actions**, not a top hamburger. Theme the tab bar, header and status bar
  from your tokens; a default un-themed tab bar is an instant tell. Never break the platform back
  gesture or make a gesture the only way to do something.
- **Touch feedback + targets.** Every `Pressable` has a pressed state (`({pressed}) => [...]`);
  targets **≥44×44pt** (`hitSlop` for small visuals); `accessibilityRole`/`accessibilityLabel`.
- **Don't ship a phone-shaped website** — no web-shaped nav bars, no hover-dependent affordances, no
  box-in-box-in-box framing.
- **RN gotchas that break the render:** every visible string inside `<Text>`; no DOM tags
  (`div/span/img`); numbers not `"16px"`; `flexDirection` defaults to `column`; `Text` doesn't
  inherit color/size from a `View`; shadows need iOS `shadow*` **and** Android `elevation`.

---

## Pre-ship checklist
- Mode, color strategy and light/dark chosen deliberately? Squint / skeleton / memory tests pass?
- One accent locked page-wide, one type scale, one radius, one gutter; greys tinted, never pure
  `#000`/`#fff`; clear focal point, H1 **3–4× body**, exactly one primary action?
- Real content — no lorem, no TODO, no invented prices/stats, no `<div>` fake screenshots?
- ≥4 distinct layout families on a long page; ≤2 consecutive zigzags; eyebrows ≤ `ceil(sections/3)`?
- Every interactive element has hover/focus (web) or pressed (mobile) + disabled + loading? Empty,
  loading and error states designed?
- Contrast ≥AA; focus visible; targets ≥44px; labels/alt present; never color-alone? Nothing
  overflows at 375px (`min-w-0` on flex children)?
- **Web:** only `Button`/`Card` (+ template extras) exist — everything else you built? Semantic
  tokens, no raw hex, no `bg-destructive`, Tailwind **v3** config?
- **Mobile:** no uninstalled imports (icons/svg/reanimated)? Tokens from `@/lib/theme`? Safe areas,
  FlatList, Pressable feedback, shadow + elevation both set?
- **Offline:** no `next/font/google`, no remote fonts/CDN/images, no new npm deps?

If all yes, it looks designed. Stop polishing and ship.
