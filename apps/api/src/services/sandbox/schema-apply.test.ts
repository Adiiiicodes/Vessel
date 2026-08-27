// FIX-G — the schema apply must be VERIFIED, not inferred from an exit code.
//
// Production evidence this suite encodes: a converted app's Neon branch had zero
// tables while `/app/.vessel-schema-hash` held sha256(lib/db/schema.ts), i.e. the
// in-container `drizzle-kit push` exited 0 without applying any DDL and the
// recorded hash then made every resume skip the push. The properties below are the
// ones that break that loop: verify against the database, only then write the
// marker, retry on the next boot when it fails, and seed exactly once.

import { createHash } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import {
  applySchemaWithVerification,
  buildAppliedGuardCmd,
  buildColumnAlterStatements,
  buildGenerateDdlScript,
  buildMarkerWriteCmd,
  buildSeedProbeCmd,
  missingColumnDefs,
  missingColumnPairs,
  missingTables,
  parseFencedDdl,
  parsePgTableColumns,
  parsePgTableNames,
  parsePostgresDsn,
  parseSeedProbe,
  reapplySchemaIfChanged,
  seedAppOnce,
  splitDrizzleDdl,
  verifyMarkerAgainstLiveDb,
  PG_COLUMN_TYPE_MAP,
  SCHEMA_APPLIED_MARKER,
  SEED_DONE_MARKER,
  SEED_ROUTE_FILE,
  type SchemaApplyDeps,
  type SchemaApplyOptions,
  type SchemaColumnDb,
  type SchemaDb,
  type TableColumnDef,
} from './schema-apply.js';

const silentLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const SCHEMA_SRC = `
import { pgTable, serial, text } from 'drizzle-orm/pg-core';
export const meals = pgTable('meals', { id: serial('id') });
export const categories = pgTable("categories", { id: serial('id') });
export const mealsToCategories = pgTable(
  'meals_to_categories',
  { mealId: serial('meal_id') },
);
`;

const OPTS: SchemaApplyOptions = {
  projectId: 'p1',
  dsn: 'postgresql://u:pw@ep-x.neon.tech/neondb?sslmode=require',
  workDir: '/app',
  schemaFiles: ['lib/db/schema.ts', 'src/db/schema.ts'],
  migrationsOut: 'lib/db/migrations',
  pushLogPath: '/tmp/db-push.log',
};

/**
 * Stub in-container exec. `pushExit` is what the push reports; `ddl` is what the
 * offline generate emits (null = generate produced nothing); `schema` is the
 * source `cat`'d back for parsing (default `SCHEMA_SRC` — pass `KILNHOUSE_SCHEMA_SRC`
 * or a custom source for the column-level tests below). Records every command so
 * a test can assert the marker write did or did not happen.
 */
function makeExec(opts: { pushExit?: number; ddl?: string | null; schema?: string } = {}): {
  exec: (cmd: string) => Promise<string>;
  cmds: string[];
} {
  const cmds: string[] = [];
  const schema = opts.schema ?? SCHEMA_SRC;
  const exec = (cmd: string): Promise<string> => {
    cmds.push(cmd);
    if (cmd.includes('cat lib/db/schema.ts')) {
      // The marker write also cats the schema — distinguish by the sha256sum tail.
      if (cmd.includes('sha256sum')) return Promise.resolve('');
      return Promise.resolve(schema);
    }
    if (cmd.includes('drizzle-kit push')) {
      return Promise.resolve(`__EXIT=${opts.pushExit ?? 0}\nNo changes detected`);
    }
    if (cmd.includes('drizzle-kit generate')) {
      const ddl = opts.ddl === undefined ? 'CREATE TABLE "meals" ("id" serial);' : opts.ddl;
      return Promise.resolve(
        ddl === null ? '__DDL_EXIT=1\ngenerate failed' : `__DDL_BEGIN\n${ddl}\n__DDL_END\n__DDL_EXIT=0`,
      );
    }
    return Promise.resolve('');
  };
  return { exec, cmds };
}

function markerWritten(cmds: string[]): boolean {
  return cmds.some((c) => c.includes(`> ${SCHEMA_APPLIED_MARKER}`));
}

/** The (table, column) pairs `SCHEMA_SRC` declares — exactly what a fully-caught-up DB has. */
const SCHEMA_SRC_COLUMNS = [
  { table: 'meals', column: 'id' },
  { table: 'categories', column: 'id' },
  { table: 'meals_to_categories', column: 'meal_id' },
];

/**
 * `SchemaDb & SchemaColumnDb` fake with sane defaults (tables/columns fully
 * present, matching `SCHEMA_SRC`) so a test only overrides what it cares about —
 * train #25 widened `SchemaApplyDeps.db` to require `columnsPresent` too, and
 * most existing table-level tests have nothing to say about columns.
 */
function fakeDb(overrides: Partial<SchemaDb & SchemaColumnDb> = {}): SchemaDb & SchemaColumnDb {
  return {
    tablesPresent: vi.fn().mockResolvedValue(['meals', 'categories', 'meals_to_categories']),
    columnsPresent: vi.fn().mockResolvedValue(SCHEMA_SRC_COLUMNS),
    runDdl: vi.fn(),
    ...overrides,
  };
}

