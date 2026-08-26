// Partial-gen SSE buffering + Last-Event-ID replay.
//
// The greenfield streams replay by proxying Anton's own event buffer
// (generation.routes.ts::/plan/events/:projectId). The partial-gen analyze +
// generate streams are emitted authoritatively by CoreService itself, so there
// is no upstream buffer to proxy — we buffer the frames here, keyed per session,
// and a reconnecting client tails them from its Last-Event-ID.
//
// Each frame carries a monotonic `id:` assigned from a per-stream local counter
// (the live stream is single-producer: a fresh POST resets the buffer; the GET
// replay only reads). Writes to the live socket are synchronous to preserve
// ordering; the Redis buffering is best-effort and serialized behind a promise
// chain so list order matches emission order.
//
// The GENERATE phase additionally TEES every frame into the project-keyed
// durable pipeline via an optional `bridge` — see createReplayBridge below for
// why that is needed and how the two id sequences stay independent.

import type { Redis } from 'ioredis';
import type { FastifyReply } from 'fastify';

const BUFFER_TTL_SECONDS = 30 * 60; // outlive a full generate run
const MAX_BUFFERED_FRAMES = 2000; // cap memory; oldest frames trimmed
/**
 * The project-keyed replay's true terminal — always emitted LAST (the composer
 * stream handler's `finally` does this after pipeline_complete/_error/_cancelled)
 * so a project-page replay tail stops there instead of hanging until timeout.
 * Matches REPLAY_TERMINAL_EVENT in generation-replay-buffer.util.ts (and
 * TERMINAL_EVENT in generation-event-store.ts, which flushes the durable batch
 * on it) — keep the three in sync.
 */
const BRIDGE_TERMINAL_EVENT = 'done';

export type PartialSseKind = 'analyze' | 'generate';

/** Terminal event names per stream — replay stops tailing once one is served. */
const TERMINAL_EVENTS: Record<PartialSseKind, ReadonlySet<string>> = {
    analyze: new Set(['analysis_complete', 'analysis_error', 'analysis_cancelled']),
    generate: new Set(['generation_complete', 'generation_error', 'generation_cancelled']),
};

function framesKey(kind: PartialSseKind, sessionId: string): string {
    return `partial:sse:${kind}:${sessionId}`;
}

/** Parse the `id: <n>` prefix of a buffered frame (0 if absent/malformed). */
function frameId(frame: string): number {
    const m = /^id: (\d+)\n/.exec(frame);
    return m ? Number(m[1]) : 0;
}

/** True if a buffered frame is a terminal event for `kind`. */
function isTerminalFrame(kind: PartialSseKind, frame: string): boolean {
    const m = /\nevent: ([^\n]+)\n/.exec(`\n${frame}`);
    return m ? TERMINAL_EVENTS[kind].has(m[1]!) : false;
}

export interface SseRecorder {
    /** Emit a JSON event (the common case): `event: <e>` / `data: <json>`. */
    write(event: string, data: unknown): void;
    /**
     * Emit a pre-built multi-line `data:` body (forwarded engine events).
     * `durableEvent`, when given, is the name teed into the project-keyed
     * durable pipeline INSTEAD of `event` — the wire `event:` line the browser
     * sees is unaffected. Used by the Astra clarifying-questions gate, whose
     * wire event (`astra_question`) and durable event (`question_asked`) differ
     * per CONTRACT.md. Defaults to `event` (today's behavior) when omitted.
     */
    writeRaw(event: string, dataBody: string, durableEvent?: string): void;
}

/**
 * The project-keyed durable pipeline the generate phase is teed into: exactly
 * the subset of GenerationReplayBuffer's surface the bridge needs. Narrow on
 * purpose — this module stays free of the concrete class (and of pg/ioredis
 * wiring), and the unit tests inject a stub, mirroring how
 * GenerationReplayBuffer itself takes an optional `sink`.
 */
