# Platform — web (Next.js 14 App Router + Tailwind v3.4)

> The workspace `CONTRACT.md` is authoritative on what is installed; this is the design detail.


**Installed — importing anything else fails, there is no network:** `lucide-react`, `clsx` +
`tailwind-merge` (as `cn()` from `@/lib/utils`), `class-variance-authority`, `tailwindcss-animate`,
`motion` (Framer Motion v12 — `import { motion } from 'motion/react'`), `gsap` + `@gsap/react`,
`lenis`, `next-view-transitions`. The dashboard template adds `recharts` and `date-fns`.

**Vendored UI kit** (`@/components/ui/*`, list the folder first): `button` (variants default, secondary, outline, ghost, link,
destructive, success, soft, gradient; sizes xs to xl + icon sizes that REQUIRE `aria-label`), `card` (default, elevated, outline,
glass, interactive), `badge`, `input`, `textarea`, `label`, `select`, `checkbox`, `switch`, `tabs`, `dialog`, `sheet`, `tooltip`,
`toast`, `alert`, `avatar`, `empty-state`, `skeleton`, `separator`, `table`, `site-header`, `media`. No Radix. **Add a variant,
never override styles inline.** Header = `SiteHeader` (menu button below 768px; never a horizontal nav row on a phone). Media goes
in `AspectImage`/`MediaFrame` so it never outgrows its column (no horizontal scroll at 390px).

**Token slots that exist:** `background foreground card popover primary secondary muted accent destructive success warning info`
(each with `-foreground`), `border input ring`, `chart-1..5`, `--radius`, `shadow-sm|md|lg|xl|elevated|glow`,
`bg-gradient-primary|accent|subtle|hero|mesh`, `duration-fast|base|slow`, `ease-gentle|lead|sheet`. Remap the values in
`globals.css` for your world; `bg-destructive`, `bg-popover`, `bg-success` compile.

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
  new npm deps. Fonts are the named pairings in `lib/fonts.ts` (`npm run pairing -- <name>`).

