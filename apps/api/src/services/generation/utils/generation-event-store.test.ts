// Unit tests for the durable generation event log.
//
// The two contracts that matter most are the non-functional ones: this store is
// teed off a LIVE generation's SSE funnel, so it must never block that stream
// and must never grow without bound. Both are asserted here alongside the
// read paths the replay fallback and history endpoint depend on.

import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import { GenerationEventStore } from './generation-event-store.js';
import { GenerationReplayBuffer } from './generation-replay-buffer.util.js';

function makeLog(): FastifyBaseLogger {
  return {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  } as unknown as FastifyBaseLogger;
}

/** Capture every query + its values. */
function makeDb(handler?: (sql: string, values?: unknown[]) => { rows: unknown[] }): {
  db: Pool;
  calls: Array<{ sql: string; values: unknown[] }>;
} {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const db = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values: values ?? [] });
      return handler ? handler(sql, values) : { rows: [] };
    }),
  } as unknown as Pool;
  return { db, calls };
}

function record(id: number, event: string, data: string): string {
  return `id: ${id}\nevent: ${event}\ndata: ${data}\n\n`;
}

describe('GenerationEventStore — write path', () => {
  it('batches events into one multi-row INSERT with parsed seq + payload', async () => {
    const { db, calls } = makeDb();
    const store = new GenerationEventStore(db, makeLog(), { batchSize: 10 });

    store.beginGeneration('proj-1', 'gen-1');
    store.record('proj-1', 'pipeline_start', record(1, 'pipeline_start', '{}'));
    store.record('proj-1', 'file_write', record(2, 'file_write', '{"path":"app/page.tsx"}'));
    await store.flush();

    const inserts = calls.filter((c) => c.sql.includes('INSERT INTO generation_events'));
    expect(inserts).toHaveLength(1);
    // 2 events x 6 columns
    expect(inserts[0]!.values).toHaveLength(12);
    // (project_id, generation_id, seq, event_name, payload, record)
    expect(inserts[0]!.values.slice(0, 4)).toEqual(['proj-1', 'gen-1', 1, 'pipeline_start']);
    expect(inserts[0]!.values[8]).toBe(2);
    expect(inserts[0]!.values[10]).toBe('{"path":"app/page.tsx"}');
  });

  it('record() is synchronous and does not touch the DB', () => {
    const { db, calls } = makeDb();
    const store = new GenerationEventStore(db, makeLog(), { batchSize: 100 });

    store.beginGeneration('proj-1', 'gen-1');
    store.record('proj-1', 'agent_start', record(1, 'agent_start', '{}'));

    // Nothing may be awaited on the live stream's critical path.
    expect(calls).toHaveLength(0);
  });

  it('never throws when the DB write fails, and drops the batch', async () => {
    const log = makeLog();
    const db = {
      query: vi.fn(async () => {
        throw new Error('deadlock detected');
      }),
    } as unknown as Pool;
    const store = new GenerationEventStore(db, log, { batchSize: 1 });

    store.beginGeneration('proj-1', 'gen-1');
    expect(() => store.record('proj-1', 'x', record(1, 'x', '{}'))).not.toThrow();
    await expect(store.flush()).resolves.toBeUndefined();
    // A later flush must still work rather than wedge on the poisoned batch.
    await expect(store.flush()).resolves.toBeUndefined();
  });

  it('stops persisting past the per-generation cap (retention bound)', async () => {
    const { db, calls } = makeDb();
    const log = makeLog();
    const store = new GenerationEventStore(db, log, {
      batchSize: 1000,
      maxEventsPerGeneration: 3,
    });

    store.beginGeneration('proj-1', 'gen-1');
    for (let i = 1; i <= 10; i += 1) {
      store.record('proj-1', 'tool_call', record(i, 'tool_call', '{}'));
    }
    await store.flush();

    const insert = calls.find((c) => c.sql.includes('INSERT INTO generation_events'));
    // 3 events x 6 columns — the 7 beyond the cap were dropped.
    expect(insert!.values).toHaveLength(18);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ cap: 3 }),
      'generation_events_cap_reached',
    );
  });

  it('resets the cap for the next run', async () => {
    const { db, calls } = makeDb();
    const store = new GenerationEventStore(db, makeLog(), {
      batchSize: 1000,
      maxEventsPerGeneration: 2,
    });

    store.beginGeneration('proj-1', 'gen-1');
    store.record('proj-1', 'a', record(1, 'a', '{}'));
    store.record('proj-1', 'b', record(2, 'b', '{}'));
    store.record('proj-1', 'c', record(3, 'c', '{}')); // capped
    await store.flush();

    store.beginGeneration('proj-1', 'gen-2');
    store.record('proj-1', 'd', record(4, 'd', '{}'));
    await store.flush();

    const inserts = calls.filter((c) => c.sql.includes('INSERT INTO generation_events'));
    expect(inserts).toHaveLength(2);
    expect(inserts[1]!.values.slice(0, 4)).toEqual(['proj-1', 'gen-2', 4, 'd']);
  });

  it('flushes on the terminal `done` and releases the run bookkeeping', async () => {
    const { db, calls } = makeDb();
    const store = new GenerationEventStore(db, makeLog(), {
      // High enough that only the terminal-event path can trigger a flush.
      batchSize: 1000,
      maxEventsPerGeneration: 2,
    });

    store.beginGeneration('proj-1', 'gen-1');
    store.record('proj-1', 'agent_start', record(1, 'agent_start', '{}'));
    store.record('proj-1', 'done', record(2, 'done', '{}'));
    // No explicit flush(): `done` must write immediately so the history
    // endpoint is complete the moment the stream ends.
    await new Promise((r) => setImmediate(r));

    const inserts = calls.filter((c) => c.sql.includes('INSERT INTO generation_events'));
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.values).toHaveLength(12);

    // Cap accounting was released, so the maps don't accumulate one entry per
    // project forever. A later event on the same project starts a fresh budget.
    store.record('proj-1', 'stray', record(3, 'stray', '{}'));
    await store.flush();
    const after = calls.filter((c) => c.sql.includes('INSERT INTO generation_events'));
    expect(after).toHaveLength(2);
  });

  it('stores a non-JSON payload without losing the record', async () => {
    const { db, calls } = makeDb();
    const store = new GenerationEventStore(db, makeLog(), { batchSize: 10 });

    store.beginGeneration('proj-1', 'gen-1');
    store.record('proj-1', 'log', 'id: 1\nevent: log\ndata: plain text line\n\n');
    await store.flush();

    const insert = calls.find((c) => c.sql.includes('INSERT INTO generation_events'))!;
    expect(insert.values[4]).toBe(JSON.stringify({ raw: 'plain text line' }));
    // The wire bytes are preserved verbatim for replay regardless.
    expect(insert.values[5]).toBe('id: 1\nevent: log\ndata: plain text line\n\n');
  });
});

