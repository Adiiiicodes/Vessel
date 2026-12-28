---
name: shadcn-usage
description: "The vendored components/ui kit (full list), semantic tokens, adding variants instead of inline overrides, cn(), and building the few missing primitives offline."
---

# shadcn/ui in the Astra web workspace

**Next.js 14 App Router + TypeScript + Tailwind v3 + a vendored shadcn-style kit.** shadcn is not a dependency: `components/ui/*`
are source files you own. There is NO internet and NO `@radix-ui/*`: never `npx shadcn add`, never `npm install`. Installed and
usable: `class-variance-authority` (variants), `clsx` + `tailwind-merge` (`cn()` in `@/lib/utils`), `tailwindcss-animate`
(`animate-in fade-in-0 zoom-in-95 slide-in-from-*`), `lucide-react` (icons). Imports use the `@/` alias (`@/components/ui/button`).

## THE RULE: add a variant, never override styles inline

A button/card/badge that needs a new look gets a **new `cva` variant (or size) in its `components/ui/<name>.tsx`**, used by name:
`<Button variant="gradient" size="xl">`. Do not restyle a primitive at the call site with colours, borders, shadows or radius
(`className="bg-[...] border-red-500 shadow-[...]"`). `className` is for layout only (margin, width, grid placement). One new
variant file edit re-themes every use and keeps hover/focus/disabled states intact; ten inline overrides drift and lose states.
Never `text-white`, `bg-black`, raw hex, `transition-all`; use tokens (below) and named transitions.

## The kit (LIST `components/ui/` before importing; import only what exists)

| file | exports | notes |
|---|---|---|
| `button` | `Button`, `buttonVariants` | variants default, secondary, outline, ghost, link, destructive, success, soft, gradient; sizes xs, sm, default, lg, xl, icon, icon-sm, icon-lg; `loading`; icon sizes REQUIRE `aria-label`; `buttonVariants()` styles a `<Link>` |
| `card` | `Card`, `CardHeader/Title/Description/Content/Footer` | `variant`: default, elevated, outline, glass, interactive |
| `badge` | `Badge` | default, secondary, outline, muted, success, warning, info, destructive |
| `input` `textarea` `label` | `Input`, `Textarea`, `Label` | `aria-invalid` turns the field destructive; `Label required` |
| `select` | `Select` | styled NATIVE select, children are `<option>` |
| `checkbox` `switch` | `Checkbox`, `Switch` | native inputs (form-friendly), need a label or `aria-label` |
| `tabs` | `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent` | client; `value`/`defaultValue`/`onValueChange`, arrow keys |
| `dialog` | `Dialog`, `DialogTrigger`, `DialogContent`, `DialogHeader/Title/Description/Footer`, `DialogClose` | native `<dialog>`, controlled via `open`/`onOpenChange` or uncontrolled |
| `sheet` | `Sheet`, `SheetTrigger`, `SheetContent side=right|left|top|bottom`, `SheetTitle`... | drawer / bottom sheet; always render a `SheetTitle` |
| `tooltip` | `Tooltip content side` | CSS-only hint around ONE focusable child |
| `toast` | `Toaster` (mount once in layout), `toast(title, {tone})` | transient notices |
| `alert` `empty-state` `skeleton` `separator` `avatar` | `Alert`, `EmptyState`, `Skeleton`, `Separator`, `Avatar` | states and chrome |
| `table` | `Table`, `TableHeader/Body/Row/Head/Cell/Caption` | |
| `site-header` | `SiteHeader brand nav actions` | default header; menu button below 768px |
| `media` | `MediaFrame`, `AspectImage` | media never wider than its column |

Not in the kit (build by hand, recipes in `design-and-style/references/component-recipes.md`): Accordion, Pagination, Popover,
Dropdown menu, Combobox, Slider, Radio group. A Radix-based snippet from memory will not compile: translate it to the kit or to a
native element (`<details>`, `<select>`, `<input type="radio" className="accent-primary">`).

## Semantic tokens: the only colours you reach for

`app/globals.css` (HSL channels, light + `.dark`) and `tailwind.config.ts` define: `background foreground card popover primary
secondary muted accent destructive success warning info` (each with `-foreground`), `border input ring`, `chart-1..5`, `--radius`
(`rounded-sm|md|lg|xl|2xl`), shadows (`shadow-sm|md|lg|xl|elevated|glow`), gradients (`bg-gradient-primary|accent|subtle|hero|mesh`)
and motion (`duration-fast|base|slow`, `ease-gentle|lead|sheet`). Use `bg-primary text-primary-foreground`, `text-muted-foreground`,
`border-border`, `bg-destructive/10 text-destructive`, `shadow-elevated`. **Theme by remapping the values in `globals.css`** (both
`:root` and `.dark`), not by editing components. A needed non-slot colour: add `--brand` + `brand: { DEFAULT, foreground }` under
`theme.extend.colors`, never hex in a component. Never `@apply` an undefined token. Dark mode works by the `.dark` block on `<html>`.

## `cn()`: merge classes, let the caller win

`cn()` is `twMerge(clsx(...))`: conflicting Tailwind utilities resolve to the LAST one. Spread `className` LAST
(`cn('bg-card p-6', className)`) so callers can override; never build conditional Tailwind with template strings. Arbitrary
values (`w-[73px]`) pass through untouched.

## Add a variant (the recipe)

```tsx
// components/ui/button.tsx -> inside variants.variant
quiet: 'bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground',
// use: <Button variant="quiet">Skip</Button>
```
Same for a new size, a new `Card` variant (`cardVariants`), a new `Badge` tone. Compose, don't rebuild: a `PricingCard` is a `Card` +
`Badge` + `Button` in `components/`, not a new bordered div. Primitives live in `components/ui/`, composed pieces in `components/`.

## Building a primitive the kit lacks

Prefer a styled native element. If it needs state, write a `'use client'` file: `useState` (+ Context for compound parts), real
`role`/`aria-*`, `focus-visible:ring-2 focus-visible:ring-ring`, Escape to close, 44px touch targets on `[@media(pointer:coarse)]`.
Copy the conventions of `dialog.tsx` / `tabs.tsx`: `forwardRef`, `cva` variants, tokens only, `displayName`.

## Checklist before a component is done

- [ ] Imports exist in `components/ui/` (listed it first); no new dependency, no `@radix-ui/*`.
- [ ] Colours, radius, shadow, gradient, motion are tokens; a new look is a variant, `className` only does layout.
- [ ] `'use client'` only where state/effects/handlers need it; `className` is the LAST arg to `cn()`.
- [ ] Interactive elements are real `<button>`/`<a>`/`<input>`, have names (`aria-label` on icon-only), visible focus, reduced-motion safe.
