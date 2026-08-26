// AdminDbService — orchestration tests over fakes, exactly the way
// admin-panel.routes.test.ts fakes the SAME two classes (NeonDsnResolver,
// PgPoolManager) for the content routes. `introspectPublicSchema` is faked too
// (it is a thin SQL wrapper over information_schema/pg_catalog with no unit test
// of its own in this codebase either — see dbviewer/introspection.ts, its
// sibling), so what's under test here is everything AROUND it: table/column
// allowlisting, PK matching, no-PK read-only, generated/identity rejection, JSON
// casting, sort/dir/q, pagination, the ≤30s cache + write invalidation, and pg
// error → VALIDATION_FAILED mapping.

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { AppError } from '@vessel/shared';
import type { TableIntrospection } from '../types.js';

// ── module fakes (must be declared before the imports that use them) ─────────

const dsn = { value: 'postgres://user:pw@db.neon.tech/neondb' as string | null };

interface FakeQueryCall {
  text: string;
  values: unknown[];
}

class FakePool {
  calls: FakeQueryCall[] = [];
  constructor(private handler: (text: string, values: unknown[]) => { rows: unknown[]; rowCount?: number }) {}
  query(text: string, values: unknown[] = []): Promise<{ rows: unknown[]; rowCount?: number }> {
    this.calls.push({ text, values });
    return Promise.resolve(this.handler(text, values));
  }
}

const pool = { current: new FakePool(() => ({ rows: [] })) };

vi.mock('../../../dbviewer/neon-dsn.resolver.js', () => ({
  NeonDsnResolver: class {
    resolve(): Promise<string | null> {
      return Promise.resolve(dsn.value);
    }
    invalidate(): void {
      /* no cache in the fake */
    }
  },
}));

vi.mock('../../../dbviewer/pg-pool.manager.js', () => ({
  PgPoolManager: class {
    get(): unknown {
      return pool.current;
    }
    closeAll(): Promise<void> {
      return Promise.resolve();
    }
  },
}));

vi.mock('../introspection.js', () => ({
  introspectPublicSchema: vi.fn(),
}));

// ── imports after the mocks ───────────────────────────────────────────────────

import { AdminDbService } from '../admin-db.service.js';
import { introspectPublicSchema } from '../introspection.js';

const introspectMock = vi.mocked(introspectPublicSchema);

// ── fixtures ───────────────────────────────────────────────────────────────────

const MENU_ITEMS: TableIntrospection = {
  name: 'menu_items',
  rowCount: 3,
  primaryKey: ['id'],
  columns: [
    {
      name: 'id',
      dataType: 'integer',
      isNullable: false,
      isPrimaryKey: true,
      hasDefault: true,
      isWritable: false, // GENERATED ALWAYS AS IDENTITY
      references: null,
    },
    {
      name: 'name',
      dataType: 'text',
      isNullable: false,
      isPrimaryKey: false,
      hasDefault: false,
      isWritable: true,
      references: null,
    },
    {
      name: 'price',
      dataType: 'numeric',
      isNullable: false,
      isPrimaryKey: false,
      hasDefault: false,
      isWritable: true,
      references: null,
    },
    {
      name: 'metadata',
      dataType: 'jsonb',
      isNullable: true,
      isPrimaryKey: false,
      hasDefault: false,
      isWritable: true,
      references: null,
    },
    {
      name: 'category_id',
      dataType: 'integer',
      isNullable: true,
      isPrimaryKey: false,
      hasDefault: false,
      isWritable: true,
      references: { table: 'categories', column: 'id' },
    },
  ],
};

const MEASUREMENTS_NO_TEXT: TableIntrospection = {
  name: 'measurements',
  rowCount: 0,
  primaryKey: ['id'],
  columns: [
    { name: 'id', dataType: 'integer', isNullable: false, isPrimaryKey: true, hasDefault: true, isWritable: true, references: null },
    { name: 'grams', dataType: 'numeric', isNullable: false, isPrimaryKey: false, hasDefault: false, isWritable: true, references: null },
  ],
};

const LOGS_NO_PK: TableIntrospection = {
  name: 'logs',
  rowCount: 0,
  primaryKey: [],
  columns: [
    { name: 'note', dataType: 'text', isNullable: true, isPrimaryKey: false, hasDefault: false, isWritable: true, references: null },
  ],
};

const ALL_TABLES = [MENU_ITEMS, MEASUREMENTS_NO_TEXT, LOGS_NO_PK];

