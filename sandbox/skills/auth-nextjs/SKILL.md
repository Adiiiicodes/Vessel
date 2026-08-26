---
name: auth-nextjs
description: Auth recipes for Next App Router incl. an admin_only env-credential mode (ADMIN_EMAIL/ADMIN_PASSWORD, no public register), cookie sessions, route protection. Creds in .env.local (gitignored).
---

# Auth for Next.js 14 (App Router)

Pull this in when the app needs sign-in, protected pages, an admin area, or "only I can log in".
Everything here builds **offline** with the deps already in `package.json` — **no new packages**.
Sessions are signed with the Web Crypto API (works in Node **and** Edge/middleware). Passwords
are hashed/compared with `node:crypto`. No `jose`, no `bcrypt`, no `jsonwebtoken`, no `next-auth`.

## Pick a mode first

| mode | when | login | register | users table |
| --- | --- | --- | --- | --- |
| `none` | fully public site, no accounts | — | — | no |
| `admin_only` | single owner (blog, dashboard, CMS); "only I sign in" | env credentials | **never** | no |
| `public` | real multi-user product (sign-up) | DB lookup | yes | yes (needs a persistence layer) |

Default to **`admin_only`** whenever there is exactly one operator and no self-serve sign-up.
It needs **no database** and **no `/register`** route — the credentials live in `.env.local`.

---

## 0. Secrets in `.env.local` (gitignored)

The template's `.gitignore` already ignores `.env*.local`, so `.env.local` is never committed and
is not secret-scanned. Write it verbatim (do **not** prefix with `NEXT_PUBLIC_` — that would leak to
the browser):

```bash
# .env.local  — admin_only mode
SESSION_SECRET=<64 hex chars>
ADMIN_EMAIL=owner@example.com
ADMIN_PASSWORD=change-me-to-a-strong-passphrase
```

Generate the session secret once (offline, Node built-in):

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

`SESSION_SECRET` signs the cookie — a strong random value. `ADMIN_*` are the login credentials.

---

## 1. `lib/session.ts` — signed cookie (pure, Edge-safe)

This file has **no `next/*` imports** and uses only Web Crypto, so it is safe to import from
middleware (Edge runtime). Do not add `node:crypto` or `next/headers` here.

```ts
// lib/session.ts
export type SessionPayload = { sub: string; role: 'admin' | 'user'; exp: number };

export const COOKIE_NAME = 'session';
export const SESSION_MAX_AGE = 60 * 60 * 24 * 7; // 7 days, seconds

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64url(s: string): Uint8Array {
  const norm = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(norm + '==='.slice((norm.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacKey(): Promise<CryptoKey> {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET is not set — add it to .env.local');
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

/** Serialize + sign a payload into a `body.signature` token. */
export async function signSession(payload: SessionPayload): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(), enc.encode(body));
  return `${body}.${b64url(new Uint8Array(sig))}`;
}

/** Verify signature + expiry. Returns the payload or null. Never throws on bad input. */
export async function verifySession(token: string | undefined): Promise<SessionPayload | null> {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(), unb64url(sig), enc.encode(body));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(unb64url(body))) as SessionPayload;
    if (typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}
```

---

## 2. `lib/auth.ts` — server-only helpers (Node runtime)

Uses `next/headers` (cookie store) and `node:crypto` (constant-time compare). **Never import this
from middleware or a Client Component** — it reads `ADMIN_PASSWORD` and touches the cookie store.

