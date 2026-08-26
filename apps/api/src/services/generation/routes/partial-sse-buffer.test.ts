// Unit tests for the partial-gen SSE buffer + Last-Event-ID replay. Uses a tiny
// in-memory fake Redis (only the list/multi ops the helper touches) and a fake
// SSE reply that records written frames.

import { describe, it, expect } from 'vitest';
import type { Redis } from 'ioredis';
import type { FastifyReply } from 'fastify';
import {
    createSseRecorder,
    createReplayBridge,
    replayBufferedSse,
    __testing,
    type SseReplayTarget,
} from './partial-sse-buffer.js';
import { GenerationReplayBuffer } from '../utils/generation-replay-buffer.util.js';
import type { GenerationEventSink } from '../utils/generation-event-store.js';

/** Minimal in-memory Redis: del / rpush / ltrim / expire / lrange via multi(). */
function makeFakeRedis(): Redis {
    const lists = new Map<string, string[]>();
    const fake = {
        async del(key: string) {
            lists.delete(key);
            return 1;
        },
        multi() {
            return {
                rpush(k: string, v: string) {
                    const arr = lists.get(k) ?? [];
                    arr.push(v);
                    lists.set(k, arr);
                    return this;
                },
                ltrim() {
                    return this;
                },
                expire() {
                    return this;
                },
                async exec() {
                    return [];
                },
            };
        },
        async lrange(key: string, _start: number, _stop: number) {
            return [...(lists.get(key) ?? [])];
        },
    };
    return fake as unknown as Redis;
}

/** Fake SSE reply that records every written frame. */
function makeFakeReply(): { reply: FastifyReply; frames: string[]; end(): void } {
    const frames: string[] = [];
    let ended = false;
    const reply = {
        raw: {
            get writableEnded() {
                return ended;
            },
            write(chunk: string) {
                frames.push(chunk);
                return true;
            },
            end() {
                ended = true;
            },
        },
    } as unknown as FastifyReply;
    return { reply, frames, end: () => (ended = true) };
}

/**
 * In-memory Redis for the REAL GenerationReplayBuffer (Redis Stream + seq key):
 * del / xadd / expire / get / set.
 */
function makeFakeStreamRedis(): Redis {
    const streams = new Map<string, Array<{ event: string; record: string }>>();
    const kv = new Map<string, string>();
    const fake = {
        async del(key: string) {
            streams.delete(key);
            return 1;
        },
        async xadd(key: string, _id: string, _f1: string, event: string, _f2: string, record: string) {
            const arr = streams.get(key) ?? [];
            arr.push({ event, record });
            streams.set(key, arr);
            return `${arr.length}-0`;
        },
        async expire() {
            return 1;
        },
        async get(key: string) {
            return kv.get(key) ?? null;
        },
        async set(key: string, value: string) {
            kv.set(key, value);
            return 'OK';
        },
    };
    return fake as unknown as Redis;
}

