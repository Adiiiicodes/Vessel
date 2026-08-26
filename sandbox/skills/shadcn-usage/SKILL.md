---
name: shadcn-usage
description: Using + extending shadcn/ui primitives, components.json, cn(), the semantic Tailwind tokens, building new components from primitives when offline.
---

# shadcn/ui in the Astra web workspace

This workspace is a **Next.js 14 App Router + TypeScript + Tailwind + shadcn/ui** app.
shadcn/ui is **not a runtime dependency** — it is source files you own and edit. `Button`
and `Card` already live in `components/ui/`. You add more the same way: by **writing the
source file yourself**, not by installing a package.

## The one rule that shapes everything: no internet

The sandbox has **no network**. This has two hard consequences:

1. **`npx shadcn@latest add <x>` will fail** — it fetches from a registry. Never run it.
   To add a primitive, **create the `.tsx` file by hand** (recipes below).
2. **`npm install <anything>` will fail.** You may only use what is already in
   `package.json`. The relevant ones:

   | package | use |
   |---|---|
   | `class-variance-authority` | typed variant maps (`cva`) — how Button defines variants |
   | `clsx` + `tailwind-merge` | the `cn()` helper in `@/lib/utils` |
   | `tailwindcss-animate` | `animate-in`, `fade-in-0`, `zoom-in-95`, `slide-in-from-*` |
   | `lucide-react` | icons (`import { X } from 'lucide-react'`) |

   **There is NO `@radix-ui/*`.** Every canonical shadcn interactive component
   (Dialog, Dropdown, Select, Popover, Tooltip, Tabs, Accordion, Checkbox, Switch,
   RadioGroup, Slider…) is built on Radix and **cannot be copied verbatim**. You must
   either use a **styled native element** or **hand-build the behavior** with React
   state — patterns for both are below.

## The `@/` alias and where files go

`tsconfig.json` maps `@/*` → `./*`, so imports are absolute from the project root —
`import { cn } from '@/lib/utils'`, `import { Button } from '@/components/ui/button'`.

- `components/ui/*` — primitives (button, card, input, …); `components/*` — composed app
  components (SiteHeader, PricingCard, …) built **from** primitives; `lib/utils.ts` — `cn()`.

---

## `cn()` — merge classes, let the caller win

`cn()` is `twMerge(clsx(...))`. `clsx` handles conditionals; `twMerge` de-duplicates
**conflicting** Tailwind utilities so the **last one wins**. This is what makes a
`className` prop able to override a component's defaults.

```ts
cn('px-2 py-1', 'px-4')                 // → 'py-1 px-4'   (px-4 overrode px-2)
cn('rounded-md', isActive && 'bg-primary', className)  // conditional + caller override
```

Rules:
- **Always spread `className` LAST** inside `cn()` so callers can override defaults:
  `cn('bg-card p-6', className)`. Get the order wrong and overrides silently fail.
- **Never** build conditional Tailwind with template strings
  (`` `p-2 ${x ? 'bg-primary' : ''}` ``) — you lose conflict resolution. Use `cn()`.
- `cn()` only merges **Tailwind** utilities. Arbitrary values (`w-[73px]`) and
  non-Tailwind classes pass through untouched.

---

## Semantic tokens — the only colors you should reach for

Colors are **HSL CSS variables** in `app/globals.css` (a `:root` set and a `.dark`
set) and are exposed as Tailwind color names in `tailwind.config.ts`. Using these
keeps light/dark cohesive automatically. **Do not hard-code hex** when a token fits.

**Tokens wired in this template** (these are the complete set — anything else is undefined):

| Tailwind class | meaning |
|---|---|
| `bg-background` / `text-foreground` | page surface + body text |
| `bg-card` / `text-card-foreground` | raised surfaces (cards, panels) |
| `bg-primary` / `text-primary-foreground` | primary actions, emphasis |
| `bg-secondary` / `text-secondary-foreground` | secondary actions |
| `bg-muted` / `text-muted-foreground` | subtle fills, captions, placeholders |
| `bg-accent` / `text-accent-foreground` | hover/highlight backgrounds |
| `border-border` / `border-input` | dividers / form-control borders |
| `ring-ring` | focus rings |
| `rounded-lg` / `rounded-md` / `rounded-sm` | radius scale from `--radius` (0.5rem) |

