// Redis-backed pending state for Astra clarifying question sets.
//
// Three keys per question set, all with the same TTL (deadline + grace):
//   astra:question:<id>            — the pending metadata (immutable once written)
//   astra:question:<id>:resolution — the resolution payload, SET-NX (idempotent:
//                                    first writer wins — user answer, in-process
//                                    timeout, or the boot sweep, whichever fires first)
//   astra:question:<id>:persisted  — SET-NX guard so the durable event + live SSE
//                                    frame for the resolution are emitted EXACTLY
//                                    ONCE regardless of which of the three paths
//                                    above (or a later boot sweep) notices the
//                                    resolution first.
//
// CONTRACT.md: "resolution is idempotent" + "in-process timeout, an on-boot
// sweep of expired pending sets, and lazy resolution at read time (whichever
// fires first wins)". This is that mechanism.

import type { Redis } from 'ioredis';
import type { AstraQuestionResolvedPayload, PendingQuestionSet } from './questions.types.js';

const GRACE_SECONDS = 60;

const pendingKey = (id: string): string => `astra:question:${id}`;
const resolutionKey = (id: string): string => `astra:question:${id}:resolution`;
const persistedKey = (id: string): string => `astra:question:${id}:persisted`;
/** Index so the boot sweep can find pending sets without a Redis KEYS/SCAN over the whole keyspace prefix guess. */
const indexKey = 'astra:question:index';
/**
 * What this project has already been asked, newest first. Read back into the
 * next turn's gate prompt so a refine never re-asks a question the user has
 * already answered — the single most irritating way for this feature to fail.
 */
const askedHistoryKey = (projectId: string): string => `astra:question:asked:${projectId}`;

/**
 * How many past question texts to keep per project. Enough to cover the refine
 * turns a session realistically has, small enough that the list stays a cheap
 * read and a short prompt.
 */
export const ASKED_HISTORY_MAX = 24;

/** Asked-history lifetime. A project untouched for a week starts fresh. */
const ASKED_HISTORY_TTL_SECONDS = 7 * 24 * 60 * 60;

function ttlSecondsFor(deadlineAt: string): number {
  const ms = new Date(deadlineAt).getTime() - Date.now();
  // An unparseable deadline yields NaN, and `Math.max(NaN, GRACE)` is NaN — which
  // would reach Redis as `EX NaN` and turn every write into an error. Fall back
  // to the bare grace window so a corrupt value costs a short TTL, not the key.
  if (!Number.isFinite(ms)) return GRACE_SECONDS;
  return Math.max(Math.ceil(ms / 1000) + GRACE_SECONDS, GRACE_SECONDS);
}

export interface QuestionsStoreLog {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export class QuestionsStore {
  constructor(
    private readonly redis: Redis,
    private readonly log?: QuestionsStoreLog,
  ) {}

  /** Create the pending record. Never throws — a write failure is fail-open (caller treats as "no gate"). */
  async create(pending: PendingQuestionSet): Promise<boolean> {
    try {
      const ttl = ttlSecondsFor(pending.deadlineAt);
      await this.redis.set(pendingKey(pending.questionSetId), JSON.stringify(pending), 'EX', ttl);
      await this.redis.zadd(indexKey, new Date(pending.deadlineAt).getTime(), pending.questionSetId);
      return true;
    } catch (err) {
      this.log?.warn({ err, questionSetId: pending.questionSetId }, 'astra_question_store_create_failed');
      return false;
    }
  }

  async get(id: string): Promise<PendingQuestionSet | null> {
    try {
      const raw = await this.redis.get(pendingKey(id));
      return raw ? (JSON.parse(raw) as PendingQuestionSet) : null;
    } catch {
      return null;
    }
  }

  async getResolution(id: string): Promise<AstraQuestionResolvedPayload | null> {
    try {
      const raw = await this.redis.get(resolutionKey(id));
      return raw ? (JSON.parse(raw) as AstraQuestionResolvedPayload) : null;
    } catch {
      return null;
    }
  }

