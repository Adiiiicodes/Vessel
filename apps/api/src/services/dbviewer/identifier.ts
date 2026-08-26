// SQL-identifier safety — the security core of the Database tab.
//
// Rule: a table/column name is NEVER interpolated into SQL until it has been
// (1) validated against the LIVE introspected catalog (the real set of table /
// column names in the app's `public` schema) and (2) quoted with proper
// Postgres identifier quoting. Values are always parameterized ($1,$2,…) by the
// query builder — they never pass through here.
//
// These are pure functions so they can be unit-tested without a database.

import { AppError } from '@vessel/shared';

/** True when the string contains a NUL byte (invalid in any SQL identifier). */
function hasNulByte(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) === 0) return true;
  }
  return false;
}

/**
 * Quote a Postgres identifier: wrap in double quotes and double any embedded
 * double quote (`a"b` → `"a""b"`). This is the ONLY way an identifier reaches a
 * SQL string. Rejects empty strings and NUL bytes (a NUL can truncate the
 * statement text seen by the server and is never valid in an identifier).
 *
 * NOTE: quoting alone is not the security boundary — validation against the
 * introspected catalog (assertKnownTable / assertKnownColumns) is. Quoting is
 * the defense-in-depth second layer so even a catalog name with exotic
 * characters is emitted safely.
 */
export function quoteIdent(name: string): string {
  if (typeof name !== 'string' || name.length === 0) {
    throw new AppError('Empty SQL identifier', {
      code: 'INVALID_IDENTIFIER',
      statusCode: 400,
    });
  }
  if (hasNulByte(name)) {
    throw new AppError('SQL identifier contains a null byte', {
      code: 'INVALID_IDENTIFIER',
      statusCode: 400,
    });
  }
  return `"${name.replace(/"/g, '""')}"`;
}

/** Reject a table name that is not in the live introspected catalog. */
export function assertKnownTable(name: string, allowed: ReadonlySet<string>): void {
  if (!allowed.has(name)) {
    throw new AppError(`Unknown table: ${name}`, {
      code: 'TABLE_NOT_FOUND',
      statusCode: 404,
    });
  }
}

/** Reject any column name that is not a real column of the target table. */
export function assertKnownColumns(names: readonly string[], allowed: ReadonlySet<string>): void {
  for (const n of names) {
    if (!allowed.has(n)) {
      throw new AppError(`Unknown column: ${n}`, {
        code: 'COLUMN_NOT_FOUND',
        statusCode: 400,
        details: { column: n },
      });
    }
  }
}

/**
 * A row update/delete MUST target the table's real primary key. The client must
 * supply EXACTLY the PK column set — no missing keys (would widen the WHERE to
 * many rows) and no extra keys (would be an unvalidated identifier). A table
 * with no PK is not row-addressable and is rejected up front.
 */
export function assertPrimaryKeyMatches(provided: readonly string[], pk: readonly string[]): void {
  if (pk.length === 0) {
    throw new AppError('Table has no primary key; row update/delete is not supported', {
      code: 'TABLE_HAS_NO_PRIMARY_KEY',
      statusCode: 409,
    });
  }
  const providedSet = new Set(provided);
  const complete =
    providedSet.size === pk.length &&
    provided.length === pk.length &&
    pk.every((c) => providedSet.has(c));
  if (!complete) {
    throw new AppError('Primary key does not match the table primary key', {
      code: 'INVALID_PRIMARY_KEY',
      statusCode: 400,
      details: { expected: [...pk] },
    });
  }
}
