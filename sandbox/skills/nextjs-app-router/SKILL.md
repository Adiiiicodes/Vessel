---
name: nextjs-app-router
description: "App Router conventions: server vs client components, routing, layouts, data patterns, metadata, and the pre-installed-app contract."
---

# Next.js 14 App Router

You are **customizing a pre-installed app**, not scaffolding one. The workspace already
has a working **Next.js 14 (App Router) + TypeScript + Tailwind + shadcn/ui** project with
`node_modules` frozen and **no internet**. Your job is to add routes, components, and logic
that build cleanly. Everything below is how this codebase already works — follow it exactly.

## The contract (read first)
- **Do not run `npm install`.** It fails (no network). Only use packages already in
  `package.json`: `next` (14.2.35), `react`/`react-dom` (18.3.1), `lucide-react`, `clsx`,
  `tailwind-merge`, `class-variance-authority`, `tailwindcss-animate`.
- **Do not touch** `package.json`, `next.config.mjs`, `postcss.config.mjs`, `tsconfig.json`,
  or `tailwind.config.ts` unless the task genuinely requires it.
- **Import with the `@/` alias** (`tsconfig` maps `@/*` → `./*`): `@/components/ui/button`,
  `@/lib/utils`. Never write long `../../` chains.
- **Reuse the primitives.** `Button` and `Card` exist in `components/ui/`. Extend them; merge
  classes with `cn()` from `@/lib/utils`. Match the file style: single quotes, 2-space indent,
  semicolons, semantic Tailwind tokens (`bg-background`, `text-muted-foreground`, `border`).
- **Done = `npm run build` succeeds** and every requested screen renders without a runtime
  crash. Build, fix the specific error the compiler names, stop.

## Rule #1: Server Components by default
Every file under `app/` and `components/` is a **Server Component** unless its **first line**
is `'use client'`. Server Components render on the server, ship zero JS, and can be `async`.
Add `'use client'` **only** when the file needs one of:

| Needs a client component | Stays a server component |
| --- | --- |
| `useState` / `useReducer` / `useEffect` / `useRef` | Static markup, layout, text |
| Event handlers (`onClick`, `onChange`, `onSubmit`) | `async` data fetching |
| Browser APIs (`window`, `localStorage`, `document`) | Reading `params` / `searchParams` |
| Hooks from `next/navigation` (`useRouter`, `usePathname`) | Rendering other components |
| Context providers, animation libs, charts | Metadata, `generateMetadata` |

**Keep `'use client'` at the leaves.** Don't mark a whole page client just because one button
is interactive — extract the interactive part into its own small client component and keep the
page a server component. A server component may import and render a client component freely; a
client component may **not** import a server component (pass it as `children` instead).

```tsx
// app/page.tsx — SERVER component (no 'use client')
import { Button } from '@/components/ui/button';
import { LikeButton } from '@/components/like-button'; // client leaf

export default function Home() {
  return (
    <main className="container mx-auto py-16">
      <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">Dashboard</h1>
      <LikeButton />       {/* interactivity is isolated here */}
      <Button>Static server-rendered button</Button>
    </main>
  );
}
```

```tsx
// components/like-button.tsx — CLIENT leaf
'use client';

import { useState } from 'react';
import { Heart } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function LikeButton() {
  const [liked, setLiked] = useState(false);
  return (
    <Button variant="outline" onClick={() => setLiked((v) => !v)}>
      <Heart className={liked ? 'fill-current text-primary' : ''} />
      {liked ? 'Liked' : 'Like'}
    </Button>
  );
}
```

## Routing — the file system IS the router
Routes are folders under `app/`. A folder becomes a URL segment; a `page.tsx` inside makes it
routable. Files named below are the **only** special filenames — everything else is just a
regular module you import.

| File | URL / role |
| --- | --- |
| `app/page.tsx` | `/` (home) |
| `app/about/page.tsx` | `/about` |
| `app/blog/[slug]/page.tsx` | `/blog/:slug` (dynamic segment) |
| `app/shop/[...cat]/page.tsx` | `/shop/*` (catch-all) |
| `app/layout.tsx` | shared shell wrapping all routes (required root) |
| `app/loading.tsx` | Suspense fallback while the segment loads |
| `app/error.tsx` | error boundary (**must** be `'use client'`) |
| `app/not-found.tsx` | 404 UI for the segment |
| `app/api/foo/route.ts` | HTTP endpoint at `/api/foo` (no `page.tsx` here) |
| `app/(marketing)/…` | route **group** — parentheses folder, not in the URL |

**Colocate freely.** Components used by one route can live beside its `page.tsx`; shared ones go
in `components/`. Only `page.tsx` / `route.ts` are publicly routable — other files are private.

