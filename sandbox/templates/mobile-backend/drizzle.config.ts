import type { Config } from 'drizzle-kit';

/**
 * Drizzle Kit config — used ONLY by the CLI (`npm run db:generate` / `db:push`),
 * never by the running server. `db:push` needs a live DATABASE_URL and network;
 * it is applied at preview boot by the platform, not by you during the build.
 */
export default {
  schema: './src/db/schema.ts',
  out: './src/db/migrations',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? '',
  },
} satisfies Config;
