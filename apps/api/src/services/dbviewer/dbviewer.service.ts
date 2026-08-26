// Database-tab service — reads/writes a project's OWN Neon-branch data.
//
// Flow for every call: resolve the app branch DSN (lookup only; null ⇒ no DB) →
// get a guarded pool → introspect the live catalog → validate every identifier
// against it → run a fully parameterized query. Schema introspection is cached
// for a few seconds so the FE's ~3s poll doesn't re-introspect on every tick;
// row DATA is always read fresh.

import type { FastifyBaseLogger } from 'fastify';
import type { Pool as PgPool } from 'pg';
import { AppError } from '@vessel/shared';
import { NeonDsnResolver, type NeonConfig } from './neon-dsn.resolver.js';
import { PgPoolManager } from './pg-pool.manager.js';
import { getTableMeta, listTablesWithMeta } from './introspection.js';
import {
  buildSelectRows,
  buildInsert,
  buildUpdate,
  buildDelete,
} from './query-builder.js';
import { assertKnownColumns, assertPrimaryKeyMatches } from './identifier.js';
import type {
  RowRecord,
  TableMeta,
  TablesResponse,
  RowsResponse,
  InsertResponse,
  UpdateResponse,
  DeleteResponse,
} from './types.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
// Cache the (schema-only) introspection briefly; DATA is never cached.
const META_TTL_MS = 8_000;

interface MetaCacheEntry {
  value: TableMeta | TableMeta[];
  expiresAt: number;
}

/** Map a raw pg driver error to a consistent AppError (never leaks the DSN). */
function mapPgError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const e = err as { code?: unknown; message?: unknown; detail?: unknown };
  const sqlState = typeof e.code === 'string' ? e.code : '';
  const message = typeof e.message === 'string' ? e.message : 'Database query failed';
  const detail = typeof e.detail === 'string' ? e.detail : undefined;
  const full = detail ? `${message}: ${detail}` : message;

  if (sqlState === '57014') {
    return new AppError('Query timed out', { code: 'DB_TIMEOUT', statusCode: 504 });
  }
  if (sqlState === '42703') {
    return new AppError(full, { code: 'COLUMN_NOT_FOUND', statusCode: 400 });
  }
  if (sqlState === '42P01') {
    return new AppError(full, { code: 'TABLE_NOT_FOUND', statusCode: 404 });
  }
  if (sqlState.startsWith('23')) {
    return new AppError(full, { code: 'DB_CONSTRAINT_VIOLATION', statusCode: 400 });
  }
  if (sqlState.startsWith('22')) {
    return new AppError(full, { code: 'DB_DATA_ERROR', statusCode: 400 });
  }
  if (sqlState.startsWith('42')) {
    return new AppError(full, { code: 'DB_INVALID_QUERY', statusCode: 400 });
  }
  return new AppError('The project database is unavailable', {
    code: 'DB_UNAVAILABLE',
    statusCode: 502,
  });
}

export class DbViewerService {
  private readonly resolver: NeonDsnResolver;
  private readonly pools: PgPoolManager;
  private readonly metaCache = new Map<string, MetaCacheEntry>();

  constructor(neonConfig: NeonConfig, private readonly log?: FastifyBaseLogger) {
    this.resolver = new NeonDsnResolver(neonConfig, log);
    this.pools = new PgPoolManager(log);
  }

  /** Cheap signal for gating the Database tab: does this project have a branch DB? */
  async hasDatabase(projectId: string): Promise<boolean> {
    return (await this.resolver.resolve(projectId)) !== null;
  }

  async listTables(projectId: string): Promise<TablesResponse> {
    const dsn = await this.resolver.resolve(projectId);
    if (!dsn) return { hasDatabase: false, tables: [] };
    const pool = this.pools.get(dsn);
    const tables = await this.cachedTablesList(dsn, pool);
    return { hasDatabase: true, tables };
  }

  async getRows(
    projectId: string,
    table: string,
    limitRaw: number,
    offsetRaw: number,
  ): Promise<RowsResponse> {
    const limit = clampLimit(limitRaw);
    const offset = clampOffset(offsetRaw);

    const dsn = await this.resolver.resolve(projectId);
    if (!dsn) {
      return {
        hasDatabase: false,
        table,
        columns: [],
        primaryKey: [],
        rows: [],
        limit,
        offset,
        approxRowCount: 0,
      };
    }
    const pool = this.pools.get(dsn);
    const meta = await this.cachedTableMeta(dsn, pool, table);
    const q = buildSelectRows(table, meta.primaryKey, limit, offset);
    const res = await this.guarded(() => pool.query<RowRecord>(q.text, q.values));
    return {
      hasDatabase: true,
      table,
      columns: meta.columns,
      primaryKey: meta.primaryKey,
      rows: res.rows,
      limit,
      offset,
      approxRowCount: meta.approxRowCount,
    };
  }

