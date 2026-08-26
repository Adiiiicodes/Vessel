import { neon } from '@neondatabase/serverless';
import { drizzle, type NeonHttpDatabase } from 'drizzle-orm/neon-http';
import * as schema from './schema';

/**
 * Lazy Drizzle client over Neon's serverless HTTP driver.
 *
 * The client is created on the FIRST call to `getDb()`, never at import time,
 * so the server can boot (and the health route can answer) even before a
 * DATABASE_URL exists. Runtime queries go over HTTPS (port 443), so they work
 * through the sandbox egress allowlist.
 *
 * Rule: only call `getDb()` inside a request handler (a route). Never at module
 * top level.
 */
let _db: NeonHttpDatabase<typeof schema> | null = null;

export function getDb(): NeonHttpDatabase<typeof schema> {
  if (_db) return _db;
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. It is injected at preview boot by the platform. ' +
        'Never call getDb() at module top level.',
    );
  }
  _db = drizzle(neon(url), { schema });
  return _db;
}