describe('parsePgTableNames', () => {
  it('reads every declared table, including a prettier-wrapped call', () => {
    expect(parsePgTableNames(SCHEMA_SRC)).toEqual(['meals', 'categories', 'meals_to_categories']);
  });

  it('handles both quote styles, generics, and dedupes', () => {
    const src = "pgTable<'a'>('a', {}); pgTable(`b`, {}); pgTable('a', {});";
    expect(parsePgTableNames(src)).toEqual(['a', 'b']);
  });

  it('returns [] for a schema with no pgTable at all', () => {
    expect(parsePgTableNames('export const x = 1;')).toEqual([]);
  });
});

describe('missingTables', () => {
  it('is the expected-minus-present difference', () => {
    expect(missingTables(['a', 'b', 'c'], ['b'])).toEqual(['a', 'c']);
    expect(missingTables(['a'], ['a'])).toEqual([]);
  });
});

// TRAIN #22 — Kilnhouse (71466fbe): bookings existed, booking_date/booking_time
// did not. A table-only check cannot see that; parsePgTableColumns is the
// finer-grained probe the marker-freshness check needs.
const KILNHOUSE_SCHEMA_SRC = `
import { pgTable, serial, text, integer, timestamp } from 'drizzle-orm/pg-core';

export const workshops = pgTable('workshops', {
  id: serial('id').primaryKey(),
  title: text('title').notNull(),
  capacity: integer('capacity').notNull(),
});

export const bookings = pgTable('bookings', {
  id: serial('id').primaryKey(),
  workshopId: integer('workshop_id').notNull(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  bookingDate: text('booking_date').notNull(),
  bookingTime: text('booking_time').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});
`;

describe('parsePgTableColumns', () => {
  it('reads (table, column) pairs scoped to their own table', () => {
    expect(parsePgTableColumns(KILNHOUSE_SCHEMA_SRC)).toEqual([
      { table: 'workshops', column: 'id' },
      { table: 'workshops', column: 'title' },
      { table: 'workshops', column: 'capacity' },
      { table: 'bookings', column: 'id' },
      { table: 'bookings', column: 'workshop_id' },
      { table: 'bookings', column: 'name' },
      { table: 'bookings', column: 'email' },
      { table: 'bookings', column: 'booking_date' },
      { table: 'bookings', column: 'booking_time' },
      { table: 'bookings', column: 'created_at' },
    ]);
  });

  it('does not mistake a third-argument index/constraint helper for a column', () => {
    const src = `
      export const users = pgTable(
        'users',
        { id: serial('id'), email: text('email') },
        (t) => ({ emailUnique: uniqueIndex('users_email_unique').on(t.email) }),
      );
    `;
    expect(parsePgTableColumns(src)).toEqual([
      { table: 'users', column: 'id' },
      { table: 'users', column: 'email' },
    ]);
  });

  it('returns [] for a schema with no pgTable at all', () => {
    expect(parsePgTableColumns('export const x = 1;')).toEqual([]);
  });
});

describe('missingColumnPairs', () => {
  it('is the expected-minus-present difference over (table, column) pairs', () => {
    const expected = [
      { table: 'bookings', column: 'name' },
      { table: 'bookings', column: 'booking_date' },
    ];
    const present = [{ table: 'bookings', column: 'name' }];
    expect(missingColumnPairs(expected, present)).toEqual([{ table: 'bookings', column: 'booking_date' }]);
    expect(missingColumnPairs(expected, expected)).toEqual([]);
  });
});

describe('the resume guard + marker command pair', () => {
  it('the guard reads the NEW marker, never the discredited .vessel-schema-hash', () => {
    const g = buildAppliedGuardCmd('/app', ['lib/db/schema.ts'], "grep -qs '^DATABASE_URL=' .env.local");
    expect(g).toContain(`cat ${SCHEMA_APPLIED_MARKER}`);
    expect(g).not.toContain('.vessel-schema-hash');
    expect(g).toContain('echo SKIP');
    expect(g).toContain('echo RUN');
  });

  it('the guard requires BOTH an unchanged schema and an on-disk DSN', () => {
    const g = buildAppliedGuardCmd('/app', ['lib/db/schema.ts'], 'DSNCHECK');
    expect(g).toMatch(/if \[ "\$H" = "\$PREV" \] && DSNCHECK; then echo SKIP/);
  });

  it('the marker records the same hash the guard compares against', () => {
    const files = ['lib/db/schema.ts', 'src/db/schema.ts'];
    const g = buildAppliedGuardCmd('/app', files, 'x');
    const w = buildMarkerWriteCmd('/app', files);
    expect(g).toContain(`{ cat ${files.join(' ')} 2>/dev/null; } | sha256sum | cut -d' ' -f1`);
    expect(w).toContain(`{ cat ${files.join(' ')} 2>/dev/null; } | sha256sum | cut -d' ' -f1`);
  });
});

