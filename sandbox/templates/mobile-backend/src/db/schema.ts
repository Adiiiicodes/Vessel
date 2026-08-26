import { pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Example table. Replace or extend with the tables your app actually needs.
 * Column helpers: `serial`, `text`, `integer`, `boolean`, `timestamp`,
 * `jsonb`, `uuid`, ... — import them from 'drizzle-orm/pg-core'.
 *
 * After editing this file, the schema is applied to the database at preview
 * boot by the platform (`drizzle-kit push`). You do NOT run migrations
 * yourself — there is no live DATABASE_URL while you are building.
 */
export const items = pgTable('items', {
  id: serial('id').primaryKey(),
  title: text('title').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export type Item = typeof items.$inferSelect;
export type NewItem = typeof items.$inferInsert;
