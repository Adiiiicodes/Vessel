// Live catalog introspection for `/admin/db/schema` and every table/row operation
// under it — the allowlist every identifier is checked against before it is ever
// quoted into SQL (safety rule §1).
//
// Table DISCOVERY is reused from the Database tab's own introspection
// (`dbviewer/introspection.ts#listTableNames`) rather than re-implemented: it
// already restricts to `public`, ordinary/partitioned relations (so views and
// materialized views are excluded for free), and excludes framework meta tables
// (`__drizzle_migrations`, `_prisma_migrations`, …) — exactly this spec's "exclude
// views" and "exclude drizzle migration bookkeeping" rules, word for word. One
// exclusion list, shared by both admin surfaces.
//
// `md_admin` is excluded with no special-casing at all: every query below is
// scoped `table_schema = 'public'`, and `md_admin` is a DIFFERENT schema.
//
// What's NEW here (dbviewer's introspection doesn't need it): per-column
// `hasDefault` / generated / identity flags (so writes can refuse a column
// Postgres computes itself) and foreign-key edges (`references`), plus an EXACT
// `COUNT(*)` per table in one round trip — these are small, admin-managed tables,
// not analytics scale, so an approximate `reltuples` estimate would just be
// confusing after the admin's own insert/delete.

import type { Pool as PgPool } from 'pg';
import { listTableNames } from '../../dbviewer/introspection.js';
import { quoteIdent } from '../../dbviewer/identifier.js';
import type { ColumnIntrospection, TableIntrospection } from './types.js';

/** Map information_schema.data_type → a display label (enums/arrays use udt_name). */
function displayType(dataType: string, udtName: string): string {
  if (dataType === 'USER-DEFINED' || dataType === 'ARRAY') return udtName;
  return dataType;
}

interface ColumnRow {
  table_name: string;
  name: string;
  data_type: string;
  udt_name: string;
  nullable: boolean;
  has_default: boolean;
  is_identity: boolean;
  identity_always: boolean;
  generated_always: boolean;
}

const ALL_COLUMNS_SQL = `
  SELECT table_name,
         column_name AS name,
         data_type,
         udt_name,
         (is_nullable = 'YES')          AS nullable,
         (column_default IS NOT NULL)   AS has_default,
         (is_identity = 'YES')          AS is_identity,
         (identity_generation = 'ALWAYS') AS identity_always,
         (is_generated = 'ALWAYS')      AS generated_always
    FROM information_schema.columns
   WHERE table_schema = 'public'
   ORDER BY table_name, ordinal_position
`;

interface PkRow {
  table_name: string;
  name: string;
}

const ALL_PK_SQL = `
  SELECT c.relname AS table_name, a.attname AS name
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c      ON c.oid = i.indrelid
    JOIN pg_catalog.pg_namespace n  ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a  ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
   WHERE n.nspname = 'public' AND i.indisprimary
   ORDER BY c.relname, array_position(i.indkey, a.attnum)
`;

interface FkRow {
  table_name: string;
  column_name: string;
  ref_table: string;
  ref_column: string;
}

/**
 * information_schema's constraint_column_usage does not disambiguate a composite
 * FK's column ORDER against key_column_usage — fine here, because the wire
 * contract exposes at most ONE {table,column} per column, the common single-column
 * FK case a generated app actually has (`menu_item_id references menu_items(id)`).
 */
const ALL_FK_SQL = `
  SELECT tc.table_name AS table_name,
         kcu.column_name AS column_name,
         ccu.table_name AS ref_table,
         ccu.column_name AS ref_column
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name AND tc.constraint_schema = kcu.constraint_schema
    JOIN information_schema.constraint_column_usage ccu
      ON tc.constraint_name = ccu.constraint_name AND tc.constraint_schema = ccu.constraint_schema
   WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'
`;

/**
 * Exact row counts for every given table in ONE round trip. `tables` must already
 * be validated/introspected names (never user input) — they are interpolated as
 * quoted identifiers to build the UNION ALL, the same trust boundary
 * `admin-content.sql.ts`'s DDL builders rely on. An explicit `idx` + `ORDER BY`
 * makes the zip-back-to-name safe without depending on UNION ALL branch order,
 * which Postgres does not guarantee.
 */
async function fetchRowCounts(pool: PgPool, tables: readonly string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (tables.length === 0) return counts;
  const sql =
    tables
      .map((t, i) => `SELECT ${i} AS idx, COUNT(*)::bigint AS cnt FROM ${quoteIdent(t)}`)
      .join(' UNION ALL ') + ' ORDER BY idx';
  const { rows } = await pool.query<{ idx: number; cnt: string }>(sql);
  for (const r of rows) {
    const name = tables[Number(r.idx)];
    if (name !== undefined) counts.set(name, Number(r.cnt));
  }
  return counts;
}

/**
 * Full metadata for every user table in the `public` schema: columns (with
 * writability/FK info), primary key, and an exact row count. Four queries total,
 * independent of table count.
 */
export async function introspectPublicSchema(pool: PgPool): Promise<TableIntrospection[]> {
  const names = await listTableNames(pool);
  if (names.size === 0) return [];
  const orderedNames = [...names];

  const [colsRes, pkRes, fkRes, rowCounts] = await Promise.all([
    pool.query<ColumnRow>(ALL_COLUMNS_SQL),
    pool.query<PkRow>(ALL_PK_SQL),
    pool.query<FkRow>(ALL_FK_SQL),
    fetchRowCounts(pool, orderedNames),
  ]);

  const pkByTable = new Map<string, string[]>();
  for (const r of pkRes.rows) {
    const list = pkByTable.get(r.table_name) ?? [];
    list.push(r.name);
    pkByTable.set(r.table_name, list);
  }

  const fkByColumn = new Map<string, { table: string; column: string }>();
  for (const r of fkRes.rows) {
    const key = `${r.table_name}::${r.column_name}`;
    if (!fkByColumn.has(key)) {
      fkByColumn.set(key, { table: r.ref_table, column: r.ref_column });
    }
  }

  const colsByTable = new Map<string, ColumnIntrospection[]>();
  for (const r of colsRes.rows) {
    const pkSet = new Set(pkByTable.get(r.table_name) ?? []);
    const list = colsByTable.get(r.table_name) ?? [];
    list.push({
      name: r.name,
      dataType: displayType(r.data_type, r.udt_name),
      isNullable: r.nullable,
      isPrimaryKey: pkSet.has(r.name),
      hasDefault: r.has_default || r.is_identity,
      isWritable: !(r.identity_always || r.generated_always),
      references: fkByColumn.get(`${r.table_name}::${r.name}`) ?? null,
    });
    colsByTable.set(r.table_name, list);
  }

  return orderedNames.map((name) => ({
    name,
    rowCount: rowCounts.get(name) ?? 0,
    columns: colsByTable.get(name) ?? [],
    primaryKey: pkByTable.get(name) ?? [],
  }));
}
