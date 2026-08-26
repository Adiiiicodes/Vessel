import type { Config } from 'drizzle-kit';

/**
 * Drizzle Kit config — used ONLY by the CLI (`npm run db:generate` / `db:push`),
 * never by `next build`. These commands need a live DATABASE_URL and internet;
 * they are not part of the offline build.
 */
export default {
  schema: './lib/db/schema.ts',
  out: './lib/db/migrations',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? '',
  },
} satisfies Config;
