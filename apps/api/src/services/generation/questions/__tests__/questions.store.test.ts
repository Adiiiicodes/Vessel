import { describe, it, expect, vi } from 'vitest';
import { createFakeRedis } from './fake-redis.js';
import { QuestionsStore, ASKED_HISTORY_MAX } from '../questions.store.js';
import { recommendedAnswers } from '../questions.types.js';
import type { AstraQuestionResolvedPayload, PendingQuestionSet } from '../questions.types.js';

function pendingFixture(overrides: Partial<PendingQuestionSet> = {}): PendingQuestionSet {
  return {
    questionSetId: 'qs_1',
    projectId: 'proj-1',
    generationId: 'gen-1',
    phase: 'pre_build',
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    questions: [
      {
        id: 'q1',
        text: 'What feeling should this give visitors?',
        multiSelect: false,
        options: [
          { id: 'a', label: 'Warm and homely', recommended: true },
          { id: 'b', label: 'Modern and minimal' },
        ],
      },
    ],
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

/** A picture-picker set — CONTRACT.md → "Image options". */
function imagePendingFixture(): PendingQuestionSet {
  return pendingFixture({
    questionSetId: 'qs_images',
    questions: [
      {
        id: 'q1',
        text: 'Which photo should the hero video be built from?',
        multiSelect: false,
        options: [
          {
            id: 'a',
            kind: 'image',
            label: 'Sunlit bakery counter',
            alt: 'Croissants on a wooden counter in morning light',
            imageUrl: 'https://images.unsplash.com/photo-1?w=1600',
            thumbUrl: 'https://images.unsplash.com/photo-1?w=400',
            recommended: true,
          },
          {
            id: 'b',
            kind: 'image',
            label: 'Flour-dusted hands',
            imageUrl: 'https://images.unsplash.com/photo-2?w=1600',
            thumbUrl: 'https://images.unsplash.com/photo-2?w=400',
          },
          { id: 'c', kind: 'image', label: 'Storefront at dusk', imageUrl: 'https://images.unsplash.com/photo-3' },
          // Mixed set: a plain text option next to image options.
          { id: 'd', label: 'None of these' },
        ],
      },
    ],
  });
}

describe('QuestionsStore', () => {
  it('creates and reads back a pending set', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = pendingFixture();
    expect(await store.create(pending)).toBe(true);
    expect(await store.get(pending.questionSetId)).toEqual(pending);
  });

  it('returns null for an unknown question set', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    expect(await store.get('qs_missing')).toBeNull();
    expect(await store.getResolution('qs_missing')).toBeNull();
  });

  it('resolve is idempotent: the first caller wins, later callers get the SAME resolution', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = pendingFixture();
    await store.create(pending);

    const first: AstraQuestionResolvedPayload = {
      questionSetId: pending.questionSetId,
      source: 'user',
      answers: [{ questionId: 'q1', optionIds: ['b'] }],
    };
    const second: AstraQuestionResolvedPayload = {
      questionSetId: pending.questionSetId,
      source: 'timeout',
      answers: [{ questionId: 'q1', optionIds: ['a'] }],
    };

    const r1 = await store.resolve(pending.questionSetId, first, pending.deadlineAt);
    expect(r1.won).toBe(true);
    expect(r1.resolution).toEqual(first);

    const r2 = await store.resolve(pending.questionSetId, second, pending.deadlineAt);
    expect(r2.won).toBe(false);
    // The loser gets back the WINNER's resolution, not their own proposal.
    expect(r2.resolution).toEqual(first);

    expect(await store.getResolution(pending.questionSetId)).toEqual(first);
  });

  it('claimPersist is exactly-once', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = pendingFixture();
    await store.create(pending);

    expect(await store.claimPersist(pending.questionSetId, pending.deadlineAt)).toBe(true);
    expect(await store.claimPersist(pending.questionSetId, pending.deadlineAt)).toBe(false);
  });

  // FAIL OPEN, like resolve(). Returning false on a Redis error would mean NOBODY
  // emits `astra_question_resolved`, so the frontend's question picker waits
  // forever for a frame that is never sent — a Redis hiccup would silently
  // strand the user mid-generation. A duplicate resolved event is idempotent
  // downstream; a stuck UI is not recoverable.
  it('claimPersist fails OPEN (true) when Redis throws', async () => {
    const { redis } = createFakeRedis();
    const throwing = {
      ...redis,
      set: async (): Promise<string | null> => {
        throw new Error('READONLY You can not write against a read only replica');
      },
    };
    const warn = vi.fn();
    const store = new QuestionsStore(throwing as never, { warn });
    const pending = pendingFixture();

    expect(await store.claimPersist(pending.questionSetId, pending.deadlineAt)).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ questionSetId: pending.questionSetId }),
      'astra_question_persist_claim_failed',
    );
  });

  // A corrupt deadline must not poison the TTL: Math.max(NaN, GRACE) is NaN,
  // which Redis rejects as `EX NaN` and turns every write into an error.
  it('tolerates an unparseable deadlineAt without a NaN TTL reaching Redis', async () => {
    const seenTtls: unknown[] = [];
    const { redis } = createFakeRedis();
    const recording = {
      ...redis,
      set: async (...args: unknown[]): Promise<string | null> => {
        const exIndex = args.indexOf('EX');
        if (exIndex !== -1) seenTtls.push(args[exIndex + 1]);
        return redis.set(...args);
      },
    };
    const store = new QuestionsStore(recording as never);

    expect(await store.claimPersist('qs_corrupt', 'not-a-date')).toBe(true);
    expect(seenTtls).toHaveLength(1);
    expect(Number.isFinite(seenTtls[0] as number)).toBe(true);
  });

  // CONTRACT.md → "Image options": the extra option fields are additive and the
  // store is shape-agnostic (it JSON round-trips the pending record), so an
  // image set must survive create→get byte-for-byte — including a MIXED set.
  it('round-trips an image-option set (and its mixed text option) unchanged', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = imagePendingFixture();

    expect(await store.create(pending)).toBe(true);
    const read = await store.get(pending.questionSetId);
    expect(read).toEqual(pending);

    const options = read!.questions[0]!.options;
    expect(options[0]).toMatchObject({
      kind: 'image',
      imageUrl: 'https://images.unsplash.com/photo-1?w=1600',
      thumbUrl: 'https://images.unsplash.com/photo-1?w=400',
      alt: 'Croissants on a wooden counter in morning light',
      recommended: true,
    });
    // thumbUrl/alt are optional — an image option without them stays valid.
    expect(options[2]).toEqual({ id: 'c', kind: 'image', label: 'Storefront at dusk', imageUrl: 'https://images.unsplash.com/photo-3' });
    // Backward compatibility: every image option is still a usable text option.
    for (const o of options) {
      expect(typeof o.id).toBe('string');
      expect(o.label.length).toBeGreaterThan(0);
    }
    // The mixed plain-text option is untouched — no image fields invented.
    expect(options[3]).toEqual({ id: 'd', label: 'None of these' });
  });

  it('recommendedAnswers picks the recommended image option — the timeout default is unchanged', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = imagePendingFixture();
    await store.create(pending);

    const read = await store.get(pending.questionSetId);
    const timeout: AstraQuestionResolvedPayload = {
      questionSetId: pending.questionSetId,
      source: 'timeout',
      answers: recommendedAnswers(read!.questions),
    };
    expect(timeout.answers).toEqual([{ questionId: 'q1', optionIds: ['a'] }]);

    const { won, resolution } = await store.resolve(pending.questionSetId, timeout, pending.deadlineAt);
    expect(won).toBe(true);
    expect(await store.getResolution(pending.questionSetId)).toEqual(resolution);
  });

  it('expiredCandidates lists ids past their deadline; forgetIndexEntry removes them', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const past = pendingFixture({ questionSetId: 'qs_past', deadlineAt: new Date(Date.now() - 1000).toISOString() });
    const future = pendingFixture({ questionSetId: 'qs_future', deadlineAt: new Date(Date.now() + 60_000).toISOString() });
    await store.create(past);
    await store.create(future);

    const candidates = await store.expiredCandidates();
    expect(candidates).toContain('qs_past');
    expect(candidates).not.toContain('qs_future');

    await store.forgetIndexEntry('qs_past');
    expect(await store.expiredCandidates()).not.toContain('qs_past');
  });
});

