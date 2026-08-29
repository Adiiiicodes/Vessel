// Test helpers — real Postgres pool + user fixtures for repository tests.
//
// Connects to the Postgres instance pointed to by TEST_DATABASE_URL (preferred)
// or DATABASE_URL. Tests that depend on these helpers should `describe.skipIf`
// when no DB URL is configured so that `pnpm test` stays green on machines
// without a local database.
//
// `createTestDbPool` returns a fresh pg.Pool per test. `createTestUser` inserts
// a unique users row and returns its UUID. `cleanup` truncates all tables
// touched by the workspace domain (and users) and ends the pool, so each test
// starts from an empty state.
//
// `workspaces` IS A VIEW'S BASE TABLE NOW, not the view. Since 0007 a VIEW named
// `projects` sits over it for the hub's benefit, and `TRUNCATE TABLE projects`
// answers `"projects" is not a table` — so this list names base tables only, and
// `threads` / `runs` are named explicitly rather than left to CASCADE so a
// future FK change cannot quietly orphan them.
//
// NOTE: `cleanup` does a GLOBAL `TRUNCATE … users CASCADE`, so the DB-backed test
// FILES are NOT safe to run in parallel against one shared database — one file's
// teardown wipes another file's fixtures (FK violations). Run them sequentially:
//   TEST_DATABASE_URL=… pnpm exec vitest run <file> --no-file-parallelism
// (one repo test file at a time, or point each at an isolated database).

import pg from 'pg';
import { randomUUID } from 'node:crypto';

export const TEST_DB_URL: string | undefined =
    process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;

export async function createTestDbPool(): Promise<pg.Pool> {
    if (!TEST_DB_URL) {
        throw new Error(
            'TEST_DATABASE_URL or DATABASE_URL must be set to run DB-backed tests',
        );
    }
    const pool = new pg.Pool({ connectionString: TEST_DB_URL });
    return pool;
}

export async function createTestUser(pool: pg.Pool): Promise<string> {
    // Unique email + handle per call so concurrent tests don't collide on the
    // UNIQUE constraints (users.email_key, idx_users_handle). The handle is
    // varchar(50) so we use a 32-hex-char prefix derived from the UUID.
    const id = randomUUID();
    const slug = id.replace(/-/g, '');
    const email = `test-${slug}@example.com`;
    const handle = `t_${slug}`.slice(0, 50);
    await pool.query(
        `INSERT INTO users (id, email, password_hash, name, handle)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, email, 'x', 'Test User', handle],
    );
    return id;
}

/**
 * Truncates the workspace domain tables (and users) and ends the pool.
 *
 * Uses TRUNCATE ... CASCADE so any FKs from project_containers /
 * thread_messages / sessions are also cleared. We deliberately do NOT touch
 * application-managed tables outside this domain (billing, vercel, etc.)
 * because those tests don't share state with us.
 */
export async function cleanup(pool: pg.Pool): Promise<void> {
    try {
        await pool.query(
            `TRUNCATE TABLE
                thread_messages,
                runs,
                threads,
                project_containers,
                workspaces,
                sessions,
                users
             RESTART IDENTITY CASCADE`,
        );
    } finally {
        await pool.end();
    }
}
