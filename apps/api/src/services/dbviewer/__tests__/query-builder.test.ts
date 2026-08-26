// Query-builder tests — verify every generated statement quotes identifiers and
// binds ALL values as $ params (no value is ever concatenated). Pure; always run.

import { describe, it, expect } from 'vitest';
import { AppError } from '@vessel/shared';
import {
  buildSelectRows,
  buildInsert,
  buildUpdate,
  buildDelete,
} from '../query-builder.js';

describe('buildSelectRows', () => {
  it('orders by the primary key and binds limit/offset', () => {
    const q = buildSelectRows('users', ['id'], 50, 100);
    expect(q.text).toBe('SELECT * FROM "users" ORDER BY "id" ASC LIMIT $1 OFFSET $2');
    expect(q.values).toEqual([50, 100]);
  });

  it('orders by a composite primary key in order', () => {
    const q = buildSelectRows('memberships', ['org_id', 'user_id'], 25, 0);
    expect(q.text).toBe(
      'SELECT * FROM "memberships" ORDER BY "org_id" ASC, "user_id" ASC LIMIT $1 OFFSET $2',
    );
    expect(q.values).toEqual([25, 0]);
  });

  it('omits ORDER BY when the table has no primary key', () => {
    const q = buildSelectRows('logs', [], 10, 0);
    expect(q.text).toBe('SELECT * FROM "logs" LIMIT $1 OFFSET $2');
  });

  it('quotes a table name that would otherwise break out', () => {
    const q = buildSelectRows('we"ird', [], 10, 0);
    expect(q.text).toBe('SELECT * FROM "we""ird" LIMIT $1 OFFSET $2');
  });
});

describe('buildInsert', () => {
  it('builds a parameterized INSERT ... RETURNING *', () => {
    const q = buildInsert('users', ['email', 'name'], ['a@b.co', 'Ann']);
    expect(q.text).toBe('INSERT INTO "users" ("email", "name") VALUES ($1, $2) RETURNING *');
    expect(q.values).toEqual(['a@b.co', 'Ann']);
  });

  it('quotes columns and keeps values bound (never inlined)', () => {
    const q = buildInsert('t', ['col"x'], [`'; DROP TABLE t; --`]);
    expect(q.text).toBe('INSERT INTO "t" ("col""x") VALUES ($1) RETURNING *');
    expect(q.values).toEqual([`'; DROP TABLE t; --`]);
  });

  it('rejects an insert with no columns (400 EMPTY_INSERT)', () => {
    try {
      buildInsert('t', [], []);
      throw new Error('expected throw');
    } catch (err) {
      expect((err as AppError).code).toBe('EMPTY_INSERT');
      expect((err as AppError).statusCode).toBe(400);
    }
  });
});

describe('buildUpdate', () => {
  it('numbers SET params first, then the PK params', () => {
    const q = buildUpdate('users', ['name', 'email'], ['Ann', 'a@b.co'], ['id'], [7]);
    expect(q.text).toBe(
      'UPDATE "users" SET "name" = $1, "email" = $2 WHERE "id" = $3 RETURNING *',
    );
    expect(q.values).toEqual(['Ann', 'a@b.co', 7]);
  });

  it('supports a composite primary key in the WHERE', () => {
    const q = buildUpdate('memberships', ['role'], ['admin'], ['org_id', 'user_id'], [1, 2]);
    expect(q.text).toBe(
      'UPDATE "memberships" SET "role" = $1 WHERE "org_id" = $2 AND "user_id" = $3 RETURNING *',
    );
    expect(q.values).toEqual(['admin', 1, 2]);
  });

  it('rejects an update with no SET columns (400 EMPTY_UPDATE)', () => {
    expect(() => buildUpdate('t', [], [], ['id'], [1])).toThrow(AppError);
  });

  it('rejects an update against a table with no primary key (409)', () => {
    try {
      buildUpdate('t', ['a'], [1], [], []);
      throw new Error('expected throw');
    } catch (err) {
      expect((err as AppError).code).toBe('TABLE_HAS_NO_PRIMARY_KEY');
      expect((err as AppError).statusCode).toBe(409);
    }
  });
});

describe('buildDelete', () => {
  it('builds a parameterized DELETE by primary key', () => {
    const q = buildDelete('users', ['id'], [42]);
    expect(q.text).toBe('DELETE FROM "users" WHERE "id" = $1');
    expect(q.values).toEqual([42]);
  });

  it('supports a composite primary key', () => {
    const q = buildDelete('memberships', ['org_id', 'user_id'], [1, 2]);
    expect(q.text).toBe('DELETE FROM "memberships" WHERE "org_id" = $1 AND "user_id" = $2');
    expect(q.values).toEqual([1, 2]);
  });

  it('rejects a delete against a table with no primary key (409)', () => {
    expect(() => buildDelete('t', [], [])).toThrow(AppError);
  });
});
