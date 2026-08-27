// Deterministic Drizzle schema application — push, VERIFY, only then remember.
//
// THE PRODUCTION FAILURE (FIX-G). A converted app's Neon branch had ZERO tables,
// yet `/app/.vessel-schema-hash` held exactly sha256(lib/db/schema.ts) — so the
// in-container `drizzle-kit push` had exited 0 without applying any DDL, and that
// recorded hash then made every subsequent resume SKIP the push entirely. The app
// looked healthy because the generated loaders all `catch { return [] }`: an empty
// site and a working site are indistinguishable from the outside.
//
// Two independent defects, both addressed here:
//
//   1. EXIT 0 WAS TRUSTED AS PROOF OF APPLICATION. It is not. `drizzle-kit push`
//      exits 0 for "no changes to apply" as readily as for "created 12 tables",
//      so any condition that leaves it seeing an empty schema — a `drizzle.config.ts`
//      whose `schema` path no longer matches where the model wrote the tables, a
//      schema module that fails to load, a diff it decides is empty — reports
//      success while the branch stays untouched. The only honest test is to ask the
//      DATABASE what tables exist, which is what `tablesPresent` does.
//
//   2. THE PUSH RAN SOMEWHERE WITH RESTRICTED EGRESS. It runs in-container as the
//      workspace user, and `drizzle-kit push` speaks the Postgres wire protocol on
//      TCP 5432 — a port the sandbox egress allowlist has historically not opened
//      (the app's own runtime driver uses HTTPS/443 through the proxy shim, which
//      is why the app could talk to Neon while the push could not). core-services
//      has unrestricted egress. So when verification finds tables missing we do
//      NOT retry the same blocked path: we generate the DDL OFFLINE in the
//      container (`drizzle-kit generate` is pure codegen — no database, no
//      network), read the SQL out, and execute it HOST-SIDE over `pg`. That path
//      provably reaches Neon because core-services already reaches Neon.
//
// The marker file is written ONLY after verification passes, so a failed apply
// leaves nothing behind and the next boot retries instead of skipping. The marker
// is also a NEW filename: every `.vessel-schema-hash` in the wild was written under
// the trust-exit-0 rule and cannot be believed, so it is deliberately abandoned
// and already-broken apps re-push once.

// `pg` is CommonJS AND is marked `--external` in the production esbuild bundle, so
// the emitted `dist/server.js` keeps a literal `import … from 'pg'` that Node must
// link at runtime. Node's cjs-module-lexer cannot see pg's dynamically-assigned
// exports, so it offers `default` and nothing else — a named `import { Client }`
// is a LINK-TIME SyntaxError that kills the worker before a single line of app
// code (or logging) runs. tsc and vitest both miss it: @types/pg declares the
// named export and vitest's transform rewrites CJS interop away. Import the
// default and destructure, exactly as database.ts and pg-pool.manager.ts do.
import pg from 'pg';
import type { Client as PgClient } from 'pg';

const { Client } = pg;

/** Verified-apply marker. Deliberately NOT `.vessel-schema-hash` — see the header. */
export const SCHEMA_APPLIED_MARKER = '.vessel-schema-applied';
/** Once-only marker for the auto-seed. */
export const SEED_DONE_MARKER = '.vessel-seed-done';
/** The seed convention the web-crud-db scaffold documents (see its AGENTS.md). */
export const SEED_ROUTE_FILE = 'app/seed/route.ts';
/** Route the seed file above serves on. */
export const SEED_ROUTE_PATH = '/seed';
/** Scratch dir the offline DDL generation writes into (removed afterwards). */
export const DDL_SCRATCH_DIR = '.vessel-ddl';
/** Bound the verification query — a pathological schema must not build a huge IN. */
export const MAX_VERIFY_TABLES = 300;
/** Bound the DDL we are willing to ship from the container to the host. */
export const MAX_DDL_BYTES = 512 * 1024;

/** Postgres SQLSTATEs that mean "this object already exists" — idempotent re-apply. */
const ALREADY_EXISTS_CODES = new Set([
  '42P07', // duplicate_table
  '42710', // duplicate_object (constraint, enum value, …)
  '42P06', // duplicate_schema
  '42701', // duplicate_column
  '42P16', // invalid_table_definition (re-adding an existing PK)
]);

/**
 * Table names a Drizzle schema module DECLARES, i.e. the set that must exist in
 * the database for the generated app to work. Read off the source rather than
 * from drizzle-kit's own output because it needs no database, no config
 * resolution and no successful module load — the exact things that were failing.
 *
 * Matches `pgTable('name'` / `pgTable("name"` / backticks, tolerating a newline
 * between the call and its first argument (prettier wraps long declarations), and
 * `pgTable<...>(` generics. Deduplicated, source order preserved.
 */