describe('offline DDL generation (the host-side fallback source)', () => {
  it('hides the existing migrations journal so generate emits FULL create DDL', () => {
    const s = buildGenerateDdlScript('/app', 'lib/db/migrations');
    expect(s).toContain('mv lib/db/migrations .vessel-ddl/orig');
    expect(s).toContain('npx --no-install drizzle-kit generate');
    // and restores it afterwards — the app's own history must be untouched.
    expect(s).toContain('mv .vessel-ddl/orig lib/db/migrations');
    expect(s).toContain('rm -rf .vessel-ddl');
  });

  it('fences the SQL so it can be parsed out of merged stdout+stderr', () => {
    const s = buildGenerateDdlScript('/app', 'out');
    expect(s).toContain('echo "__DDL_BEGIN"');
    expect(s).toContain('echo "__DDL_END"');
    expect(parseFencedDdl('noise\n__DDL_BEGIN\nCREATE TABLE "a" ();\n__DDL_END\n__DDL_EXIT=0')).toBe(
      'CREATE TABLE "a" ();',
    );
    expect(parseFencedDdl('__DDL_EXIT=1\nexec_failed')).toBeNull();
    expect(parseFencedDdl('__DDL_BEGIN\n\n__DDL_END')).toBeNull();
  });

  it('splits on drizzle\'s breakpoint, not on `;` (DO blocks contain semicolons)', () => {
    const sql =
      'DO $$ BEGIN CREATE TYPE "role" AS ENUM (\'a\'); EXCEPTION WHEN duplicate_object THEN null; END $$;\n' +
      '--> statement-breakpoint\n' +
      'CREATE TABLE "meals" ("id" serial);';
    const parts = splitDrizzleDdl(sql);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toContain('DO $$');
    expect(parts[1]).toContain('CREATE TABLE "meals"');
  });

  it('drops comment-only chunks', () => {
    expect(splitDrizzleDdl('-- just a note\n--> statement-breakpoint\nCREATE TABLE "a" ();')).toEqual([
      'CREATE TABLE "a" ();',
    ]);
  });
});

describe('parsePostgresDsn', () => {
  it('decomposes a Neon DSN and drops params pg cannot parse', () => {
    expect(
      parsePostgresDsn('postgresql://user:p%40ss@ep-a-b.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require'),
    ).toEqual({
      host: 'ep-a-b.eu-central-1.aws.neon.tech',
      port: 5432,
      user: 'user',
      password: 'p@ss',
      database: 'neondb',
    });
  });

  it('rejects a non-postgres URL rather than silently "verifying"', () => {
    expect(() => parsePostgresDsn('https://example.com/db')).toThrow(/not a postgres DSN/);
    expect(() => parsePostgresDsn('postgresql://host/')).toThrow(/missing host or database/);
  });
});

