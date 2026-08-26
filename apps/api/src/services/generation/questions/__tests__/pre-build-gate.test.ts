import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeRedis } from './fake-redis.js';

vi.mock('../ambiguity-gate.js', async () => {
  const actual = await vi.importActual<typeof import('../ambiguity-gate.js')>('../ambiguity-gate.js');
  return { ...actual, runAmbiguityGate: vi.fn() };
});

import { runPreBuildQuestionGate, waitForResolution } from '../pre-build-gate.js';
import { runAmbiguityGate } from '../ambiguity-gate.js';
import { QuestionsStore } from '../questions.store.js';

const runAmbiguityGateMock = vi.mocked(runAmbiguityGate);
import {
  DURABLE_EVENT_ASKED,
  DURABLE_EVENT_RESOLVED,
  WIRE_EVENT_ASKED,
  WIRE_EVENT_RESOLVED,
} from '../questions.types.js';

const OPENROUTER = { apiKey: 'k', model: 'm', timeoutMs: 10_000, appUrl: 'https://app.test' };
const QUESTIONS = [
  {
    id: 'q1',
    text: 'What feeling should this give visitors?',
    multiSelect: false,
    options: [
      { id: 'a', label: 'Warm and homely', recommended: true },
      { id: 'b', label: 'Modern and minimal' },
    ],
  },
];

describe('runPreBuildQuestionGate', () => {
  beforeEach(() => {
    runAmbiguityGateMock.mockReset();
  });

  it('is a no-op when the prompt is clear — no emission, empty suffix', async () => {
    runAmbiguityGateMock.mockResolvedValue({ clear: true });
    const { redis } = createFakeRedis();
    const emit = vi.fn();
    const result = await runPreBuildQuestionGate('a clear prompt', 'proj-1', 'gen-1', {
      redis: redis as never,
      openrouter: OPENROUTER,
      emitter: { emit },
      isCancelled: () => false,
    });
    expect(result).toEqual({ promptSuffix: '' });
    expect(emit).not.toHaveBeenCalled();
  });

  it('emits astra_question, then resolves via a simulated user answer and appends the suffix', async () => {
    runAmbiguityGateMock.mockResolvedValue({ clear: false, questions: QUESTIONS });
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const emitted: Array<{ wire: string; durable: string; payload: unknown }> = [];

    let questionSetId = '';
    const emit = vi.fn((wire: string, durable: string, payload: unknown) => {
      emitted.push({ wire, durable, payload });
      if (wire === WIRE_EVENT_ASKED) {
        questionSetId = (payload as { questionSetId: string }).questionSetId;
        // Simulate the answers HTTP endpoint resolving it a moment later.
        void store.resolve(
          questionSetId,
          { questionSetId, source: 'user', answers: [{ questionId: 'q1', optionIds: ['b'] }] },
          (payload as { deadlineAt: string }).deadlineAt,
        );
      }
    });

    const result = await runPreBuildQuestionGate('an ambiguous prompt', 'proj-1', 'gen-1', {
      redis: redis as never,
      openrouter: OPENROUTER,
      emitter: { emit },
      isCancelled: () => false,
    });

    expect(emitted[0]).toMatchObject({ wire: WIRE_EVENT_ASKED, durable: DURABLE_EVENT_ASKED });
    expect(emitted[1]).toMatchObject({ wire: WIRE_EVENT_RESOLVED, durable: DURABLE_EVENT_RESOLVED });
    const resolvedPayload = emitted[1]!.payload as { source: string; answers: unknown[] };
    expect(resolvedPayload.source).toBe('user');
    expect(result.promptSuffix).toContain('USER PREFERENCES');
    expect(result.promptSuffix).toContain('Modern and minimal');
    expect(result.questionSetId).toBe(questionSetId);
  }, 10_000);

  it('resolves as timeout when isCancelled() flips true (user Stop)', async () => {
    runAmbiguityGateMock.mockResolvedValue({ clear: false, questions: QUESTIONS });
    const { redis } = createFakeRedis();
    const emitted: Array<{ wire: string; payload: unknown }> = [];
    let cancelled = false;
    const emit = vi.fn((wire: string, _durable: string, payload: unknown) => {
      emitted.push({ wire, payload });
      if (wire === WIRE_EVENT_ASKED) cancelled = true; // cancel right after asking
    });

    const result = await runPreBuildQuestionGate('an ambiguous prompt', 'proj-1', 'gen-1', {
      redis: redis as never,
      openrouter: OPENROUTER,
      emitter: { emit },
      isCancelled: () => cancelled,
    });

    const resolvedPayload = emitted[1]!.payload as { source: string };
    expect(resolvedPayload.source).toBe('timeout');
    expect(result.promptSuffix).toContain('Warm and homely'); // recommended option
  }, 10_000);

  // A corrupt/truncated `deadlineAt` in Redis makes deadlineMs NaN, and NaN
  // poisons BOTH loop exits: `Date.now() >= NaN` is false forever and the
  // backoff computes NaN, which setTimeout floors to ~1ms. The old loop span at
  // ~1000 Redis reads/sec for the life of the process. It must resolve at once.
  it('waitForResolution returns the timeout resolution for an unparseable deadlineAt', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const pending = {
      questionSetId: 'qs_corrupt',
      projectId: 'proj-1',
      generationId: 'gen-1',
      phase: 'pre_build' as const,
      deadlineAt: 'garbage-not-a-date',
      questions: QUESTIONS,
      createdAt: new Date().toISOString(),
    };

    const startedAt = Date.now();
    const resolution = await waitForResolution(store, pending, () => false);

    expect(resolution.source).toBe('timeout');
    expect(resolution.questionSetId).toBe('qs_corrupt');
    // The recommended answers — exactly what a real deadline miss would give.
    expect(resolution.answers).toEqual([{ questionId: 'q1', optionIds: ['a'] }]);
    // "Immediately": no spinning, no waiting out a deadline that never arrives.
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  }, 5_000);

  it('fails open (empty suffix, no throw) when the ambiguity gate itself throws', async () => {
    runAmbiguityGateMock.mockRejectedValue(new Error('boom'));
    const { redis } = createFakeRedis();
    const emit = vi.fn();
    const result = await runPreBuildQuestionGate('a prompt', 'proj-1', 'gen-1', {
      redis: redis as never,
      openrouter: OPENROUTER,
      emitter: { emit },
      isCancelled: () => false,
    });
    expect(result).toEqual({ promptSuffix: '' });
  });
});

