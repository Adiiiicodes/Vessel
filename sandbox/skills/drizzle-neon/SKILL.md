---
name: drizzle-neon
description: Drizzle ORM + Neon serverless Postgres: schema definition, drizzle-kit push, .env.local DATABASE_URL wiring, query patterns, server actions/route handlers. Root-cause fix for the Neon-never-pushed bug.
---

# Drizzle ORM + Neon serverless Postgres

Pull this in when the app needs a **real Postgres database** — persisted records, auth
users, CRUD, anything that must survive a reload. This is the persistence layer for the
Next.js 14 App Router template you're already editing. Stay inside the existing
conventions (`@/` alias, Server Components by default, Tailwind tokens for UI).

## THE #1 BUG — read this first

**Symptom:** every DB route returns 500, or the production build fails with
`relation "…" does not exist`.
**Cause:** the schema was defined in code but **never pushed to the Neon branch**, so the
tables don't exist in the database. Defining `db/schema.ts` does **nothing** to Neon on its
own.

**The fix — do BOTH, every time you touch the schema:**

1. `DATABASE_URL` must be present in **`.env.local`** (the harness writes it; verify it's
   there — see "Wiring" below).
2. Run **`npx drizzle-kit push`** after creating or editing any table. This is what
   actually creates/alters the tables in Neon. Skipping it is the entire bug.

If a query 500s, your first move is not to touch the query — it's to re-run
`npx drizzle-kit push` and confirm it prints `Changes applied`.

## The environment is already set up — DO NOT reinstall

- The Drizzle + Neon packages are **already installed and frozen** in `node_modules`. The
  sandbox has **no internet** — `npm install` will fail. Never run it.
- These are the pinned versions present; use them, don't change them:
  - `drizzle-orm` `0.36.4` — query builder + runtime
  - `@neondatabase/serverless` `0.10.4` — the Neon HTTP/WS driver
  - `drizzle-kit` `0.28.1` (dev) — the `push`/`generate` CLI
  - `dotenv` `16.4.7` (dev) — loads `.env.local` into `drizzle.config.ts`
- Do **not** edit `package.json` to add DB libraries. Everything you need is here.

## File layout (follow this exactly)

```
drizzle.config.ts      ← drizzle-kit config (root)
db/
  index.ts             ← the db client — import { db } from '@/db'
  schema.ts            ← tables + relations + inferred types
app/…                  ← pages, route handlers, server actions
.env.local             ← DATABASE_URL (gitignored, never commit)
```

`@/db` resolves to `db/index.ts` and `@/db/schema` to `db/schema.ts` via the `@/*` alias
already in `tsconfig.json`. Server-only code (schema, client, actions, route handlers)
never ships to the browser — do not add `'use client'` to any file that imports `@/db`.

## Wiring: DATABASE_URL in .env.local

`.env.local` holds the Neon connection string. `.gitignore` already ignores `.env*.local`,
so it's never committed. The URL is **server-only** — never prefix it `NEXT_PUBLIC_`, never
hard-code it in a source file, never log it.

```bash
# .env.local  (Neon requires sslmode=require)
DATABASE_URL=postgresql://user:password@ep-cool-name-123456.us-east-2.aws.neon.tech/neondb?sslmode=require
```

If `.env.local` is missing or `DATABASE_URL` is unset, `drizzle-kit push` and every query
throw. Verify it exists before doing anything else.

## drizzle.config.ts

`drizzle-kit` does **not** auto-load `.env.local` — load it explicitly with `dotenv`, and do
it **before** `defineConfig` reads `process.env`.

```ts
// drizzle.config.ts
import { config } from 'dotenv';
config({ path: '.env.local' });

import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: { url: process.env.DATABASE_URL! },
  strict: true,
  verbose: true,
});
```

## db/index.ts — the client

Use the **neon-http** driver. It's single-shot HTTP per query — the right choice for Next.js
Server Components, server actions, and route handlers. Pass `schema` so the relational query
API (`db.query.*`) works.

```ts
// db/index.ts
import { drizzle } from 'drizzle-orm/neon-http';
import { neon } from '@neondatabase/serverless';
import * as schema from './schema';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not set — check .env.local');
}

const sql = neon(process.env.DATABASE_URL);
export const db = drizzle(sql, { schema });
```

**neon-http has no interactive transactions** (`db.transaction(...)` is unavailable over
HTTP). This is fine for almost every generated app. Only if you genuinely need multi-statement
transactions, switch that one client to the WebSocket driver:

```ts
// transactions only — costs a connection, use sparingly
import { drizzle } from 'drizzle-orm/neon-serverless';
import { Pool } from '@neondatabase/serverless';
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
export const db = drizzle(pool, { schema });
```