```ts
// lib/auth.ts
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  COOKIE_NAME,
  SESSION_MAX_AGE,
  signSession,
  verifySession,
  type SessionPayload,
} from '@/lib/session';

/** Constant-time compare of two strings via fixed-length digests (no length leak). */
function safeEqual(a: string, b: string): boolean {
  const da = createHash('sha256').update(a).digest();
  const db = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, db);
}

/** admin_only: check the submitted credentials against the env vars. */
export function verifyAdmin(email: string, password: string): boolean {
  const e = process.env.ADMIN_EMAIL;
  const p = process.env.ADMIN_PASSWORD;
  if (!e || !p) throw new Error('ADMIN_EMAIL / ADMIN_PASSWORD not set — add them to .env.local');
  // Compare both fields so a wrong email is still constant-time.
  return safeEqual(email.trim().toLowerCase(), e.toLowerCase()) && safeEqual(password, p);
}

/** Read + verify the current session. Call from Server Components / Actions / Route Handlers. */
export async function getSession(): Promise<SessionPayload | null> {
  return verifySession(cookies().get(COOKIE_NAME)?.value);
}

/** Set the signed cookie. Call ONLY inside a Server Action or Route Handler. */
export async function createSession(sub: string, role: SessionPayload['role']): Promise<void> {
  const token = await signSession({ sub, role, exp: Date.now() + SESSION_MAX_AGE * 1000 });
  cookies().set(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production', // localhost is http
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_MAX_AGE,
  });
}

/** Clear the cookie. Call ONLY inside a Server Action or Route Handler. */
export function destroySession(): void {
  cookies().delete(COOKIE_NAME);
}

/** Guard a page: redirect to /login when signed out. Returns a non-null session. */
export async function requireSession(): Promise<SessionPayload> {
  const s = await getSession();
  if (!s) redirect('/login');
  return s;
}

/** Guard by role (e.g. admin dashboards). */
export async function requireRole(role: SessionPayload['role']): Promise<SessionPayload> {
  const s = await requireSession();
  if (s.role !== role) redirect('/login');
  return s;
}
```

---

## 3. `middleware.ts` — route protection at the edge

Root-level file. Imports **only** `lib/session.ts` (Edge-safe). Guards everything except the public
allow-list, and bounces a signed-in user away from `/login`.

```ts
// middleware.ts
import { NextResponse, type NextRequest } from 'next/server';
import { COOKIE_NAME, verifySession } from '@/lib/session';

// Routes reachable while signed out. Add marketing/landing routes here.
const PUBLIC_PATHS = ['/login'];

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const session = await verifySession(req.cookies.get(COOKIE_NAME)?.value);

  const isPublic = PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));

  if (session && pathname === '/login') {
    return NextResponse.redirect(new URL('/', req.url));
  }
  if (!session && !isPublic) {
    const url = new URL('/login', req.url);
    url.searchParams.set('next', pathname); // remember where they were headed
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

// Skip Next internals, static assets, and the auth API (if you add route handlers).
export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|api/auth).*)'],
};
```

> Middleware is defense-in-depth, not the only gate. Still call `getSession()` / `requireRole()`
> inside pages that render sensitive data — a page can be reached by a Server Action or a fetch that
> the matcher doesn't cover.

---

## 4. Form primitives (build-your-own, no new dep)

The template ships `button` + `card` only. Add these two the same way (shadcn tokens, `cn()`):

```tsx
// components/ui/input.tsx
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

```tsx
// components/ui/label.tsx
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

---

## 5. `admin_only` login + logout (Server Actions)

```ts
// app/login/actions.ts
'use server';
import { redirect } from 'next/navigation';
import { createSession, destroySession, verifyAdmin } from '@/lib/auth';

export type LoginState = { error?: string };

export async function login(_prev: LoginState, formData: FormData): Promise<LoginState> {
  const email = String(formData.get('email') ?? '');
  const password = String(formData.get('password') ?? '');
  const next = String(formData.get('next') ?? '/') || '/';

  if (!verifyAdmin(email, password)) {
    return { error: 'Invalid email or password.' };
  }
  await createSession(email.trim().toLowerCase(), 'admin');
  redirect(next.startsWith('/') ? next : '/'); // redirect() throws — keep it out of try/catch
}

export async function logout(): Promise<void> {
  destroySession();
  redirect('/login');
}
```

```tsx
// app/login/login-form.tsx
'use client';
import { useFormState, useFormStatus } from 'react-dom'; // React 18 / Next 14 — NOT useActionState
import { login, type LoginState } from './actions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

const initial: LoginState = {};

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" className="w-full" disabled={pending}>
      {pending ? 'Signing in…' : 'Sign in'}
    </Button>
  );
}

export function LoginForm({ next }: { next?: string }) {
  const [state, formAction] = useFormState(login, initial);
  return (
    <form action={formAction} className="space-y-4">
      <input type="hidden" name="next" value={next ?? '/'} />
      <div className="space-y-2">
        <Label htmlFor="email">Email</Label>
        <Input id="email" name="email" type="email" autoComplete="email" required />
      </div>
      <div className="space-y-2">
        <Label htmlFor="password">Password</Label>
        <Input id="password" name="password" type="password" autoComplete="current-password" required />
      </div>
      {state.error ? <p className="text-sm text-red-600 dark:text-red-400">{state.error}</p> : null}
      <SubmitButton />
    </form>
  );
}
```

