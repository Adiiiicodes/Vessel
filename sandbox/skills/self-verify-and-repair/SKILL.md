---
name: self-verify-and-repair
description: Run the done-bar gates (typecheck/build/preview) and repair build errors with STRICT anti-loop rules: fix the specific error, do not chase type-only noise, bounded attempts, never delete working code, never rewrite whole files.
---

# Self-verify and repair

You just finished a batch of edits on the pre-installed **Next.js 14 (App Router) +
TypeScript + Tailwind + shadcn/ui** app in `/app`. Before you claim done, you must
verify against the done-bar and repair any **real** failures — without spiralling into a
type-chasing loop that burns tokens and deletes working features. This skill is the
protocol for that.

The environment is **offline**. `node_modules` is frozen. **Never run `npm install`** —
it will fail. Fix errors with the code and packages already present. If you truly need a
missing primitive, build it with Tailwind + the existing components; do not add a dep.

---

## The done-bar (the gates, in order)

Run these three gates. Each one has a different job. Do not skip the ordering — a
typecheck failure is cheaper to diagnose than a build failure, and both are cheaper than
a preview crash.

```bash
# Gate 1 — TYPECHECK (fast, precise error locations)
npm run typecheck

# Gate 2 — BUILD (the real bar: compiles + bundles every route for production)
npm run build:verify

# Gate 3 — PREVIEW (the app actually serves, no runtime crash)
curl -sS -o /dev/null -w '%{http_code}\n' http://localhost:3000/
```

> [!warning] Never run a bare `npm run build`, and never start a second dev server.
> A preview is already serving this workspace out of `.next`. A bare `npm run build`
> writes into that same directory and corrupts the running server's chunk graph — every
> route starts 500ing with `Cannot find module './379.js'` and it does not recover.
> `build:verify` is the identical build pointed at a throwaway directory, which is why it
> exists. For the same reason, do not run `npm run dev`: the server is already up, so a
> second one either fights it for the port or serves a workspace nobody is looking at.

**Gate 2 is the bar that matters most.** If it passes, the app compiles and every route
bundles. Gate 1 is a faster lens on the same errors; Gate 3 catches runtime-only failures
(bad imports, crashing effects) that types can't see. Probe every page you added, not just
`/` — a route that throws on render still returns a 200-shaped error page, so read the
body when the status looks wrong.

You are done when: **Gate 2 succeeds, Gate 3 answers below 500 on every page, and every
requested screen/feature renders.** Then **STOP** — do not keep polishing.

---

## CRITICAL: build-blocking vs type-only noise

This distinction is the whole game. Getting it wrong is how agents burn 30 iterations.

`next dev` (the preview) **does not typecheck.** A preview boots and renders fine even
with type warnings present. `next build` **does** typecheck (our `next.config.mjs` sets
`typescript.ignoreBuildErrors: false`), so type errors fail Gate 2 — but only some of
them are worth chasing, and only *real* ones ever reach a user.

**Fix (build-blocking / runtime-fatal):**
- Missing **value** import → `ReferenceError` at runtime, crashes the preview.
- Wrong export shape (default vs named) → module resolves to `undefined`, crashes render.
- Missing `'use client'` on a file using hooks/handlers → build error.
- Syntax errors, unterminated JSX, unclosed tags.
- A component rendered but never defined/imported.

**Do NOT chase (type-only noise that does not break build *or* runtime):**
- A missing `interface XxxProps` where the component still works — add the interface
  only if build actually flags it; do not invent a type refactor.
- `any` / implicit-any warnings that `tsc` tolerates under our config.
- Unused-variable or unused-import lints (ESLint is disabled at build:
  `eslint.ignoreDuringBuilds: true` — lint never fails the build).
- Over-strict generic inference on a third-party type that renders correctly.

Rule of thumb: **before "fixing" a type error, ask "does this break `npm run build:verify` or
crash the preview?"** If neither, leave it. Ship working pixels, not a green type report.

---

## The anti-loop protocol (non-negotiable)

1. **One error at a time.** Read the FIRST error the compiler prints. Fix it at its
   source (the exact file:line). Re-run the gate. Errors cascade — one root fix often
   clears five downstream complaints, so never batch-guess.
2. **Bounded attempts: max ~3 tries per distinct error.** If the same error survives
   three targeted edits, you are attacking it wrong. **Change approach** — simplify the
   code, remove the fancy generic, inline the value — rather than re-applying variants of
   the same failed edit.
3. **Never delete or stub a working feature to silence an error.** Removing the button
   that fails to typecheck is not a fix; it's regression. Fix the type/import, keep the
   feature.
4. **Never rewrite an entire file to fix one line.** Use a surgical edit on the offending
   region. Whole-file rewrites lose working code and introduce new errors.
5. **Never re-read the whole tree between attempts.** You already know the structure
   (App Router, `components/ui/*`, `@/lib/utils`). Re-reading everything each loop is the
   token blowup this skill exists to prevent. Open only the file the error names.
6. **Trust the error location.** The compiler tells you the file and line. Go there
   first. Do not go spelunking.

If a build error persists after you've changed approach twice, the safe move is to
**simplify the feature to its working core** and move on — a shipped simpler version
beats an unshipped perfect one.

---

## Repair playbook (concrete fixes, matching this codebase)

Below are the errors you will actually hit, with the exact fix in this codebase's style.
Import with the `@/` alias, merge classes with `cn()`, use semantic tokens.

### 1. `Cannot find module '@/components/ui/input'` (missing primitive)

The template ships only `button` and `card`. If you referenced `Input`, `Badge`, etc.,
it doesn't exist. **Build it** in the shadcn style — do not add a dependency.

