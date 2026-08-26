// SQL-identifier and request-shape safety tests for `/admin/db/*` — pure,
// always run. Every rejection here must be 400 VALIDATION_FAILED: that is the
// contract's fixed error taxonomy (mirrors dbviewer/__tests__/identifier.test.ts
// in spirit, but asserts THIS surface's different codes).

import { describe, it, expect } from 'vitest';
import { AppError } from '@vessel/shared';
import {
  assertKnownTable,
  assertKnownColumns,
  assertWritableColumns,
  assertHasPrimaryKey,
  assertPrimaryKeyMatches,
  assertValidSort,
  assertValidDir,
} from '../identifier.js';

function expectValidationFailed(fn: () => void): void {
  try {
    fn();
    throw new Error('expected throw');
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('VALIDATION_FAILED');
    expect((err as AppError).statusCode).toBe(400);
  }
}

describe('assertKnownTable', () => {
  const catalog = new Set(['menu_items', 'orders', 'customers']);

  it('passes for a table in the live introspection', () => {
    expect(() => assertKnownTable('menu_items', catalog)).not.toThrow();
  });

  it('400s VALIDATION_FAILED for an unknown table (never 404)', () => {
    expectValidationFailed(() => assertKnownTable('md_admin_manifest', catalog));
  });

  it('is case-sensitive', () => {
    expectValidationFailed(() => assertKnownTable('Menu_Items', catalog));
  });
});

describe('assertKnownColumns', () => {
  const cols = new Set(['id', 'name', 'price']);

  it('passes when every column is real', () => {
    expect(() => assertKnownColumns(['name', 'price'], cols)).not.toThrow();
  });

  it('400s VALIDATION_FAILED for an unknown column', () => {
    expectValidationFailed(() => assertKnownColumns(['name', 'sku'], cols));
  });
});

describe('assertWritableColumns', () => {
  const readOnly = new Set(['id', 'created_at']);

  it('passes for ordinary writable columns', () => {
    expect(() => assertWritableColumns(['name', 'price'], readOnly)).not.toThrow();
  });

  it('400s VALIDATION_FAILED for a generated/identity column', () => {
    expectValidationFailed(() => assertWritableColumns(['id'], readOnly));
  });

  it('400s on the read-only column even when mixed with writable ones', () => {
    expectValidationFailed(() => assertWritableColumns(['name', 'created_at'], readOnly));
  });
});

describe('assertHasPrimaryKey / assertPrimaryKeyMatches', () => {
  it('passes when the provided keys exactly equal the PK (any order)', () => {
    expect(() => assertPrimaryKeyMatches(['id'], ['id'])).not.toThrow();
    expect(() => assertPrimaryKeyMatches(['b', 'a'], ['a', 'b'])).not.toThrow();
  });

  it('400s a table with no primary key (read-only, per the safety rule)', () => {
    expectValidationFailed(() => assertHasPrimaryKey([]));
    expectValidationFailed(() => assertPrimaryKeyMatches(['id'], []));
  });

  it('400s a missing PK column (would widen the match)', () => {
    expectValidationFailed(() => assertPrimaryKeyMatches(['a'], ['a', 'b']));
  });

  it('400s an extra (unvalidated) key beyond the PK', () => {
    expectValidationFailed(() => assertPrimaryKeyMatches(['id', 'extra'], ['id']));
  });

  it('400s a duplicate key that fakes completeness', () => {
    expectValidationFailed(() => assertPrimaryKeyMatches(['a', 'a'], ['a', 'b']));
  });
});

describe('assertValidSort', () => {
  const cols = new Set(['id', 'name']);

  it('passes for an introspected column', () => {
    expect(() => assertValidSort('name', cols)).not.toThrow();
  });

  it('400s VALIDATION_FAILED for a column that does not exist', () => {
    expectValidationFailed(() => assertValidSort('password', cols));
  });

  it('400s a sort value carrying SQL syntax (defense in depth beyond quoting)', () => {
    expectValidationFailed(() => assertValidSort('id; DROP TABLE users; --', cols));
  });
});

describe('assertValidDir', () => {
  it('passes for asc/desc', () => {
    expect(() => assertValidDir('asc')).not.toThrow();
    expect(() => assertValidDir('desc')).not.toThrow();
  });

  it('400s anything else, including case variants (caller normalizes case first)', () => {
    expectValidationFailed(() => assertValidDir('ASC'));
    expectValidationFailed(() => assertValidDir('ascending'));
    expectValidationFailed(() => assertValidDir(''));
  });
});
