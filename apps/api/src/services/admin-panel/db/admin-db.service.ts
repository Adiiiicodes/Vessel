// `/projects/:id/admin/db/*` — full database management for the hosted admin
// panel: introspect the app's own `public` schema, then browse/CRUD any table.
//
// CONNECTION SEAM: the exact one the Database tab and the admin content service
// already use — `NeonDsnResolver` (lookup only, never provisions) +
// `PgPoolManager` (small, timeout-bounded, cached pools), both from
// `services/dbviewer/*`. Constructed independently here, exactly the way
// `AdminPanelService` already constructs its own pair rather than sharing
// `DbViewerService`'s — same config in, same classes, no new connection path.
//
// SAFETY: every identifier (table/column/sort) is checked against a FRESH-ISH
// (≤30s old) introspection before it is ever quoted into SQL — see
// `introspection.ts` / `identifier.ts` / `query-builder.ts`. Values are always
// bound parameters. No DDL, no raw user SQL, anywhere in this file.
//
// Content/DB edits cost ZERO credits — no deductCreditsForAction here, exactly
// like admin-panel.service.ts's content path.

import type { FastifyBaseLogger } from 'fastify';
import type { Pool as PgPool } from 'pg';
import { AppError } from '@vessel/shared';
import { NeonDsnResolver, type NeonConfig } from '../../dbviewer/neon-dsn.resolver.js';
import { PgPoolManager } from '../../dbviewer/pg-pool.manager.js';
import { introspectPublicSchema } from './introspection.js';
import {
  assertKnownColumns,
  assertKnownTable,
  assertPrimaryKeyMatches,
  assertValidDir,
  assertValidSort,
  assertWritableColumns,
  validationError,
} from './identifier.js';
import { buildCountRows, buildDelete, buildInsert, buildSelectRows, buildUpdate } from './query-builder.js';
import type { ColumnBinding, SearchClause } from './query-builder.js';
import type {
  ColumnIntrospection,
  RowRecord,
  RowsQuery,
  RowsResponseDto,
  SchemaResponseDto,
  TableIntrospection,
  WriteRowResult,
} from './types.js';

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
// Safety rule: "cache introspection per project for a short TTL (~30s) ... but
// writes must re-check against at-most-30s-old schema" — one cache, one TTL,
// used by reads AND writes alike (a write is never forced to pay a fresh round
// trip, it just can't run against anything staler than this).
const META_TTL_MS = 30_000;

function notFoundNoDatabase(): AppError {
  return new AppError('This app has no database, so it has no database to manage', {
    code: 'NOT_FOUND',
    statusCode: 404,
  });
}

function notFoundNoRow(): AppError {
  return new AppError('No row matches the given primary key', {
    code: 'NOT_FOUND',
    statusCode: 404,
  });
}

function isTextLike(dataType: string): boolean {
  return dataType === 'text' || dataType === 'character varying' || dataType === 'character';
}

function isJsonType(dataType: string): 'json' | 'jsonb' | null {
  if (dataType === 'jsonb') return 'jsonb';
  if (dataType === 'json') return 'json';
  return null;
}

/**
 * A value bound for one column. json/jsonb columns get an explicit `::json(b)`
 * cast (safety rule); an object/array is stringified first, a string is passed
 * through as-is (assumed to already be JSON text — Postgres validates it, and an
 * invalid one becomes a 400 VALIDATION_FAILED via `mapPgError`). Every other
 * type (number/boolean/timestamp/…) binds unchanged and Postgres does the
 * conversion, same story on rejection.
 */
function toBinding(col: ColumnIntrospection, value: unknown): ColumnBinding {
  const cast = isJsonType(col.dataType);
  if (!cast) return { column: col.name, value, jsonCast: null };
  const bound = typeof value === 'string' ? value : JSON.stringify(value);
  return { column: col.name, value: bound, jsonCast: cast };
}

