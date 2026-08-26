// Query-builder tests for `/admin/db/*` — every generated statement quotes
// identifiers and binds ALL values as $ params, including JSON casts. Pure;
// always run (mirrors dbviewer/__tests__/query-builder.test.ts).

import { describe, it, expect } from 'vitest';
import { AppError } from '@vessel/shared';
import { buildSelectRows, buildCountRows, buildInsert, buildUpdate, buildDelete } from '../query-builder.js';
import type { ColumnBinding } from '../query-builder.js';

function expectValidationFailed(fn: () => void): void {
  try {
    fn();
    throw new Error('expected throw');
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('VALIDATION_FAILED');
  }
}

describe('buildSelectRows', () => {
  it('orders by the primary key by default and binds limit/offset', () => {
    const q = buildSelectRows({ table: 'orders', orderBy: ['id'], dir: 'ASC', limit: 25, offset: 0 });
    expect(q.text).toBe('SELECT * FROM "orders" ORDER BY "id" ASC LIMIT $1 OFFSET $2');
    expect(q.values).toEqual([25, 0]);
  });

  it('orders by a composite primary key in order', () => {
    const q = buildSelectRows({
      table: 'memberships',
      orderBy: ['org_id', 'user_id'],
      dir: 'ASC',
      limit: 25,
      offset: 0,
    });
    expect(q.text).toBe(
      'SELECT * FROM "memberships" ORDER BY "org_id" ASC, "user_id" ASC LIMIT $1 OFFSET $2',
    );
  });

  it('orders by a custom sort column and direction', () => {
    const q = buildSelectRows({ table: 'menu_items', orderBy: ['price'], dir: 'DESC', limit: 25, offset: 0 });
    expect(q.text).toBe('SELECT * FROM "menu_items" ORDER BY "price" DESC LIMIT $1 OFFSET $2');
  });

  it('omits ORDER BY when there is no PK and no sort', () => {
    const q = buildSelectRows({ table: 'logs', orderBy: [], dir: 'ASC', limit: 25, offset: 0 });
    expect(q.text).toBe('SELECT * FROM "logs" LIMIT $1 OFFSET $2');
  });

  it('ORs a search term across every text-like column, as one bound %term%', () => {
    const q = buildSelectRows({
      table: 'customers',
      orderBy: ['id'],
      dir: 'ASC',
      limit: 25,
      offset: 10,
      search: { columns: ['name', 'email'], term: 'ann' },
    });
    expect(q.text).toBe(
      'SELECT * FROM "customers" WHERE ("name" ILIKE $1 OR "email" ILIKE $1) ORDER BY "id" ASC LIMIT $2 OFFSET $3',
    );
    expect(q.values).toEqual(['%ann%', 25, 10]);
  });

  it('omits the WHERE entirely when search has no text-like columns to match', () => {
    const q = buildSelectRows({
      table: 'measurements',
      orderBy: ['id'],
      dir: 'ASC',
      limit: 25,
      offset: 0,
      search: { columns: [], term: 'ann' },
    });
    expect(q.text).toBe('SELECT * FROM "measurements" ORDER BY "id" ASC LIMIT $1 OFFSET $2');
  });

  it('quotes a table/column name that would otherwise break out', () => {
    const q = buildSelectRows({ table: 'we"ird', orderBy: ['co"l'], dir: 'ASC', limit: 1, offset: 0 });
    expect(q.text).toBe('SELECT * FROM "we""ird" ORDER BY "co""l" ASC LIMIT $1 OFFSET $2');
  });
});

describe('buildCountRows', () => {
  it('counts with no filter', () => {
    const q = buildCountRows({ table: 'orders' });
    expect(q.text).toBe('SELECT COUNT(*)::bigint AS count FROM "orders"');
    expect(q.values).toEqual([]);
  });

  it('uses the SAME search WHERE as buildSelectRows, so total matches the filtered page', () => {
    const q = buildCountRows({ table: 'customers', search: { columns: ['name', 'email'], term: 'ann' } });
    expect(q.text).toBe(
      'SELECT COUNT(*)::bigint AS count FROM "customers" WHERE ("name" ILIKE $1 OR "email" ILIKE $1)',
    );
    expect(q.values).toEqual(['%ann%']);
  });
});

