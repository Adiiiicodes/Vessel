// Live catalog introspection for the app's `public` schema.
//
// This is the source of truth that identifier validation checks against: the
// REAL set of user tables, their columns, and their primary keys, read fresh
// from the branch. Restricted to `public` and to ordinary/partitioned tables;
// Postgres system catalogs and framework meta tables (drizzle __* etc.) are
// excluded so they never appear in — or are writable through — the UI.

import type { Pool as PgPool } from 'pg';
import { assertKnownTable } from './identifier.js';
import type { ColumnMeta, TableMeta } from './types.js';

// Framework/system meta tables that live in `public` but are not user data.
const META_TABLE_NAMES = new Set<string>([
  'drizzle_migrations',
  '__drizzle_migrations',
  '_prisma_migrations',
  'spatial_ref_sys', // postgis
]);

function isMetaTable(name: string): boolean {
  // Drizzle's default meta table is `__drizzle_migrations`; guard the whole
  // double-underscore-prefixed namespace plus the explicit denylist.
  return name.startsWith('__') || META_TABLE_NAMES.has(name);
}

/** Map information_schema.data_type → a display label (enums/arrays use udt_name). */
function displayType(dataType: string, udtName: string): string {
  if (dataType === 'USER-DEFINED' || dataType === 'ARRAY') return udtName;
  return dataType;
}

function toRowCount(raw: unknown): number {
  // reltuples::bigint arrives as a string from pg; clamp junk to 0.
  const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : 0;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

// ── table names ──────────────────────────────────────────────────────────────
const TABLE_NAMES_SQL = `
  SELECT c.relname AS name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relkind IN ('r', 'p')
   ORDER BY c.relname
`;

/** The set of real, user-facing table names (meta/system excluded). */
export async function listTableNames(pool: PgPool): Promise<Set<string>> {
  const { rows } = await pool.query<{ name: string }>(TABLE_NAMES_SQL);
  const names = new Set<string>();
  for (const r of rows) {
    if (!isMetaTable(r.name)) names.add(r.name);
  }
  return names;
}

// ── columns (single table) ───────────────────────────────────────────────────
const COLUMNS_SQL = `
  SELECT column_name AS name,
         data_type   AS data_type,
         udt_name    AS udt_name,
         (is_nullable = 'YES') AS nullable
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = $1
   ORDER BY ordinal_position
`;

// ── primary key (single table) ───────────────────────────────────────────────
const PK_SQL = `
  SELECT a.attname AS name
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c      ON c.oid = i.indrelid
    JOIN pg_catalog.pg_namespace n  ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a  ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
   WHERE n.nspname = 'public' AND c.relname = $1 AND i.indisprimary
   ORDER BY array_position(i.indkey, a.attnum)
`;

// ── approx row count (single table) ──────────────────────────────────────────
const APPROX_COUNT_SQL = `
  SELECT GREATEST(c.reltuples, 0)::bigint AS approx
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = $1 AND c.relkind IN ('r', 'p')
`;

/**
 * Full metadata for one table. Validates the table exists in the live catalog
 * first (throws TABLE_NOT_FOUND otherwise) so an unknown/meta name never reaches
 * a data query.
 */
export async function getTableMeta(pool: PgPool, table: string): Promise<TableMeta> {
  const names = await listTableNames(pool);
  assertKnownTable(table, names);

  const [colsRes, pkRes, countRes] = await Promise.all([
    pool.query<{ name: string; data_type: string; udt_name: string; nullable: boolean }>(
      COLUMNS_SQL,
      [table],
    ),
    pool.query<{ name: string }>(PK_SQL, [table]),
    pool.query<{ approx: string }>(APPROX_COUNT_SQL, [table]),
  ]);

  const pk = pkRes.rows.map((r) => r.name);
  const pkSet = new Set(pk);
  const columns: ColumnMeta[] = colsRes.rows.map((r) => ({
    name: r.name,
    type: displayType(r.data_type, r.udt_name),
    nullable: r.nullable,
    isPk: pkSet.has(r.name),
  }));

  return {
    name: table,
    columns,
    primaryKey: pk,
    approxRowCount: toRowCount(countRes.rows[0]?.approx),
  };
}

// ── whole-schema batch (for the tables list) ─────────────────────────────────
const ALL_TABLES_SQL = `
  SELECT c.relname AS name, GREATEST(c.reltuples, 0)::bigint AS approx
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
   ORDER BY c.relname
`;
const ALL_COLUMNS_SQL = `
  SELECT table_name AS table_name,
         column_name AS name,
         data_type   AS data_type,
         udt_name    AS udt_name,
         (is_nullable = 'YES') AS nullable
    FROM information_schema.columns
   WHERE table_schema = 'public'
   ORDER BY table_name, ordinal_position
`;
const ALL_PK_SQL = `
  SELECT c.relname AS table_name, a.attname AS name
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c      ON c.oid = i.indrelid
    JOIN pg_catalog.pg_namespace n  ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a  ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
   WHERE n.nspname = 'public' AND i.indisprimary
   ORDER BY c.relname, array_position(i.indkey, a.attnum)
`;

/**
 * Metadata for every user table in one round of queries (3 total), grouped in
 * memory. Avoids an N+1 against the app branch when listing the tables.
 */
export async function listTablesWithMeta(pool: PgPool): Promise<TableMeta[]> {
  const [tablesRes, colsRes, pkRes] = await Promise.all([
    pool.query<{ name: string; approx: string }>(ALL_TABLES_SQL),
    pool.query<{
      table_name: string;
      name: string;
      data_type: string;
      udt_name: string;
      nullable: boolean;
    }>(ALL_COLUMNS_SQL),
    pool.query<{ table_name: string; name: string }>(ALL_PK_SQL),
  ]);

  const pkByTable = new Map<string, string[]>();
  for (const r of pkRes.rows) {
    const list = pkByTable.get(r.table_name) ?? [];
    list.push(r.name);
    pkByTable.set(r.table_name, list);
  }

  const colsByTable = new Map<string, ColumnMeta[]>();
  for (const r of colsRes.rows) {
    const pkSet = new Set(pkByTable.get(r.table_name) ?? []);
    const list = colsByTable.get(r.table_name) ?? [];
    list.push({
      name: r.name,
      type: displayType(r.data_type, r.udt_name),
      nullable: r.nullable,
      isPk: pkSet.has(r.name),
    });
    colsByTable.set(r.table_name, list);
  }

  const out: TableMeta[] = [];
  for (const t of tablesRes.rows) {
    if (isMetaTable(t.name)) continue;
    out.push({
      name: t.name,
      columns: colsByTable.get(t.name) ?? [],
      primaryKey: pkByTable.get(t.name) ?? [],
      approxRowCount: toRowCount(t.approx),
    });
  }
  return out;
}