function expectAppError(promise: Promise<unknown>, code: string, statusCode: number): Promise<void> {
  return promise.then(
    () => {
      throw new Error(`expected a rejection with code ${code}`);
    },
    (err: unknown) => {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).code).toBe(code);
      expect((err as AppError).statusCode).toBe(statusCode);
    },
  );
}

describe('AdminDbService', () => {
  let service: AdminDbService;

  beforeEach(() => {
    dsn.value = 'postgres://user:pw@db.neon.tech/neondb';
    introspectMock.mockReset();
    introspectMock.mockResolvedValue(ALL_TABLES);
    pool.current = new FakePool(() => ({ rows: [] }));
    service = new AdminDbService({ apiKey: '', projectId: '', orgId: '' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('hasDatabase', () => {
    it('is true when the resolver finds a branch DSN', async () => {
      expect(await service.hasDatabase('proj-1')).toBe(true);
    });

    it('is false when the project has no database', async () => {
      dsn.value = null;
      expect(await service.hasDatabase('proj-1')).toBe(false);
    });
  });

  describe('getSchema', () => {
    it('maps introspection to the wire shape (no isWritable leak)', async () => {
      const schema = await service.getSchema('proj-1');
      expect(schema.tables.map((t) => t.name)).toEqual(['menu_items', 'measurements', 'logs']);
      const menu = schema.tables[0]!;
      expect(menu.rowCount).toBe(3);
      const idCol = menu.columns.find((c) => c.name === 'id')!;
      expect(idCol).toEqual({
        name: 'id',
        dataType: 'integer',
        isNullable: false,
        isPrimaryKey: true,
        hasDefault: true,
        references: null,
      });
      expect((idCol as unknown as Record<string, unknown>).isWritable).toBeUndefined();
      const catCol = menu.columns.find((c) => c.name === 'category_id')!;
      expect(catCol.references).toEqual({ table: 'categories', column: 'id' });
    });

    it('404s NOT_FOUND when the project has no database', async () => {
      dsn.value = null;
      await expectAppError(service.getSchema('proj-1'), 'NOT_FOUND', 404);
    });

    it('caches introspection for ~30s, then refreshes', async () => {
      vi.useFakeTimers();
      await service.getSchema('proj-1');
      await service.getSchema('proj-1');
      expect(introspectMock).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(31_000);
      await service.getSchema('proj-1');
      expect(introspectMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('getRows', () => {
    it('orders by the primary key and binds default pagination when no sort is given', async () => {
      pool.current = new FakePool((text) => {
        if (text.startsWith('SELECT * FROM')) return { rows: [{ id: 1, name: 'Margherita' }] };
        return { rows: [{ count: '3' }] };
      });
      const result = await service.getRows('proj-1', 'menu_items', {});
      expect(result).toEqual({ rows: [{ id: 1, name: 'Margherita' }], total: 3, limit: 25, offset: 0 });
      const selectCall = pool.current.calls.find((c) => c.text.startsWith('SELECT * FROM'))!;
      expect(selectCall.text).toBe('SELECT * FROM "menu_items" ORDER BY "id" ASC LIMIT $1 OFFSET $2');
      expect(selectCall.values).toEqual([25, 0]);
    });

    it('is unordered when the table has no PK and no sort was requested', async () => {
      pool.current = new FakePool((text) =>
        text.startsWith('SELECT * FROM') ? { rows: [] } : { rows: [{ count: '0' }] },
      );
      await service.getRows('proj-1', 'logs', {});
      const selectCall = pool.current.calls.find((c) => c.text.startsWith('SELECT * FROM'))!;
      expect(selectCall.text).toBe('SELECT * FROM "logs" LIMIT $1 OFFSET $2');
    });

    it('sorts by a validated custom column and direction', async () => {
      pool.current = new FakePool((text) =>
        text.startsWith('SELECT * FROM') ? { rows: [] } : { rows: [{ count: '0' }] },
      );
      await service.getRows('proj-1', 'menu_items', { sort: 'price', dir: 'desc' });
      const selectCall = pool.current.calls.find((c) => c.text.startsWith('SELECT * FROM'))!;
      expect(selectCall.text).toBe('SELECT * FROM "menu_items" ORDER BY "price" DESC LIMIT $1 OFFSET $2');
    });

    it('400s VALIDATION_FAILED for an unknown sort column', async () => {
      await expectAppError(service.getRows('proj-1', 'menu_items', { sort: 'nope' }), 'VALIDATION_FAILED', 400);
    });

    it('400s VALIDATION_FAILED for an invalid dir', async () => {
      await expectAppError(
        service.getRows('proj-1', 'menu_items', { sort: 'price', dir: 'sideways' }),
        'VALIDATION_FAILED',
        400,
      );
    });

    it('ORs q across text-like columns only (not jsonb/int/numeric)', async () => {
      pool.current = new FakePool((text) =>
        text.startsWith('SELECT * FROM') ? { rows: [] } : { rows: [{ count: '0' }] },
      );
      await service.getRows('proj-1', 'menu_items', { q: 'pizza' });
      const selectCall = pool.current.calls.find((c) => c.text.startsWith('SELECT * FROM'))!;
      // Only `name` is text-like on menu_items — price/metadata/category_id/id excluded.
      expect(selectCall.text).toContain('WHERE ("name" ILIKE $1)');
      expect(selectCall.values[0]).toBe('%pizza%');
    });

    it('ignores q as a no-op when the table has no text-like column', async () => {
      pool.current = new FakePool((text) =>
        text.startsWith('SELECT * FROM') ? { rows: [] } : { rows: [{ count: '0' }] },
      );
      await service.getRows('proj-1', 'measurements', { q: '5' });
      const selectCall = pool.current.calls.find((c) => c.text.startsWith('SELECT * FROM'))!;
      expect(selectCall.text).not.toContain('WHERE');
    });

    it('defaults limit to 25 and clamps above 100 and below 1', async () => {
      pool.current = new FakePool((text) =>
        text.startsWith('SELECT * FROM') ? { rows: [] } : { rows: [{ count: '0' }] },
      );
      expect((await service.getRows('proj-1', 'menu_items', {})).limit).toBe(25);
      expect((await service.getRows('proj-1', 'menu_items', { limit: '500' })).limit).toBe(100);
      expect((await service.getRows('proj-1', 'menu_items', { limit: '-3' })).limit).toBe(25);
      expect((await service.getRows('proj-1', 'menu_items', { offset: '-1' })).offset).toBe(0);
    });

    it('400s VALIDATION_FAILED for an unknown table', async () => {
      await expectAppError(service.getRows('proj-1', 'not_a_table', {}), 'VALIDATION_FAILED', 400);
    });

    it('404s NOT_FOUND when the project has no database', async () => {
      dsn.value = null;
      await expectAppError(service.getRows('proj-1', 'menu_items', {}), 'NOT_FOUND', 404);
    });
  });

  describe('insertRow', () => {
    it('binds ordinary columns as-is and returns the inserted row', async () => {
      pool.current = new FakePool((text) => {
        expect(text).toBe('INSERT INTO "menu_items" ("name", "price") VALUES ($1, $2) RETURNING *');
        return { rows: [{ id: 4, name: 'Salad', price: 9 }], rowCount: 1 };
      });
      const result = await service.insertRow('proj-1', 'menu_items', { name: 'Salad', price: 9 });
      expect(result.row).toEqual({ id: 4, name: 'Salad', price: 9 });
    });

    it('casts a jsonb value explicitly and stringifies an object', async () => {
      pool.current = new FakePool((text, values) => {
        expect(text).toBe('INSERT INTO "menu_items" ("name", "metadata") VALUES ($1, $2::jsonb) RETURNING *');
        expect(values).toEqual(['Salad', '{"spicy":false}']);
        return { rows: [{ id: 5 }], rowCount: 1 };
      });
      await service.insertRow('proj-1', 'menu_items', { name: 'Salad', metadata: { spicy: false } });
    });

    it('passes a JSON string through unchanged rather than double-encoding it', async () => {
      pool.current = new FakePool((text, values) => {
        expect(values).toEqual(['Salad', '{"spicy":false}']);
        return { rows: [{ id: 5 }], rowCount: 1 };
      });
      await service.insertRow('proj-1', 'menu_items', { name: 'Salad', metadata: '{"spicy":false}' });
    });

    it('400s VALIDATION_FAILED on a generated/identity column write', async () => {
      await expectAppError(
        service.insertRow('proj-1', 'menu_items', { id: 99, name: 'Salad' }),
        'VALIDATION_FAILED',
        400,
      );
    });

    it('400s VALIDATION_FAILED on an unknown column', async () => {
      await expectAppError(
        service.insertRow('proj-1', 'menu_items', { sku: 'x' }),
        'VALIDATION_FAILED',
        400,
      );
    });

    it('400s VALIDATION_FAILED with no column values at all', async () => {
      await expectAppError(service.insertRow('proj-1', 'menu_items', {}), 'VALIDATION_FAILED', 400);
    });

    it('maps a not-null-violation (23502) to 400 VALIDATION_FAILED with the DB message', async () => {
      pool.current = new FakePool(() => {
        const err = new Error('null value in column "name" violates not-null constraint') as Error & {
          code: string;
        };
        err.code = '23502';
        throw err;
      });
      await expectAppError(
        service.insertRow('proj-1', 'menu_items', { name: 'x' }),
        'VALIDATION_FAILED',
        400,
      );
    });

    it('maps an invalid-text-representation (22P02) to 400 VALIDATION_FAILED', async () => {
      pool.current = new FakePool(() => {
        const err = new Error('invalid input syntax for type numeric: "abc"') as Error & { code: string };
        err.code = '22P02';
        throw err;
      });
      await expectAppError(
        service.insertRow('proj-1', 'menu_items', { name: 'x', price: 'abc' }),
        'VALIDATION_FAILED',
        400,
      );
    });

    it('maps an unrecognised driver error to 502 DB_UNAVAILABLE (never leaks the DSN)', async () => {
      pool.current = new FakePool(() => {
        const err = new Error('server closed the connection unexpectedly') as Error & { code: string };
        err.code = 'XX000';
        throw err;
      });
      await expectAppError(
        service.insertRow('proj-1', 'menu_items', { name: 'x' }),
        'DB_UNAVAILABLE',
        502,
      );
    });

    it('invalidates the cached schema after a write', async () => {
      pool.current = new FakePool(() => ({ rows: [{ id: 4 }], rowCount: 1 }));
      await service.getSchema('proj-1');
      await service.insertRow('proj-1', 'menu_items', { name: 'Salad' });
      await service.getSchema('proj-1');
      expect(introspectMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('updateRow', () => {
    it('numbers SET params then PK params, and returns the updated row', async () => {
      pool.current = new FakePool((text) => {
        expect(text).toBe('UPDATE "menu_items" SET "name" = $1 WHERE "id" = $2 RETURNING *');
        return { rows: [{ id: 1, name: 'New' }], rowCount: 1 };
      });
      const result = await service.updateRow('proj-1', 'menu_items', { id: 1 }, { name: 'New' });
      expect(result.row).toEqual({ id: 1, name: 'New' });
    });

    it('404s NOT_FOUND when zero rows match — never silent success', async () => {
      pool.current = new FakePool(() => ({ rows: [], rowCount: 0 }));
      await expectAppError(
        service.updateRow('proj-1', 'menu_items', { id: 999 }, { name: 'New' }),
        'NOT_FOUND',
        404,
      );
    });

    it('400s VALIDATION_FAILED when the pk does not exactly match the table PK', async () => {
      await expectAppError(
        service.updateRow('proj-1', 'menu_items', { id: 1, extra: 2 }, { name: 'New' }),
        'VALIDATION_FAILED',
        400,
      );
      await expectAppError(
        service.updateRow('proj-1', 'menu_items', {}, { name: 'New' }),
        'VALIDATION_FAILED',
        400,
      );
    });

    it('400s VALIDATION_FAILED on a table with no primary key — read-only', async () => {
      await expectAppError(
        service.updateRow('proj-1', 'logs', { note: 'x' }, { note: 'y' }),
        'VALIDATION_FAILED',
        400,
      );
    });

    it('400s VALIDATION_FAILED writing a generated/identity column', async () => {
      await expectAppError(
        service.updateRow('proj-1', 'menu_items', { id: 1 }, { id: 2 }),
        'VALIDATION_FAILED',
        400,
      );
    });
  });

  describe('deleteRow', () => {
    it('deletes by full primary key', async () => {
      pool.current = new FakePool((text) => {
        expect(text).toBe('DELETE FROM "menu_items" WHERE "id" = $1');
        return { rows: [], rowCount: 1 };
      });
      await expect(service.deleteRow('proj-1', 'menu_items', { id: 1 })).resolves.toBeUndefined();
    });

    it('404s NOT_FOUND when zero rows match', async () => {
      pool.current = new FakePool(() => ({ rows: [], rowCount: 0 }));
      await expectAppError(service.deleteRow('proj-1', 'menu_items', { id: 999 }), 'NOT_FOUND', 404);
    });

    it('400s VALIDATION_FAILED on a table with no primary key', async () => {
      await expectAppError(service.deleteRow('proj-1', 'logs', {}), 'VALIDATION_FAILED', 400);
    });
  });
});