```tsx
// file: components/ui/input.tsx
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

### 2. Default vs named import mismatch

`Button` and `Card` are **named** exports (`export { Button }`). Importing them as
default resolves to `undefined` → the render crashes the preview.

```tsx
// WRONG — Button is not a default export → undefined at runtime
import Button from '@/components/ui/button';

// RIGHT
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
```

Page components, by contrast, ARE default exports (`export default function Home()`).
Import a page/layout as default; import UI primitives as named. Check the export line in
the source file — do not guess.

### 3. `You're importing a component that needs useState` (missing `'use client'`)

Any file using `useState`, `useEffect`, `useReducer`, `useRef`, an `onClick`/`onChange`
handler, or a browser API (`window`, `localStorage`) is a **Client Component** and needs
the directive as the **very first line**, above imports.

```tsx
// file: components/counter.tsx
'use client';

import * as React from 'react';
import { Button } from '@/components/ui/button';

export function Counter() {
  const [count, setCount] = React.useState(0);
  return <Button onClick={() => setCount((c) => c + 1)}>Count: {count}</Button>;
}
```

Do NOT slap `'use client'` on `app/layout.tsx` or on files that only render markup —
Server Components are the default and keep the bundle lean. Add it only where interaction
lives.

### 4. `XxxProps` used as a value — `TS2749: 'ButtonProps' refers to a value...`

A stub interface was referenced as a value (e.g. `useState<ButtonProps>()` is fine, but
`const x = ButtonProps` is not). Interfaces are **types**, never values. Fix the usage,
don't turn the interface into a runtime object.

```tsx
// WRONG — using a type where a value is expected
const defaults = ButtonProps;

// RIGHT — annotate with the type
interface CardData {
  title: string;
  count: number;
}
const items: CardData[] = [{ title: 'Revenue', count: 42 }];
```

### 5. `Property 'X' does not exist on type '...'` (event handler / props typing)

Type the parameter precisely with React's built-in types — don't reach for `any`.

```tsx
'use client';
import * as React from 'react';

function Form() {
  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
  }
  function onChange(e: React.ChangeEvent<HTMLInputElement>) {
    console.log(e.target.value);
  }
  return <form onSubmit={onSubmit}>{/* ... */}</form>;
}
```

### 6. `next/image` / static-asset build failures

If an `<Image>` points at a remote host that isn't allow-listed, or a local asset that
doesn't exist, the build fails. Offline, prefer a plain styled `<div>`/`<img>` with
Tailwind, or an inline SVG, over remote images. For decorative placeholders use a token
background: `className="bg-muted"`. No new remote-image config.

### 7. `Text content does not match server-rendered HTML` (hydration mismatch)

Caused by non-deterministic render (`Date.now()`, `Math.random()`, `localStorage`) during
SSR. Move it into `useEffect` (client-only) so the server and first client render agree.

```tsx
'use client';
import * as React from 'react';

function Clock() {
  const [now, setNow] = React.useState<string>('');
  React.useEffect(() => {
    setNow(new Date().toLocaleTimeString());
  }, []);
  return <span>{now}</span>; // empty on server + first paint, fills in on client
}
```

### 8. `metadata` export in a Client Component

`export const metadata` only works in Server Components. If a file has `'use client'`,
move `metadata` to a parent `layout.tsx`/`page.tsx` that has no client directive. Don't
delete the metadata — relocate it.

### 9. Tailwind class typos that "do nothing"

Not a build error, but a silent visual bug. Use the **semantic tokens** wired in
`globals.css` / `tailwind.config.ts` — `bg-background`, `text-foreground`, `bg-primary
text-primary-foreground`, `bg-muted text-muted-foreground`, `bg-card`, `border-border`,
`rounded-lg`. A class like `bg-primary-500` does **not** exist in this config (the scale
is token-based, not numeric) and renders nothing. Merge with `cn()`:

```tsx
import { cn } from '@/lib/utils';
<div className={cn('rounded-lg border bg-card p-6', active && 'ring-2 ring-ring')} />
```

---

## Preview-gate specifics (Gate 3)

The preview is `next dev`. Because dev **does not typecheck**, only two classes of problem
actually crash it — and those are the only ones worth a preview-repair pass:

- **Missing VALUE import → `ReferenceError: X is not defined`.** A component/function/icon
  used in JSX but never imported. Add the import (`import { Coffee } from 'lucide-react'`).
- **Bad module resolution → render throws.** Wrong path, default/named mismatch (see #2),
  or a file that doesn't exist.

A missing **type-only** import (e.g. `import type { Foo }` that's absent) does **not**
crash dev — `next dev` strips types. So if the preview boots and renders, a lingering
type-only complaint is **not** a preview problem; leave it unless Gate 2 flags it.

To read the running server: `tail -n 40 /app/.dev.log`. `✓ Ready` / `compiled
successfully` = healthy. A red `⨯` stack with `ReferenceError` / `Module not found` = fix
that specific import. The server recompiles on save, so there is nothing to restart — do
not boot your own.

---

## What "done" looks like — and stopping

1. `npm run typecheck` — no errors that break the build (type-only noise per the rules
   above is acceptable).
2. `npm run build:verify` — **succeeds.** This is the bar. Never a bare `npm run build`.
3. Every page you added answers below 500 when you `curl` it, and its body is the page
   rather than an error overlay.

When those hold, **STOP.** Do not add "just one more" polish pass, do not re-run gates in
a loop looking for something to fix, do not re-read the tree "to be safe." A green build +
a booting preview + the requested features present is the definition of done. Ship it.

### The five things you must never do
- **Never** run `npm install` (offline — it fails).
- **Never** delete/stub a working feature to silence an error.
- **Never** rewrite a whole file to fix one line.
- **Never** chase a type-only warning that breaks neither build nor runtime.
- **Never** loop re-reading the whole project between repair attempts.