describe('GenerationEventStore — read paths', () => {
  it('recordsForReplay scopes to the latest run and applies the cursor', async () => {
    const { db, calls } = makeDb((sql) => {
      if (sql.includes('SELECT generation_id\n')) return { rows: [{ generation_id: 'gen-9' }] };
      if (sql.includes('SELECT record')) return { rows: [{ record: record(4, 'x', '{}') }] };
      return { rows: [] };
    });
    const store = new GenerationEventStore(db, makeLog());

    const records = await store.recordsForReplay('proj-1', 3);

    expect(records).toEqual([record(4, 'x', '{}')]);
    const recordQuery = calls.find((c) => c.sql.includes('SELECT record'))!;
    expect(recordQuery.values).toEqual(['proj-1', 'gen-9', 3]);
  });

  it('history flags truncation when more rows exist than the limit', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({
      seq: i + 1,
      generation_id: 'gen-1',
      event_name: 'e',
      payload: {},
      record: record(i + 1, 'e', '{}'),
      created_at: new Date(),
    }));
    const { db } = makeDb((sql) => {
      if (sql.includes('SELECT generation_id\n')) return { rows: [{ generation_id: 'gen-1' }] };
      if (sql.includes('SELECT seq, generation_id')) return { rows };
      return { rows: [] };
    });
    const store = new GenerationEventStore(db, makeLog());

    const result = await store.history('proj-1', { limit: 5 });

    expect(result.events).toHaveLength(5);
    expect(result.truncated).toBe(true);
  });
});

describe('GenerationReplayBuffer — durable tee', () => {
  /** Minimal Redis stub: the buffer swallows its own errors, so noop is enough. */
  function fakeRedis(): Redis {
    return {
      del: vi.fn(async () => 1),
      xadd: vi.fn(async () => '1'),
      expire: vi.fn(async () => 1),
    } as unknown as Redis;
  }

  it('append tees every frame to the sink and begin binds the generation id', async () => {
    const sink = { beginGeneration: vi.fn(), record: vi.fn() };
    const buffer = new GenerationReplayBuffer(fakeRedis(), 3600, sink);

    await buffer.begin('proj-1', 'gen-1');
    await buffer.append('proj-1', 'agent_start', record(1, 'agent_start', '{}'));

    expect(sink.beginGeneration).toHaveBeenCalledWith('proj-1', 'gen-1');
    expect(sink.record).toHaveBeenCalledWith(
      'proj-1',
      'agent_start',
      record(1, 'agent_start', '{}'),
    );
  });

  it('a sink is optional — the buffer still works Redis-only', async () => {
    const buffer = new GenerationReplayBuffer(fakeRedis(), 3600);
    await expect(buffer.begin('proj-1')).resolves.toBeUndefined();
    await expect(buffer.append('proj-1', 'x', record(1, 'x', '{}'))).resolves.toBeUndefined();
  });
});
