// Database migration runner.
// Applies SQL migrations in order from the repo-root migrations/ directory.
//
// Naming: NNNN_name.sql — FOUR digits, zero-padded. The four-digit prefix is what
// makes a lexical sort a numeric sort, so ordering needs no parsing. Enforced
// below rather than assumed: the schema had accumulated 60
// migrations with THREE-digit prefixes, two duplicate numbers (026, 030) and a
// gap at 025, so file order was only well-defined by accident. ADR-0002 squashed
// all of it into 0001_baseline.sql.
//
// Flags:
//   --dry-run   Verify pending migrations parse + execute cleanly without
//               committing. For every pending file, opens a transaction,
//               applies it, then ROLLBACKs. Useful as a pre-deploy CI gate
//               so a malformed migration fails CI before it touches prod.
//
// Env comes from the shared loader, NOT `dotenv/config`, so migrations run
// against the same DATABASE_URL the server will use. Run it with the target
// environment set — the deploy uses `NODE_ENV=production pnpm run migrate` —
// otherwise the mode defaults to development and picks up `.env`.

import { readdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadEnvFiles } from '../apps/api/src/config/load-env.js';

loadEnvFiles();

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, '../migrations');

/** `NNNN_name.sql` — four digits, then a lowercase/underscore/dash name. */
const MIGRATION_NAME_RE = /^(\d{4})_[a-z0-9][a-z0-9_-]*\.sql$/;

/**
 * Validate the migration set before touching the database.
 *
 * Order is the whole contract of a migration runner, and both failure modes here
 * are silent: a misnamed file sorts somewhere arbitrary, and two files sharing a
 * number apply in an order that depends on the rest of the name. Failing loudly
 * up front is the only way either becomes visible before it has already run.
 */
function validateMigrationNames(files: string[]): string[] {
  const bad = files.filter((f) => !MIGRATION_NAME_RE.test(f));
  if (bad.length > 0) {
    console.error(
      `Migration filenames must be NNNN_name.sql (four digits). Offending file(s):\n` +
        bad.map((f) => `  ${f}`).join('\n'),
    );
    process.exit(1);
  }
  const seen = new Map<string, string>();
  const dupes: string[] = [];
  for (const f of files) {
    const num = MIGRATION_NAME_RE.exec(f)![1]!;
    const prev = seen.get(num);
    if (prev) dupes.push(`  ${num}: ${prev} and ${f}`);
    else seen.set(num, f);
  }
  if (dupes.length > 0) {
    console.error(`Duplicate migration numbers — apply order would be ambiguous:\n${dupes.join('\n')}`);
    process.exit(1);
  }
  return files;
}

const { Pool } = pg;

const DRY_RUN = process.argv.includes('--dry-run');

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL environment variable is required');
    process.exit(1);
  }

  const pool = new Pool({ connectionString: databaseUrl });
  const mode = DRY_RUN ? 'DRY-RUN' : 'APPLY';
  console.log(`Migration runner — mode=${mode}`);

  try {
    // Tracking table, in BOTH modes — dry-run has to read the applied set to
    // know what is pending, and on a fresh database the table does not exist yet.
    // (This used to be an if/else whose two branches were identical, with the
    // dry-run branch commented "we shouldn't create it" while creating it.)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Get list of applied migrations
    const { rows: applied } = await pool.query<{ version: string }>(
      'SELECT version FROM schema_migrations ORDER BY version'
    );
    const appliedSet = new Set(applied.map((r) => r.version));

    // Read migration files
    const files = await readdir(MIGRATIONS_DIR);
    const migrations = validateMigrationNames(files.filter((f) => f.endsWith('.sql'))).sort();

    console.log(`Found ${migrations.length} migration(s)`);

    const pending = migrations.filter((file) => {
      if (appliedSet.has(file)) {
        console.log(`  ✓ ${file} (already applied)`);
        return false;
      }
      return true;
    });
    const pendingCount = pending.length;

    if (DRY_RUN) {
      // Verify the ENTIRE pending chain in ONE transaction, then ROLLBACK.
      // Each migration must see the schema built up by the prior ones — e.g. 005
      // ALTERs the `users` table 001 creates, and 002 uses the uuid-ossp extension
      // 001 enables. That is exactly how APPLY runs. Verifying each migration in
      // its own rolled-back transaction (the old behaviour) wrongly failed every
      // migration that depends on an earlier one. Postgres aborts the transaction
      // on the first error, so we stop there — mirroring a real deploy halting.
      const client = await pool.connect();
      let failed = false;
      try {
        await client.query('BEGIN');
        for (const file of pending) {
          console.log(`  → Verifying ${file}...`);
          const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf-8');
          try {
            await client.query(sql);
            console.log(`  ✓ ${file} applies cleanly`);
          } catch (err) {
            console.error(`  ✗ ${file} would fail:`, err instanceof Error ? err.message : err);
            failed = true;
            break;
          }
        }
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
      if (failed) {
        console.error('Dry-run failed: a pending migration would fail (see above)');
        process.exit(1);
      }
      console.log(`Dry-run OK: ${pendingCount} pending migration(s) verified`);
    } else {
      // APPLY: each migration in its own transaction, recorded on commit.
      for (const file of pending) {
        console.log(`  → Applying ${file}...`);
        const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf-8');
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(sql);
          await client.query(
            'INSERT INTO schema_migrations (version) VALUES ($1)',
            [file]
          );
          await client.query('COMMIT');
          console.log(`  ✓ ${file} applied`);
        } catch (err) {
          await client.query('ROLLBACK');
          console.error(`  ✗ Failed to apply ${file}:`, err);
          throw err;
        } finally {
          client.release();
        }
      }
      console.log('All migrations applied successfully');
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