  async insertRow(projectId: string, table: string, values: RowRecord): Promise<InsertResponse> {
    const { pool, dsn, meta } = await this.resolveWritable(projectId, table);
    const columns = Object.keys(values);
    if (columns.length === 0) {
      throw new AppError('No column values provided for insert', {
        code: 'EMPTY_INSERT',
        statusCode: 400,
      });
    }
    assertKnownColumns(columns, columnNameSet(meta));
    const q = buildInsert(table, columns, columns.map((c) => values[c]));
    const res = await this.guarded(() => pool.query<RowRecord>(q.text, q.values));
    this.invalidateTable(dsn, table);
    return { row: res.rows[0] ?? {} };
  }

  async updateRow(
    projectId: string,
    table: string,
    pk: RowRecord,
    values: RowRecord,
  ): Promise<UpdateResponse> {
    const { pool, dsn, meta } = await this.resolveWritable(projectId, table);
    const pkKeys = Object.keys(pk);
    assertPrimaryKeyMatches(pkKeys, meta.primaryKey); // exact PK match (or 409 if no PK)

    const setColumns = Object.keys(values);
    if (setColumns.length === 0) {
      throw new AppError('No column values provided for update', {
        code: 'EMPTY_UPDATE',
        statusCode: 400,
      });
    }
    assertKnownColumns(setColumns, columnNameSet(meta));

    const pkColumns = meta.primaryKey; // canonical order for deterministic params
    const q = buildUpdate(
      table,
      setColumns,
      setColumns.map((c) => values[c]),
      pkColumns,
      pkColumns.map((c) => pk[c]),
    );
    const res = await this.guarded(() => pool.query<RowRecord>(q.text, q.values));
    if ((res.rowCount ?? 0) === 0) {
      throw new AppError('No row matches the given primary key', {
        code: 'ROW_NOT_FOUND',
        statusCode: 404,
      });
    }
    this.invalidateTable(dsn, table);
    return { row: res.rows[0] ?? {} };
  }

  async deleteRow(projectId: string, table: string, pk: RowRecord): Promise<DeleteResponse> {
    const { pool, dsn, meta } = await this.resolveWritable(projectId, table);
    const pkKeys = Object.keys(pk);
    assertPrimaryKeyMatches(pkKeys, meta.primaryKey);

    const pkColumns = meta.primaryKey;
    const q = buildDelete(table, pkColumns, pkColumns.map((c) => pk[c]));
    const res = await this.guarded(() => pool.query<RowRecord>(q.text, q.values));
    this.invalidateTable(dsn, table);
    return { deleted: res.rowCount ?? 0 };
  }

  /** Optional graceful-shutdown hook — see INTEGRATION SPEC. */
  async close(): Promise<void> {
    await this.pools.closeAll();
  }

  // ── internals ──────────────────────────────────────────────────────────────

  /** Resolve DSN+pool+meta for a write; a project with no DB can't be written to. */
  private async resolveWritable(
    projectId: string,
    table: string,
  ): Promise<{ pool: PgPool; dsn: string; meta: TableMeta }> {
    const dsn = await this.resolver.resolve(projectId);
    if (!dsn) {
      throw new AppError('This project has no database', {
        code: 'DATABASE_NOT_PROVISIONED',
        statusCode: 409,
      });
    }
    const pool = this.pools.get(dsn);
    const meta = await this.cachedTableMeta(dsn, pool, table);
    return { pool, dsn, meta };
  }

  private async cachedTableMeta(dsn: string, pool: PgPool, table: string): Promise<TableMeta> {
    const key = `${dsn}::t::${table}`;
    const hit = this.metaCache.get(key);
    if (hit && hit.expiresAt > Date.now() && !Array.isArray(hit.value)) {
      return hit.value;
    }
    const meta = await this.guarded(() => getTableMeta(pool, table));
    this.metaCache.set(key, { value: meta, expiresAt: Date.now() + META_TTL_MS });
    return meta;
  }

  private async cachedTablesList(dsn: string, pool: PgPool): Promise<TableMeta[]> {
    const key = `${dsn}::__all__`;
    const hit = this.metaCache.get(key);
    if (hit && hit.expiresAt > Date.now() && Array.isArray(hit.value)) {
      return hit.value;
    }
    const tables = await this.guarded(() => listTablesWithMeta(pool));
    this.metaCache.set(key, { value: tables, expiresAt: Date.now() + META_TTL_MS });
    return tables;
  }

  private invalidateTable(dsn: string, table: string): void {
    this.metaCache.delete(`${dsn}::t::${table}`);
    this.metaCache.delete(`${dsn}::__all__`);
  }

  /** Run a pg operation, normalizing driver errors (but never remapping AppError). */
  private async guarded<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw mapPgError(err);
    }
  }
}

function columnNameSet(meta: TableMeta): ReadonlySet<string> {
  return new Set(meta.columns.map((c) => c.name));
}

function clampLimit(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(raw), MAX_LIMIT);
}
function clampOffset(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(raw);
}