export interface SseReplayTarget {
    begin(projectId: string, generationId?: string): Promise<void>;
    append(projectId: string, event: string, record: string): Promise<void>;
    currentSeq(projectId: string): Promise<number>;
    commitSeq(projectId: string, seq: number): Promise<void>;
}

export interface SseBridge {
    /**
     * Tee one frame into the project-keyed buffer. Takes the frame body WITHOUT
     * the wizard's `id:` line — the bridge stamps its own (see
     * createReplayBridge). Never throws.
     */
    append(event: string, frameWithoutId: string): void;
    /**
     * Append the synthetic terminal `done` and persist this run's last id.
     * Idempotent, and never rejects — safe to call from a `finally`.
     */
    finish(): Promise<void>;
}

/**
 * Bridge the GENERATE-phase stream into the project-keyed durable pipeline.
 *
 * WHY: a convert/partial run streams exclusively through createSseRecorder,
 * whose buffer is keyed by SESSION id and is only ever read by the wizard's
 * GET /generate/partial/generate/events/:sessionId. The /projects/[id] page
 * reads a completely different pipe — GET /generate/plan/events/:projectId, fed
 * by GenerationReplayBuffer (a Redis Stream keyed by PROJECT) with the durable
 * `generation_events` tee hanging off its `append`. Nothing connected the two,
 * so for every convert run the project page's live agent feed was empty, that
 * replay endpoint 404'd (no project-keyed buffer had ever been created),
 * `generation_events` got ZERO rows, and the project timeline said "No
 * conversation yet" about a run that had just finished. Appending through
 * GenerationReplayBuffer (not straight to the store) is deliberate: its
 * `append` is the single funnel that feeds BOTH the Redis project buffer the
 * live feed tails AND the durable rows, so one hook makes the existing endpoint
 * and the existing frontend work with no changes on either side.
 *
 * Two INDEPENDENT id sequences over the same logical frames, by necessity: the
 * wizard's counter restarts at 1 on every POST (its buffer is wiped per run),
 * whereas the project page's EventSource keeps its Last-Event-ID cursor across
 * TURNS of a project — so a bridged frame stamped `id: 1` would be discarded as
 * already-seen (P2-9, see generation-replay-buffer.util.ts). The bridge
 * therefore takes the body without an `id:` line and prefixes its own, seeded
 * from `currentSeq(projectId)` and committed back via `commitSeq` exactly as
 * the composer route does. The wizard's frame string is built separately in
 * `record` below and is never mutated by any of this.
 *
 * Best-effort by the same contract as the rest of this module: begin → seed →
 * appends → commit are serialized behind one promise chain (so project-buffer
 * order matches emission order, and no frame can be stamped before the seed is
 * known), and every link swallows its own error. Nothing here can reject into
 * the stream handler or slow the live socket.
 */
export function createReplayBridge(
    target: SseReplayTarget,
    projectId: string,
    generationId: string | null,
): SseBridge {
    // A session with no owning project can't be bridged — degrade to a no-op
    // rather than let a missing id throw into the generate stream.
    if (!projectId) {
        return { append: () => undefined, finish: async () => undefined };
    }

    let seq = 0;
    let finished = false;
    // First link: clear the prior turn's project-keyed buffer + tag the durable
    // rows with this run's generationId (exactly once, before any frame), then
    // seed the id counter from the project's cross-turn value.
    let chain: Promise<unknown> = (async () => {
        await target.begin(projectId, generationId ?? undefined);
        seq = await target.currentSeq(projectId);
    })().catch(() => undefined);

    const tee = (event: string, frameWithoutId: string): void => {
        chain = chain
            .then(() => {
                seq += 1;
                return target.append(projectId, event, `id: ${seq}\n${frameWithoutId}`);
            })
            .catch(() => undefined);
    };

    return {
        append: tee,
        finish: async () => {
            if (finished) return;
            finished = true;
            // The partial stream's terminals are generation_complete/_error/
            // _cancelled; the project-keyed replay only stops tailing on `done`,
            // so synthesize one or the project page hangs until its own timeout.
            tee(BRIDGE_TERMINAL_EVENT, `event: ${BRIDGE_TERMINAL_EVENT}\ndata: {}\n\n`);
            chain = chain.then(() => target.commitSeq(projectId, seq)).catch(() => undefined);
            await chain;
        },
    };
}

