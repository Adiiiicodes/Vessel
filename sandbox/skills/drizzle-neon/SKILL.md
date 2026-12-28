---
name: drizzle-neon
description: Request-time Drizzle/Neon HTTP persistence, compiled schema ownership, atomic mutations and safe errors for Next.js and Fastify.
---

# Drizzle + Neon: one real data layer

## Match the staged project

| Runtime | Schema | Client | Runtime environment |
| --- | --- | --- | --- |
| Next.js in-process DB | lib/db/schema.ts | getDb from @/lib/db | .env.local / process.env.DATABASE_URL |
| Shared companion API | src/db/schema.ts in backend/ or server/ | getDb from ../db | that backend's .env / process.env.DATABASE_URL |

A web/mobile dual product calls ONE companion API and shares its records. Do not add a second web database. Animation/3D is independent of data capability: when an in-process DB is staged, keep the lazy lib/db helper; otherwise use the companion API.

## Runtime queries, offline builds

Call getDb INSIDE a Route Handler, Server Action or dynamic Server Component. Never at module top level or in a statically prerendered page. Server pages that query data use `export const dynamic = 'force-dynamic'`. Do not replace the lazy helper with an eager `db = drizzle(neon(...))` export. Import `eq`, `and`, `sql`, etc from drizzle-orm explicitly.

The URL is **server-only** — never prefix it `NEXT_PUBLIC_`. Never expose credentials in client bundles.

DATABASE_URL, NEON_URL and AUTH_SECRET are owned by the platform. No placeholder DSNs, new providers, dotenv dependency, NEXT_PUBLIC secrets, environment writes, migration commands or npm install during generation. The platform compiles the Drizzle schema, injects verified credentials, applies it, and checks the live definition. Keep the web instrumentation proxy hook and the companion env/proxy imports.

## Schema and invariants

- Export every table from the configured schema module. Accounts opt in by re-exporting the shipped accounts table.
- Use PKs, unique keys for natural identities, foreign keys, required columns, defaults, and typed dates/times. Normalize email server-side before inserts and lookups.
- A new NOT NULL column on existing rows needs an explicit safe backfill/default or staged migration. Never silently make it nullable or drop records to force the push through.
- The runtime driver is `drizzle-orm/neon-http` pinned in package.json. Interactive `db.transaction(async tx => ...)` is UNSUPPORTED and throws at runtime. Do not use it.
- Independent prebuilt statements can use `db.batch([...])` for an atomic batch. Dependent concurrency-sensitive writes use a single SQL statement, e.g. a guarded UPDATE ... WHERE remaining > 0 RETURNING, or a CTE that updates stock and inserts the reservation atomically. Counting rows and then inserting is a race even inside two sequential queries. A conditional count subquery alone does not serialize concurrent bookings.
- **A batch of dependent writes (a buy that restocks and logs).** A batch is one transaction, so a later statement sees what an earlier one did, but a statement that matches zero rows is not a failure: guard every later statement on the first one having changed a row in THIS transaction (`now()` is the transaction time), or a second tap restocks twice. One batch means the mark, the restock and the log all happen or none does; this is how a shared list, a stock count and a history row stay in step.
  ```ts
  // itemId was read from the shopping row first. The first statement is the guard: zero rows back = already bought (409).
  const mine = sql`exists (select 1 from shopping_items where id = ${id} and bought_by = ${me.userId} and bought_at = now())`;
  const [marked] = await db.batch([
    db.update(shoppingItems).set({ boughtBy: me.userId, boughtAt: sql`now()` })
      .where(and(eq(shoppingItems.id, id), eq(shoppingItems.crewId, me.crewId), isNull(shoppingItems.boughtAt))).returning({ id: shoppingItems.id }),
    db.update(items).set({ quantity: sql`${items.quantity} + ${qty}` })
      .where(and(eq(items.id, itemId), eq(items.crewId, me.crewId), mine)),
    db.execute(sql`insert into pantry_events (crew_id, user_id, kind, item_id, qty) select ${me.crewId}, ${me.userId}, 'bought', ${itemId}, ${qty} where ${mine}`),
  ]);
  if (marked.length === 0) return reply.code(409).send({ error: 'Already bought' });
  ```