/**
 * The no-repeat loop, end to end. The gate WRITES what it asked and READS it
 * back on the next turn — one broken half and the user gets asked the same
 * thing every time they refine, which is the failure this feature is judged on.
 */
describe('runPreBuildQuestionGate — asked history round trip', () => {
  beforeEach(() => {
    runAmbiguityGateMock.mockReset();
  });

  const deps = (
    redis: unknown,
  ): Parameters<typeof runPreBuildQuestionGate>[3] => ({
    redis: redis as never,
    openrouter: OPENROUTER,
    emitter: { emit: vi.fn() },
    isCancelled: () => false,
  });

  it('hands the NEXT turn what the previous turn asked', async () => {
    runAmbiguityGateMock.mockResolvedValue({ clear: false, questions: QUESTIONS });
    const { redis } = createFakeRedis();

    // Turn one asks. It is resolved by the deadline path (isCancelled true ⇒
    // resolve immediately with the recommended answers) so the test doesn't wait.
    await runPreBuildQuestionGate('a bakery site', 'proj-1', 'gen-1', {
      ...deps(redis),
      isCancelled: () => true,
    });

    // Turn two: whatever the gate is called with must carry turn one's question.
    runAmbiguityGateMock.mockResolvedValue({ clear: true });
    await runPreBuildQuestionGate('make the hero bolder', 'proj-1', 'gen-2', deps(redis));

    const ctx = runAmbiguityGateMock.mock.calls[1]![3];
    expect(ctx?.previouslyAsked).toContain('What feeling should this give visitors?');
  });

  it('keeps one project history out of another', async () => {
    runAmbiguityGateMock.mockResolvedValue({ clear: false, questions: QUESTIONS });
    const { redis } = createFakeRedis();

    await runPreBuildQuestionGate('a bakery site', 'proj-1', 'gen-1', {
      ...deps(redis),
      isCancelled: () => true,
    });

    runAmbiguityGateMock.mockResolvedValue({ clear: true });
    await runPreBuildQuestionGate('a different build', 'proj-2', 'gen-2', deps(redis));

    expect(runAmbiguityGateMock.mock.calls[1]![3]?.previouslyAsked).toEqual([]);
  });

  it('forwards the caller context alongside the history', async () => {
    runAmbiguityGateMock.mockResolvedValue({ clear: true });
    const { redis } = createFakeRedis();

    await runPreBuildQuestionGate('a bakery site', 'proj-1', 'gen-1', {
      ...deps(redis),
      context: { motionLevel: '3d', filmAlreadyRequested: true },
    });

    expect(runAmbiguityGateMock.mock.calls[0]![3]).toMatchObject({
      motionLevel: '3d',
      filmAlreadyRequested: true,
      previouslyAsked: [],
    });
  });

  it('records the question even when the user abandons the run', async () => {
    // The abandoned run is precisely the one whose question must not come back
    // unchanged, so the write happens BEFORE the block on the answer.
    runAmbiguityGateMock.mockResolvedValue({ clear: false, questions: QUESTIONS });
    const { redis } = createFakeRedis();

    await runPreBuildQuestionGate('a bakery site', 'proj-1', 'gen-1', {
      ...deps(redis),
      isCancelled: () => true,
    });

    const store = new QuestionsStore(redis as never);
    expect(await store.recentAsked('proj-1')).toEqual([
      'What feeling should this give visitors?',
    ]);
  });
});
