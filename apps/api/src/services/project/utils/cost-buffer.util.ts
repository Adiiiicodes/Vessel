// CostBuffer — running cost accumulator backed by a Redis HASH.
//
// Each generation has a key `generation:{generationId}:cost_running` holding
// three fields (classifierCents, summaryCents, mainCents). The buffer is read
// once at termination by onStreamEnd to drive deductCreditsForAction.
//
// Anton emits `cost.update` events with a *cumulative* mainCents — newer values
// overwrite older ones via HSET, which is the same semantics as Redis hash
// fields. The classifier + summary costs are written once each, by the
// pre-flight check and the post-stream summary call.
//
// TTL is set on every write so the key never lingers if a generation crashes
// before onStreamEnd clears it. The TTL is generous (30 minutes) to outlive
// any reasonable build timeout.
//
// All numeric inputs are coerced to integer cents (`Math.round`) so callers
// can pass either pre-rounded ints or fractional cents.

import type { Redis } from 'ioredis';

export const COST_BUFFER_TTL_SECONDS = 30 * 60;

export interface CostSnapshot {
    classifierCents: number;
    summaryCents: number;
    mainCents: number;
}

export class CostBuffer {
    constructor(private readonly redis: Redis) {}

    private key(generationId: string): string {
        return `generation:${generationId}:cost_running`;
    }

    private async writeField(
        generationId: string,
        field: keyof CostSnapshot,
        cents: number,
    ): Promise<void> {
        const k = this.key(generationId);
        const value = String(Math.round(cents));
        // Pipeline HSET + EXPIRE in one round-trip — write semantics are the
        // same as separate calls but we save a network hop on each event.
        await this.redis
            .multi()
            .hset(k, field, value)
            .expire(k, COST_BUFFER_TTL_SECONDS)
            .exec();
    }

    /** Record the classifier cost (typically called once from pre-flight). */
    async recordClassifier(generationId: string, cents: number): Promise<void> {
        await this.writeField(generationId, 'classifierCents', cents);
    }

    /** Record the summary LLM cost (typically called once after the stream). */
    async recordSummary(generationId: string, cents: number): Promise<void> {
        await this.writeField(generationId, 'summaryCents', cents);
    }

    /**
     * Record the running main-generation cost. Anton emits cumulative values,
     * so each call simply overwrites the previous mainCents — the latest
     * value wins.
     */
    async recordMain(generationId: string, cents: number): Promise<void> {
        await this.writeField(generationId, 'mainCents', cents);
    }

    /**
     * Read the current cost snapshot. Returns zeros for any unset field so
     * the caller never has to null-check before passing the values into
     * billing.
     */
    async read(generationId: string): Promise<CostSnapshot> {
        const raw = await this.redis.hgetall(this.key(generationId));
        return {
            classifierCents: parseIntOrZero(raw.classifierCents),
            summaryCents: parseIntOrZero(raw.summaryCents),
            mainCents: parseIntOrZero(raw.mainCents),
        };
    }

    /** Delete the cost-running key. Idempotent — safe to call after termination. */
    async clear(generationId: string): Promise<void> {
        await this.redis.del(this.key(generationId));
    }
}

function parseIntOrZero(value: string | undefined): number {
    if (value === undefined) return 0;
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
}