  /**
   * Idempotent resolve: the FIRST caller to SET-NX wins and their proposed
   * resolution becomes authoritative; every later caller (a race between the
   * user's answer, the in-process timeout, and the boot sweep) gets back the
   * winner's resolution instead, so every caller can render/emit the SAME
   * outcome. Never throws.
   */
  async resolve(
    id: string,
    proposed: AstraQuestionResolvedPayload,
    deadlineAt: string,
  ): Promise<{ won: boolean; resolution: AstraQuestionResolvedPayload }> {
    const ttl = ttlSecondsFor(deadlineAt);
    try {
      const set = await this.redis.set(resolutionKey(id), JSON.stringify(proposed), 'EX', ttl, 'NX');
      if (set === 'OK') return { won: true, resolution: proposed };
    } catch (err) {
      this.log?.warn({ err, questionSetId: id }, 'astra_question_resolve_failed');
      // Fail open: treat as if this caller won so the run is never stuck behind
      // a Redis hiccup — worst case is a duplicate resolution downstream, which
      // every consumer here already treats as idempotent.
      return { won: true, resolution: proposed };
    }
    const existing = await this.getResolution(id);
    return { won: false, resolution: existing ?? proposed };
  }

  /**
   * Exactly-once guard for the SIDE EFFECTS of a resolution (durable persist +
   * live SSE emission) — separate from `resolve` above because the winner of
   * the resolve race and the process that first NOTICES the resolution (e.g. a
   * poll loop, or the boot sweep after a restart) are not always the same
   * caller. Returns true only for the caller that should perform the emission.
   *
   * Never throws.
   */
  async claimPersist(id: string, deadlineAt: string): Promise<boolean> {
    try {
      const ttl = ttlSecondsFor(deadlineAt);
      const set = await this.redis.set(persistedKey(id), '1', 'EX', ttl, 'NX');
      return set === 'OK';
    } catch (err) {
      this.log?.warn({ err, questionSetId: id }, 'astra_question_persist_claim_failed');
      // Fail OPEN, exactly like resolve() above: returning false here would mean
      // NOBODY emits `astra_question_resolved`, and the frontend's question
      // picker stays open forever waiting for a frame that is never sent —
      // a Redis hiccup would silently strand the user mid-generation. Worst case
      // of failing open is a DUPLICATE resolved event, which every consumer here
      // already treats as idempotent. A stuck UI is far worse than a repeat.
      return true;
    }
  }

  /** Question set ids with a deadline at or before `now` — the boot-sweep candidate list. */
  async expiredCandidates(now: number = Date.now()): Promise<string[]> {
    try {
      return await this.redis.zrangebyscore(indexKey, '-inf', now);
    } catch {
      return [];
    }
  }

  /** Drop a swept/expired id from the index so it isn't rescanned forever. */
  async forgetIndexEntry(id: string): Promise<void> {
    try {
      await this.redis.zrem(indexKey, id);
    } catch {
      /* best-effort */
    }
  }

  /**
   * Record what this project was just asked, so the NEXT turn's gate can be
   * told not to ask it again. Best-effort and never throws: losing this history
   * costs a repeated question, which must never be allowed to cost a run.
   */
  async rememberAsked(projectId: string, texts: string[]): Promise<void> {
    const clean = texts.map((t) => t.trim()).filter((t) => t.length > 0);
    if (projectId.length === 0 || clean.length === 0) return;
    try {
      const key = askedHistoryKey(projectId);
      // Newest first, capped, with the TTL refreshed on every write so an
      // active project keeps its history and a dormant one sheds it.
      await this.redis.lpush(key, ...clean);
      await this.redis.ltrim(key, 0, ASKED_HISTORY_MAX - 1);
      await this.redis.expire(key, ASKED_HISTORY_TTL_SECONDS);
    } catch (err) {
      this.log?.warn({ err, projectId }, 'astra_question_asked_history_write_failed');
    }
  }

  /** Question texts this project has already been asked, newest first. Never throws. */
  async recentAsked(projectId: string): Promise<string[]> {
    if (projectId.length === 0) return [];
    try {
      return await this.redis.lrange(askedHistoryKey(projectId), 0, ASKED_HISTORY_MAX - 1);
    } catch (err) {
      this.log?.warn({ err, projectId }, 'astra_question_asked_history_read_failed');
      return [];
    }
  }
}
