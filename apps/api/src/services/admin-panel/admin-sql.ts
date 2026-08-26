// The one database port the admin panel talks through.
//
// Two implementations, one interface:
//   • `adminSqlFromPool()` — over the cached per-project pool the Database tab
//     already maintains (dbviewer/pg-pool.manager.ts), used by the HTTP API.
//   • `withAdminSql()`     — a single short-lived `pg.Client` for one unit of work,
//     used by the generation pipeline when it provisions `md_admin` (mirroring the
//     host-side client in schema-apply.ts, which exists because core-services has
//     unrestricted egress while the sandbox's allowlist may not open 5432).
//
// Everything above this line is written against the port, so the repository tests
// drive a fake that reproduces real transaction semantics.

import pg from 'pg';
import { parsePostgresDsn } from '../sandbox/schema-apply.js';
import { BEGIN, COMMIT, ROLLBACK } from './admin-content.sql.js';

const { Client } = pg;

export type SqlRow = Record<string, unknown>;

export interface AdminSqlClient {
  query<T extends SqlRow = SqlRow>(text: string, params?: unknown[]): Promise<T[]>;
}

export interface AdminSql extends AdminSqlClient {
  /**
   * Run `fn` inside ONE `BEGIN`/`COMMIT` on ONE connection. Every write the panel
   * performs (draft save, publish, rollback) goes through here — publish must move
   * the live pointer in the same transaction that inserts the version, or a crash
   * between them would leave the app serving a version that no longer matches its
   * history.
   */
  transaction<T>(fn: (tx: AdminSqlClient) => Promise<T>): Promise<T>;
}

/** The slice of `pg.Pool` this module needs. */
export interface PoolLike {
  connect(): Promise<PoolClientLike>;
}
export interface PoolClientLike {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  release(): void;
}

function clientAdapter(client: PoolClientLike): AdminSqlClient {
  return {
    async query<T extends SqlRow = SqlRow>(text: string, params?: unknown[]): Promise<T[]> {
      const result = await client.query(text, params);
      return result.rows as T[];
    },
  };
}

export function adminSqlFromPool(pool: PoolLike): AdminSql {
  return {
    async query<T extends SqlRow = SqlRow>(text: string, params?: unknown[]): Promise<T[]> {
      const client = await pool.connect();
      try {
        return await clientAdapter(client).query<T>(text, params);
      } finally {
        client.release();
      }
    },
    async transaction<T>(fn: (tx: AdminSqlClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      const tx = clientAdapter(client);
      try {
        await tx.query(BEGIN);
        const result = await fn(tx);
        await tx.query(COMMIT);
        return result;
      } catch (err) {
        await tx.query(ROLLBACK).catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

/** Bound every host-side call: a hung socket must not wedge a preview boot. */
const CONNECT_TIMEOUT_MS = 15_000;
const STATEMENT_TIMEOUT_MS = 30_000;

/**
 * One connection, one unit of work, always closed.
 *
 * `rejectUnauthorized: false` matches schema-apply.ts: the DSN is one WE minted
 * through the Neon API and Neon terminates TLS at its own proxy, so this removes a
 * CA-bundle dependency from the provisioning path rather than delegating trust to
 * user input.
 */
export async function withAdminSql<T>(dsn: string, fn: (sql: AdminSql) => Promise<T>): Promise<T> {
  const client = new Client({
    ...parsePostgresDsn(dsn),
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
  });
  await client.connect();
  const single: PoolClientLike = {
    query: (text: string, params?: unknown[]) => client.query(text, params),
    release: () => undefined,
  };
  try {
    return await fn(adminSqlFromPool({ connect: () => Promise.resolve(single) }));
  } finally {
    await client.end().catch(() => undefined);
  }
}