```tsx
// app/login/page.tsx  (Server Component)
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { LoginForm } from './login-form';

export default function LoginPage({ searchParams }: { searchParams: { next?: string } }) {
  return (
    <main className="container mx-auto flex min-h-screen items-center justify-center py-16">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>Sign in</CardTitle>
          <CardDescription>Enter your credentials to continue.</CardDescription>
        </CardHeader>
        <CardContent>
          <LoginForm next={searchParams.next} />
        </CardContent>
      </Card>
    </main>
  );
}
```

Sign-out button — a `<form>` posting the `logout` action (a POST, so it is CSRF-safe unlike a GET link):

```tsx
// components/logout-button.tsx
import { logout } from '@/app/login/actions';
import { Button } from '@/components/ui/button';

export function LogoutButton() {
  return (
    <form action={logout}>
      <Button type="submit" variant="ghost" size="sm">
        Sign out
      </Button>
    </form>
  );
}
```

---

## 6. Reading the session in a protected page

Middleware already blocks anonymous access; still resolve the session for content + role checks:

```tsx
// app/dashboard/page.tsx
import { requireRole } from '@/lib/auth';
import { LogoutButton } from '@/components/logout-button';

export default async function DashboardPage() {
  const session = await requireRole('admin'); // redirects to /login if not an admin
  return (
    <main className="container mx-auto py-12">
      <header className="mb-8 flex items-center justify-between">
        <h1 className="text-3xl font-bold tracking-tight">Dashboard</h1>
        <div className="flex items-center gap-3">
          <span className="text-sm text-muted-foreground">{session.sub}</span>
          <LogoutButton />
        </div>
      </header>
      {/* admin-only content */}
    </main>
  );
}
```

Protect a Server Action the same way — call `requireSession()` / `requireRole()` at its top before
doing any mutation. Never trust the client to have hidden the button.

---

## 7. `public` mode (self-serve sign-up) — deltas only

Reuse **everything above** (session cookie, middleware, forms). The differences:

- You need a persistence layer for users (Neon/Drizzle per the project's DB skill, or an in-memory
  store for a demo). `admin_only` needs none.
- Add `/register` to `PUBLIC_PATHS` and build a register form that mirrors the login form.
- **Store hashed passwords, never plaintext.** Hash with `node:crypto` `scrypt` (offline, built-in):

```ts
// lib/password.ts  (server-only — never import into a Client Component)
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`; // store this string
}

export function verifyPassword(password: string, stored: string): boolean {
  const [saltHex, hashHex] = stored.split(':');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
```

- `register` action: reject duplicate email, `hashPassword`, insert user, then `createSession(userId, 'user')`.
- `login` action: look up by email, `verifyPassword`, then `createSession(userId, 'user')`. Return the
  same generic `'Invalid email or password.'` for both "no such user" and "wrong password" (don't leak
  which emails exist).

---

## Gotchas (read before you ship)

- **`cookies()` placement.** Readable in Server Components / Actions / Route Handlers. **Writable only**
  in Server Actions and Route Handlers — a plain Server Component render cannot `set`/`delete` a cookie.
  Middleware uses `req.cookies` / `NextResponse`, **not** `next/headers`.
- **Keep `lib/session.ts` pure.** It's in the middleware bundle (Edge runtime). Importing `node:crypto`
  or `next/headers` there breaks the build. Web Crypto (`crypto.subtle`, `btoa`/`atob`) only.
- **`redirect()` throws.** Call it at the top level of the action, never inside `try/catch` (the catch
  would swallow the control-flow signal).
- **React 18 hook names.** Use `useFormState` + `useFormStatus` from `react-dom`. `useActionState` is
  React 19 and will not exist here.
- **Never `NEXT_PUBLIC_` the secrets.** `SESSION_SECRET` / `ADMIN_*` are server-only. Prefixing them
  ships them to the browser.
- **`secure` cookies.** Gate on `NODE_ENV === 'production'` so the cookie still works over http on
  localhost / the preview.
- **admin_only has no `/register` and no users table** — that's the whole point. Don't invent one.
- **Verify offline build:** `npx tsc --noEmit` then `npm run build`. Add zero new deps.
