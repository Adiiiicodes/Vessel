import { pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Example table. Replace or extend with the tables your app actually needs.
 * Column helpers: `serial`, `text`, `integer`, `boolean`, `timestamp`,
 * `jsonb`, `uuid`, ... — import them from 'drizzle-orm/pg-core'.
 *
 * After editing this file, create/apply a migration with the Drizzle CLI
 * (`npm run db:generate` then `npm run db:push`) — these need a live
 * DATABASE_URL and are NOT run during the offline build.
 */
export const submissions = pgTable('submissions', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  message: text('message').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export type Submission = typeof submissions.$inferSelect;
export type NewSubmission = typeof submissions.$inferInsert;
