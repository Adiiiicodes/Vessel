import { neon } from '@neondatabase/serverless';
import { drizzle, type NeonHttpDatabase } from 'drizzle-orm/neon-http';
import * as schema from './schema';

/**
 * Lazy Drizzle client over Neon's serverless HTTP driver.
 *
 * IMPORTANT — build safety: the client is created on FIRST call to `getDb()`,
 * NOT at import time. This lets `next build` / static prerender import this
 * module (and anything that re-exports it) without a live `DATABASE_URL` and
 * without ever opening a network connection.
 *
 * Rule: only call `getDb()` inside request-time code — a Route Handler
 * (`app/api/.../route.ts`), a Server Action (`'use server'`), or a dynamic
 * (non-prerendered) Server Component. NEVER call it at module top level or in
 * a component that renders at build time.
 */
let _db: NeonHttpDatabase<typeof schema> | null = null;

export function getDb(): NeonHttpDatabase<typeof schema> {
  if (_db) return _db;
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. Add it to .env.local (see AGENTS.md). ' +
        'Never call getDb() during build or prerender.',
    );
  }
  const sql = neon(url);
  _db = drizzle(sql, { schema });
  return _db;
}