export function parsePgTableNames(source: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const re = /pgTable\s*(?:<[^>]*>)?\s*\(\s*(['"`])([^'"`]+)\1/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const name = (m[2] ?? '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    if (names.length >= MAX_VERIFY_TABLES) break;
  }
  return names;
}

/** Which of `expected` are absent from `present` (case-sensitive, as Postgres stores them). */
export function missingTables(expected: string[], present: string[]): string[] {
  const have = new Set(present);
  return expected.filter((t) => !have.has(t));
}

/** Bound the column probe the same way MAX_VERIFY_TABLES bounds the table one. */
export const MAX_VERIFY_COLUMNS = 2000;

export interface TableColumn {
  table: string;
  column: string;
}

/**
 * The `(table, column)` pairs a Drizzle schema module DECLARES — the
 * finer-grained sibling of `parsePgTableNames`. A table can exist while a column
 * a later refine added to it does not (TRAIN #22 — Kilnhouse 71466fbe: the
 * marker-hash resume guard trusted a hash match alone and skipped re-provisioning
 * an app whose `bookings` table was missing `booking_date`/`booking_time`), so
 * table-existence alone cannot prove a schema is actually live.
 *
 * Scoped per table: the object literal following `pgTable(name, {` is extracted
 * by brace-balancing (not a regex spanning the whole file), and only THAT slice
 * is searched for `key: builder('db_column_name'` — so a helper call in the
 * table's third argument (`uniqueIndex(...)`, `foreignKey(...)`) is never
 * mistaken for a column, since those are never written as `key: builder(...)`.
 */
export function parsePgTableColumns(source: string): TableColumn[] {
  return parsePgTableColumnDefs(source).map(({ table, column }) => ({ table, column }));
}

/**
 * The finer-grained sibling of `parsePgTableColumns` that ALSO carries the raw
 * Drizzle builder name (`text`, `varchar`, `integer`, …) each column was
 * declared with — TRAIN #25. `parsePgTableColumns` throws that information away
 * because the marker-freshness probe only ever needs (table, column) identity;
 * the column-DDL fallback below needs the builder name too, to derive a SQL type
 * for `ALTER TABLE … ADD COLUMN`. Single regex, single source of truth — the two
 * exports differ only in whether the builder name survives the map.
 */
export interface TableColumnDef extends TableColumn {
  /** The Drizzle column-builder call name, e.g. `'text'`, `'integer'`, `'serial'`. */
  builder: string;
}

export function parsePgTableColumnDefs(source: string): TableColumnDef[] {
  const pairs: TableColumnDef[] = [];
  const seen = new Set<string>();
  const tableRe = /pgTable\s*(?:<[^>]*>)?\s*\(\s*(['"`])([^'"`]+)\1\s*,\s*\{/g;
  const colRe = /[A-Za-z_$][\w$]*\s*:\s*([A-Za-z_$][\w$]*)\s*\(\s*(['"`])([^'"`]+)\2/g;
  let tm: RegExpExecArray | null;
  while ((tm = tableRe.exec(source)) !== null) {
    const table = (tm[2] ?? '').trim();
    if (!table) continue;
    const openBraceIdx = tm.index + tm[0].length - 1;
    const block = extractBalancedBlock(source, openBraceIdx);
    if (block === null) continue;

    colRe.lastIndex = 0;
    let cm: RegExpExecArray | null;
    while ((cm = colRe.exec(block)) !== null) {
      const builder = (cm[1] ?? '').trim();
      const column = (cm[3] ?? '').trim();
      if (!column) continue;
      const key = `${table}.${column}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push({ table, column, builder });
      if (pairs.length >= MAX_VERIFY_COLUMNS) return pairs;
    }
  }
  return pairs;
}

/** The substring strictly between a `{` at `openBraceIdx` and its matching `}`. */
function extractBalancedBlock(source: string, openBraceIdx: number): string | null {
  let depth = 0;
  for (let i = openBraceIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIdx + 1, i);
    }
  }
  return null;
}

/** Which of `expected` (table, column) pairs are absent from `present`. */
export function missingColumnPairs(expected: TableColumn[], present: TableColumn[]): TableColumn[] {
  const have = new Set(present.map((p) => `${p.table}.${p.column}`));
  return expected.filter((e) => !have.has(`${e.table}.${e.column}`));
}

/**
 * Same difference as `missingColumnPairs`, but typed over `TableColumnDef` so the
 * `builder` name survives — the column-DDL fallback needs it for type derivation
 * and `missingColumnPairs`'s return type (plain `TableColumn`) would throw it away
 * even though the underlying objects (structurally) still carry it.
 */
export function missingColumnDefs(expected: TableColumnDef[], present: TableColumn[]): TableColumnDef[] {
  const have = new Set(present.map((p) => `${p.table}.${p.column}`));
  return expected.filter((e) => !have.has(`${e.table}.${e.column}`));
}

/**
 * TRAIN #25 — Kilnhouse (71466fbe), the second half of the same production
 * evidence #22 uncovered: the marker-stale detector fired and a reapply RAN
 * (`db_provision_push_start` → `db_provision_push_verified`, `pushExitOk:true`),
 * yet a direct query afterward showed `bookings` still lacked
 * `booking_date`/`booking_time`. Table-name verification is blind to a pure
 * column addition, and — separately — `drizzle-kit push` can report success
 * while skipping the one ALTER that actually mattered (see the header comment on
 * `applySchemaWithVerification` for the leading hypothesis). This is the
 * conservative type map the deterministic host-side ADD COLUMN fallback uses: it
 * covers exactly the builders `parsePgTableColumnDefs` is expected to see in a
 * generated `schema.ts`, and nothing more — an unmapped builder is a caller's
 * job to skip loudly, never to guess at.
 */
export const PG_COLUMN_TYPE_MAP: Record<string, string> = {
  text: 'text',
  varchar: 'varchar',
  integer: 'integer',
  boolean: 'boolean',
  timestamp: 'timestamp',
  date: 'date',
  time: 'time',
  uuid: 'uuid',
  jsonb: 'jsonb',
  serial: 'serial',
};

export interface ColumnDdlPlan {
  /** `ALTER TABLE … ADD COLUMN IF NOT EXISTS …` statements for every mappable column. */
  statements: string[];
  /** Columns whose builder has no entry in `PG_COLUMN_TYPE_MAP` — logged, not guessed. */
  skipped: TableColumnDef[];
}

/**
 * Derive `ALTER TABLE "table" ADD COLUMN IF NOT EXISTS "column" <type>` for every
 * `missing` column whose builder maps to a known SQL type. Deliberately NEVER
 * emits `NOT NULL`: the schema may declare `.notNull()`, but the whole reason
 * this fallback exists is a table that may already hold rows, and a `NOT NULL`
 * ADD COLUMN without a default fails outright against a non-empty table. A
 * nullable column that matches the app's read/write shape is strictly better
 * than a fallback that cannot ever land on a populated table.
 */
export function buildColumnAlterStatements(missing: TableColumnDef[]): ColumnDdlPlan {
  const statements: string[] = [];
  const skipped: TableColumnDef[] = [];
  for (const col of missing) {
    const sqlType = PG_COLUMN_TYPE_MAP[col.builder];
    if (!sqlType) {
      skipped.push(col);
      continue;
    }
    statements.push(`ALTER TABLE "${col.table}" ADD COLUMN IF NOT EXISTS "${col.column}" ${sqlType};`);
  }
  return { statements, skipped };
}

/**
 * Shell to read the schema source(s) out of the container. stderr is discarded so
 * a non-existent alternative path (only one of lib/db vs src/db exists) does not
 * pollute the source we parse — `makeExec` returns stdout+stderr concatenated.
 */
export function buildSchemaReadCmd(workDir: string, schemaFiles: string[]): string {
  return `cd ${workDir} && cat ${schemaFiles.join(' ')} 2>/dev/null`;
}

/**
 * RESUME guard: SKIP the whole Neon round-trip only when the schema is byte-identical
 * to the one we VERIFIED as applied AND the runtime DSN is already on disk. Both
 * conditions matter — the marker alone would skip an app whose .env lost its DSN.
 */
export function buildAppliedGuardCmd(
  workDir: string,
  schemaFiles: string[],
  dsnCheck: string,
  markerFile: string = SCHEMA_APPLIED_MARKER,
): string {
  return (
    `cd ${workDir} && ` +
    `H=$( { cat ${schemaFiles.join(' ')} 2>/dev/null; } | sha256sum | cut -d' ' -f1 ); ` +
    `PREV=$(cat ${markerFile} 2>/dev/null || echo none); ` +
    `if [ "$H" = "$PREV" ] && ${dsnCheck}; then echo SKIP; else echo RUN; fi`
  );
}

export interface MarkerFreshnessResult {
  /** true = the live DB already has every table/column schema.ts declares — the
   *  marker-hash skip is safe. false = force a re-apply, marker or no marker. */
  fresh: boolean;
  missingTables: string[];
  /** Formatted `table.column`. */
  missingColumns: string[];
}

/**
 * TRAIN #22 — Kilnhouse (71466fbe): `resume_db_provision_skipped_unchanged_schema`
 * trusted a marker-hash match alone, but the live branch verifiably lacked
 * `bookings.booking_date`/`booking_time` — some historical run stamped
 * `.vessel-schema-applied` without a push that actually landed those columns (the
 * FIX-G failure mode above, just for an ALTER instead of a CREATE). A hash match
 * proves schema.ts is unchanged; it does not prove the DATABASE ever caught up
 * to it.
 *
 * Called ONLY from the resume guard's SKIP branch — i.e. once per resume, and
 * only in the exact case that would otherwise skip the whole apply — so the cost
 * is one extra information_schema round trip on the fast path, never on the RUN
 * path (which already re-verifies via `applySchemaWithVerification`).
 *
 * `unverifiable` schemas (no parseable `pgTable(...)`) read as fresh — there is
 * nothing to probe, and the exit-code-trusting fallback for that case already
 * lives in `applySchemaWithVerification`.
 */
export async function verifyMarkerAgainstLiveDb(
  dsn: string,
  source: string,
  db: SchemaDb & SchemaColumnDb,
): Promise<MarkerFreshnessResult> {
  const expectedTables = parsePgTableNames(source);
  if (expectedTables.length === 0) {
    return { fresh: true, missingTables: [], missingColumns: [] };
  }
  const expectedColumns = parsePgTableColumns(source);
  const [presentTables, presentColumns] = await Promise.all([
    db.tablesPresent(dsn, expectedTables),
    db.columnsPresent(dsn, expectedTables),
  ]);
  const missingT = missingTables(expectedTables, presentTables);
  const missingC = missingColumnPairs(expectedColumns, presentColumns).map((c) => `${c.table}.${c.column}`);
  return { fresh: missingT.length === 0 && missingC.length === 0, missingTables: missingT, missingColumns: missingC };
}

/** Record the VERIFIED schema hash. Only ever called after verification passes. */
export function buildMarkerWriteCmd(
  workDir: string,
  schemaFiles: string[],
  markerFile: string = SCHEMA_APPLIED_MARKER,
): string {
  return (
    `cd ${workDir} && { cat ${schemaFiles.join(' ')} 2>/dev/null; } | ` +
    `sha256sum | cut -d' ' -f1 > ${markerFile}`
  );
}

/**
 * Generate the schema's DDL OFFLINE (no database, no network) and print it between
 * fences so it can be parsed out of the merged stdout+stderr an exec returns.
 *
 * The app's existing migrations dir is moved ASIDE first: `drizzle-kit generate`
 * emits a DIFF against whatever journal it finds, so an app whose model already ran
 * `db:generate` would otherwise yield an incremental migration — useless against a
 * database with zero tables. With the journal hidden it emits the FULL create-from-
 * nothing DDL, which is exactly what an empty branch needs. The original dir is
 * restored afterwards so the app's own migration history is untouched.
 */
export function buildGenerateDdlScript(workDir: string, migrationsOut: string): string {
  const scratch = DDL_SCRATCH_DIR;
  return (
    `cd ${workDir} && rm -rf ${scratch} && mkdir -p ${scratch} && ` +
    `if [ -d ${migrationsOut} ]; then mv ${migrationsOut} ${scratch}/orig; fi; ` +
    `npx --no-install drizzle-kit generate > /tmp/astra-ddl-generate.log 2>&1; RC=$?; ` +
    `echo "__DDL_BEGIN"; cat ${migrationsOut}/*.sql 2>/dev/null; echo "__DDL_END"; ` +
    `rm -rf ${migrationsOut}; ` +
    `if [ -d ${scratch}/orig ]; then mv ${scratch}/orig ${migrationsOut}; fi; ` +
    `rm -rf ${scratch}; echo "__DDL_EXIT=$RC"; tail -20 /tmp/astra-ddl-generate.log`
  );
}

/** Pull the fenced DDL out of an exec's merged output. Null when the fences are absent. */
export function parseFencedDdl(out: string): string | null {
  const start = out.indexOf('__DDL_BEGIN');
  const end = out.indexOf('__DDL_END');
  if (start === -1 || end === -1 || end < start) return null;
  const sql = out.slice(start + '__DDL_BEGIN'.length, end).trim();
  if (!sql || sql.length > MAX_DDL_BYTES) return null;
  return sql;
}

/**
 * Split drizzle's generated SQL into executable statements on its own
 * `--> statement-breakpoint` marker rather than on `;` — enum/DO blocks contain
 * semicolons and splitting those would produce syntax errors.
 */
export function splitDrizzleDdl(sql: string): string[] {
  return sql
    .split(/-->\s*statement-breakpoint/)
    .map((s) => s.trim())
    // Drop comment-only chunks.
    //
    // ReDoS: this was `/^(--[^\n]*\n?)+$/` — a nested quantifier, and the only
    // truly EXPONENTIAL pattern in the repo. `--` can restart anywhere inside a
    // run of dashes, so a dash run has exponentially many valid partitions and a
    // trailing non-comment line forces the engine to enumerate all of them. An
    // ordinary SQL banner rule was enough: `'-'*44 + '\nCREATE TABLE "u" ();'`
    // blocked a worker for 24 s, and 48 dashes did not finish in 90 s. The
    // existing MAX_DDL_BYTES = 512 KB cap gives zero protection — blowup needs
    // ~44 bytes.
    //
    // Anchoring each repetition to `\n--` makes the partition unique, so the
    // match is linear. Verified identical to the original over every string of
    // length <= 8 across {-, \n, a, space, >} (488,280 cases) plus 400k random
    // strings and the realistic drizzle chunk shapes — zero divergences.
    .filter((s) => s.length > 0 && !/^--[^\n]*(?:\n--[^\n]*)*\n?$/.test(s));
}

/** Connection parts for `pg`, taken from a Neon DSN. */
export interface PostgresDsnParts {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

/**
 * Explicitly decompose a Neon DSN instead of handing the whole string to `pg`.
 * Neon URLs carry params `pg` does not understand (`channel_binding`,
 * `options=endpoint%3D…`) and a percent-encoded password; building the config by
 * hand keeps this independent of pg-connection-string's parameter handling.
 * Throws on a DSN that is not a postgres URL — the caller treats that as "cannot
 * verify" rather than "verified".
 */
export function parsePostgresDsn(dsn: string): PostgresDsnParts {
  const u = new URL(dsn);
  if (!/^postgres(ql)?:$/.test(u.protocol)) {
    throw new Error(`not a postgres DSN (protocol ${u.protocol})`);
  }
  const database = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (!u.hostname || !database) throw new Error('postgres DSN missing host or database');
  return {
    host: u.hostname,
    port: u.port ? Number(u.port) : 5432,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database,
  };
}

/** Host-side database surface the apply/verify logic needs. Injected so the
 *  orchestration below is unit-testable without a live Postgres. */
export interface SchemaDb {
  /** Which of `tables` exist in the target's `public` schema. */
  tablesPresent(dsn: string, tables: string[]): Promise<string[]>;
  /** Execute DDL statements, tolerating "already exists". Returns counts. */
  runDdl(dsn: string, statements: string[]): Promise<{ applied: number; alreadyExisted: number }>;
}

/**
 * Additive sibling of `SchemaDb` — kept as its own interface (rather than a new
 * required member on `SchemaDb`) so every existing `SchemaDb` test fake keeps
 * compiling unchanged. `createSchemaDb()` implements both; the marker-freshness
 * probe below is the only caller that needs the combination.
 */
export interface SchemaColumnDb {
  /** Which of `tables`' columns exist in the target's `public` schema. */
  columnsPresent(dsn: string, tables: string[]): Promise<TableColumn[]>;
}

/** Bound every host-side DB call: a hung socket must not wedge a preview boot. */
const DB_CONNECT_TIMEOUT_MS = 15_000;
const DB_STATEMENT_TIMEOUT_MS = 60_000;

async function withClient<T>(dsn: string, fn: (c: PgClient) => Promise<T>): Promise<T> {
  // rejectUnauthorized:false — Neon's TLS is terminated by its own proxy and the
  // DSN is one WE minted through the Neon API, so this is not a trust decision the
  // platform is delegating to user input; it removes a CA-bundle dependency from
  // the preview-boot path.
  const client = new Client({
    ...parsePostgresDsn(dsn),
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS,
    statement_timeout: DB_STATEMENT_TIMEOUT_MS,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** The real host-side implementation (core-services has unrestricted egress). */
export function createSchemaDb(): SchemaDb & SchemaColumnDb {
  return {
    async tablesPresent(dsn, tables) {
      if (tables.length === 0) return [];
      return withClient(dsn, async (client) => {
        const res = await client.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
          [tables.slice(0, MAX_VERIFY_TABLES)],
        );
        return res.rows.map((r) => r.table_name);
      });
    },
    async columnsPresent(dsn, tables) {
      if (tables.length === 0) return [];
      return withClient(dsn, async (client) => {
        const res = await client.query<{ table_name: string; column_name: string }>(
          `SELECT table_name, column_name FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
          [tables.slice(0, MAX_VERIFY_TABLES)],
        );
        return res.rows.map((r) => ({ table: r.table_name, column: r.column_name }));
      });
    },
    async runDdl(dsn, statements) {
      return withClient(dsn, async (client) => {
        let applied = 0;
        let alreadyExisted = 0;
        for (const stmt of statements) {
          try {
            await client.query(stmt);
            applied += 1;
          } catch (err) {
            const code = (err as { code?: string }).code;
            if (code && ALREADY_EXISTS_CODES.has(code)) {
              alreadyExisted += 1;
              continue;
            }
            throw err;
          }
        }
        return { applied, alreadyExisted };
      });
    },
  };
}

export interface SchemaApplyLog {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface SchemaApplyDeps {
  /** In-container exec (returns merged stdout+stderr, never an exit code). */
  exec: (cmd: string) => Promise<string>;
  /**
   * TRAIN #25: widened from `SchemaDb` to also require `columnsPresent` — a
   * pure column addition to an EXISTING table verified "applied" under the old
   * table-only check (see `applySchemaWithVerification`'s header). Every real
   * caller already passes `createSchemaDb()`, which has implemented both
   * interfaces since train #22; only test fakes need updating.
   */
  db: SchemaDb & SchemaColumnDb;
  log: SchemaApplyLog;
}

export interface SchemaApplyOptions {
  projectId: string;
  dsn: string;
  workDir: string;
  /** Candidate schema paths, relative to workDir (only some will exist). */
  schemaFiles: string[];
  /** drizzle.config.ts `out` dir, relative to workDir. */
  migrationsOut: string;
  /** Where the in-container push logs to. */
  pushLogPath: string;
  markerFile?: string;
}

export interface SchemaApplyResult {
  /** `verified` = the declared tables AND columns provably exist. */
  status: 'verified' | 'unverifiable' | 'failed';
  /** How the DDL got there. `none` = it was already applied before we looked. */
  via: 'container_push' | 'host_ddl' | 'column_ddl' | 'none' | 'unknown';
  expectedTables: string[];
  missingTables: string[];
  /** Formatted `table.column`, from a column-level gap the table check alone missed. */
  missingColumns: string[];
  /** True when the marker was written, i.e. a later resume may skip the push. */
  markerWritten: boolean;
}

/**
 * Verify the (table, column) pairs `expectedColumnDefs` declares against the live
 * DB and, if any are missing, deterministically fix them with host-side
 * `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` — TRAIN #25.
 *
 * Why this exists as a THIRD path distinct from the table-create fallback below:
 * Kilnhouse (71466fbe) proved a table can be fully present while a column added
 * to it is not, and that gap survives a push that reports `pushExitOk:true` (see
 * this module's header for the leading hypothesis on why the ALTER itself was
 * skipped). Re-running `drizzle-kit generate`'s full create-from-nothing DDL
 * would not help — the table already exists, so those statements just no-op as
 * "already exists" — so this derives a minimal, targeted ALTER per missing
 * column straight from the parsed schema instead of going back through Drizzle.
 *
 * An unmapped builder (something outside the conservative type list) is logged
 * loudly and skipped rather than guessed at; if that leaves nothing to run, the
 * gap is reported as a failure exactly like an unreachable DB would be.
 */
async function verifyAndFixColumns(
  dsn: string,
  expectedTables: string[],
  expectedColumnDefs: TableColumnDef[],
  deps: SchemaApplyDeps,
  projectId: string,
): Promise<{ ok: boolean; missingColumns: string[]; ranColumnDdl: boolean }> {
  const { db, log } = deps;
  const fmt = (c: TableColumn): string => `${c.table}.${c.column}`;

  let missing: TableColumnDef[];
  try {
    missing = missingColumnDefs(expectedColumnDefs, await db.columnsPresent(dsn, expectedTables));
  } catch (err) {
    log.error({ err, projectId }, 'schema_apply_failed');
    return { ok: false, missingColumns: expectedColumnDefs.map(fmt), ranColumnDdl: false };
  }
  if (missing.length === 0) return { ok: true, missingColumns: [], ranColumnDdl: false };

  log.warn({ projectId, missing: missing.map(fmt) }, 'db_provision_column_gap_detected');
  const plan = buildColumnAlterStatements(missing);
  for (const skip of plan.skipped) {
    log.warn(
      { projectId, table: skip.table, column: skip.column, builder: skip.builder },
      'db_provision_column_ddl_skipped_exotic_type',
    );
  }
  if (plan.statements.length === 0) {
    log.error({ projectId, missing: missing.map(fmt) }, 'db_provision_column_ddl_failed');
    return { ok: false, missingColumns: missing.map(fmt), ranColumnDdl: false };
  }
  try {
    await db.runDdl(dsn, plan.statements);
    const stillMissing = missingColumnDefs(expectedColumnDefs, await db.columnsPresent(dsn, expectedTables));
    if (stillMissing.length > 0) {
      log.error({ projectId, missing: stillMissing.map(fmt) }, 'db_provision_column_ddl_failed');
      return { ok: false, missingColumns: stillMissing.map(fmt), ranColumnDdl: true };
    }
    log.info({ projectId, applied: plan.statements.length }, 'db_provision_column_ddl_applied');
    return { ok: true, missingColumns: [], ranColumnDdl: true };
  } catch (err) {
    log.error({ err, projectId, statements: plan.statements.length }, 'db_provision_column_ddl_failed');
    return { ok: false, missingColumns: missing.map(fmt), ranColumnDdl: true };
  }
}

/**
 * Push the schema, PROVE it landed, and only then record the marker.
 *
 * `unverifiable` is a deliberate third outcome, not a failure: when the schema
 * declares no parseable `pgTable(...)` (an exotic generated schema) there is
 * nothing to check, so we fall back to the historical trust-the-exit-code rule
 * rather than re-pushing on every single resume forever. It is logged distinctly
 * so it can never be mistaken for a verified apply.
 *
 * TRAIN #25 — Kilnhouse (71466fbe), verified live: the marker-stale detector
 * fired, a reapply ran, `db_provision_push_verified` logged `pushExitOk:true` —
 * and `bookings` STILL lacked `booking_date`/`booking_time` afterward. Two
 * defects, both fixed here. (1) Verification below was TABLE-ONLY: a pure
 * column addition to an already-existing table trivially "verifies" whether or
 * not it landed, so both the container-push and host-DDL paths now also diff
 * columns via `verifyAndFixColumns`, using the same `parsePgTableColumnDefs` /
 * `missingColumnDefs` machinery train #22 built for the marker probe. (2) The
 * push itself did not add the columns despite exiting 0. The leading
 * hypothesis: `bookings.booking_date`/`booking_time` were declared
 * `.notNull()`, and `drizzle-kit push` against a table that already holds rows
 * prompts interactively for a default value (or to leave the column nullable)
 * before it will add a NOT NULL column — a prompt `--force` does not answer
 * (that flag only auto-confirms *data-loss* warnings, not "provide a default").
 * Run non-interactively, that one statement is silently skipped while the rest
 * of the push — which had nothing else to do — still exits 0. Rather than
 * chase that further inside drizzle-kit, the host-DDL fallback now closes the
 * gap deterministically: it derives its OWN `ADD COLUMN` (nullable, no
 * `NOT NULL`, so it can never fail against existing rows) straight from the
 * parsed schema and re-verifies.
 */
export async function applySchemaWithVerification(
  opts: SchemaApplyOptions,
  deps: SchemaApplyDeps,
): Promise<SchemaApplyResult> {
  const { exec, db, log } = deps;
  const markerFile = opts.markerFile ?? SCHEMA_APPLIED_MARKER;
  const { projectId, dsn, workDir, schemaFiles } = opts;

  const source = await exec(buildSchemaReadCmd(workDir, schemaFiles)).catch(() => '');
  const expectedTables = parsePgTableNames(source);

  // 1. The in-container push stays the primary mechanism: it is the only path with
  //    the app's own drizzle config + generated schema already resolved, and for
  //    every app where 5432 egress works it is also the cheapest.
  log.info({ projectId, expectedTables: expectedTables.length }, 'db_provision_push_start');
  const pushOut = await exec(
    `cd ${workDir} && DATABASE_URL='${dsn}' ` +
      `npx --no-install drizzle-kit push --force > ${opts.pushLogPath} 2>&1; ` +
      `echo "__EXIT=$?"; tail -40 ${opts.pushLogPath}`,
  ).catch((err: unknown) => `__EXIT=1\nexec_failed: ${String(err)}`);
  const pushExitOk = /__EXIT=0/.test(pushOut);

  if (expectedTables.length === 0) {
    // Nothing to verify against. Preserve the old behaviour but name it loudly.
    log.warn(
      { projectId, pushExitOk, tail: pushOut.slice(-600) },
      'schema_verify_unparsable_trusting_push_exit',
    );
    if (pushExitOk) await exec(buildMarkerWriteCmd(workDir, schemaFiles, markerFile)).catch(() => undefined);
    return {
      status: 'unverifiable',
      via: 'unknown',
      expectedTables,
      missingTables: [],
      missingColumns: [],
      markerWritten: pushExitOk,
    };
  }

  const expectedColumnDefs = parsePgTableColumnDefs(source);

  // 2. Verification is HOST-SIDE and authoritative: ask the database, do not read
  //    the pusher's exit code. This is the gate the old code did not have.
  let missing: string[];
  try {
    missing = missingTables(expectedTables, await db.tablesPresent(dsn, expectedTables));
  } catch (err) {
    // We could not even ask. That is not a pass — no marker, retry next boot.
    log.error(
      { err, projectId, pushExitOk, expectedTables, tail: pushOut.slice(-600) },
      'schema_apply_failed',
    );
    return {
      status: 'failed',
      via: 'unknown',
      expectedTables,
      missingTables: expectedTables,
      missingColumns: [],
      markerWritten: false,
    };
  }
  if (missing.length === 0) {
    // Tables are all there — but a table existing says nothing about whether a
    // column added to it landed (the exact Kilnhouse gap). Check that too before
    // trusting the push.
    const colResult = await verifyAndFixColumns(dsn, expectedTables, expectedColumnDefs, deps, projectId);
    if (!colResult.ok) {
      return {
        status: 'failed',
        via: 'unknown',
        expectedTables,
        missingTables: [],
        missingColumns: colResult.missingColumns,
        markerWritten: false,
      };
    }
    log.info({ projectId, tables: expectedTables.length, pushExitOk }, 'db_provision_push_verified');
    await exec(buildMarkerWriteCmd(workDir, schemaFiles, markerFile)).catch(() => undefined);
    return {
      status: 'verified',
      via: colResult.ranColumnDdl ? 'column_ddl' : pushExitOk ? 'container_push' : 'none',
      expectedTables,
      missingTables: [],
      missingColumns: [],
      markerWritten: true,
    };
  }

  // 3. The push "succeeded" but the tables are not there (or 5432 never connected).
  //    Do not retry the same path — generate the DDL offline and apply it from the
  //    host, which provably reaches Neon.
  log.warn(
    { projectId, pushExitOk, missing, tail: pushOut.slice(-1200) },
    'db_provision_push_unverified_falling_back_to_host_ddl',
  );
  const genOut = await exec(buildGenerateDdlScript(workDir, opts.migrationsOut)).catch(
    (err: unknown) => `__DDL_EXIT=1\nexec_failed: ${String(err)}`,
  );
  const sql = parseFencedDdl(genOut);
  const statements = sql ? splitDrizzleDdl(sql) : [];
  if (statements.length === 0) {
    log.error(
      { projectId, missing, expectedTables, genTail: genOut.slice(-800) },
      'schema_apply_failed',
    );
    return {
      status: 'failed',
      via: 'unknown',
      expectedTables,
      missingTables: missing,
      missingColumns: [],
      markerWritten: false,
    };
  }
  try {
    const counts = await db.runDdl(dsn, statements);
    const stillMissing = missingTables(expectedTables, await db.tablesPresent(dsn, expectedTables));
    if (stillMissing.length > 0) {
      log.error({ projectId, ...counts, missing: stillMissing }, 'schema_apply_failed');
      return {
        status: 'failed',
        via: 'host_ddl',
        expectedTables,
        missingTables: stillMissing,
        missingColumns: [],
        markerWritten: false,
      };
    }
    // Tables now exist — but as above, table existence alone does not prove
    // every column does (a table created by an older, narrower generate run,
    // then never re-diffed). Same column check, same fallback.
    const colResult = await verifyAndFixColumns(dsn, expectedTables, expectedColumnDefs, deps, projectId);
    if (!colResult.ok) {
      return {
        status: 'failed',
        via: 'host_ddl',
        expectedTables,
        missingTables: [],
        missingColumns: colResult.missingColumns,
        markerWritten: false,
      };
    }
    log.info({ projectId, ...counts, tables: expectedTables.length }, 'db_provision_host_ddl_verified');
    await exec(buildMarkerWriteCmd(workDir, schemaFiles, markerFile)).catch(() => undefined);
    return {
      status: 'verified',
      via: colResult.ranColumnDdl ? 'column_ddl' : 'host_ddl',
      expectedTables,
      missingTables: [],
      missingColumns: [],
      markerWritten: true,
    };
  } catch (err) {
    log.error({ err, projectId, missing, statements: statements.length }, 'schema_apply_failed');
    return {
      status: 'failed',
      via: 'host_ddl',
      expectedTables,
      missingTables: missing,
      missingColumns: [],
      markerWritten: false,
    };
  }
}

/**
 * REFINE GAP (train #17 — Kilnhouse d866ed96). `applySchemaWithVerification` above
 * only ever ran BEFORE a refine's model turn: the resume boot
 * (`provisionAppDatabase` in pipeline.service.ts) verifies the schema that is on
 * disk at HYDRATE time, then `runRefinementAstra` drives the model against the
 * live container — and the model is free to edit `schema.ts` itself (e.g. adding
 * `bookings.booking_date`/`booking_time` on a refine that asks for date/time
 * fields). VPS logs showed exactly that race: `db_provision_push_verified` at
 * 16:58:36, the model's final `schema.ts` edit at 16:59:18 — the verified push
 * proved a schema that was already stale eight seconds later, and the app shipped
 * code the live table never grew columns for.
 *
 * This is the re-check that closes it: run AFTER the model's turn, compare the
 * CURRENT schema content hash to the one the marker recorded, and only pay for a
 * full re-push + re-verify when they differ. The hash comparison is the exact
 * mechanism `buildAppliedGuardCmd`/`buildMarkerWriteCmd` already use for the
 * resume fast-path, so an old or missing marker (any content that isn't today's
 * hash) reads as "changed" and triggers exactly one re-apply, after which the
 * freshly-written marker makes every later check line up again — no separate
 * back-compat branch needed.
 *
 * `dsnCheck` is hardcoded to `'true'`: unlike the resume guard, this call only
 * ever runs moments after a turn that just drove against a live DSN, so the
 * question here is purely "did the schema move", not "is a DSN on disk".
 *
 * Fail-open, mirroring every other best-effort step in this file: a refine must
 * never fail (or appear to fail) because a re-apply attempt errored. Every
 * failure is logged loudly (`schema_reapply_*`) and swallowed; the seed-once
 * marker is untouched here regardless of outcome — a re-apply must never re-seed.
 */
export interface ReapplyIfChangedResult {
  /** Did the schema hash differ from the marker (i.e. was a re-apply attempted)? */
  changed: boolean;
  /** The re-apply's own result. `null` when `changed` is false (nothing ran) or
   *  the attempt itself threw despite `applySchemaWithVerification`'s internal
   *  fail-open (defense in depth — it should not throw, but this call must
   *  survive it either way). */
  result: SchemaApplyResult | null;
}

export async function reapplySchemaIfChanged(
  opts: SchemaApplyOptions,
  deps: SchemaApplyDeps,
): Promise<ReapplyIfChangedResult> {
  const { exec, log } = deps;
  const markerFile = opts.markerFile ?? SCHEMA_APPLIED_MARKER;
  const { projectId, workDir, schemaFiles } = opts;

  let guard: string;
  try {
    guard = (await exec(buildAppliedGuardCmd(workDir, schemaFiles, 'true', markerFile))).trim();
  } catch (err) {
    // Could not even read the guard — treat as "assume changed" rather than
    // silently skipping a re-apply the schema might genuinely need.
    log.warn({ err, projectId }, 'schema_reapply_guard_probe_failed_assuming_changed');
    guard = 'RUN';
  }
  if (guard.endsWith('SKIP')) {
    log.info({ projectId }, 'schema_reapply_skipped_unchanged');
    return { changed: false, result: null };
  }

  log.warn({ projectId }, 'schema_reapply_triggered_post_model_edit');
  try {
    const result = await applySchemaWithVerification(opts, deps);
    if (result.status === 'verified') {
      log.info({ projectId, via: result.via }, 'schema_reapply_verified');
    } else {
      // applySchemaWithVerification already logged the specific failure loudly
      // (schema_apply_failed / schema_verify_unparsable_trusting_push_exit); this
      // line exists so a re-apply's outcome is greppable on its own, distinct from
      // an initial apply's.
      log.error(
        { projectId, status: result.status, missingTables: result.missingTables },
        'schema_reapply_failed_open',
      );
    }
    return { changed: true, result };
  } catch (err) {
    log.error({ err, projectId }, 'schema_reapply_threw_failed_open');
    return { changed: true, result: null };
  }
}

// ---------------------------------------------------------------------------
// Auto-seed
// ---------------------------------------------------------------------------

/**
 * Probe whether this app wants seeding: it must expose the documented seed route
 * AND not already have been seeded. The marker is what makes the invocation
 * once-only across resumes (the route itself is required to be idempotent, but a
 * platform that re-hits it on every boot would still be wrong).
 */
export function buildSeedProbeCmd(
  workDir: string,
  seedRouteFile: string = SEED_ROUTE_FILE,
  seedMarker: string = SEED_DONE_MARKER,
): string {
  return (
    `cd ${workDir} && ` +
    `if [ -f ${seedMarker} ]; then echo SEED_DONE; ` +
    `elif [ -f ${seedRouteFile} ]; then echo SEED_READY; ` +
    `else echo SEED_ABSENT; fi`
  );
}

export function buildSeedMarkerWriteCmd(workDir: string, seedMarker: string = SEED_DONE_MARKER): string {
  return `cd ${workDir} && date -u +%FT%TZ > ${seedMarker}`;
}

export type SeedProbe = 'ready' | 'done' | 'absent';

export function parseSeedProbe(out: string): SeedProbe {
  if (/SEED_READY/.test(out)) return 'ready';
  if (/SEED_DONE/.test(out)) return 'done';
  return 'absent';
}

/** Bound the seed request: a seed route that hangs must not hold up the preview. */
export const SEED_TIMEOUT_MS = 90_000;

export interface SeedDeps {
  exec: (cmd: string) => Promise<string>;
  /** Host-side HTTP GET against the container's published dev-server port. */
  fetchSeed: (url: string) => Promise<{ status: number; body: string }>;
  log: SchemaApplyLog;
}

/**
 * Invoke the app's seed route ONCE, after the dev server is ready.
 *
 * WHY IT IS A ROUTE AND NOT A SCRIPT: the app's own data layer (its Drizzle
 * client, its `@neondatabase/serverless` driver over the 443 proxy shim, its
 * DATABASE_URL from .env.local) is already wired inside the running dev server. A
 * standalone node script would have to reproduce all of that — including the
 * egress path that the 5432 push cannot use.
 *
 * Returns whether the app was seeded on THIS call. Never throws: an unseeded app
 * renders empty, which is strictly better than a failed preview boot. On failure
 * no marker is written, so the next boot retries.
 */
export async function seedAppOnce(
  opts: { projectId: string; workDir: string; host: string; previewPort: number },
  deps: SeedDeps,
): Promise<{ seeded: boolean; reason: string }> {
  const { exec, fetchSeed, log } = deps;
  const probe = parseSeedProbe(await exec(buildSeedProbeCmd(opts.workDir)).catch(() => 'SEED_ABSENT'));
  if (probe !== 'ready') return { seeded: false, reason: probe };
  const url = `http://${opts.host}:${opts.previewPort}${SEED_ROUTE_PATH}`;
  try {
    const res = await fetchSeed(url);
    if (res.status >= 200 && res.status < 300) {
      await exec(buildSeedMarkerWriteCmd(opts.workDir)).catch(() => undefined);
      log.info({ projectId: opts.projectId, status: res.status, body: res.body.slice(0, 400) }, 'app_seed_ok');
      return { seeded: true, reason: 'ok' };
    }
    log.warn(
      { projectId: opts.projectId, status: res.status, body: res.body.slice(0, 800) },
      'app_seed_failed',
    );
    return { seeded: false, reason: `status_${res.status}` };
  } catch (err) {
    log.warn({ err, projectId: opts.projectId, url }, 'app_seed_failed');
    return { seeded: false, reason: 'request_failed' };
  }
}