/**
 * Per-project asked history. The mechanism behind "never ask the same thing
 * twice": every set written here is read back into the NEXT turn's gate prompt
 * so a refine cannot re-ask what the user already settled.
 *
 * Both methods swallow their own errors on purpose — a lost history costs a
 * repeated question, and that must never cost a run — which is exactly why the
 * fake Redis has to implement the list commands for real. Without that these
 * tests would pass against a store that does nothing.
 */
describe('QuestionsStore asked history', () => {
  it('reads back what was written, newest first', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);

    await store.rememberAsked('proj-1', ['Who is this for?', 'How bold should the motion be?']);
    expect(await store.recentAsked('proj-1')).toEqual([
      'How bold should the motion be?',
      'Who is this for?',
    ]);
  });

  it('accumulates across turns, most recent turn first', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);

    await store.rememberAsked('proj-1', ['First turn question?']);
    await store.rememberAsked('proj-1', ['Second turn question?']);
    expect(await store.recentAsked('proj-1')).toEqual([
      'Second turn question?',
      'First turn question?',
    ]);
  });

  it('keeps projects apart', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);

    await store.rememberAsked('proj-1', ['Only mine?']);
    expect(await store.recentAsked('proj-2')).toEqual([]);
  });

  it('caps the history so a long-lived project cannot grow it without bound', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);

    await store.rememberAsked(
      'proj-1',
      Array.from({ length: ASKED_HISTORY_MAX + 10 }, (_, i) => `Q${i}?`),
    );
    const got = await store.recentAsked('proj-1');
    expect(got).toHaveLength(ASKED_HISTORY_MAX);
    // Newest survive, oldest are dropped.
    expect(got[0]).toBe(`Q${ASKED_HISTORY_MAX + 9}?`);
  });

  it('ignores blank texts and a blank project id rather than storing noise', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);

    await store.rememberAsked('proj-1', ['   ', '']);
    expect(await store.recentAsked('proj-1')).toEqual([]);
    await store.rememberAsked('', ['Real question?']);
    expect(await store.recentAsked('')).toEqual([]);
  });

  it('degrades to "no history" when Redis is broken, never throws', async () => {
    const broken = {
      lpush: vi.fn().mockRejectedValue(new Error('down')),
      ltrim: vi.fn(),
      expire: vi.fn(),
      lrange: vi.fn().mockRejectedValue(new Error('down')),
    };
    const store = new QuestionsStore(broken as never, { warn: vi.fn() });

    await expect(store.rememberAsked('proj-1', ['Q?'])).resolves.toBeUndefined();
    await expect(store.recentAsked('proj-1')).resolves.toEqual([]);
  });
});
