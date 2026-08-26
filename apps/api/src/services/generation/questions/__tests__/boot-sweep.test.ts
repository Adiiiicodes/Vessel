import { describe, it, expect, vi } from 'vitest';
import { createFakeRedis } from './fake-redis.js';
import { sweepExpiredQuestionSets } from '../boot-sweep.js';
import { QuestionsStore } from '../questions.store.js';
import type { PendingQuestionSet } from '../questions.types.js';

function pendingFixture(overrides: Partial<PendingQuestionSet> = {}): PendingQuestionSet {
  return {
    questionSetId: 'qs_expired',
    projectId: 'proj-1',
    generationId: 'gen-1',
    phase: 'pre_build',
    deadlineAt: new Date(Date.now() - 60_000).toISOString(), // already past
    questions: [
      {
        id: 'q1',
        text: 'Vibe?',
        multiSelect: false,
        options: [
          { id: 'a', label: 'Warm', recommended: true },
          { id: 'b', label: 'Modern' },
        ],
      },
    ],
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('sweepExpiredQuestionSets', () => {
  it('resolves an expired unresolved set as timeout and persists it durably exactly once', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = pendingFixture();
    await store.create(pending);

    const calls: Array<[string, string, string]> = [];
    const record = vi.fn((projectId: string, eventName: string, wireRecord: string) => {
      calls.push([projectId, eventName, wireRecord]);
    });
    const result = await sweepExpiredQuestionSets({
      redis: redis as never,
      eventStore: { record },
    });

    expect(result).toEqual({ candidates: 1, swept: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe(pending.projectId);
    expect(calls[0]![1]).toBe('question_resolved');
    expect(calls[0]![2]).toContain('event: astra_question_resolved');
    const resolution = await store.getResolution(pending.questionSetId);
    expect(resolution).toMatchObject({ source: 'timeout' });

    // Index entry cleaned up.
    expect(await store.expiredCandidates()).toEqual([]);
  });

  it('does not double-persist a set the boot sweep or the normal flow already claimed', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = pendingFixture({ questionSetId: 'qs_already' });
    await store.create(pending);
    // Simulate: already resolved AND already persisted by the normal flow
    // before the process restarted.
    await store.resolve(
      pending.questionSetId,
      { questionSetId: pending.questionSetId, source: 'user', answers: [{ questionId: 'q1', optionIds: ['b'] }] },
      pending.deadlineAt,
    );
    await store.claimPersist(pending.questionSetId, pending.deadlineAt);

    const record = vi.fn();
    const result = await sweepExpiredQuestionSets({ redis: redis as never, eventStore: { record } });

    expect(result).toEqual({ candidates: 1, swept: 0 });
    expect(record).not.toHaveBeenCalled();
  });

  it('is a no-op with nothing expired', async () => {
    const { redis } = createFakeRedis();
    const record = vi.fn();
    const result = await sweepExpiredQuestionSets({ redis: redis as never, eventStore: { record } });
    expect(result).toEqual({ candidates: 0, swept: 0 });
  });
});