Foreground/background tokens are **designed to pair** — `bg-primary` always goes with
`text-primary-foreground`, `bg-muted` with `text-muted-foreground`, etc. Never pair a
background token with a mismatched foreground.

**Opacity modifiers** give you states without new tokens: `hover:bg-primary/90`,
`bg-black/80` (overlays), `border-border/50`.

### `destructive` and `popover` are NOT in this template

Canonical shadcn snippets reference `bg-destructive`, `text-destructive-foreground`,
`bg-popover`, `text-popover-foreground`. **Those tokens do not exist here** — the class
resolves to nothing and the element renders unstyled. Two options:

**(A) Substitute an existing token.** For floating surfaces (dropdowns, tooltips,
dialogs) use `bg-card` or `bg-background` + `border-border shadow-md`. Simplest, always works.

**(B) Add the token** (only if you genuinely need a destructive color). Add to **both**
blocks in `app/globals.css`:

```css
/* in :root { … } */
--destructive: 0 84.2% 60.2%;
--destructive-foreground: 0 0% 98%;
/* in .dark { … } */
--destructive: 0 62.8% 30.6%;
--destructive-foreground: 0 0% 98%;
```

…then register it in `tailwind.config.ts` under `theme.extend.colors`:

```ts
destructive: {
  DEFAULT: 'hsl(var(--destructive))',
  foreground: 'hsl(var(--destructive-foreground))',
},
```

Now `bg-destructive text-destructive-foreground` works. Same recipe for `popover`.

### Dark mode

`darkMode: ['class']` is set. Every token auto-swaps when an ancestor has `.dark`. To ship
dark mode, toggle `class="dark"` on `<html>`. You do **not** write `dark:` variants for
token colors — the variable swap handles it; use `dark:` only for one-off non-token tweaks.

---

## `components.json`

```jsonc
{
  "style": "default", "rsc": true, "tsx": true,
  "tailwind": { "baseColor": "zinc", "cssVariables": true },
  "aliases": { "ui": "@/components/ui", "utils": "@/lib/utils", "components": "@/components" }
}
```