function clampLimit(raw: string | undefined): number {
  const n = raw !== undefined ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

function clampOffset(raw: string | undefined): number {
  const n = raw !== undefined ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

/** Map a raw pg driver error to this API's fixed contract (never leaks the DSN). */
function mapPgError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const e = err as { code?: unknown; message?: unknown; detail?: unknown };
  const sqlState = typeof e.code === 'string' ? e.code : '';
  const message = typeof e.message === 'string' ? e.message : 'Database query failed';
  const detail = typeof e.detail === 'string' ? e.detail : undefined;
  const full = detail ? `${message}: ${detail}` : message;

  // Class 22 (data exception: bad literal, out of range, invalid JSON, …) and
  // class 23 (integrity constraint violation: NOT NULL/unique/FK/check) are both
  // "the values you sent were invalid for this schema" — the safety rule's exact
  // words: "let Postgres reject invalid input and map that DB error to 400
  // VALIDATION_FAILED with the DB message." 42703/42P01 (undefined column/table)
  // land here too, as defense in depth against a race with a schema change that
  // slipped past the ≤30s-old cached introspection.
  if (
    sqlState.startsWith('22') ||
    sqlState.startsWith('23') ||
    sqlState === '42703' ||
    sqlState === '42P01'
  ) {
    return validationError(full);
  }
  return new AppError('The project database is unavailable', {
    code: 'DB_UNAVAILABLE',
    statusCode: 502,
  });
}

interface MetaCacheEntry {
  value: TableIntrospection[];
  expiresAt: number;
}

export class AdminDbService {
  private readonly resolver: NeonDsnResolver;
  private readonly pools: PgPoolManager;
  private readonly metaCache = new Map<string, MetaCacheEntry>();

  constructor(neonConfig: NeonConfig, private readonly log?: FastifyBaseLogger) {
    this.resolver = new NeonDsnResolver(neonConfig, log);
    this.pools = new PgPoolManager(log);
  }

  async close(): Promise<void> {
    await this.pools.closeAll();
  }

  /** Same signal `capabilitiesForPlan`'s `hasDatabase` gate is built on. */
  async hasDatabase(projectId: string): Promise<boolean> {
    return (await this.resolver.resolve(projectId)) !== null;
  }

  async getSchema(projectId: string): Promise<SchemaResponseDto> {
    const { tables } = await this.resolveAllTables(projectId);
    return {
      tables: tables.map((t) => ({
        name: t.name,
        rowCount: t.rowCount,
        columns: t.columns.map((c) => ({
          name: c.name,
          dataType: c.dataType,
          isNullable: c.isNullable,
          isPrimaryKey: c.isPrimaryKey,
          hasDefault: c.hasDefault,
          references: c.references,
        })),
      })),
    };
  }

  async getRows(projectId: string, table: string, query: RowsQuery): Promise<RowsResponseDto> {
    const { pool, meta } = await this.resolveTable(projectId, table);
    const limit = clampLimit(query.limit);
    const offset = clampOffset(query.offset);
    const colNames = new Set(meta.columns.map((c) => c.name));

    let orderBy: string[] = [];
    let dir: 'ASC' | 'DESC' = 'ASC';
    if (query.sort !== undefined) {
      assertValidSort(query.sort, colNames);
      const dirRaw = (query.dir ?? 'asc').toLowerCase();
      assertValidDir(dirRaw);
      dir = dirRaw.toUpperCase() as 'ASC' | 'DESC';
      orderBy = [query.sort];
    } else if (meta.primaryKey.length > 0) {
      orderBy = meta.primaryKey;
    }

    let search: SearchClause | null = null;
    if (query.q !== undefined && query.q.trim() !== '') {
      const textColumns = meta.columns.filter((c) => isTextLike(c.dataType)).map((c) => c.name);
      // No text-like column to search: `q` can't filter anything, so it's a
      // no-op rather than an error or an accidental "match nothing".
      if (textColumns.length > 0) search = { columns: textColumns, term: query.q };
    }

    const selectQ = buildSelectRows({ table, orderBy, dir, limit, offset, search });
    const countQ = buildCountRows({ table, search });
    const [rowsRes, countRes] = await this.guarded(() =>
      Promise.all([
        pool.query<RowRecord>(selectQ.text, selectQ.values),
        pool.query<{ count: string }>(countQ.text, countQ.values),
      ]),
    );
    return {
      rows: rowsRes.rows,
      total: Number(countRes.rows[0]?.count ?? 0),
      limit,
      offset,
    };
  }

  async insertRow(projectId: string, table: string, values: RowRecord): Promise<WriteRowResult> {
    const { dsn, pool, meta } = await this.resolveTable(projectId, table);
    const columns = Object.keys(values);
    if (columns.length === 0) {
      throw validationError('No column values provided for insert');
    }
    const byName = this.assertWritable(meta, columns);
    const bindings = columns.map((c) => toBinding(byName.get(c)!, values[c]));
    const q = buildInsert(table, bindings);
    const res = await this.guarded(() => pool.query<RowRecord>(q.text, q.values));
    this.invalidate(dsn);
    return { row: res.rows[0] ?? {} };
  }

  async updateRow(
    projectId: string,
    table: string,
    pk: RowRecord,
    values: RowRecord,
  ): Promise<WriteRowResult> {
    const { dsn, pool, meta } = await this.resolveTable(projectId, table);
    assertPrimaryKeyMatches(Object.keys(pk), meta.primaryKey);
    const setColumns = Object.keys(values);
    if (setColumns.length === 0) {
      throw validationError('No column values provided for update');
    }
    const byName = this.assertWritable(meta, setColumns);
    const setBindings = setColumns.map((c) => toBinding(byName.get(c)!, values[c]));
    const pkColumns = meta.primaryKey;
    const q = buildUpdate(table, setBindings, pkColumns, pkColumns.map((c) => pk[c]));
    const res = await this.guarded(() => pool.query<RowRecord>(q.text, q.values));
    if ((res.rowCount ?? 0) === 0) throw notFoundNoRow();
    this.invalidate(dsn);
    return { row: res.rows[0] ?? {} };
  }

  async deleteRow(projectId: string, table: string, pk: RowRecord): Promise<void> {
    const { dsn, pool, meta } = await this.resolveTable(projectId, table);
    assertPrimaryKeyMatches(Object.keys(pk), meta.primaryKey);
    const pkColumns = meta.primaryKey;
    const q = buildDelete(table, pkColumns, pkColumns.map((c) => pk[c]));
    const res = await this.guarded(() => pool.query<RowRecord>(q.text, q.values));
    if ((res.rowCount ?? 0) === 0) throw notFoundNoRow();
    this.invalidate(dsn);
  }

  // ── internals ──────────────────────────────────────────────────────────────

  /** Known + writable columns for one write, or a 400 VALIDATION_FAILED. */
  private assertWritable(
    meta: TableIntrospection,
    columns: readonly string[],
  ): Map<string, ColumnIntrospection> {
    const byName = new Map(meta.columns.map((c) => [c.name, c] as const));
    assertKnownColumns(columns, new Set(byName.keys()));
    const readOnly = new Set(meta.columns.filter((c) => !c.isWritable).map((c) => c.name));
    assertWritableColumns(columns, readOnly);
    return byName;
  }

  private async resolveAllTables(
    projectId: string,
  ): Promise<{ dsn: string; pool: PgPool; tables: TableIntrospection[] }> {
    const dsn = await this.resolver.resolve(projectId);
    if (!dsn) throw notFoundNoDatabase();
    const pool = this.pools.get(dsn);
    const tables = await this.cachedTables(dsn, pool);
    return { dsn, pool, tables };
  }

  private async resolveTable(
    projectId: string,
    table: string,
  ): Promise<{ dsn: string; pool: PgPool; meta: TableIntrospection }> {
    const { dsn, pool, tables } = await this.resolveAllTables(projectId);
    const names = new Set(tables.map((t) => t.name));
    assertKnownTable(table, names);
    const meta = tables.find((t) => t.name === table)!;
    return { dsn, pool, meta };
  }

  private async cachedTables(dsn: string, pool: PgPool): Promise<TableIntrospection[]> {
    const hit = this.metaCache.get(dsn);
    if (hit && hit.expiresAt > Date.now()) return hit.value;
    const tables = await this.guarded(() => introspectPublicSchema(pool));
    this.metaCache.set(dsn, { value: tables, expiresAt: Date.now() + META_TTL_MS });
    return tables;
  }

  private invalidate(dsn: string): void {
    this.metaCache.delete(dsn);
  }

  /** Run a pg operation, normalizing driver errors (but never remapping AppError). */
  private async guarded<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof AppError) throw err;
      this.log?.warn({ err }, 'admin_db_query_failed');
      throw mapPgError(err);
    }
  }
}
