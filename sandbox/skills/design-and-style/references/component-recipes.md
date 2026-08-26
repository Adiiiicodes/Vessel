# Recipes for the primitives this template does NOT ship

The web templates vendor only `Button` and `Card` (+ `Table` in the dashboard template,
`Input`/`Label`/`Textarea` in the CRUD template). There is **no Radix, no `@radix-ui/*`, and no
network to install one.** Anything below you build by hand — including the keyboard and focus
behavior Radix would normally give you for free.

Match the vendored conventions: `cva` for variants, `cn()` from `@/lib/utils` to merge classes,
`React.forwardRef`, `focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2`,
semantic tokens only. All examples are Tailwind **v3**.

---

## Skeleton

```tsx
// components/ui/skeleton.tsx
import { cn } from '@/lib/utils';

export function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('animate-pulse rounded-md bg-muted', className)} {...props} />;
}
```
`animate-pulse` ships with Tailwind — no plugin needed. **Match the real layout:** same box sizes,
same number of text lines, and vary the last line's width (`w-2/3`) so it reads as text. Never a
spinner floating in the middle of content, and never let the skeleton and the loaded state differ in
height — that is the layout jump users see as jank.

---

## Badge

```tsx
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-primary-foreground',
        secondary: 'border-transparent bg-secondary text-secondary-foreground',
        outline: 'text-foreground',
        brand: 'border-transparent bg-brand/10 text-brand',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export function Badge({ className, variant, ...props }: React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof badgeVariants>) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}
```
A status badge carries an **icon or a word**, never color alone. Sizing: 20px tall, 11–12px text.

---

## Dialog / Modal

`<dialog>` gives you the focus trap, `Esc`, and the backdrop for free — use it rather than a `div`
overlay. It is supported in every browser this ships to.

```tsx
'use client';
import * as React from 'react';
import { cn } from '@/lib/utils';

export function Dialog({ open, onClose, title, children, className }: {
  open: boolean; onClose: () => void; title: string;
  children: React.ReactNode; className?: string;
}) {
  const ref = React.useRef<HTMLDialogElement>(null);

  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();      // showModal() traps focus + enables Esc
    if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}  // click the backdrop to dismiss
      aria-labelledby="dialog-title"
      className={cn(
        'w-full max-w-lg rounded-lg border bg-card p-6 text-card-foreground shadow-lg',
        'backdrop:bg-black/50 open:animate-in open:fade-in-0 open:zoom-in-95',
        className,
      )}
    >
      <h2 id="dialog-title" className="text-xl font-semibold tracking-tight">{title}</h2>
      <div className="mt-4">{children}</div>
    </dialog>
  );
}
```
**You still owe:** returning focus to the trigger on close (keep a ref to it and `.focus()` in
`onClose`), and a primary action bottom-right with cancel to its left. Max-widths: `sm 384px ·
default 512px · lg 640px · xl 768px`. Ask first: a modal is usually laziness — use it only when the
task needs interruption or protected focus.

---

## Tabs

```tsx
'use client';
import * as React from 'react';
import { cn } from '@/lib/utils';

export function Tabs({ tabs, initial = 0 }: { tabs: { label: string; content: React.ReactNode }[]; initial?: number }) {
  const [active, setActive] = React.useState(initial);
  const refs = React.useRef<(HTMLButtonElement | null)[]>([]);

  // Roving tabindex: arrows move focus AND selection, Home/End jump to the ends.
  function onKeyDown(e: React.KeyboardEvent) {
    const last = tabs.length - 1;
    let next = active;
    if (e.key === 'ArrowRight') next = active === last ? 0 : active + 1;
    else if (e.key === 'ArrowLeft') next = active === 0 ? last : active - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = last;
    else return;
    e.preventDefault();
    setActive(next);
    refs.current[next]?.focus();
  }

  return (
    <div>
      <div role="tablist" onKeyDown={onKeyDown} className="flex gap-1 border-b border-border">
        {tabs.map((t, i) => (
          <button
            key={t.label}
            ref={(el) => { refs.current[i] = el; }}
            role="tab"
            id={`tab-${i}`}
            aria-selected={i === active}
            aria-controls={`panel-${i}`}
            tabIndex={i === active ? 0 : -1}
            onClick={() => setActive(i)}
            className={cn(
              '-mb-px border-b-2 px-4 py-2 text-sm font-medium transition-colors',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
              i === active
                ? 'border-brand text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tabs.map((t, i) => (
        <div key={t.label} role="tabpanel" id={`panel-${i}`} aria-labelledby={`tab-${i}`} hidden={i !== active} className="pt-6">
          {t.content}
        </div>
      ))}
    </div>
  );
}
```
The roving `tabIndex` (only the active tab is `0`) is what makes Tab jump *past* the tablist into the
panel, which is the behavior screen-reader users expect.

---

## Select

Use the native `<select>`. A custom listbox needs typeahead, arrow navigation, `aria-activedescendant`
and virtualization to match it, and the native control gets the platform picker on mobile for free.

```tsx
<select
  className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm
             focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2
             disabled:cursor-not-allowed disabled:opacity-50"
>
  <option value="">Choose a plan</option>
  <option value="pro">Pro</option>
</select>
```
Style the arrow with `appearance-none` + a background SVG only if the design truly needs it.

---

## Toast