describe('buildInsert', () => {
  it('builds a parameterized INSERT ... RETURNING *', () => {
    const bindings: ColumnBinding[] = [
      { column: 'name', value: 'Margherita', jsonCast: null },
      { column: 'price', value: 12.5, jsonCast: null },
    ];
    const q = buildInsert('menu_items', bindings);
    expect(q.text).toBe('INSERT INTO "menu_items" ("name", "price") VALUES ($1, $2) RETURNING *');
    expect(q.values).toEqual(['Margherita', 12.5]);
  });

  it('casts a json/jsonb binding explicitly', () => {
    const bindings: ColumnBinding[] = [
      { column: 'name', value: 'Margherita', jsonCast: null },
      { column: 'metadata', value: '{"spicy":false}', jsonCast: 'jsonb' },
    ];
    const q = buildInsert('menu_items', bindings);
    expect(q.text).toBe(
      'INSERT INTO "menu_items" ("name", "metadata") VALUES ($1, $2::jsonb) RETURNING *',
    );
    expect(q.values).toEqual(['Margherita', '{"spicy":false}']);
  });

  it('rejects an insert with no columns (400 VALIDATION_FAILED)', () => {
    expectValidationFailed(() => buildInsert('t', []));
  });

  it('quotes columns and keeps values bound (never inlined)', () => {
    const q = buildInsert('t', [{ column: 'col"x', value: `'; DROP TABLE t; --`, jsonCast: null }]);
    expect(q.text).toBe('INSERT INTO "t" ("col""x") VALUES ($1) RETURNING *');
    expect(q.values).toEqual([`'; DROP TABLE t; --`]);
  });
});

describe('buildUpdate', () => {
  it('numbers SET params first, then the PK params', () => {
    const bindings: ColumnBinding[] = [
      { column: 'name', value: 'Ann', jsonCast: null },
      { column: 'email', value: 'a@b.co', jsonCast: null },
    ];
    const q = buildUpdate('customers', bindings, ['id'], [7]);
    expect(q.text).toBe(
      'UPDATE "customers" SET "name" = $1, "email" = $2 WHERE "id" = $3 RETURNING *',
    );
    expect(q.values).toEqual(['Ann', 'a@b.co', 7]);
  });

  it('casts a json/jsonb SET value explicitly, numbered after the plain ones', () => {
    const bindings: ColumnBinding[] = [
      { column: 'name', value: 'Ann', jsonCast: null },
      { column: 'metadata', value: '{"vip":true}', jsonCast: 'jsonb' },
    ];
    const q = buildUpdate('customers', bindings, ['id'], [7]);
    expect(q.text).toBe(
      'UPDATE "customers" SET "name" = $1, "metadata" = $2::jsonb WHERE "id" = $3 RETURNING *',
    );
  });

  it('supports a composite primary key in the WHERE', () => {
    const q = buildUpdate('memberships', [{ column: 'role', value: 'admin', jsonCast: null }], ['org_id', 'user_id'], [1, 2]);
    expect(q.text).toBe(
      'UPDATE "memberships" SET "role" = $1 WHERE "org_id" = $2 AND "user_id" = $3 RETURNING *',
    );
    expect(q.values).toEqual(['admin', 1, 2]);
  });

  it('rejects an update with no SET columns (400 VALIDATION_FAILED)', () => {
    expectValidationFailed(() => buildUpdate('t', [], ['id'], [1]));
  });

  it('rejects an update against a table with no primary key (400 VALIDATION_FAILED)', () => {
    expectValidationFailed(() => buildUpdate('t', [{ column: 'a', value: 1, jsonCast: null }], [], []));
  });
});

describe('buildDelete', () => {
  it('builds a parameterized DELETE by primary key', () => {
    const q = buildDelete('orders', ['id'], [42]);
    expect(q.text).toBe('DELETE FROM "orders" WHERE "id" = $1');
    expect(q.values).toEqual([42]);
  });

  it('supports a composite primary key', () => {
    const q = buildDelete('memberships', ['org_id', 'user_id'], [1, 2]);
    expect(q.text).toBe('DELETE FROM "memberships" WHERE "org_id" = $1 AND "user_id" = $2');
    expect(q.values).toEqual([1, 2]);
  });

  it('rejects a delete against a table with no primary key (400 VALIDATION_FAILED)', () => {
    expectValidationFailed(() => buildDelete('t', [], []));
  });
});
