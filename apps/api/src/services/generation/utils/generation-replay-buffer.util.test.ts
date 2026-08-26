// Regression test for P2-9: Last-Event-ID cross-turn empty replay.
//
// The browser's EventSource keeps its Last-Event-ID cursor across a
// reconnect, and in practice that cursor survives across MULTIPLE turns
// (user messages) of the same project. Each turn used to restart its SSE
// `id:` counter at 1 (a fresh per-request counter), so turn 2's ids could all
// be <= the cursor the browser already holds from turn 1 — replay's
// `parseFrameId(record) > fromId` filter then drops every turn-2 frame,
// including the terminal `done`, so a reconnect mid-turn-2 sees nothing.
//
// Fix: GenerationReplayBuffer persists the last id used (`commitSeq`) in a
// key that survives `begin()`'s stream wipe, and the route seeds the next
// turn's counter from it (`currentSeq`) instead of restarting at 0.

import { describe, it, expect } from 'vitest';
import type { Redis } from 'ioredis';
import { GenerationReplayBuffer } from './generation-replay-buffer.util.js';

/** Minimal in-memory fake Redis: just enough of the ioredis surface this
 *  class touches (del/xadd/expire/exists/get/set/duplicate/xread). */
function makeFakeRedis(): Redis {
  const streams = new Map<string, Array<{ id: string; fields: string[] }>>();
  const strings = new Map<string, string>();
  let seq = 0;

  const fake = {
    async del(key: string) {
      streams.delete(key);
      return 1;
    },
    async xadd(key: string, _star: string, ...fields: string[]) {
      seq += 1;
      const id = String(seq);
      const arr = streams.get(key) ?? [];
      arr.push({ id, fields });
      streams.set(key, arr);
      return id;
    },
    async expire() {
      return 1;
    },
    async exists(key: string) {
      return (streams.get(key)?.length ?? 0) > 0 ? 1 : 0;
    },
    async get(key: string) {
      return strings.get(key) ?? null;
    },
    async set(key: string, value: string) {
      strings.set(key, value);
      return 'OK';
    },
    duplicate() {
      return fake;
    },
    async xread(...args: unknown[]) {
      // Only ever called as: xread('COUNT', 200, 'BLOCK', 15000, 'STREAMS', key, lastId)
      const key = args[5] as string;
      const lastId = Number(args[6] as string);
      const arr = streams.get(key) ?? [];
      const entries = arr.filter((e) => Number(e.id) > lastId);
      if (entries.length === 0) return null;
      return [[key, entries.map((e) => [e.id, e.fields])]];
    },
    disconnect() {
      /* no-op */
    },
  };
  return fake as unknown as Redis;
}

/** Build the exact wire record shape the live SSE writer produces. */
function record(id: number, event: string, data: string): string {
  return `id: ${id}\nevent: ${event}\ndata: ${data}\n\n`;
}

describe('GenerationReplayBuffer — cross-turn Last-Event-ID (P2-9)', () => {
  it('turn 2 frames are not filtered out by a stale Last-Event-ID cursor from turn 1', async () => {
    const redis = makeFakeRedis();
    const buffer = new GenerationReplayBuffer(redis, 3600);
    const projectId = 'proj-p2-9-test';

    // --- Turn 1 ---
    await buffer.begin(projectId);
    let sseSeq = await buffer.currentSeq(projectId); // 0 on a brand new project
    sseSeq += 1;
    await buffer.append(projectId, 'agent_start', record(sseSeq, 'agent_start', '{}'));
    sseSeq += 1;
    await buffer.append(projectId, 'done', record(sseSeq, 'done', '{}'));
    await buffer.commitSeq(projectId, sseSeq); // turn 1 ends at id 2

    // The browser's EventSource remembers this cursor across the reconnect
    // into turn 2 (it never resets mid-connection).
    const staleCursorFromTurn1 = sseSeq;

    // --- Turn 2 ---
    await buffer.begin(projectId); // wipes the stream data, NOT the seq key
    sseSeq = await buffer.currentSeq(projectId); // must continue from turn 1, not restart at 0
    const turn2Ids: number[] = [];
    sseSeq += 1;
    turn2Ids.push(sseSeq);
    await buffer.append(projectId, 'agent_start', record(sseSeq, 'agent_start', '{"agent":"turn2"}'));
    sseSeq += 1;
    turn2Ids.push(sseSeq);
    await buffer.append(projectId, 'done', record(sseSeq, 'done', '{}'));
    await buffer.commitSeq(projectId, sseSeq);

    // --- Reconnect with the STALE turn-1 cursor ---
    const received: Array<{ event: string; id: number }> = [];
    const signal = new AbortController().signal;
    await buffer.replay(
      projectId,
      staleCursorFromTurn1,
      (event, rec) => {
        const m = /^id: (\d+)/.exec(rec);
        received.push({ event, id: m ? Number(m[1]) : -1 });
        return true;
      },
      signal,
    );

    expect(received.map((r) => r.id)).toEqual(turn2Ids);
    expect(received.some((r) => r.event === 'done')).toBe(true);
  });
});