describe('applySchemaWithVerification — the verification gate', () => {
  it('push exits 0 but the DB has NO tables → FAILED, no marker (the production bug)', async () => {
    const { exec, cmds } = makeExec({ pushExit: 0, ddl: null });
    const runDdl = vi.fn();
    const deps: SchemaApplyDeps = {
      exec,
      db: fakeDb({ tablesPresent: vi.fn().mockResolvedValue([]), runDdl }),
      log: silentLog,
    };
    const r = await applySchemaWithVerification(OPTS, deps);
    expect(r.status).toBe('failed');
    expect(r.markerWritten).toBe(false);
    expect(r.missingTables).toEqual(['meals', 'categories', 'meals_to_categories']);
    expect(markerWritten(cmds)).toBe(false);
    expect(runDdl).not.toHaveBeenCalled();
  });

  it('a failed apply is logged as schema_apply_failed (loud, greppable)', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { exec } = makeExec({ pushExit: 0, ddl: null });
    await applySchemaWithVerification(OPTS, {
      exec,
      db: fakeDb({ tablesPresent: vi.fn().mockResolvedValue([]) }),
      log,
    });
    expect(log.error).toHaveBeenCalledWith(expect.anything(), 'schema_apply_failed');
  });

  it('verified tables → marker written once, via container_push', async () => {
    const { exec, cmds } = makeExec({ pushExit: 0 });
    const r = await applySchemaWithVerification(OPTS, {
      exec,
      db: fakeDb(),
      log: silentLog,
    });
    expect(r).toMatchObject({ status: 'verified', via: 'container_push', missingColumns: [], markerWritten: true });
    expect(cmds.filter((c) => c.includes(`> ${SCHEMA_APPLIED_MARKER}`))).toHaveLength(1);
  });

  it('push failed but the tables ARE there (a prior boot applied them) → verified, no re-apply', async () => {
    const runDdl = vi.fn();
    const r = await applySchemaWithVerification(OPTS, {
      exec: makeExec({ pushExit: 1 }).exec,
      db: fakeDb({ runDdl }),
      log: silentLog,
    });
    expect(r).toMatchObject({ status: 'verified', via: 'none', markerWritten: true });
    expect(runDdl).not.toHaveBeenCalled();
  });

  it('missing tables → HOST-SIDE DDL apply, re-verify, then marker', async () => {
    const { exec, cmds } = makeExec({
      pushExit: 0,
      ddl: 'CREATE TABLE "meals" ("id" serial);\n--> statement-breakpoint\nCREATE TABLE "categories" ("id" serial);',
    });
    const tablesPresent = vi
      .fn()
      .mockResolvedValueOnce([]) // pre-apply: empty branch
      .mockResolvedValueOnce(['meals', 'categories', 'meals_to_categories']); // post-apply
    const runDdl = vi.fn().mockResolvedValue({ applied: 2, alreadyExisted: 0 });
    const r = await applySchemaWithVerification(OPTS, {
      exec,
      db: fakeDb({ tablesPresent, runDdl }),
      log: silentLog,
    });
    expect(r).toMatchObject({ status: 'verified', via: 'host_ddl', markerWritten: true });
    // The fallback must NOT re-run the in-container push — that is the blocked path.
    expect(cmds.filter((c) => c.includes('drizzle-kit push'))).toHaveLength(1);
    expect(runDdl).toHaveBeenCalledWith(OPTS.dsn, [
      'CREATE TABLE "meals" ("id" serial);',
      'CREATE TABLE "categories" ("id" serial);',
    ]);
    expect(markerWritten(cmds)).toBe(true);
  });

  it('host DDL runs but the tables are STILL missing → failed, no marker', async () => {
    const { exec, cmds } = makeExec({ pushExit: 0 });
    const r = await applySchemaWithVerification(OPTS, {
      exec,
      db: fakeDb({
        tablesPresent: vi.fn().mockResolvedValue([]),
        runDdl: vi.fn().mockResolvedValue({ applied: 1, alreadyExisted: 0 }),
      }),
      log: silentLog,
    });
    expect(r.status).toBe('failed');
    expect(markerWritten(cmds)).toBe(false);
  });

  it('the DB cannot even be reached → failed, no marker (unreachable is not "applied")', async () => {
    const { exec, cmds } = makeExec({ pushExit: 0 });
    const r = await applySchemaWithVerification(OPTS, {
      exec,
      db: fakeDb({ tablesPresent: vi.fn().mockRejectedValue(new Error('ETIMEDOUT')) }),
      log: silentLog,
    });
    expect(r.status).toBe('failed');
    expect(markerWritten(cmds)).toBe(false);
  });

  it('RETRY ON NEXT BOOT: no marker ⇒ the resume guard says RUN, not SKIP', async () => {
    // The guard compares the schema hash to the marker's contents. With no marker
    // the file read yields `none`, which can never equal a sha256 — so the next
    // boot re-runs the whole apply. This is the property the old code destroyed by
    // writing the hash on a bare exit 0.
    const guard = buildAppliedGuardCmd('/app', ['lib/db/schema.ts'], 'true');
    expect(guard).toContain(`PREV=$(cat ${SCHEMA_APPLIED_MARKER} 2>/dev/null || echo none)`);
  });

  it('an unparseable schema degrades to trusting the exit code, but says so distinctly', async () => {
    const cmds: string[] = [];
    const exec = (cmd: string): Promise<string> => {
      cmds.push(cmd);
      if (cmd.includes('drizzle-kit push')) return Promise.resolve('__EXIT=0');
      return Promise.resolve(''); // no schema source at all
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const tablesPresent = vi.fn();
    const r = await applySchemaWithVerification(OPTS, { exec, db: fakeDb({ tablesPresent }), log });
    expect(r.status).toBe('unverifiable');
    expect(tablesPresent).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'schema_verify_unparsable_trusting_push_exit');
  });
});

// ---------------------------------------------------------------------------
// buildColumnAlterStatements — TRAIN #25: the type map the deterministic
// host-side ADD COLUMN fallback derives its DDL from.
// ---------------------------------------------------------------------------
describe('buildColumnAlterStatements — the deterministic host-side ADD COLUMN fallback', () => {
  it('covers exactly the conservative builder set the task calls out', () => {
    expect(Object.keys(PG_COLUMN_TYPE_MAP).sort()).toEqual(
      ['boolean', 'date', 'integer', 'jsonb', 'serial', 'text', 'time', 'timestamp', 'uuid', 'varchar'].sort(),
    );
  });

  it('derives a plain ADD COLUMN IF NOT EXISTS for every conservative builder type, never NOT NULL', () => {
    const missing: TableColumnDef[] = [
      { table: 't', column: 'a', builder: 'text' },
      { table: 't', column: 'b', builder: 'varchar' },
      { table: 't', column: 'c', builder: 'integer' },
      { table: 't', column: 'd', builder: 'boolean' },
      { table: 't', column: 'e', builder: 'timestamp' },
      { table: 't', column: 'f', builder: 'date' },
      { table: 't', column: 'g', builder: 'time' },
      { table: 't', column: 'h', builder: 'uuid' },
      { table: 't', column: 'i', builder: 'jsonb' },
      { table: 't', column: 'j', builder: 'serial' },
    ];
    const plan = buildColumnAlterStatements(missing);
    expect(plan.skipped).toEqual([]);
    expect(plan.statements).toEqual([
      'ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "a" text;',
      'ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "b" varchar;',
      'ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "c" integer;',
      'ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "d" boolean;',
      'ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "e" timestamp;',
      'ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "f" date;',
      'ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "g" time;',
      'ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "h" uuid;',
      'ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "i" jsonb;',
      'ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "j" serial;',
    ]);
    // A populated table must not be broken by a fallback that assumes NOT NULL.
    expect(plan.statements.every((s) => !/NOT NULL/i.test(s))).toBe(true);
  });

  it('skips an unmapped ("exotic") builder rather than guessing at its type', () => {
    const missing: TableColumnDef[] = [
      { table: 't', column: 'a', builder: 'text' },
      { table: 't', column: 'score', builder: 'numeric' },
      { table: 't', column: 'ratio', builder: 'real' },
    ];
    const plan = buildColumnAlterStatements(missing);
    expect(plan.statements).toEqual(['ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "a" text;']);
    expect(plan.skipped).toEqual([
      { table: 't', column: 'score', builder: 'numeric' },
      { table: 't', column: 'ratio', builder: 'real' },
    ]);
  });
});