## db/schema.ts — define tables

Use `pg-core` builders. Give every table a primary key, mark required columns `.notNull()`,
give sensible `.default()`s, and always add `createdAt`. Export `$inferSelect` / `$inferInsert`
types so the rest of the app is typed.

```ts
// db/schema.ts
import {
  pgTable, serial, text, integer, boolean, timestamp, uuid, pgEnum,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';

export const roleEnum = pgEnum('role', ['user', 'admin']);

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  role: roleEnum('role').notNull().default('user'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const posts = pgTable('posts', {
  id: serial('id').primaryKey(),
  authorId: uuid('author_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  slug: text('slug').notNull().unique(),
  content: text('content').notNull().default(''),
  views: integer('views').notNull().default(0),
  published: boolean('published').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// Relations power the db.query.* API. Define BOTH sides.
export const usersRelations = relations(users, ({ many }) => ({
  posts: many(posts),
}));

export const postsRelations = relations(posts, ({ one }) => ({
  author: one(users, { fields: [posts.authorId], references: [users.id] }),
}));

// Inferred types — use these everywhere instead of hand-writing shapes.
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Post = typeof posts.$inferSelect;
export type NewPost = typeof posts.$inferInsert;
```

Column cribs: `serial` = auto-int PK; `uuid().defaultRandom()` = UUID PK; `text`, `integer`,
`boolean`, `timestamp(..., { withTimezone: true })`, `numeric('price', { precision: 10, scale: 2 })`,
`jsonb('data').$type<MyShape>()`. Enums must be declared with `pgEnum` and are pushed as
Postgres enum types.

## Push the schema (the load-bearing step)

After **every** schema create/edit:

```bash
npx drizzle-kit push
```

This diffs `db/schema.ts` against the Neon branch and applies the changes directly — no SQL
files needed. Expect output ending in `Changes applied`. If it prints
`No schema changes, nothing to migrate`, the DB already matches. **If you skip this, the
tables do not exist and every query 500s** — this is the #1 bug at the top of this file.

`npx drizzle-kit generate` (writes SQL to `./drizzle`) is optional and only for tracked
migrations — for this sandbox, `push` is what you want.

## Query patterns

Import the client and tables, plus operators from `drizzle-orm`.

```ts
import { db } from '@/db';
import { posts, users } from '@/db/schema';
import { eq, and, desc, ilike, sql } from 'drizzle-orm';

// SELECT all, newest first
const all = await db.select().from(posts).orderBy(desc(posts.createdAt));

// SELECT one by a unique column (destructure — select() returns an array)
const [post] = await db.select().from(posts).where(eq(posts.slug, slug));
if (!post) { /* 404 */ }

// Filtered + limited
const published = await db
  .select()
  .from(posts)
  .where(and(eq(posts.published, true), ilike(posts.title, `%${q}%`)))
  .limit(20);

// INSERT — .returning() gives back the created row(s)
const [created] = await db
  .insert(posts)
  .values({ authorId, title, slug, content })
  .returning();

// UPDATE
await db.update(posts).set({ published: true }).where(eq(posts.id, id));

// Atomic increment (raw SQL fragment)
await db.update(posts).set({ views: sql`${posts.views} + 1` }).where(eq(posts.id, id));

// DELETE
await db.delete(posts).where(eq(posts.id, id));
```

**Relational reads** (needs relations defined + `schema` passed to `drizzle`):

```ts
const feed = await db.query.posts.findMany({
  where: (p, { eq }) => eq(p.published, true),
  with: { author: true },
  orderBy: (p, { desc }) => [desc(p.createdAt)],
  limit: 10,
});

const one = await db.query.posts.findFirst({
  where: (p, { eq }) => eq(p.slug, slug),
  with: { author: true },
});
```

Explicit joins when you need shaped columns:

```ts
const rows = await db
  .select({ title: posts.title, author: users.name })
  .from(posts)
  .innerJoin(users, eq(posts.authorId, users.id));
```

## Reading in Server Components — force-dynamic

A page that reads the DB must render **at request time**, not at build time. A Server
Component with no `fetch()` is statically prerendered by default, so `npm run build` would run
your query during the build — offline that fails, and even online it bakes stale data. Mark
any DB-reading page dynamic:

