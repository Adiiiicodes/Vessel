// CostBuffer — unit tests with an in-memory Redis mock.
// No real Redis required — safe for CI.

import { describe, it, expect, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CostBuffer, COST_BUFFER_TTL_SECONDS } from './cost-buffer.util.js';

// ---------------------------------------------------------------------------
// Minimal in-memory Redis mock — only the methods CostBuffer actually uses.
// ---------------------------------------------------------------------------
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function createRedisMock() {
    const store = new Map<string, Map<string, string>>();
    const ttls = new Map<string, number>();

    const mock = {
        multi() {
            const ops: Array<() => void> = [];
            return {
                hset(key: string, field: string, value: string) {
                    ops.push(() => {
                        if (!store.has(key)) store.set(key, new Map());
                        store.get(key)!.set(field, value);
                    });
                    return this;
                },
                expire(key: string, seconds: number) {
                    ops.push(() => {
                        ttls.set(key, seconds);
                    });
                    return this;
                },
                async exec() {
                    for (const op of ops) op();
                    return ops.map(() => [null, 'OK']);
                },
            };
        },
        async hgetall(key: string): Promise<Record<string, string>> {
            const hash = store.get(key);
            if (!hash) return {};
            return Object.fromEntries(hash.entries());
        },
        async hset(key: string, field: string, value: string): Promise<number> {
            if (!store.has(key)) store.set(key, new Map());
            store.get(key)!.set(field, value);
            return 1;
        },
        async del(key: string): Promise<number> {
            ttls.delete(key);
            return store.delete(key) ? 1 : 0;
        },
        async exists(key: string): Promise<number> {
            return store.has(key) ? 1 : 0;
        },
        async ttl(key: string): Promise<number> {
            return ttls.get(key) ?? -2;
        },
        disconnect() {},
    };
    return mock;
}

describe('CostBuffer', () => {
    let redis: ReturnType<typeof createRedisMock>;
    let buffer: CostBuffer;
    let generationId: string;

    beforeEach(() => {
        redis = createRedisMock();
        // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
        buffer = new CostBuffer(redis as any);
        generationId = randomUUID();
    });

    it('read returns zeros when no fields have been written', async () => {
        const snapshot = await buffer.read(generationId);
        expect(snapshot).toEqual({
            classifierCents: 0,
            summaryCents: 0,
            mainCents: 0,
        });
    });

    it('recordMain stores the cumulative cost and read returns it', async () => {
        await buffer.recordMain(generationId, 137);
        const snapshot = await buffer.read(generationId);
        expect(snapshot.mainCents).toBe(137);
        expect(snapshot.classifierCents).toBe(0);
        expect(snapshot.summaryCents).toBe(0);
    });

    it('the latest recordMain value wins (cumulative-from-Anton semantics)', async () => {
        await buffer.recordMain(generationId, 10);
        await buffer.recordMain(generationId, 35);
        await buffer.recordMain(generationId, 88);
        const snapshot = await buffer.read(generationId);
        expect(snapshot.mainCents).toBe(88);
    });

    it('stores classifier + summary independently and rounds fractional cents', async () => {
        await buffer.recordClassifier(generationId, 4.7);
        await buffer.recordSummary(generationId, 12.4);
        await buffer.recordMain(generationId, 200.6);
        const snapshot = await buffer.read(generationId);
        expect(snapshot.classifierCents).toBe(5);
        expect(snapshot.summaryCents).toBe(12);
        expect(snapshot.mainCents).toBe(201);
    });

    it('clear removes the key', async () => {
        await buffer.recordMain(generationId, 10);
        await buffer.clear(generationId);
        const exists = await redis.exists(`generation:${generationId}:cost_running`);
        expect(exists).toBe(0);
    });

    it('every write refreshes the TTL', async () => {
        await buffer.recordMain(generationId, 10);
        const ttl = await redis.ttl(`generation:${generationId}:cost_running`);
        expect(ttl).toBe(COST_BUFFER_TTL_SECONDS);
    });

    it('read tolerates a corrupt non-numeric value (returns zero)', async () => {
        await redis.hset(`generation:${generationId}:cost_running`, 'mainCents', 'not-a-number');
        const snapshot = await buffer.read(generationId);
        expect(snapshot.mainCents).toBe(0);
    });
});