/**
 * Build a recorder that writes each event to `reply` AND buffers it in Redis for
 * replay. Resets (deletes) any prior buffer for this (kind, session) so a fresh
 * POST starts a clean id sequence at 1.
 *
 * `bridge` (optional) additionally tees each frame into the project-keyed
 * durable pipeline — see createReplayBridge. Only honored for the `generate`
 * kind: analyze is wizard-only (its clone/detect/sample phases are not part of
 * the project's agent timeline), and enforcing that here rather than at the
 * call site makes it an invariant of the module.
 */
export function createSseRecorder(
    redis: Redis,
    kind: PartialSseKind,
    sessionId: string,
    reply: FastifyReply,
    bridge?: SseBridge,
): SseRecorder {
    const key = framesKey(kind, sessionId);
    const teeBridge = kind === 'generate' ? bridge : undefined;
    let seq = 0;
    // Serialize buffering behind a chain so RPUSH order matches emission order.
    // First link clears any stale buffer from a previous run of this session.
    let chain: Promise<unknown> = redis.del(key).catch(() => undefined);

    const record = (event: string, frameWithoutId: string, durableEvent?: string): void => {
        seq += 1;
        const frame = `id: ${seq}\n${frameWithoutId}`;
        if (!reply.raw.writableEnded) reply.raw.write(frame);
        chain = chain
            .then(() =>
                redis
                    .multi()
                    .rpush(key, frame)
                    .ltrim(key, -MAX_BUFFERED_FRAMES, -1)
                    .expire(key, BUFFER_TTL_SECONDS)
                    .exec(),
            )
            .catch(() => undefined);
        // Hand the bridge the UN-stamped body so it applies its own id sequence;
        // `frame` above (the wizard's copy) is already built and untouched.
        teeBridge?.append(durableEvent ?? event, frameWithoutId);
    };

    return {
        write: (event, data) => record(event, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
        writeRaw: (event, dataBody, durableEvent) =>
            record(event, `event: ${event}\n${dataBody}\n\n`, durableEvent),
    };
}

/**
 * Replay buffered frames after `lastEventId` onto a fresh SSE connection, then
 * keep tailing newly-buffered frames until a terminal event is served, the
 * client disconnects, or `timeoutMs` elapses. Returns the count of frames sent.
 *
 * `isAborted` lets the caller stop the tail when the replay client itself
 * disconnects (request 'close').
 */
export async function replayBufferedSse(
    redis: Redis,
    kind: PartialSseKind,
    sessionId: string,
    lastEventId: number,
    reply: FastifyReply,
    opts: { timeoutMs: number; isAborted: () => boolean },
): Promise<number> {
    const key = framesKey(kind, sessionId);
    const deadline = Date.now() + opts.timeoutMs;
    let cursor = lastEventId;
    let sent = 0;
    let terminal = false;

    while (!terminal && !opts.isAborted() && !reply.raw.writableEnded && Date.now() < deadline) {
        const frames = await redis.lrange(key, 0, -1);
        for (const frame of frames) {
            const id = frameId(frame);
            if (id <= cursor) continue;
            if (reply.raw.writableEnded) break;
            reply.raw.write(frame);
            cursor = id;
            sent += 1;
            if (isTerminalFrame(kind, frame)) {
                terminal = true;
                break;
            }
        }
        if (terminal) break;
        // Idle poll between reads; the buffer is small (≤ MAX_BUFFERED_FRAMES).
        await new Promise((r) => setTimeout(r, 400));
    }
    return sent;
}

export const __testing = { frameId, isTerminalFrame, framesKey, BRIDGE_TERMINAL_EVENT };
