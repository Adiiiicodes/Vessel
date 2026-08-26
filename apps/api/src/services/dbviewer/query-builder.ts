// Parameterized query builder for row read/write.
//
// Every function here receives identifiers that the caller has ALREADY validated
// against the live catalog (see dbviewer.service.ts) and emits SQL where:
//   • identifiers are quoteIdent()-quoted, and
//   • every value is a bound parameter ($1,$2,…) — never string-concatenated.
// Pure functions returning { text, values } so they can be unit-tested without a
// database.

import { AppError } from '@vessel/shared';
import { quoteIdent } from './identifier.js';

export interface SqlQuery {
  text: string;
  values: unknown[];
}

/**
 * SELECT a page of rows. Orders by the primary key (when present) for stable
 * pagination across the FE's polling; unordered when the table has no PK.
 * limit/offset are bound parameters.
 */
export function buildSelectRows(
  table: string,
  orderByPk: readonly string[],
  limit: number,
  offset: number,
): SqlQuery {
  const order =
    orderByPk.length > 0
      ? ` ORDER BY ${orderByPk.map((c) => `${quoteIdent(c)} ASC`).join(', ')}`
      : '';
  return {
    text: `SELECT * FROM ${quoteIdent(table)}${order} LIMIT $1 OFFSET $2`,
    values: [limit, offset],
  };
}

/** INSERT one row from column→value pairs; RETURNING * for the FE to render it. */
export function buildInsert(
  table: string,
  columns: readonly string[],
  values: readonly unknown[],
): SqlQuery {
  if (columns.length === 0) {
    throw new AppError('No column values provided for insert', {
      code: 'EMPTY_INSERT',
      statusCode: 400,
    });
  }
  const cols = columns.map(quoteIdent).join(', ');
  const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
  return {
    text: `INSERT INTO ${quoteIdent(table)} (${cols}) VALUES (${placeholders}) RETURNING *`,
    values: [...values],
  };
}

/**
 * UPDATE the row identified by its primary key. SET params come first ($1..$n),
 * then the PK params ($n+1..). RETURNING * yields the updated row.
 */
export function buildUpdate(
  table: string,
  setColumns: readonly string[],
  setValues: readonly unknown[],
  pkColumns: readonly string[],
  pkValues: readonly unknown[],
): SqlQuery {
  if (setColumns.length === 0) {
    throw new AppError('No column values provided for update', {
      code: 'EMPTY_UPDATE',
      statusCode: 400,
    });
  }
  if (pkColumns.length === 0) {
    throw new AppError('Table has no primary key; row update is not supported', {
      code: 'TABLE_HAS_NO_PRIMARY_KEY',
      statusCode: 409,
    });
  }
  const setClause = setColumns.map((c, i) => `${quoteIdent(c)} = $${i + 1}`).join(', ');
  const base = setColumns.length;
  const whereClause = pkColumns
    .map((c, i) => `${quoteIdent(c)} = $${base + i + 1}`)
    .join(' AND ');
  return {
    text: `UPDATE ${quoteIdent(table)} SET ${setClause} WHERE ${whereClause} RETURNING *`,
    values: [...setValues, ...pkValues],
  };
}

/** DELETE the row(s) matching the full primary key. */
export function buildDelete(
  table: string,
  pkColumns: readonly string[],
  pkValues: readonly unknown[],
): SqlQuery {
  if (pkColumns.length === 0) {
    throw new AppError('Table has no primary key; row delete is not supported', {
      code: 'TABLE_HAS_NO_PRIMARY_KEY',
      statusCode: 409,
    });
  }
  const whereClause = pkColumns.map((c, i) => `${quoteIdent(c)} = $${i + 1}`).join(' AND ');
  return {
    text: `DELETE FROM ${quoteIdent(table)} WHERE ${whereClause}`,
    values: [...pkValues],
  };
}
