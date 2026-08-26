// SQL-identifier and request-shape safety for `/admin/db/*` — pure functions, no
// database, unit-tested standalone (mirrors dbviewer/identifier.ts's split).
//
// WHY THIS ISN'T dbviewer/identifier.ts: the query-quoting primitive (`quoteIdent`)
// IS reused from there directly (one implementation of "how a Postgres identifier
// gets quoted", never two) — see query-builder.ts's import. But the ERROR
// SHAPE here is a hard, different contract: this API's spec fixes every rejection
// (unknown table, unknown column, no PK, PK mismatch, bad sort/dir) to
// `400 VALIDATION_FAILED`, where the Database-tab surface uses a richer taxonomy
// (404 TABLE_NOT_FOUND, 409 TABLE_HAS_NO_PRIMARY_KEY, ...). Reusing dbviewer's
// asserts here would leak that other surface's codes into this one.

import { AppError } from '@vessel/shared';

function validationError(message: string, details?: Record<string, unknown>): AppError {
  return new AppError(message, {
    code: 'VALIDATION_FAILED',
    statusCode: 400,
    ...(details ? { details } : {}),
  });
}

/** Reject a table name that is not in the live introspected `public` schema. */
export function assertKnownTable(name: string, allowed: ReadonlySet<string>): void {
  if (!allowed.has(name)) {
    throw validationError(`Unknown table: ${name}`, { table: name });
  }
}

/** Reject any column name that is not a real column of the target table. */
export function assertKnownColumns(names: readonly string[], allowed: ReadonlySet<string>): void {
  for (const n of names) {
    if (!allowed.has(n)) {
      throw validationError(`Unknown column: ${n}`, { column: n });
    }
  }
}

/** Reject a write that targets a generated/identity column — Postgres owns those. */
export function assertWritableColumns(
  names: readonly string[],
  readOnly: ReadonlySet<string>,
): void {
  for (const n of names) {
    if (readOnly.has(n)) {
      throw validationError(
        `Column "${n}" is generated or an identity column and cannot be written`,
        { column: n },
      );
    }
  }
}

/** A table with no primary key is not row-addressable: PATCH/DELETE are refused. */
export function assertHasPrimaryKey(pk: readonly string[]): void {
  if (pk.length === 0) {
    throw validationError('Table has no primary key; row update/delete is not supported');
  }
}

/**
 * A row update/delete MUST target the table's real primary key exactly — no
 * missing keys (would widen the match to many rows) and no extra keys (an
 * unvalidated identifier riding along).
 */
export function assertPrimaryKeyMatches(provided: readonly string[], pk: readonly string[]): void {
  assertHasPrimaryKey(pk);
  const providedSet = new Set(provided);
  const complete =
    providedSet.size === pk.length &&
    provided.length === pk.length &&
    pk.every((c) => providedSet.has(c));
  if (!complete) {
    throw validationError('Primary key does not match the table primary key', {
      expected: [...pk],
    });
  }
}

/** `sort` must name a real column of the table being read. */
export function assertValidSort(sort: string, allowed: ReadonlySet<string>): void {
  if (!allowed.has(sort)) {
    throw validationError(`Unknown sort column: ${sort}`, { sort });
  }
}

/** `dir` is either `asc` or `desc` — nothing else parses to a direction. */
export function assertValidDir(dir: string): asserts dir is 'asc' | 'desc' {
  if (dir !== 'asc' && dir !== 'desc') {
    throw validationError(`Invalid sort direction: ${dir}`, { dir });
  }
}

export { validationError };