- **Time ranges** (a chair, room, court or person booked from-to). `insert ... where not exists (overlap)` races, and a unique (resource, start) misses 10:00-10:45 vs 10:30-11:00 (a barbershop build double-booked a barber this way). drizzle-kit push cannot create an EXCLUDE constraint, so claim slots: a `booking_slots (booking_id references bookings on delete cascade, resource_id, slot timestamptz)` table with `uniqueIndex` on (resource_id, slot), and ONE statement that inserts the booking and every slot it covers. A taken slot raises unique violation `23505`, which aborts the whole statement (the booking row too): answer 409. No `on conflict do nothing` on the slots.
  ```ts
  await db.execute(sql`with b as (insert into bookings (barber_id, starts_at, ends_at, customer_email) values (${barberId}, ${start}, ${end}, ${email}) returning id, barber_id, starts_at, ends_at)
    insert into booking_slots (booking_id, resource_id, slot)
    select b.id, b.barber_id, s from b, generate_series(date_bin('15 minutes', b.starts_at, timestamptz '2000-01-01'), b.ends_at - interval '1 microsecond', interval '15 minutes') s`);
  ```
  A CAPACITY (8 seats, 10 players) is never `count(*)` inside the insert: two requests at once both count 9 and both insert (a football build let 11 play). Number the places: a unique (parent_id, seat) index, a `check (seat between 1 and <capacity>)`, and one insert that takes the first free number; a race hits the unique index and answers 409 (retry once), never an 11th row. A WAITLIST move-up happens in the same statement as the drop-out, never as a second query after it:
  ```ts
  await db.execute(sql`with gone as (delete from rsvps where match_id = ${matchId} and user_id = ${userId} and status = 'in' returning seat),
    nxt as (select id from rsvps where match_id = ${matchId} and status = 'waiting' and exists (select 1 from gone) order by created_at limit 1 for update skip locked)
    update rsvps set status = 'in', seat = (select seat from gone) from nxt where rsvps.id = nxt.id`);
  ```
  Cancel or reschedule frees the slots in the same statement (`with c as (update bookings set status = 'cancelled' where id = ${id} and ... returning id) delete from booking_slots using c where booking_slots.booking_id = c.id`). Everything that occupies the resource claims slots in the same table, in its own single statement: a desk block (maintenance, time off), a lesson, a hold. A block that does "check for bookings, then insert" races the booking it was meant to stop (a tennis build).
- `.onConflictDoNothing().returning()` can return zero rows. Treat that as a rejected/duplicate operation, not success. Update/delete predicates include ownership and use RETURNING to distinguish a missing row from a successful write.

## Input and output

Validate with zod at the server boundary, including ids and numeric/time conversions. Await the write. Return total `{ ok: true, data? } | { ok: false, error: string }` results and a non-2xx status for rejected API mutations. Log driver errors server-side and send fixed safe user messages. Do not emit success from a catch or render fake sample rows after a failed mutation, and never hard-code sample records as a fallback for an empty table: an empty table shows the designed empty state, and demo data comes only from `app/seed/route.ts`.

Seeding is idempotent, parent-first and non-destructive. When the design or brief shows records (repeated rows, cards, a dashboard list, listing pages) you MUST write `app/seed/route.ts` with the records the design shows; a page that reads your own table with no seed route is flagged. Read any operator credentials from the environment, never literal defaults or a README password. The platform strips the dev-only web /seed route at publish. The platform calls it with no user session and a `x-seed-token` header equal to `process.env.SEED_TOKEN`: check that token first and never use `requireSession`/`getSession`/`redirect` in the seed route. Never use a public diagnostics route as your application's health/auth check.

## Verification

For requested backend operations provide backend.verify.json using actual HTTP routes. Cover successful create/read/update/delete, rejected malformed input, unauthenticated/foreign-owner rejection, and persistence. Scenarios use `${RUN}` markers; include checks against the real table so a 200 response with a fake success cannot pass. Keep scenarios bounded and clean up only their own test records. Build/typecheck and GET / alone do not prove writes work.

## Security and privacy (the platform checks these after your build)

- Never `sql.raw`, `sql.unsafe` or `db.execute` with a built string; Drizzle operators and the `sql` tagged template are parameterised.
- A user-owned table has a `userId` column that references `users.id` with `onDelete: 'cascade'`; every update, delete and select for a signed-in user filters on it in the `where`.
- A public route selects only ids, counts and dates from a table that holds personal data (name, email, phone, address, message); the personal columns are read only behind `requireSession()`.
- The `consents` table and `content/privacy-inventory.json` are platform-owned: write consent rows through `consentRecord()` in the same `db.batch`, and do not edit either.
- Do not change dependency versions: nothing can be installed, and the platform reports any advisory against the shipped versions.