## Dynamic segments & params (Next 14 = synchronous)
In **Next 14**, `params` and `searchParams` are **plain objects**, not Promises. Type them and
read them directly — do **not** `await` them (that is Next 15 syntax and will mis-type here).

```tsx
// app/products/[id]/page.tsx — SERVER component
import { notFound } from 'next/navigation';
import { getProduct } from '@/lib/data';

export default function ProductPage({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams: { [key: string]: string | string[] | undefined };
}) {
  const product = getProduct(params.id);
  if (!product) notFound(); // renders the nearest not-found.tsx
  return (
    <main className="container mx-auto py-16">
      <h1 className="text-3xl font-bold">{product.name}</h1>
    </main>
  );
}
```

For a fully static export, provide the known params so the build can prerender them:

```tsx
export function generateStaticParams() {
  return [{ id: '1' }, { id: '2' }]; // -> /products/1, /products/2
}
```

## Layouts & nesting
`app/layout.tsx` is the **root layout** — it is the only place `<html>` and `<body>` are
rendered, and it must render `{children}`. Keep the existing one; add providers or a shared
nav here. Any folder can add its own `layout.tsx` to wrap just that subtree (e.g. a dashboard
shell). Layouts **preserve state** and don't re-render on navigation within their subtree.

```tsx
// app/layout.tsx — matches the template; extend, don't replace <html>/<body>
import type { Metadata } from 'next';
import './globals.css';
import { SiteHeader } from '@/components/site-header';

export const metadata: Metadata = {
  title: 'Acme',
  description: 'A polished starter app',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">
        <SiteHeader />
        {children}
      </body>
    </html>
  );
}
```

```tsx
// app/dashboard/layout.tsx — nested shell for /dashboard/*
export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="container mx-auto grid grid-cols-[220px_1fr] gap-8 py-10">
      <aside className="space-y-2">{/* sidebar nav */}</aside>
      <section>{children}</section>
    </div>
  );
}
```

## Special UI files
```tsx
// app/loading.tsx — SERVER; shown instantly while the segment streams in
export default function Loading() {
  return <div className="container mx-auto py-16 text-muted-foreground">Loading…</div>;
}
```

```tsx
// app/error.tsx — MUST be a client component (it uses hooks + reset)
'use client';

import { Button } from '@/components/ui/button';

export default function Error({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="container mx-auto flex flex-col items-center gap-4 py-16">
      <p className="text-lg font-medium">Something went wrong.</p>
      <Button onClick={reset}>Try again</Button>
    </div>
  );
}
```

```tsx
// app/not-found.tsx — SERVER; rendered by notFound() or an unknown URL
import Link from 'next/link';
import { Button } from '@/components/ui/button';

export default function NotFound() {
  return (
    <div className="container mx-auto flex flex-col items-center gap-4 py-24 text-center">
      <h2 className="text-2xl font-semibold">Page not found</h2>
      <Button asChild={false}><Link href="/">Go home</Link></Button>
    </div>
  );
}
```

## Navigation
- **Links:** always `next/link`, never a bare `<a href>` for internal routes.
  `import Link from 'next/link'` → `<Link href="/about">About</Link>`.
- **Programmatic:** `useRouter` from **`next/navigation`** (never `next/router`, that's the old
  Pages Router). It only works in a client component.
- **Active state:** `usePathname()` (client) to highlight the current nav item.
- **Server-side redirect:** `redirect('/login')` from `next/navigation` inside a server component
  or action.

```tsx
'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { cn } from '@/lib/utils';

export function NavLink({ href, label }: { href: string; label: string }) {
  const pathname = usePathname();
  const active = pathname === href;
  return (
    <Link
      href={href}
      className={cn('text-sm transition-colors hover:text-foreground',
        active ? 'font-medium text-foreground' : 'text-muted-foreground')}
    >
      {label}
    </Link>
  );
}
```

## Metadata (SEO) — no `<head>` tags by hand
Export a `metadata` object (static) or an async `generateMetadata` (depends on `params`) from a
`layout.tsx` or `page.tsx`. Next injects `<title>`, `<meta>`, Open Graph, etc. Never write a
manual `<head>`.

```tsx
// static — top of any server page.tsx
import type { Metadata } from 'next';
export const metadata: Metadata = {
  title: 'Pricing',
  description: 'Simple, transparent plans.',
};
```

```tsx
// dynamic — derived from the route params
import type { Metadata } from 'next';
import { getProduct } from '@/lib/data';

export function generateMetadata({ params }: { params: { id: string } }): Metadata {
  const p = getProduct(params.id);
  return { title: p ? p.name : 'Not found', description: p?.summary };
}
```
Child metadata **merges over** parent metadata, so set app-wide defaults (`title`, `description`)
once in the root layout and override per page.