```tsx
// app/posts/page.tsx  (Server Component — no 'use client')
import { db } from '@/db';
import { posts } from '@/db/schema';
import { desc } from 'drizzle-orm';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';

export const dynamic = 'force-dynamic'; // DB read at request time — required

export default async function PostsPage() {
  const rows = await db.select().from(posts).orderBy(desc(posts.createdAt));
  return (
    <main className="container mx-auto max-w-3xl py-12">
      <h1 className="mb-8 text-3xl font-bold tracking-tight">Posts</h1>
      <div className="space-y-4">
        {rows.map((post) => (
          <Card key={post.id}>
            <CardHeader>
              <CardTitle>{post.title}</CardTitle>
            </CardHeader>
            <CardContent className="text-muted-foreground">{post.content}</CardContent>
          </Card>
        ))}
        {rows.length === 0 && (
          <p className="text-muted-foreground">No posts yet.</p>
        )}
      </div>
    </main>
  );
}
```

## Mutations — server actions

Prefer server actions for form writes. Validate input, mutate, then `revalidatePath` so the
UI refreshes. Return a plain object for errors — never throw raw DB errors at the user.

```ts
// app/posts/actions.ts
'use server';

import { db } from '@/db';
import { posts } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { revalidatePath } from 'next/cache';

function slugify(s: string) {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export async function createPost(formData: FormData) {
  const title = String(formData.get('title') ?? '').trim();
  const content = String(formData.get('content') ?? '').trim();
  if (!title) return { error: 'Title is required' };

  await db.insert(posts).values({
    authorId: /* current user id */ '…',
    title,
    slug: slugify(title),
    content,
  });

  revalidatePath('/posts');
  return { ok: true };
}

export async function deletePost(id: number) {
  await db.delete(posts).where(eq(posts.id, id));
  revalidatePath('/posts');
}
```

Wire it from a client form:

```tsx
// components/new-post-form.tsx
'use client';
import { createPost } from '@/app/posts/actions';
import { Button } from '@/components/ui/button';

export function NewPostForm() {
  return (
    <form action={createPost} className="space-y-4">
      <input name="title" placeholder="Title" required
        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm" />
      <textarea name="content" placeholder="Write something…"
        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm" />
      <Button type="submit">Publish</Button>
    </form>
  );
}
```

## Mutations — route handlers (for fetch/JSON APIs)

When a client needs JSON (or an external caller hits an endpoint), use a route handler.

```ts
// app/api/posts/route.ts
import { NextResponse } from 'next/server';
import { db } from '@/db';
import { posts } from '@/db/schema';
import { desc } from 'drizzle-orm';

export const dynamic = 'force-dynamic';

export async function GET() {
  const rows = await db.select().from(posts).orderBy(desc(posts.createdAt));
  return NextResponse.json(rows);
}

export async function POST(req: Request) {
  const body = await req.json();
  if (!body?.title) {
    return NextResponse.json({ error: 'title required' }, { status: 400 });
  }
  const [created] = await db.insert(posts).values(body).returning();
  return NextResponse.json(created, { status: 201 });
}
```

Dynamic-segment handler:

```ts
// app/api/posts/[id]/route.ts
import { NextResponse } from 'next/server';
import { db } from '@/db';
import { posts } from '@/db/schema';
import { eq } from 'drizzle-orm';

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const [post] = await db.select().from(posts).where(eq(posts.id, Number(params.id)));
  if (!post) return NextResponse.json({ error: 'not found' }, { status: 404 });
  return NextResponse.json(post);
}
```

## Pitfalls — avoid these

- **Forgetting `npx drizzle-kit push`** after a schema edit. #1 cause of 500s. Push, always.
- **No `export const dynamic = 'force-dynamic'`** on a DB-reading page/handler → build-time
  prerender hits the DB → `npm run build` fails.
- **`'use client'` on a file that imports `@/db`.** The driver is server-only; this leaks the
  connection string and breaks the build. Keep DB access in Server Components, actions, and
  route handlers.
- **`NEXT_PUBLIC_DATABASE_URL` / hard-coded URL.** Server-only. It lives in `.env.local`.
- **Expecting `.select()` to return one row.** It returns an array — destructure `const [x] =`
  and handle the empty case.
- **`db.transaction(...)` with neon-http.** Unsupported over HTTP — restructure, or use the
  WebSocket driver for that one path.
- **Editing an enum's values** then querying without pushing — the Postgres enum type is stale
  until `push`.

## Definition of done

1. `db/schema.ts`, `db/index.ts`, and `drizzle.config.ts` exist and match the conventions above.
2. `DATABASE_URL` is set in `.env.local`.
3. **`npx drizzle-kit push` has been run and printed `Changes applied`** (tables exist in Neon).
4. Every DB-reading page/handler is `force-dynamic`; no file importing `@/db` is a client file.
5. `npx tsc --noEmit` passes and `npm run build` succeeds.
6. The requested feature actually reads/writes real rows — verified, no 500s.
