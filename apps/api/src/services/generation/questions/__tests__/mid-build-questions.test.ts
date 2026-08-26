/**
 * Mid-build questions — Astra asking the user something it could not work out.
 *
 * `phase: 'mid_build'` sat in the contract, the DTOs, the store and the
 * frontend renderer with NO producer behind it. These pin the producer, and in
 * particular the two ways it could hurt rather than help:
 *
 *   1. STALLING A FINISHED BUILD. Every failure path — no file, unreadable
 *      file, malformed JSON, a hallucinated shape, Redis down, a user who never
 *      answers — must resolve to "no suffix" and let the audit turn run.
 *   2. ASKING AGAIN. A file left behind would re-ask on the next turn and after
 *      every resume, which is the exact "repetitive questions" failure the
 *      feature was asked to avoid.
 */
import { describe, it, expect, vi } from 'vitest';

import { createFakeRedis } from './fake-redis.js';
import {
  MID_BUILD_QUESTIONS_MAX_BYTES,
  parseMidBuildQuestions,
  runMidBuildQuestionGate,
} from '../mid-build-questions.js';
import {
  buildDataIntentQuestion,
  dataIntentNeedsDatabase,
  readDataIntentMode,
} from '../data-intent.js';
import { QuestionsStore } from '../questions.store.js';
import { WIRE_EVENT_ASKED, WIRE_EVENT_RESOLVED } from '../questions.types.js';

const VALID = JSON.stringify({
  questions: [
    {
      id: 'q1',
      text: 'Should the gallery show prices?',
      multiSelect: false,
      options: [
        { id: 'a', label: 'Yes, show prices', recommended: true },
        { id: 'b', label: 'No, enquire only' },
      ],
    },
  ],
});

/**
 * False once, true thereafter.
 *
 * The gate checks `isCancelled()` BEFORE creating the set (a run that is
 * already stopping must not open a question), then again inside the wait loop.
 * A flat `true` would therefore return before asking anything — so the set is
 * created, and the first wait iteration resolves it to the recommended answers.
 * No test waits out the 5-minute deadline.
 */
function cancelAfterOpening(): () => boolean {
  let calls = 0;
  return () => calls++ > 0;
}

function deps(
  over: Partial<Parameters<typeof runMidBuildQuestionGate>[2]> = {},
): Parameters<typeof runMidBuildQuestionGate>[2] {
  const { redis } = createFakeRedis();
  return {
    redis: redis as never,
    emitter: { emit: vi.fn() },
    isCancelled: cancelAfterOpening(),
    readQuestionsFile: () => Promise.resolve(VALID),
    deleteQuestionsFile: () => Promise.resolve(),
    ...over,
  };
}

describe('parseMidBuildQuestions', () => {
  it('accepts the documented { questions: [...] } shape', () => {
    expect(parseMidBuildQuestions(VALID)).toHaveLength(1);
  });

  it('accepts a bare array — a model being clear, not wrong', () => {
    const parsed = JSON.parse(VALID) as { questions: unknown[] };
    expect(parseMidBuildQuestions(JSON.stringify(parsed.questions))).toHaveLength(1);
  });

  it('allows a SINGLE question, unlike the pre-build gate', () => {
    // A model that stopped to ask one pointed thing has earned it.
    expect(parseMidBuildQuestions(VALID)).toHaveLength(1);
  });

  it('rejects a question with fewer than two real options', () => {
    const oneOption = JSON.stringify({
      questions: [{ id: 'q1', text: 'Prices?', options: [{ id: 'a', label: 'Yes' }] }],
    });
    expect(() => parseMidBuildQuestions(oneOption)).toThrow();
  });

  it('rejects junk rather than passing a hallucinated shape to the frontend', () => {
    expect(() => parseMidBuildQuestions('not json')).toThrow();
    expect(() => parseMidBuildQuestions('{"questions":"soon"}')).toThrow();
    expect(() => parseMidBuildQuestions('{}')).toThrow();
  });
});