```tsx
'use client';
import * as React from 'react';
import { cn } from '@/lib/utils';

type Toast = { id: number; message: string; variant?: 'default' | 'error' };
const Ctx = React.createContext<(m: string, v?: Toast['variant']) => void>(() => {});
export const useToast = () => React.useContext(Ctx);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<Toast[]>([]);
  const push = React.useCallback((message: string, variant: Toast['variant'] = 'default') => {
    const id = Date.now();
    setToasts((t) => [...t, { id, message, variant }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000);
  }, []);

  return (
    <Ctx.Provider value={push}>
      {children}
      {/* aria-live announces without stealing focus; 'assertive' only for errors */}
      <div aria-live="polite" className="fixed bottom-4 right-4 z-[1200] flex flex-col gap-2">
        {toasts.map((t) => (
          <div key={t.id} role={t.variant === 'error' ? 'alert' : 'status'}
            className={cn(
              'animate-in slide-in-from-bottom-2 rounded-md border px-4 py-3 text-sm shadow-lg',
              t.variant === 'error' ? 'border-destructive/30 bg-destructive/10' : 'border-border bg-card',
            )}>
            {t.message}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}
```
Never use a toast for something the user must act on — put that inline. 5s minimum; longer if there
is an action inside it.

---

## Tooltip

```tsx
<span className="group relative inline-flex">
  <button aria-describedby="tip-save" className="…">Save</button>
  <span role="tooltip" id="tip-save"
    className="pointer-events-none absolute -top-9 left-1/2 -translate-x-1/2 whitespace-nowrap
               rounded-md bg-foreground px-2 py-1 text-xs text-background opacity-0
               transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
    Saves and closes
  </span>
</span>
```
`group-focus-within` is what makes it keyboard-reachable — hover alone excludes keyboard users.
**A tooltip may never carry information available nowhere else**, and never wrap a disabled control
(disabled elements do not fire hover). Touch devices have no hover at all.

---

## Switch

```tsx
<button
  role="switch"
  aria-checked={on}
  onClick={() => setOn(!on)}
  className={cn(
    'inline-flex h-6 w-11 shrink-0 items-center rounded-full border-2 border-transparent transition-colors',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
    on ? 'bg-brand' : 'bg-input',
  )}
>
  <span className={cn('h-5 w-5 rounded-full bg-background shadow transition-transform',
                       on ? 'translate-x-5' : 'translate-x-0')} />
</button>
```
A switch applies immediately; a checkbox waits for submit. Don't dress one as the other. The 44px
target: wrap it in a label with padding rather than growing the visual.

---

## Accordion

Use `<details>`/`<summary>` — keyboard, `Enter`/`Space` and screen-reader semantics are built in.

```tsx
<details className="group border-b border-border">
  <summary className="flex cursor-pointer list-none items-center justify-between py-4 text-base font-medium
                      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    How does billing work?
    <ChevronDown className="h-4 w-4 transition-transform group-open:rotate-180" aria-hidden />
  </summary>
  <div className="pb-4 text-sm leading-6 text-muted-foreground">…</div>
</details>
```
`list-none` removes the default marker (plus `[&::-webkit-details-marker]:hidden` for older WebKit).
Height cannot be transitioned on `<details>` — animate the chevron and the content's opacity instead.

---

## Pagination

```tsx
<nav aria-label="Pagination" className="flex items-center justify-between border-t border-border pt-4">
  <p className="text-sm text-muted-foreground">
    Showing <span className="font-medium tabular-nums">{from}</span>–
    <span className="font-medium tabular-nums">{to}</span> of{' '}
    <span className="font-medium tabular-nums">{total}</span>
  </p>
  <div className="flex gap-2">
    <Button variant="outline" size="sm" disabled={page === 1} onClick={prev}>Previous</Button>
    <Button variant="outline" size="sm" disabled={page === pages} onClick={next}>Next</Button>
  </div>
</nav>
```
Always state the range and total — "Next" with no context is disorienting. Mark the current page with
`aria-current="page"` if you render numbered links.

---

## React Native equivalents

Mobile has **no icon library, no `react-native-svg`, no `reanimated`, no gesture-handler**. Build
from `View`/`Text`/`Pressable`/`Animated`:

- **Skeleton** — a `View` with `backgroundColor: colors.muted` and an `Animated.loop` on opacity
  between 0.5 and 1 over ~1200ms.
- **Badge** — a `View` with `borderRadius: 999`, `paddingHorizontal: 10`, `paddingVertical: 2`,
  containing a 12px `Text`.
- **Modal** — RN's built-in `<Modal transparent animationType="fade">`; add your own backdrop
  `Pressable` and an explicit close button (there is no `Esc`).
- **Switch** — RN ships `<Switch />`. Use it; do not rebuild it.
- **Tabs** — expo-router `Tabs` for navigation; for in-screen switching, a row of `Pressable`s with
  `accessibilityRole="tab"` and `accessibilityState={{ selected }}`.
- **Toast** — an `Animated.View` positioned absolutely above the safe-area inset, plus
  `AccessibilityInfo.announceForAccessibility(message)` so it is spoken.
- **Icons** — compose small marks from `View`s (a rotated 45° square with two borders makes a
  chevron) or design without icons. Do **not** import `lucide-react-native`; it is not installed and
  the bundle will fail.