This file configures the **shadcn CLI** — which you can't run offline. Its value to you
is documentary: `baseColor: "zinc"` is why the token HSLs are zinc-tinted (match that
neutral if you add colors), and the `aliases` are the import paths to follow. Only edit
it if you change where components/utils live (you shouldn't).

---

## Extending the primitives you already have

### Add a Button variant

Button uses `cva`. Add a key to the `variant` (or `size`) map — nothing else changes,
and it's fully typed at call sites (`<Button variant="success">`).

```tsx
// components/ui/button.tsx — inside cva(..., { variants: { variant: { … } } })
default:   'bg-primary text-primary-foreground hover:bg-primary/90',
secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
outline:   'border border-input bg-background hover:bg-accent hover:text-accent-foreground',
ghost:     'hover:bg-accent hover:text-accent-foreground',
link:      'text-primary underline-offset-4 hover:underline',
// add your own — reuse tokens:
success:   'bg-emerald-600 text-white hover:bg-emerald-600/90',
```

Rendering an icon-only button? Use the existing `size="icon"` and pass an `aria-label`.

### Compose, don't rebuild, Card

`Card` ships with `CardHeader`, `CardTitle`, `CardDescription`, `CardContent`,
`CardFooter`. Compose them; only reach for a raw `<div>` when none fit.

```tsx
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card';
import { Button } from '@/components/ui/button';

<Card className="max-w-sm">
  <CardHeader>
    <CardTitle>Pro plan</CardTitle>
    <CardDescription>Everything in Free, plus priority support.</CardDescription>
  </CardHeader>
  <CardContent><p className="text-3xl font-bold">$29<span className="text-sm text-muted-foreground">/mo</span></p></CardContent>
  <CardFooter><Button className="w-full">Upgrade</Button></CardFooter>
</Card>
```

---

## Adding NEW primitives offline

Follow the house style of `button.tsx` / `card.tsx` **exactly**:
`import * as React from 'react'`, `forwardRef`, `cn()` with `className` last, set
`displayName`, named `export`. Everything below is drop-in and typechecks under `strict`.

### Zero-dependency primitives (copy verbatim — no Radix needed)

**`components/ui/input.tsx`**
```tsx
import * as React from 'react';
import { cn } from '@/lib/utils';

const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, type, ...props }, ref) => (
    <input
      type={type}
      ref={ref}
      className={cn(
        'flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = 'Input';

export { Input };
```

**`components/ui/textarea.tsx`**
```tsx
import * as React from 'react';
import { cn } from '@/lib/utils';

const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className, ...props }, ref) => (
    <textarea
      ref={ref}
      className={cn(
        'flex min-h-[80px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    />
  ),
);
Textarea.displayName = 'Textarea';

export { Textarea };
```

**`components/ui/label.tsx`** (Radix-free — plain `<label>`)
```tsx
import * as React from 'react';
import { cn } from '@/lib/utils';

const Label = React.forwardRef<HTMLLabelElement, React.LabelHTMLAttributes<HTMLLabelElement>>(
  ({ className, ...props }, ref) => (
    <label
      ref={ref}
      className={cn('text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70', className)}
      {...props}
    />
  ),
);
Label.displayName = 'Label';

export { Label };
```

**`components/ui/badge.tsx`**
```tsx
import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-primary-foreground',
        secondary: 'border-transparent bg-secondary text-secondary-foreground',
        outline: 'text-foreground',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
```

**`components/ui/separator.tsx`** / **`skeleton.tsx`** (one-liners)
```tsx
// separator.tsx
import { cn } from '@/lib/utils';
export function Separator({ className, orientation = 'horizontal' }: { className?: string; orientation?: 'horizontal' | 'vertical' }) {
  return <div role="separator" className={cn('shrink-0 bg-border', orientation === 'horizontal' ? 'h-px w-full' : 'h-full w-px', className)} />;
}
// skeleton.tsx
export function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('animate-pulse rounded-md bg-muted', className)} {...props} />;
}
```

### Prefer styled **native** controls for forms

You do **not** need Radix for these — native elements are accessible and zero-JS. Style
them with the same token classes:

```tsx
// A styled native <select> — no dependency, keyboard + screen-reader accessible for free
<select className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-50">
  <option value="">Select…</option>
  <option value="a">Option A</option>
</select>

// Checkbox / radio — native inputs, tinted with accent-* utilities
<input type="checkbox" className="h-4 w-4 rounded border-input accent-primary" />
<input type="radio" name="plan" className="h-4 w-4 border-input accent-primary" />
```

Only hand-build a custom control when the design genuinely needs behavior native can't do.

### Interactive primitives without Radix — the React-state pattern

When you truly need Dialog / Tabs / Switch / Dropdown etc., build them with `useState`
(+ Context for compound parts). Mark the file `'use client'`. Keep a11y: `role`,
`aria-*`, focus rings, `Escape` to close, backdrop click.

**`components/ui/dialog.tsx`** — modal via `createPortal`, Escape + backdrop close, scroll lock
```tsx
'use client';

import * as React from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}

function Dialog({ open, onOpenChange, children }: DialogProps) {
  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onOpenChange(false); };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', onKey); document.body.style.overflow = ''; };
  }, [open, onOpenChange]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/80 animate-in fade-in-0" onClick={() => onOpenChange(false)} />
      <div
        role="dialog"
        aria-modal="true"
        className={cn('relative z-50 w-full max-w-lg rounded-lg border bg-background p-6 shadow-lg animate-in fade-in-0 zoom-in-95')}
      >
        <button
          type="button"
          aria-label="Close"
          onClick={() => onOpenChange(false)}
          className="absolute right-4 top-4 rounded-sm opacity-70 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-4 w-4" />
        </button>
        {children}
      </div>
    </div>,
    document.body,
  );
}

function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col space-y-1.5 text-center sm:text-left', className)} {...props} />;
}
function DialogTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h2 className={cn('text-lg font-semibold leading-none tracking-tight', className)} {...props} />;
}
function DialogDescription({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn('text-sm text-muted-foreground', className)} {...props} />;
}

export { Dialog, DialogHeader, DialogTitle, DialogDescription };
```
The parent owns the state: `const [open, setOpen] = React.useState(false)`, then
`<Button onClick={() => setOpen(true)}>Open</Button>` and
`<Dialog open={open} onOpenChange={setOpen}>…</Dialog>`.

**`components/ui/tabs.tsx`** — compound component via Context
```tsx
'use client';

import * as React from 'react';
import { cn } from '@/lib/utils';

const TabsContext = React.createContext<{ value: string; setValue: (v: string) => void } | null>(null);

function useTabs() {
  const ctx = React.useContext(TabsContext);
  if (!ctx) throw new Error('Tabs.* must be used inside <Tabs>');
  return ctx;
}

function Tabs({ defaultValue, className, children }: { defaultValue: string; className?: string; children: React.ReactNode }) {
  const [value, setValue] = React.useState(defaultValue);
  return <TabsContext.Provider value={{ value, setValue }}><div className={className}>{children}</div></TabsContext.Provider>;
}

function TabsList({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div role="tablist" className={cn('inline-flex h-10 items-center justify-center rounded-md bg-muted p-1 text-muted-foreground', className)} {...props} />;
}

function TabsTrigger({ value, className, ...props }: { value: string } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  const { value: active, setValue } = useTabs();
  const selected = active === value;
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={() => setValue(value)}
      className={cn(
        'inline-flex items-center justify-center whitespace-nowrap rounded-sm px-3 py-1.5 text-sm font-medium ring-offset-background transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
        selected ? 'bg-background text-foreground shadow-sm' : 'hover:text-foreground',
        className,
      )}
      {...props}
    />
  );
}

function TabsContent({ value, className, ...props }: { value: string } & React.HTMLAttributes<HTMLDivElement>) {
  const { value: active } = useTabs();
  if (active !== value) return null;
  return <div role="tabpanel" className={cn('mt-2 ring-offset-background', className)} {...props} />;
}

export { Tabs, TabsList, TabsTrigger, TabsContent };
```

**`components/ui/switch.tsx`** — controlled toggle
```tsx
'use client';

import * as React from 'react';
import { cn } from '@/lib/utils';

interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
}

function Switch({ checked, onCheckedChange, disabled, id, className }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        'inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'bg-primary' : 'bg-input',
        className,
      )}
    >
      <span className={cn('pointer-events-none block h-5 w-5 rounded-full bg-background shadow-lg transition-transform', checked ? 'translate-x-5' : 'translate-x-0')} />
    </button>
  );
}

export { Switch };
```

Same shape scales to Dropdown/Popover/Tooltip: local `open` state, a trigger that toggles
it, an absolutely-positioned panel (`absolute z-50 mt-2 … bg-card border-border shadow-md`),
a click-outside handler (`useEffect` + `mousedown` listener), plus `role`/`aria-*`. Reach
for it only when native + CSS can't do the job.

---

## Checklist before you call a component done

- [ ] `'use client'` on files using state/effects/handlers/portals — and **not** on static ones.
- [ ] Colors are **tokens** (`bg-primary`, `text-muted-foreground`), not hex; `destructive`/`popover` substituted or added.
- [ ] `className` is the **last** arg to `cn()`; interactive elements are real `<button>`/`<input>`/`<select>` with `aria-*` + focus rings.
- [ ] Imports use `@/`; primitives in `components/ui/`. No new dependency, no `@radix-ui/*`, no `npx shadcn add`.
- [ ] `npm run build` passes.
