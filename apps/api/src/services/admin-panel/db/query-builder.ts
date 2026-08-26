// Parameterized query builder for `/admin/db/*` row read/write.
//
// Every function here receives identifiers the CALLER has already validated
// against the live introspection (see admin-db.service.ts) and values the caller
// has already resolved to a binding (see `toBinding`). Identifiers are
// `quoteIdent()`-quoted (reused from dbviewer/identifier.ts — one implementation
// of Postgres identifier quoting); every value is a bound parameter ($1,$2,…),
// including JSON — never string-concatenated. Pure functions, unit-tested
// without a database.

import { quoteIdent } from '../../dbviewer/identifier.js';
import { validationError } from './identifier.js';

export interface SqlQuery {
  text: string;
  values: unknown[];
}

/** One column=value pair ready to bind — `jsonCast` set for json/jsonb columns. */
export interface ColumnBinding {
  column: string;
  value: unknown;
  jsonCast: 'json' | 'jsonb' | null;
}

export interface SearchClause {
  /** Text-like columns (text/varchar/char) to OR the match across. */
  columns: readonly string[];
  term: string;
}

function placeholder(index: number, cast: ColumnBinding['jsonCast']): string {
  return cast ? `$${index}::${cast}` : `$${index}`;
}

function buildSearchWhere(
  search: SearchClause | null | undefined,
  values: unknown[],
): string {
  if (!search || search.columns.length === 0) return '';
  values.push(`%${search.term}%`);
  const idx = values.length;
  const clauses = search.columns.map((c) => `${quoteIdent(c)} ILIKE $${idx}`);
  return ` WHERE (${clauses.join(' OR ')})`;
}

/**
 * SELECT a page of rows. `orderBy` is either the single validated `sort` column
 * or the table's full primary key (in order) when no `sort` was given; empty when
 * the table has no PK and no sort was requested either — unordered, like
 * dbviewer's buildSelectRows.
 */
export function buildSelectRows(opts: {
  table: string;
  orderBy: readonly string[];
  dir: 'ASC' | 'DESC';
  limit: number;
  offset: number;
  search?: SearchClause | null;
}): SqlQuery {
  const values: unknown[] = [];
  const where = buildSearchWhere(opts.search, values);
  const order =
    opts.orderBy.length > 0
      ? ` ORDER BY ${opts.orderBy.map((c) => `${quoteIdent(c)} ${opts.dir}`).join(', ')}`
      : '';
  values.push(opts.limit);
  const limitIdx = values.length;
  values.push(opts.offset);
  const offsetIdx = values.length;
  return {
    text: `SELECT * FROM ${quoteIdent(opts.table)}${where}${order} LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    values,
  };
}

/** The exact total matching the SAME filter `buildSelectRows` used, for `total`. */
export function buildCountRows(opts: { table: string; search?: SearchClause | null }): SqlQuery {
  const values: unknown[] = [];
  const where = buildSearchWhere(opts.search, values);
  return {
    text: `SELECT COUNT(*)::bigint AS count FROM ${quoteIdent(opts.table)}${where}`,
    values,
  };
}

/** INSERT one row from column→binding pairs; RETURNING * for the panel to render it. */
export function buildInsert(table: string, bindings: readonly ColumnBinding[]): SqlQuery {
  if (bindings.length === 0) {
    throw validationError('No column values provided for insert');
  }
  const cols = bindings.map((b) => quoteIdent(b.column)).join(', ');
  const placeholders = bindings.map((b, i) => placeholder(i + 1, b.jsonCast)).join(', ');
  return {
    text: `INSERT INTO ${quoteIdent(table)} (${cols}) VALUES (${placeholders}) RETURNING *`,
    values: bindings.map((b) => b.value),
  };
}

/**
 * UPDATE the row identified by its primary key. SET params come first ($1..$n),
 * then the PK params ($n+1..). RETURNING * yields the updated row.
 */
export function buildUpdate(
  table: string,
  setBindings: readonly ColumnBinding[],
  pkColumns: readonly string[],
  pkValues: readonly unknown[],
): SqlQuery {
  if (setBindings.length === 0) {
    throw validationError('No column values provided for update');
  }
  if (pkColumns.length === 0) {
    throw validationError('Table has no primary key; row update/delete is not supported');
  }
  const setClause = setBindings
    .map((b, i) => `${quoteIdent(b.column)} = ${placeholder(i + 1, b.jsonCast)}`)
    .join(', ');
  const base = setBindings.length;
  const whereClause = pkColumns.map((c, i) => `${quoteIdent(c)} = $${base + i + 1}`).join(' AND ');
  return {
    text: `UPDATE ${quoteIdent(table)} SET ${setClause} WHERE ${whereClause} RETURNING *`,
    values: [...setBindings.map((b) => b.value), ...pkValues],
  };
}

/** DELETE the row matching the full primary key. */
export function buildDelete(
  table: string,
  pkColumns: readonly string[],
  pkValues: readonly unknown[],
): SqlQuery {
  if (pkColumns.length === 0) {
    throw validationError('Table has no primary key; row update/delete is not supported');
  }
  const whereClause = pkColumns.map((c, i) => `${quoteIdent(c)} = $${i + 1}`).join(' AND ');
  return {
    text: `DELETE FROM ${quoteIdent(table)} WHERE ${whereClause}`,
    values: [...pkValues],
  };
}