describe('missingColumnDefs', () => {
  it('is the expected-minus-present difference, keeping the builder name', () => {
    const expected: TableColumnDef[] = [
      { table: 'bookings', column: 'name', builder: 'text' },
      { table: 'bookings', column: 'booking_date', builder: 'text' },
    ];
    const present = [{ table: 'bookings', column: 'name' }];
    expect(missingColumnDefs(expected, present)).toEqual([
      { table: 'bookings', column: 'booking_date', builder: 'text' },
    ]);
  });
});

// ---------------------------------------------------------------------------
// applySchemaWithVerification — TRAIN #25 (Kilnhouse 71466fbe): the second half
// of the same production evidence #22 uncovered. The marker-stale detector
// fired and a reapply RAN (pushExitOk:true), yet `bookings` still lacked
// `booking_date`/`booking_time` afterward — a table-only verification cannot
// see a missing column. These tests are that gap, closed.
// ---------------------------------------------------------------------------
describe('applySchemaWithVerification — column-level verification (train #25)', () => {
  it('table present, column missing → verification fails, host-side ALTER runs, re-verify passes', async () => {
    const { exec, cmds } = makeExec({ pushExit: 0, schema: KILNHOUSE_SCHEMA_SRC });
    const columnsPresent = vi
      .fn()
      .mockResolvedValueOnce(
        parsePgTableColumns(KILNHOUSE_SCHEMA_SRC).filter(
          (c) => !(c.table === 'bookings' && (c.column === 'booking_date' || c.column === 'booking_time')),
        ),
      )
      .mockResolvedValueOnce(parsePgTableColumns(KILNHOUSE_SCHEMA_SRC)); // re-verify: now complete
    const runDdl = vi.fn().mockResolvedValue({ applied: 2, alreadyExisted: 0 });
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const r = await applySchemaWithVerification(OPTS, {
      exec,
      db: { tablesPresent: vi.fn().mockResolvedValue(['workshops', 'bookings']), columnsPresent, runDdl },
      log,
    });
    expect(r).toMatchObject({ status: 'verified', via: 'column_ddl', missingColumns: [], markerWritten: true });
    expect(runDdl).toHaveBeenCalledWith(OPTS.dsn, [
      'ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "booking_date" text;',
      'ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "booking_time" text;',
    ]);
    expect(log.info).toHaveBeenCalledWith(expect.anything(), 'db_provision_column_ddl_applied');
    expect(markerWritten(cmds)).toBe(true);
  });

  it('an exotic missing-column type is logged and skipped, but a mappable sibling still gets its ALTER', async () => {
    const EXOTIC_SCHEMA_SRC = `
      import { pgTable, serial, text, numeric } from 'drizzle-orm/pg-core';
      export const items = pgTable('items', {
        id: serial('id'),
        name: text('name'),
        price: numeric('price'),
      });
    `;
    const { exec } = makeExec({ pushExit: 0, schema: EXOTIC_SCHEMA_SRC });
    const columnsPresent = vi
      .fn()
      .mockResolvedValueOnce([{ table: 'items', column: 'id' }]) // name + price both missing
      .mockResolvedValueOnce([
        { table: 'items', column: 'id' },
        { table: 'items', column: 'name' }, // ALTER landed; price (exotic) never attempted
      ]);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const runDdl = vi.fn().mockResolvedValue({ applied: 1, alreadyExisted: 0 });
    const r = await applySchemaWithVerification(OPTS, {
      exec,
      db: { tablesPresent: vi.fn().mockResolvedValue(['items']), columnsPresent, runDdl },
      log,
    });
    expect(runDdl).toHaveBeenCalledWith(OPTS.dsn, ['ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "name" text;']);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ table: 'items', column: 'price', builder: 'numeric' }),
      'db_provision_column_ddl_skipped_exotic_type',
    );
    // "price" can never be added (unmapped type) — the gap is real, not verified.
    expect(r.status).toBe('failed');
    expect(r.missingColumns).toEqual(['items.price']);
  });

  it('columns already fully present → no ALTER attempted, unchanged verified/container_push result', async () => {
    const { exec, cmds } = makeExec({ pushExit: 0, schema: KILNHOUSE_SCHEMA_SRC });
    const runDdl = vi.fn();
    const columnsPresent = vi.fn().mockResolvedValue(parsePgTableColumns(KILNHOUSE_SCHEMA_SRC));
    const r = await applySchemaWithVerification(OPTS, {
      exec,
      db: { tablesPresent: vi.fn().mockResolvedValue(['workshops', 'bookings']), columnsPresent, runDdl },
      log: silentLog,
    });
    expect(r).toMatchObject({ status: 'verified', via: 'container_push', missingColumns: [] });
    expect(runDdl).not.toHaveBeenCalled();
    expect(markerWritten(cmds)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// verifyMarkerAgainstLiveDb — TRAIN #22 (Kilnhouse 71466fbe): the resume guard's
// marker-hash match no longer skips blind. These are the three contracts the
// task calls out: columns missing → not fresh (reapply); everything present →
// fresh (skip stands); an unparseable schema still degrades safely.
// ---------------------------------------------------------------------------

function fakeSchemaColumnDb(overrides: Partial<SchemaDb & SchemaColumnDb> = {}): SchemaDb & SchemaColumnDb {
  return {
    tablesPresent: vi.fn().mockResolvedValue(['workshops', 'bookings']),
    columnsPresent: vi.fn().mockResolvedValue(
      parsePgTableColumns(KILNHOUSE_SCHEMA_SRC).filter((c) => c.table !== 'bookings' || c.column !== 'booking_date'),
    ),
    runDdl: vi.fn(),
    ...overrides,
  };
}

describe('verifyMarkerAgainstLiveDb — the resume-guard freshness probe', () => {
  it('marker matches but a column the schema declares is missing → NOT fresh (reapply)', async () => {
    const db = fakeSchemaColumnDb({
      columnsPresent: vi.fn().mockResolvedValue(
        parsePgTableColumns(KILNHOUSE_SCHEMA_SRC).filter(
          (c) => !(c.table === 'bookings' && (c.column === 'booking_date' || c.column === 'booking_time')),
        ),
      ),
    });
    const r = await verifyMarkerAgainstLiveDb(OPTS.dsn, KILNHOUSE_SCHEMA_SRC, db);
    expect(r.fresh).toBe(false);
    expect(r.missingTables).toEqual([]);
    expect(r.missingColumns.sort()).toEqual(['bookings.booking_date', 'bookings.booking_time']);
  });

  it('marker matches and every table/column is present → fresh (skip stands, no push)', async () => {
    const runDdl = vi.fn();
    const db = fakeSchemaColumnDb({
      tablesPresent: vi.fn().mockResolvedValue(['workshops', 'bookings']),
      columnsPresent: vi.fn().mockResolvedValue(parsePgTableColumns(KILNHOUSE_SCHEMA_SRC)),
      runDdl,
    });
    const r = await verifyMarkerAgainstLiveDb(OPTS.dsn, KILNHOUSE_SCHEMA_SRC, db);
    expect(r).toEqual({ fresh: true, missingTables: [], missingColumns: [] });
    expect(runDdl).not.toHaveBeenCalled();
  });

  it('a missing TABLE (not just a column) is also caught', async () => {
    const db = fakeSchemaColumnDb({
      tablesPresent: vi.fn().mockResolvedValue(['workshops']),
      columnsPresent: vi.fn().mockResolvedValue(
        parsePgTableColumns(KILNHOUSE_SCHEMA_SRC).filter((c) => c.table === 'workshops'),
      ),
    });
    const r = await verifyMarkerAgainstLiveDb(OPTS.dsn, KILNHOUSE_SCHEMA_SRC, db);
    expect(r.fresh).toBe(false);
    expect(r.missingTables).toEqual(['bookings']);
  });

  it('an unparseable schema (no pgTable) reads as fresh — nothing to probe, no DB call', async () => {
    const tablesPresent = vi.fn().mockResolvedValue(['workshops', 'bookings']);
    const columnsPresent = vi.fn().mockResolvedValue(parsePgTableColumns(KILNHOUSE_SCHEMA_SRC));
    const db = fakeSchemaColumnDb({ tablesPresent, columnsPresent });
    const r = await verifyMarkerAgainstLiveDb(OPTS.dsn, 'export const x = 1;', db);
    expect(r).toEqual({ fresh: true, missingTables: [], missingColumns: [] });
    expect(tablesPresent).not.toHaveBeenCalled();
    expect(columnsPresent).not.toHaveBeenCalled();
  });
});

describe('seedAppOnce', () => {
  const seedOpts = { projectId: 'p1', workDir: '/app', host: '172.31.0.7', previewPort: 8100 };

  it('the probe checks the done-marker BEFORE the route, so it is once-only', () => {
    const c = buildSeedProbeCmd('/app');
    expect(c.indexOf(SEED_DONE_MARKER)).toBeLessThan(c.indexOf(SEED_ROUTE_FILE));
    expect(parseSeedProbe('SEED_DONE')).toBe('done');
    expect(parseSeedProbe('SEED_READY')).toBe('ready');
    expect(parseSeedProbe('SEED_ABSENT')).toBe('absent');
  });

  it('invokes /seed on the dev server and writes the marker on 2xx', async () => {
    const cmds: string[] = [];
    const exec = (cmd: string): Promise<string> => {
      cmds.push(cmd);
      return Promise.resolve(cmd.includes('SEED_DONE') ? 'SEED_READY' : '');
    };
    const fetchSeed = vi.fn().mockResolvedValue({ status: 200, body: '{"seeded":18}' });
    const r = await seedAppOnce(seedOpts, { exec, fetchSeed, log: silentLog });
    expect(r).toEqual({ seeded: true, reason: 'ok' });
    expect(fetchSeed).toHaveBeenCalledWith('http://172.31.0.7:8100/seed');
    expect(cmds.some((c) => c.includes(`> ${SEED_DONE_MARKER}`))).toBe(true);
  });

  it('does NOT invoke it a second time once the marker exists', async () => {
    const fetchSeed = vi.fn();
    const r = await seedAppOnce(seedOpts, {
      exec: () => Promise.resolve('SEED_DONE'),
      fetchSeed,
      log: silentLog,
    });
    expect(r).toEqual({ seeded: false, reason: 'done' });
    expect(fetchSeed).not.toHaveBeenCalled();
  });

  it('is a no-op for an app with no seed route', async () => {
    const fetchSeed = vi.fn();
    const r = await seedAppOnce(seedOpts, {
      exec: () => Promise.resolve('SEED_ABSENT'),
      fetchSeed,
      log: silentLog,
    });
    expect(r.reason).toBe('absent');
    expect(fetchSeed).not.toHaveBeenCalled();
  });

  it('a non-2xx or a thrown request leaves NO marker, so the next boot retries', async () => {
    const cmds: string[] = [];
    const exec = (cmd: string): Promise<string> => {
      cmds.push(cmd);
      return Promise.resolve('SEED_READY');
    };
    const bad = await seedAppOnce(seedOpts, {
      exec,
      fetchSeed: vi.fn().mockResolvedValue({ status: 500, body: 'relation does not exist' }),
      log: silentLog,
    });
    expect(bad).toEqual({ seeded: false, reason: 'status_500' });
    const threw = await seedAppOnce(seedOpts, {
      exec,
      fetchSeed: vi.fn().mockRejectedValue(new Error('socket hang up')),
      log: silentLog,
    });
    expect(threw).toEqual({ seeded: false, reason: 'request_failed' });
    expect(cmds.some((c) => c.includes(`> ${SEED_DONE_MARKER}`))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// reapplySchemaIfChanged — train #17 (Kilnhouse d866ed96): the refine turn edits
// schema.ts AFTER the resume boot already verified-applied the pre-edit version,
// so a second, content-hash-gated check is needed once the model's turn is done.
// ---------------------------------------------------------------------------

function sha(s: string): string {
  return createHash('sha256').update(s).digest('hex').trim();
}

/**
 * A stateful fake that plays both the shell AND the marker "file": the guard
 * command (`buildAppliedGuardCmd`) and the marker write (`buildMarkerWriteCmd`)
 * both `cat` the schema and hash it, exactly as the real container shell would —
 * this fake just does that hashing in JS instead of a real `sha256sum` pipe, and
 * remembers whatever the marker write "wrote" so a later guard call in the SAME
 * test sees it.
 */
function makeReapplyExec(
  opts: {
    initialMarker?: string | null;
    schema?: string;
    pushExit?: number;
    ddl?: string | null;
  } = {},
): { exec: (cmd: string) => Promise<string>; cmds: string[]; getMarker: () => string | null } {
  let marker: string | null = opts.initialMarker ?? null;
  const schema = opts.schema ?? SCHEMA_SRC;
  const cmds: string[] = [];
  const exec = (cmd: string): Promise<string> => {
    cmds.push(cmd);
    // The resume guard: `echo SKIP`/`echo RUN` only appear in buildAppliedGuardCmd.
    if (cmd.includes('echo SKIP') && cmd.includes('echo RUN')) {
      const h = sha(schema);
      const prev = marker ?? 'none';
      return Promise.resolve(h === prev ? 'SKIP' : 'RUN');
    }
    // The marker write: `> <marker>` after a sha256sum pipe.
    if (cmd.includes(`> ${SCHEMA_APPLIED_MARKER}`)) {
      marker = sha(schema);
      return Promise.resolve('');
    }
    // Plain schema source read (parsePgTableNames' input).
    if (cmd.includes('cat lib/db/schema.ts')) {
      return Promise.resolve(schema);
    }
    if (cmd.includes('drizzle-kit push')) {
      return Promise.resolve(`__EXIT=${opts.pushExit ?? 0}\nNo changes detected`);
    }
    if (cmd.includes('drizzle-kit generate')) {
      const ddl = opts.ddl === undefined ? 'CREATE TABLE "meals" ("id" serial);' : opts.ddl;
      return Promise.resolve(
        ddl === null ? '__DDL_EXIT=1\ngenerate failed' : `__DDL_BEGIN\n${ddl}\n__DDL_END\n__DDL_EXIT=0`,
      );
    }
    return Promise.resolve('');
  };
  return { exec, cmds, getMarker: () => marker };
}

const REAPPLY_TABLES = ['meals', 'categories', 'meals_to_categories'];

describe('reapplySchemaIfChanged — the post-refine re-check', () => {
  it('no-op when the schema is UNCHANGED since the last verified apply', async () => {
    const { exec, cmds } = makeReapplyExec({ initialMarker: sha(SCHEMA_SRC) });
    const tablesPresent = vi.fn().mockResolvedValue(REAPPLY_TABLES);
    const r = await reapplySchemaIfChanged(OPTS, {
      exec,
      db: fakeDb({ tablesPresent }),
      log: silentLog,
    });
    expect(r).toEqual({ changed: false, result: null });
    // The whole verified-apply machinery — push, DB round-trip — never ran.
    expect(cmds.some((c) => c.includes('drizzle-kit push'))).toBe(false);
    expect(tablesPresent).not.toHaveBeenCalled();
  });

  it('re-applies (and reverifies) when the model edited the schema after the resume push', async () => {
    // The marker holds the PRE-refine hash of some other schema — the model's
    // edit this turn (adding columns) makes the current content hash differ.
    const { exec, cmds, getMarker } = makeReapplyExec({
      initialMarker: sha('export const bookings = pgTable(\'bookings\', {});'),
    });
    const tablesPresent = vi.fn().mockResolvedValue(REAPPLY_TABLES);
    const r = await reapplySchemaIfChanged(OPTS, {
      exec,
      db: fakeDb({ tablesPresent }),
      log: silentLog,
    });
    expect(r.changed).toBe(true);
    expect(r.result).toMatchObject({ status: 'verified' });
    expect(cmds.some((c) => c.includes('drizzle-kit push'))).toBe(true);
    // The marker now reflects the POST-edit schema, so an immediate re-check
    // would see it as unchanged.
    expect(getMarker()).toBe(sha(SCHEMA_SRC));
  });

  it('logs loudly and fails open when the re-apply cannot verify (never throws)', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { exec } = makeReapplyExec({ initialMarker: 'stale' });
    const r = await reapplySchemaIfChanged(OPTS, {
      exec,
      db: fakeDb({ tablesPresent: vi.fn().mockResolvedValue([]) }),
      log,
    });
    expect(r.changed).toBe(true);
    expect(r.result?.status).toBe('failed');
    expect(log.error).toHaveBeenCalledWith(expect.anything(), 'schema_reapply_failed_open');
  });

  it('MARKER BACK-COMPAT: an old marker holding anything but a hash still triggers exactly one re-apply, after which the hash is written and the next check is a no-op', async () => {
    const { exec, cmds, getMarker } = makeReapplyExec({ initialMarker: 'legacy-marker-not-a-hash' });
    const tablesPresent = vi.fn().mockResolvedValue(REAPPLY_TABLES);
    const deps: SchemaApplyDeps = { exec, db: fakeDb({ tablesPresent }), log: silentLog };

    const first = await reapplySchemaIfChanged(OPTS, deps);
    expect(first).toMatchObject({ changed: true, result: { status: 'verified' } });
    expect(getMarker()).toBe(sha(SCHEMA_SRC));

    const cmdsAfterFirst = cmds.length;
    const second = await reapplySchemaIfChanged(OPTS, deps);
    expect(second).toEqual({ changed: false, result: null });
    // The second call read the guard and stopped — no new push/verify commands.
    expect(cmds.length).toBeGreaterThan(cmdsAfterFirst); // the guard probe itself ran
    expect(cmds.slice(cmdsAfterFirst).some((c) => c.includes('drizzle-kit push'))).toBe(false);
  });

  it('never touches the seed-once marker (a re-apply must never re-seed)', async () => {
    const { exec, cmds } = makeReapplyExec({ initialMarker: 'stale' });
    await reapplySchemaIfChanged(OPTS, {
      exec,
      db: fakeDb({ tablesPresent: vi.fn().mockResolvedValue(REAPPLY_TABLES) }),
      log: silentLog,
    });
    expect(cmds.some((c) => c.includes(SEED_DONE_MARKER) || c.includes(SEED_ROUTE_FILE))).toBe(false);
  });

  it('a broken guard probe (exec throws) is treated as "changed", not silently skipped', async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let call = 0;
    const exec = (cmd: string): Promise<string> => {
      call += 1;
      if (cmd.includes('echo SKIP') && cmd.includes('echo RUN')) {
        return Promise.reject(new Error('exec failed'));
      }
      if (cmd.includes('cat lib/db/schema.ts')) return Promise.resolve(SCHEMA_SRC);
      if (cmd.includes('drizzle-kit push')) return Promise.resolve('__EXIT=0');
      return Promise.resolve('');
    };
    const r = await reapplySchemaIfChanged(OPTS, {
      exec,
      db: fakeDb({ tablesPresent: vi.fn().mockResolvedValue(REAPPLY_TABLES) }),
      log,
    });
    expect(call).toBeGreaterThan(1); // fell through to the real apply, not a bare skip
    expect(r.changed).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(expect.anything(), 'schema_reapply_guard_probe_failed_assuming_changed');
  });
});
