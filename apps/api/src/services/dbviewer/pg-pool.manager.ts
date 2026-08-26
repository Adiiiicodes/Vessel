// Cached, guarded pg Pools onto app Neon branches.
//
// One small Pool per DSN, reused across requests. WHY cache: the FE polls the
// read endpoints every ~3s — opening a fresh connection each time would exhaust
// the app branch's Neon connection limit. WHY small (max 3): the Database tab is
// a low-QPS admin surface; a few connections per active project is plenty.
//
// Every pool is hardened: short statement/connection timeouts so a slow or
// hostile query can't pin a connection, and TLS for any non-local host (Neon
// requires SSL). Idle pools are swept so a server that has touched many projects
// doesn't accumulate open pools forever.

import pg from 'pg';
import type { Pool as PgPool, PoolConfig } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

const { Pool } = pg;

const IDLE_POOL_EVICT_MS = 10 * 60_000; // close a pool untouched for 10 min
const STATEMENT_TIMEOUT_MS = 5_000; // server-side per-statement cap
const QUERY_TIMEOUT_MS = 8_000; // client-side query cap
const CONNECT_TIMEOUT_MS = 8_000;

interface Entry {
  pool: PgPool;
  lastUsed: number;
}

export class PgPoolManager {
  private readonly pools = new Map<string, Entry>();

  constructor(private readonly log?: FastifyBaseLogger) {}

  /** Get (or lazily create) the cached pool for a DSN. */
  get(dsn: string): PgPool {
    this.sweepIdle();
    const existing = this.pools.get(dsn);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing.pool;
    }

    const cfg: PoolConfig = {
      connectionString: dsn,
      max: 3,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS,
      idle_in_transaction_session_timeout: STATEMENT_TIMEOUT_MS,
      ...(this.needsSsl(dsn) ? { ssl: { rejectUnauthorized: false } } : {}),
    };
    const pool = new Pool(cfg);
    // A pool 'error' (e.g. an idle backend dropped by Neon's autosuspend) must
    // not crash the process — log and let the next query re-establish.
    pool.on('error', (err: Error) => {
      this.log?.warn({ err }, 'dbviewer_pg_pool_error');
    });
    this.pools.set(dsn, { pool, lastUsed: Date.now() });
    return pool;
  }

  /** Neon (and any remote host) requires TLS; localhost dev DSNs do not. */
  private needsSsl(dsn: string): boolean {
    return !/@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/i.test(dsn);
  }

  private sweepIdle(): void {
    const now = Date.now();
    for (const [dsn, entry] of this.pools) {
      if (now - entry.lastUsed > IDLE_POOL_EVICT_MS) {
        this.pools.delete(dsn);
        void entry.pool.end().catch(() => undefined);
      }
    }
  }

  /** Close every pool (optional graceful-shutdown hook — see INTEGRATION SPEC). */
  async closeAll(): Promise<void> {
    const entries = [...this.pools.values()];
    this.pools.clear();
    await Promise.all(entries.map((e) => e.pool.end().catch(() => undefined)));
  }
}