/** A recording SseReplayTarget stub — the bridge's whole dependency surface. */
function makeStubTarget(seed = 0): {
    target: SseReplayTarget;
    begins: Array<[string, string | undefined]>;
    appends: Array<[string, string, string]>;
    commits: Array<[string, number]>;
} {
    const begins: Array<[string, string | undefined]> = [];
    const appends: Array<[string, string, string]> = [];
    const commits: Array<[string, number]> = [];
    const target: SseReplayTarget = {
        begin: async (projectId, generationId) => {
            begins.push([projectId, generationId]);
        },
        append: async (projectId, event, record) => {
            appends.push([projectId, event, record]);
        },
        currentSeq: async () => seed,
        commitSeq: async (projectId, seq) => {
            commits.push([projectId, seq]);
        },
    };
    return { target, begins, appends, commits };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('partial-sse-buffer frame parsing', () => {
    it('parses the id prefix and detects terminal frames', () => {
        const frame = 'id: 7\nevent: analysis_complete\ndata: {}\n\n';
        expect(__testing.frameId(frame)).toBe(7);
        expect(__testing.isTerminalFrame('analyze', frame)).toBe(true);
        expect(__testing.isTerminalFrame('generate', frame)).toBe(false);
        expect(__testing.frameId('event: status\ndata: x\n\n')).toBe(0);
    });
});

describe('createSseRecorder', () => {
    it('assigns monotonic ids, writes live, and buffers each frame', async () => {
        const redis = makeFakeRedis();
        const { reply, frames } = makeFakeReply();
        const rec = createSseRecorder(redis, 'analyze', 'sess-1', reply);

        rec.write('status', { phase: 'cloning' });
        rec.write('status', { phase: 'detecting' });
        rec.write('analysis_complete', { status: 'analyzed' });
        await flush();

        expect(frames[0]).toBe('id: 1\nevent: status\ndata: {"phase":"cloning"}\n\n');
        expect(frames[2]).toBe('id: 3\nevent: analysis_complete\ndata: {"status":"analyzed"}\n\n');

        const buffered = await redis.lrange(__testing.framesKey('analyze', 'sess-1'), 0, -1);
        expect(buffered.map(__testing.frameId)).toEqual([1, 2, 3]);
    });
});

describe('replayBufferedSse', () => {
    it('replays only frames after Last-Event-ID and stops at terminal', async () => {
        const redis = makeFakeRedis();
        const live = makeFakeReply();
        const rec = createSseRecorder(redis, 'analyze', 'sess-2', live.reply);
        rec.write('status', { phase: 'cloning' }); // id 1
        rec.write('status', { phase: 'detecting' }); // id 2
        rec.write('status', { phase: 'mapping' }); // id 3
        rec.write('analysis_complete', { status: 'analyzed' }); // id 4 (terminal)
        await flush();

        // Reconnect having seen up to id 2 → expect ids 3 and 4 only.
        const replay = makeFakeReply();
        const sent = await replayBufferedSse(redis, 'analyze', 'sess-2', 2, replay.reply, {
            timeoutMs: 2000,
            isAborted: () => false,
        });

        expect(sent).toBe(2);
        expect(replay.frames.map(__testing.frameId)).toEqual([3, 4]);
        // Terminal frame ends the tail without hitting the timeout.
        expect(replay.frames.at(-1)).toContain('event: analysis_complete');
    });

    it('replays the full buffer when Last-Event-ID is 0', async () => {
        const redis = makeFakeRedis();
        const live = makeFakeReply();
        const rec = createSseRecorder(redis, 'generate', 'sess-3', live.reply);
        rec.write('project', { projectId: 'p' }); // id 1
        rec.writeRaw('agent_step', 'data: building'); // id 2
        rec.write('generation_complete', { status: 'completed' }); // id 3 (terminal)
        await flush();

        const replay = makeFakeReply();
        const sent = await replayBufferedSse(redis, 'generate', 'sess-3', 0, replay.reply, {
            timeoutMs: 2000,
            isAborted: () => false,
        });
        expect(sent).toBe(3);
        expect(replay.frames.map(__testing.frameId)).toEqual([1, 2, 3]);
    });

    it('stops tailing when the replay client aborts', async () => {
        const redis = makeFakeRedis();
        const live = makeFakeReply();
        const rec = createSseRecorder(redis, 'generate', 'sess-4', live.reply);
        rec.write('project', { projectId: 'p' }); // id 1 (non-terminal, no terminal yet)
        await flush();

        const replay = makeFakeReply();
        let aborted = false;
        const p = replayBufferedSse(redis, 'generate', 'sess-4', 0, replay.reply, {
            timeoutMs: 5000,
            isAborted: () => aborted,
        });
        // Let it serve the buffered frame, then abort before any terminal arrives.
        await flush();
        aborted = true;
        const sent = await p;
        expect(sent).toBe(1);
        expect(replay.frames.map(__testing.frameId)).toEqual([1]);
    });
});

describe('createReplayBridge — project-page bridge for the generate phase', () => {
    it('tees every generate frame project-keyed, begins once, and ends on `done`', async () => {
        const redis = makeFakeRedis();
        const { reply, frames } = makeFakeReply();
        // seed 4 = a previous turn of this project ended at SSE id 4 (P2-9).
        const { target, begins, appends, commits } = makeStubTarget(4);
        const bridge = createReplayBridge(target, 'proj-1', 'gen-1');
        const rec = createSseRecorder(redis, 'generate', 'sess-b1', reply, bridge);

        rec.write('project', { projectId: 'proj-1' });
        rec.writeRaw('agent_step', 'data: building');
        rec.write('generation_complete', { status: 'generated' });
        await bridge.finish();

        // begin exactly once, with the project + this run's generation id.
        expect(begins).toEqual([['proj-1', 'gen-1']]);
        // Every append is project-keyed, carries the event name, and the
        // synthetic terminal `done` is LAST.
        expect(appends.map(([p, e]) => `${p}/${e}`)).toEqual([
            'proj-1/project',
            'proj-1/agent_step',
            'proj-1/generation_complete',
            'proj-1/done',
        ]);
        expect(appends.at(-1)?.[2]).toBe('id: 8\nevent: done\ndata: {}\n\n');
        // The bridged ids continue the project's cross-turn sequence…
        expect(appends.map(([, , r]) => __testing.frameId(r))).toEqual([5, 6, 7, 8]);
        // …and the last one is committed for the next turn.
        expect(commits).toEqual([['proj-1', 8]]);
        // …while the wizard's own sequence over the same frames still starts at 1.
        expect(frames.map(__testing.frameId)).toEqual([1, 2, 3]);
        // Re-stamping only swaps the `id:` line — the body is byte-identical.
        expect(appends[0]?.[2]).toBe(`id: 5\n${frames[0]!.replace(/^id: 1\n/, '')}`);
    });

    it('leaves the wizard buffer + live frames byte-identical when bridged', async () => {
        const write = async (bridged: boolean): Promise<{ buffered: string[]; frames: string[] }> => {
            const redis = makeFakeRedis();
            const { reply, frames } = makeFakeReply();
            const bridge = bridged
                ? createReplayBridge(makeStubTarget(9).target, 'proj-2', 'gen-2')
                : undefined;
            const rec = createSseRecorder(redis, 'generate', 'sess-b2', reply, bridge);
            rec.write('project', { projectId: 'proj-2' });
            rec.writeRaw('agent_step', 'data: line one\ndata: line two');
            rec.write('generation_complete', { status: 'generated' });
            await flush();
            return {
                buffered: await redis.lrange(__testing.framesKey('generate', 'sess-b2'), 0, -1),
                frames,
            };
        };

        const bare = await write(false);
        const bridged = await write(true);
        expect(bridged.buffered).toEqual(bare.buffered);
        expect(bridged.frames).toEqual(bare.frames);
        expect(bridged.buffered.map(__testing.frameId)).toEqual([1, 2, 3]);
    });

    it('never bridges the analyze phase, even if a bridge is passed', async () => {
        const redis = makeFakeRedis();
        const { reply, frames } = makeFakeReply();
        const { target, appends, commits } = makeStubTarget();
        const bridge = createReplayBridge(target, 'proj-3', 'gen-3');
        const rec = createSseRecorder(redis, 'analyze', 'sess-b3', reply, bridge);

        rec.write('status', { phase: 'cloning' });
        rec.write('analysis_complete', { status: 'analyzed' });
        await flush();

        expect(appends).toEqual([]);
        expect(commits).toEqual([]);
        expect(frames.map(__testing.frameId)).toEqual([1, 2]);
    });

    it('swallows bridge failures — live writes and wizard buffering continue', async () => {
        const redis = makeFakeRedis();
        const { reply, frames } = makeFakeReply();
        const exploding: SseReplayTarget = {
            begin: async () => {
                throw new Error('begin boom');
            },
            // Synchronous throw (not a rejection) — the other failure shape.
            append: () => {
                throw new Error('append boom');
            },
            currentSeq: async () => {
                throw new Error('currentSeq boom');
            },
            commitSeq: async () => {
                throw new Error('commitSeq boom');
            },
        };
        const bridge = createReplayBridge(exploding, 'proj-4', 'gen-4');
        const rec = createSseRecorder(redis, 'generate', 'sess-b4', reply, bridge);

        expect(() => rec.write('project', { projectId: 'proj-4' })).not.toThrow();
        expect(() => rec.write('generation_error', { code: 'GENERATION_FAILED' })).not.toThrow();
        await expect(bridge.finish()).resolves.toBeUndefined();

        expect(frames.map(__testing.frameId)).toEqual([1, 2]);
        const buffered = await redis.lrange(__testing.framesKey('generate', 'sess-b4'), 0, -1);
        expect(buffered.map(__testing.frameId)).toEqual([1, 2]);
    });

    it('degrades to a no-op when the session has no project id', async () => {
        const { target, begins, appends } = makeStubTarget();
        const bridge = createReplayBridge(target, '', null);
        expect(() => bridge.append('project', 'event: project\ndata: {}\n\n')).not.toThrow();
        await expect(bridge.finish()).resolves.toBeUndefined();
        expect(begins).toEqual([]);
        expect(appends).toEqual([]);
    });

    it('reaches the DURABLE sink through the real GenerationReplayBuffer', async () => {
        const begins: Array<[string, string | null]> = [];
        const records: Array<[string, string, string]> = [];
        const sink: GenerationEventSink = {
            beginGeneration: (projectId, generationId) => {
                begins.push([projectId, generationId]);
            },
            record: (projectId, eventName, record) => {
                records.push([projectId, eventName, record]);
            },
        };
        const buffer = new GenerationReplayBuffer(makeFakeStreamRedis(), 3600, sink);
        const { reply } = makeFakeReply();
        const bridge = createReplayBridge(buffer, 'proj-5', 'gen-5');
        const rec = createSseRecorder(makeFakeRedis(), 'generate', 'sess-b5', reply, bridge);

        rec.write('project', { projectId: 'proj-5' });
        rec.write('generation_complete', { status: 'generated' });
        await bridge.finish();

        // begin() bound the run id, and every frame (plus `done`) is persisted.
        expect(begins).toEqual([['proj-5', 'gen-5']]);
        expect(records.map(([p, e]) => `${p}/${e}`)).toEqual([
            'proj-5/project',
            'proj-5/generation_complete',
            'proj-5/done',
        ]);
        expect(records[0]?.[2]).toBe('id: 1\nevent: project\ndata: {"projectId":"proj-5"}\n\n');
        expect(records.at(-1)?.[2]).toBe('id: 3\nevent: done\ndata: {}\n\n');
    });
});