## Data patterns
Pick the simplest that fits. Most generated apps have **no backend** — prefer in-repo seed data
plus client-side `localStorage`, and reach for route handlers/actions only when the task needs
real persistence or an API surface.

**1. Static / seed data (default).** Put typed sample data in `lib/data.ts` and import it in
server components. Real, believable content — never lorem ipsum.

```ts
// lib/data.ts
export type Product = { id: string; name: string; price: number; summary: string };
export const products: Product[] = [
  { id: '1', name: 'Aeropress Go', price: 39, summary: 'Compact travel coffee press.' },
];
export const getProduct = (id: string) => products.find((p) => p.id === id);
```

**2. Client state + persistence (no backend).** `useState`/`useReducer` in a client component;
persist with `localStorage` inside `useEffect` (guard for SSR — `localStorage` is undefined on
the server, so only touch it in effects/handlers).

```tsx
'use client';
import { useEffect, useState } from 'react';

export function useCart() {
  const [items, setItems] = useState<string[]>([]);
  useEffect(() => {
    const saved = localStorage.getItem('cart');
    if (saved) setItems(JSON.parse(saved));
  }, []);
  useEffect(() => { localStorage.setItem('cart', JSON.stringify(items)); }, [items]);
  return { items, setItems };
}
```

**3. Route handlers (when you need an API).** `app/api/<name>/route.ts` exports async functions
named for HTTP verbs. Use the Web `Response`/`Request` or `next/server` helpers.

```ts
// app/api/products/route.ts
import { NextResponse } from 'next/server';
import { products } from '@/lib/data';

export async function GET() {
  return NextResponse.json(products);
}

export async function POST(req: Request) {
  const body = await req.json();
  return NextResponse.json({ ok: true, received: body }, { status: 201 });
}
```

**4. Server Actions (mutations without an API route).** A function marked `'use server'` that a
form can call directly. Good for form submits; revalidate afterward.

```tsx
// app/contact/page.tsx — server component with an inline action
import { revalidatePath } from 'next/cache';

async function submit(formData: FormData) {
  'use server';
  const email = String(formData.get('email'));
  // persist here…
  revalidatePath('/contact');
}

export default function Contact() {
  return (
    <form action={submit} className="container mx-auto max-w-sm space-y-3 py-16">
      <input name="email" type="email" required
        className="w-full rounded-md border bg-background px-3 py-2 text-sm" />
      <button className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground">
        Subscribe
      </button>
    </form>
  );
}
```

**Fetching from a server component** (only if a real reachable URL exists — remember the sandbox
has no internet, so external `fetch` at build/runtime will fail; prefer seed data):

```tsx
export default async function Page() {
  const res = await fetch('http://localhost:3000/api/products', { cache: 'no-store' });
  const products = await res.json();
  return <ul>{products.map((p: { id: string; name: string }) => <li key={p.id}>{p.name}</li>)}</ul>;
}
```

## Offline gotchas (these break the build — avoid them)
- **`next/font/google` downloads fonts at build time** → fails with no network. Use the offline
  pairings in `lib/fonts.ts` (`npm run pairing -- <name>`, fonts load from `@fontsource` packages already in
  node_modules) or Geist from `layout.tsx`. Do not add Google Fonts.
- **`next/image` with a remote host** needs `remotePatterns` config and throws at runtime for
  unconfigured hosts. For placeholder imagery use local files under `public/`, a solid
  `bg-muted` block, or a plain `<img>` — don't wire up remote images.
- **No new dependencies.** If a design needs a component you don't have (tabs, dialog, dropdown),
  **build it** with Tailwind + `useState` + the existing primitives. Do not import a UI library.
- **`useRouter`/`usePathname` from `next/navigation`**, not `next/router`. Mixing them is a
  common crash.
- **`'use client'` files can't export `metadata`** or be `async` — keep those in server files.

## Fast checklist before you build
1. New screen → `app/<route>/page.tsx`, server component unless it needs interactivity.
2. Interactivity → extract a small `'use client'` leaf; keep the page a server component.
3. Dynamic URL → `[param]` folder; read `params.x` **synchronously**; `notFound()` when missing.
4. Shared chrome → root or nested `layout.tsx`; per-page SEO → `metadata` / `generateMetadata`.
5. Data → seed in `lib/`, client state via `localStorage`, or a `route.ts` / server action.
6. Style with semantic tokens + `cn()`; reuse `Button`/`Card`; `@/` imports only.
7. `npm run build`, fix the specific error, stop.