describe('runMidBuildQuestionGate', () => {
  it('asks, resolves, and returns a prompt suffix', async () => {
    const emit = vi.fn();
    const result = await runMidBuildQuestionGate('proj-1', 'gen-1', deps({ emitter: { emit } }));

    expect(result.promptSuffix).not.toBe('');
    expect(result.questionSetId).toBeTruthy();
    const events = (emit.mock.calls as unknown[][]).map((c) => c[0] as string);
    expect(events).toContain(WIRE_EVENT_ASKED);
    expect(events).toContain(WIRE_EVENT_RESOLVED);
  });

  it('emits the set under phase mid_build — the half that had no producer', async () => {
    const emit = vi.fn();
    await runMidBuildQuestionGate('proj-1', 'gen-1', deps({ emitter: { emit } }));

    const asked = (emit.mock.calls as unknown[][]).find((c) => c[0] === WIRE_EVENT_ASKED);
    expect((asked?.[2] as { phase: string } | undefined)?.phase).toBe('mid_build');
  });

  it('is a silent no-op when the model wrote no file — the normal outcome', async () => {
    const emit = vi.fn();
    const result = await runMidBuildQuestionGate(
      'proj-1',
      'gen-1',
      deps({ readQuestionsFile: () => Promise.resolve(null), emitter: { emit } }),
    );
    expect(result.promptSuffix).toBe('');
    expect(emit).not.toHaveBeenCalled();
  });

  it('DELETES the file on every path, so nothing is ever re-asked', async () => {
    for (const read of [
      () => Promise.resolve(VALID),
      () => Promise.resolve('not json'),
      () => Promise.resolve(null),
      () => Promise.reject(new Error('exec failed')),
    ]) {
      const deleteQuestionsFile = vi.fn(() => Promise.resolve());
      await runMidBuildQuestionGate(
        'proj-1',
        'gen-1',
        deps({ readQuestionsFile: read, deleteQuestionsFile }),
      );
      expect(deleteQuestionsFile).toHaveBeenCalled();
    }
  });

  it('refuses an oversized file rather than parsing a runaway write', async () => {
    const huge = 'x'.repeat(MID_BUILD_QUESTIONS_MAX_BYTES + 1);
    const result = await runMidBuildQuestionGate(
      'proj-1',
      'gen-1',
      deps({ readQuestionsFile: () => Promise.resolve(huge) }),
    );
    expect(result.promptSuffix).toBe('');
  });

  it('fails open when the file cannot be read', async () => {
    const result = await runMidBuildQuestionGate(
      'proj-1',
      'gen-1',
      deps({ readQuestionsFile: () => Promise.reject(new Error('container gone')) }),
    );
    expect(result.promptSuffix).toBe('');
  });

  it('fails open when Redis is down — a finished build must still ship', async () => {
    const broken = {
      set: vi.fn().mockRejectedValue(new Error('down')),
      zadd: vi.fn().mockRejectedValue(new Error('down')),
      get: vi.fn().mockRejectedValue(new Error('down')),
      lpush: vi.fn().mockRejectedValue(new Error('down')),
      ltrim: vi.fn(),
      expire: vi.fn(),
      lrange: vi.fn().mockRejectedValue(new Error('down')),
    };
    const result = await runMidBuildQuestionGate(
      'proj-1',
      'gen-1',
      deps({ redis: broken as never, log: { info: vi.fn(), warn: vi.fn() } }),
    );
    expect(result.promptSuffix).toBe('');
  });

  it('does not open a question on a run that is already cancelling', async () => {
    // Asking someone to answer a build they just stopped is noise.
    const emit = vi.fn();
    const result = await runMidBuildQuestionGate(
      'proj-1',
      'gen-1',
      deps({ isCancelled: () => true, emitter: { emit } }),
    );
    expect(result.promptSuffix).toBe('');
    expect(emit).not.toHaveBeenCalled();
  });

  it('records what it asked, so the next turn does not repeat it', async () => {
    const { redis } = createFakeRedis();
    await runMidBuildQuestionGate('proj-1', 'gen-1', deps({ redis: redis as never }));

    const store = new QuestionsStore(redis as never);
    expect(await store.recentAsked('proj-1')).toEqual(['Should the gallery show prices?']);
  });
});

/**
 * I-2 — the answer has to reach something that can ACT on it.
 *
 * The data-intent question is answerable at two moments and only one of them
 * used to count. `needsDatabase` is read at template staging (+19s); a form the
 * MODEL invented is only detectable once the model has run (+18 min on gen
 * c9e7ee62). So "save my submissions" arrived as prose appended to the audit
 * turn's prompt, addressed to a model standing in a workspace with no database
 * and no way to get one — it hand-rolled a file write, which errored.
 *
 * The gate now returns the resolved answers as well as the prose, which is what
 * lets the pipeline stage the backend before that turn instead of describing
 * one. Without this passthrough there is no seam and the fix is impossible.
 */
describe('runMidBuildQuestionGate — resolved answers reach the caller', () => {
  it('returns the answers, not only the prompt suffix', async () => {
    const result = await runMidBuildQuestionGate('proj-1', 'gen-1', deps());

    expect(result.answers).toBeDefined();
    expect(result.answers).toHaveLength(1);
    expect(result.answers?.[0]?.questionId).toBe('q1');
    expect(result.answers?.[0]?.optionIds).toEqual(['a']);
  });

  it('reads a HOST data-intent answer back as a scaffold decision', async () => {
    // The exact shape the pipeline consumes: the host question rides the same
    // set, and the recommended option ('database') is what an unanswered card
    // resolves to — the answer that must now materialise a backend.
    const result = await runMidBuildQuestionGate(
      'proj-1',
      'gen-1',
      deps({ readQuestionsFile: () => Promise.resolve(null) }),
      [buildDataIntentQuestion()],
    );

    const mode = readDataIntentMode(result.answers ?? []);
    expect(mode).toBe('database');
    expect(dataIntentNeedsDatabase(mode)).toBe(true);
  });

  it('carries no answers when nothing was asked', async () => {
    const result = await runMidBuildQuestionGate(
      'proj-1',
      'gen-1',
      deps({ readQuestionsFile: () => Promise.resolve(null) }),
    );
    expect(result.answers ?? []).toEqual([]);
  });
});
