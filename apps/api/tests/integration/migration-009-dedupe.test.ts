// Real-Postgres test for migrations/009_subscription_user_unique_index.sql
//
// What it proves:
//   1. The dedupe step picks the right winner per user_id (provider-id rows
//      first, then most recent).
//   2. After the migration, only one live row per user remains; the rest are
//      demoted to 'canceled' (not deleted).
//   3. The unique partial index exists and rejects new INSERTs that would
//      create a second live row for the same user (Postgres SQLSTATE 23505).
//   4. Running the migration on a clean table is a no-op.
//
// Requires a real Postgres reachable via TEST_DATABASE_URL — the test skips
// itself if the env var is unset, so `pnpm test` still passes on machines
// without a database.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = join(
  __dirname,
  '../../migrations/009_subscription_user_unique_index.sql',
);

const dbUrl = process.env.TEST_DATABASE_URL;

// vitest's describe.skipIf keeps `pnpm test` green when no DB is configured.
describe.skipIf(!dbUrl)('migration 009 — dedupe + unique index', () => {
  const schema = `test_009_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let pool: pg.Pool;
  let migrationSql: string;

  beforeAll(async () => {
    migrationSql = await readFile(MIGRATION_PATH, 'utf-8');

    // The schema must exist before any pool connection runs `SET search_path`
    // against it, so create it with a one-shot client first.
    const setupClient = new pg.Client({ connectionString: dbUrl });
    await setupClient.connect();
    await setupClient.query(`CREATE SCHEMA "${schema}"`);
    await setupClient.end();

    pool = new pg.Pool({ connectionString: dbUrl });
    // `pool.query()` checks out connections from the pool nondeterministically,
    // and SET search_path is per-session — so without this hook, some queries
    // would land on the public schema. Setting search_path on every new
    // connection guarantees every checked-out client targets the test schema.
    pool.on('connect', (client) => {
      client.query(`SET search_path TO "${schema}"`).catch(() => {
        /* surfaced on the next real query */
      });
    });

    // Minimal table shape needed by the migration. We deliberately drop
    // the FKs and triggers — the migration only mutates columns we own
    // (status, cancel_at_period_end, updated_at) and reads the sort keys.
    await pool.query(`
      CREATE TABLE "${schema}".subscriptions (
        id                     UUID         PRIMARY KEY,
        user_id                UUID         NOT NULL,
        plan_id                UUID         NOT NULL,
        billing_mode           VARCHAR(20)  NOT NULL DEFAULT 'prepaid',
        provider               VARCHAR(20)  NOT NULL DEFAULT 'stripe',
        cf_subscription_id     VARCHAR(100),
        stripe_subscription_id VARCHAR(100),
        status                 VARCHAR(20)  NOT NULL,
        cancel_at_period_end   BOOLEAN      NOT NULL DEFAULT FALSE,
        current_period_start   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        current_period_end     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        created_at             TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at             TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      )
    `);
  // 30s: vitest's default 10s is enough when this file runs alone but not
  // when the full suite runs in parallel and the network round-trips here
  // get starved for CPU.
  }, 30_000);

  afterAll(async () => {
    if (!pool) return;
    await pool.end();
    // Drop the schema after the pool is closed — the on('connect') hook
    // would re-set search_path to a now-missing schema otherwise.
    const teardownClient = new pg.Client({ connectionString: dbUrl });
    await teardownClient.connect();
    await teardownClient.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await teardownClient.end();
  }, 30_000);

  /** Run the migration's SQL inside our test schema. */
  async function applyMigration(): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(migrationSql);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Wipe any rows + drop the index between tests so each test starts clean. */
  async function reset(): Promise<void> {
    await pool.query('TRUNCATE subscriptions');
    await pool.query('DROP INDEX IF EXISTS idx_subscriptions_user_id_active_unique');
  }

  async function insertSub(row: {
    id?: string;
    userId: string;
    status: 'active' | 'past_due' | 'pending' | 'canceled' | 'expired';
    stripeSubId?: string | null;
    cfSubId?: string | null;
    createdAt?: Date;
  }): Promise<string> {
    const id = row.id ?? randomUUID();
    await pool.query(
      `INSERT INTO subscriptions
         (id, user_id, plan_id, status, stripe_subscription_id, cf_subscription_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, NOW()))`,
      [
        id,
        row.userId,
        randomUUID(),
        row.status,
        row.stripeSubId ?? null,
        row.cfSubId ?? null,
        row.createdAt ?? null,
      ],
    );
    return id;
  }

  it('demotes losers and keeps the row with a provider id, even when older', async () => {
    await reset();
    const userId = randomUUID();

    const olderWithProvider = await insertSub({
      userId,
      status: 'active',
      stripeSubId: 'sub_real_charge_123',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    });
    const newerNoProvider = await insertSub({
      userId,
      status: 'active',
      createdAt: new Date('2026-04-01T00:00:00Z'),
    });

    await applyMigration();

    const { rows } = await pool.query<{ id: string; status: string; cancel_at_period_end: boolean }>(
      `SELECT id, status, cancel_at_period_end FROM subscriptions WHERE user_id = $1 ORDER BY id`,
      [userId],
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

    expect(byId[olderWithProvider]?.status).toBe('active');
    expect(byId[olderWithProvider]?.cancel_at_period_end).toBe(false);
    expect(byId[newerNoProvider]?.status).toBe('canceled');
    expect(byId[newerNoProvider]?.cancel_at_period_end).toBe(true);
  });

  it('breaks ties by created_at DESC when no row has a provider id', async () => {
    await reset();
    const userId = randomUUID();

    const older = await insertSub({
      userId,
      status: 'pending',
      createdAt: new Date('2026-02-01T00:00:00Z'),
    });
    const newer = await insertSub({
      userId,
      status: 'past_due',
      createdAt: new Date('2026-03-15T00:00:00Z'),
    });

    await applyMigration();

    const { rows } = await pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM subscriptions WHERE user_id = $1`,
      [userId],
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    expect(byId[newer]).toBe('past_due');
    expect(byId[older]).toBe('canceled');
  });

  it('does not touch already-terminal rows (canceled / expired)', async () => {
    await reset();
    const userId = randomUUID();

    // Two terminal rows + one live row — only the live one should remain
    // unchanged; terminal rows must not be touched even though they share
    // the user_id.
    const liveId = await insertSub({ userId, status: 'active' });
    const canceledId = await insertSub({ userId, status: 'canceled' });
    const expiredId = await insertSub({ userId, status: 'expired' });

    await applyMigration();

    const { rows } = await pool.query<{ id: string; status: string }>(
      `SELECT id, status FROM subscriptions WHERE user_id = $1`,
      [userId],
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    expect(byId[liveId]).toBe('active');
    expect(byId[canceledId]).toBe('canceled');
    expect(byId[expiredId]).toBe('expired');
  });

  it('handles 3+ duplicates per user', async () => {
    await reset();
    const userId = randomUUID();

    const winner = await insertSub({
      userId,
      status: 'active',
      stripeSubId: 'sub_winner',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    });
    const loser1 = await insertSub({ userId, status: 'past_due' });
    const loser2 = await insertSub({ userId, status: 'pending' });
    const loser3 = await insertSub({ userId, status: 'active' });

    await applyMigration();

    const { rows: live } = await pool.query<{ id: string }>(
      `SELECT id FROM subscriptions
       WHERE user_id = $1 AND status IN ('active','past_due','pending')`,
      [userId],
    );
    expect(live).toHaveLength(1);
    expect(live[0]?.id).toBe(winner);

    const { rows: demoted } = await pool.query<{ id: string }>(
      `SELECT id FROM subscriptions WHERE user_id = $1 AND status = 'canceled'`,
      [userId],
    );
    expect(demoted.map((r) => r.id).sort()).toEqual([loser1, loser2, loser3].sort());
  });

  it('is a no-op on a clean table', async () => {
    await reset();
    const userId1 = randomUUID();
    const userId2 = randomUUID();
    await insertSub({ userId: userId1, status: 'active' });
    await insertSub({ userId: userId2, status: 'past_due' });

    await applyMigration();

    const { rows } = await pool.query<{ status: string; cancel_at_period_end: boolean }>(
      `SELECT status, cancel_at_period_end FROM subscriptions ORDER BY user_id`,
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.status !== 'canceled')).toBe(true);
    expect(rows.every((r) => r.cancel_at_period_end === false)).toBe(true);
  });

  it('creates the unique partial index and it rejects new live duplicates', async () => {
    await reset();
    const userId = randomUUID();
    await insertSub({ userId, status: 'active' });
    await insertSub({ userId, status: 'pending' });

    await applyMigration();

    // Index exists in the test schema.
    const { rows: indexes } = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = $1 AND indexname = 'idx_subscriptions_user_id_active_unique'`,
      [schema],
    );
    expect(indexes).toHaveLength(1);

    // A second live row for the same user must now fail with 23505.
    await expect(
      insertSub({ userId, status: 'active' }),
    ).rejects.toMatchObject({ code: '23505' });

    // But a canceled row for the same user is fine — it's outside the partial
    // index's WHERE clause.
    await expect(
      insertSub({ userId, status: 'canceled' }),
    ).resolves.toEqual(expect.any(String));
  });

  it('is idempotent — running twice does not error', async () => {
    await reset();
    const userId = randomUUID();
    await insertSub({ userId, status: 'active' });
    await insertSub({ userId, status: 'pending' });

    await applyMigration();
    // Second application: the dedupe is a no-op and the index is created with
    // IF NOT EXISTS, so this must succeed.
    await applyMigration();

    const { rows: live } = await pool.query(
      `SELECT id FROM subscriptions
       WHERE user_id = $1 AND status IN ('active','past_due','pending')`,
      [userId],
    );
    expect(live).toHaveLength(1);
  });
});
