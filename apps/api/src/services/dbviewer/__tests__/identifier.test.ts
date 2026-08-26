// SQL-identifier safety tests — the security-critical layer. Pure; always run.

import { describe, it, expect } from 'vitest';
import { AppError } from '@vessel/shared';
import {
  quoteIdent,
  assertKnownTable,
  assertKnownColumns,
  assertPrimaryKeyMatches,
} from '../identifier.js';

const NUL = String.fromCharCode(0);

describe('quoteIdent', () => {
  it('wraps a plain identifier in double quotes', () => {
    expect(quoteIdent('users')).toBe('"users"');
    expect(quoteIdent('created_at')).toBe('"created_at"');
  });

  it('doubles embedded double quotes (prevents identifier break-out)', () => {
    expect(quoteIdent('a"b')).toBe('"a""b"');
    // An attacker-style name is neutralized into a single quoted identifier.
    expect(quoteIdent('x"; DROP TABLE users; --')).toBe('"x""; DROP TABLE users; --"');
  });

  it('preserves characters that are dangerous only when unquoted', () => {
    expect(quoteIdent('weird name')).toBe('"weird name"');
    expect(quoteIdent('col;--')).toBe('"col;--"');
  });

  it('rejects an empty identifier', () => {
    expect(() => quoteIdent('')).toThrow(AppError);
  });

  it('rejects an identifier containing a NUL byte', () => {
    expect(() => quoteIdent(`col${NUL}x`)).toThrow(AppError);
  });
});

describe('assertKnownTable', () => {
  const catalog = new Set(['users', 'posts', 'comments']);

  it('passes for a table in the live catalog', () => {
    expect(() => assertKnownTable('users', catalog)).not.toThrow();
  });

  it('rejects a table not in the catalog (404 TABLE_NOT_FOUND)', () => {
    try {
      assertKnownTable('pg_catalog', catalog);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('TABLE_NOT_FOUND');
      expect((err as AppError).statusCode).toBe(404);
    }
  });

  it('is case-sensitive (Postgres identifiers are)', () => {
    expect(() => assertKnownTable('Users', catalog)).toThrow(AppError);
  });
});

describe('assertKnownColumns', () => {
  const cols = new Set(['id', 'email', 'name']);

  it('passes when every column is real', () => {
    expect(() => assertKnownColumns(['email', 'name'], cols)).not.toThrow();
  });

  it('rejects the first unknown column (400 COLUMN_NOT_FOUND)', () => {
    try {
      assertKnownColumns(['email', 'password; DROP'], cols);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe('COLUMN_NOT_FOUND');
      expect((err as AppError).statusCode).toBe(400);
    }
  });
});

describe('assertPrimaryKeyMatches', () => {
  it('passes when the provided keys exactly equal the PK (any order)', () => {
    expect(() => assertPrimaryKeyMatches(['id'], ['id'])).not.toThrow();
    expect(() => assertPrimaryKeyMatches(['b', 'a'], ['a', 'b'])).not.toThrow();
  });

  it('rejects a table with no primary key (409)', () => {
    try {
      assertPrimaryKeyMatches(['id'], []);
      throw new Error('expected throw');
    } catch (err) {
      expect((err as AppError).code).toBe('TABLE_HAS_NO_PRIMARY_KEY');
      expect((err as AppError).statusCode).toBe(409);
    }
  });

  it('rejects a missing PK column (would widen the WHERE)', () => {
    try {
      assertPrimaryKeyMatches(['a'], ['a', 'b']);
      throw new Error('expected throw');
    } catch (err) {
      expect((err as AppError).code).toBe('INVALID_PRIMARY_KEY');
      expect((err as AppError).statusCode).toBe(400);
    }
  });

  it('rejects an extra (unvalidated) key beyond the PK', () => {
    expect(() => assertPrimaryKeyMatches(['id', 'extra'], ['id'])).toThrow(AppError);
  });

  it('rejects a duplicate key that fakes completeness', () => {
    // ['a','a'] has length 2 but only covers one of ['a','b'].
    expect(() => assertPrimaryKeyMatches(['a', 'a'], ['a', 'b'])).toThrow(AppError);
  });
});
