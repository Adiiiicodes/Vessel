// Unit tests for askImageChoice — the blocking "pick one of these photos"
// question. Uses the same in-memory fake Redis the other questions tests use and
// resolves the set from inside the emitter callback, exactly the way the answers
// HTTP endpoint would.

import { describe, it, expect, vi } from 'vitest';
import { createFakeRedis } from './fake-redis.js';
import {
  askImageChoice,
  buildImageChoiceQuestion,
  humanizeCandidateLabel,
  normalizeQuestionSubject,
  IMAGE_CHOICE_QUESTION_ID,
} from '../image-choice.js';
import { QuestionsStore } from '../questions.store.js';
import {
  DURABLE_EVENT_ASKED,
  DURABLE_EVENT_RESOLVED,
  QUESTION_DEADLINE_MS,
  WIRE_EVENT_ASKED,
  WIRE_EVENT_RESOLVED,
  type AstraQuestionPayload,
} from '../questions.types.js';
import type { UnsplashPhoto } from '../../../images/unsplash.client.js';

function photo(id: string, alt = `alt for ${id}`): UnsplashPhoto {
  return {
    id,
    url: `https://images.unsplash.com/photo-${id}?w=1080`,
    thumbUrl: `https://images.unsplash.com/photo-${id}?w=400`,
    fullUrl: `https://images.unsplash.com/photo-${id}?w=1920`,
    alt,
    width: 4000,
    height: 3000,
    photographer: 'Jane Doe',
    photographerUrl: 'https://unsplash.com/@jane',
    downloadLocation: `https://api.unsplash.com/photos/${id}/download`,
    attribution: 'Photo by Jane Doe on Unsplash',
  };
}

const CANDIDATES = [photo('a'), photo('b'), photo('c'), photo('d')];

/** A caller-supplied logger that blows up on every call — nothing may depend on it. */
const THROWING_LOG = {
  info: (): never => {
    throw new Error('logger down');
  },
  warn: (): never => {
    throw new Error('logger down');
  },
};

describe('humanizeCandidateLabel()', () => {
  it('capitalises and keeps a short alt as-is', () => {
    expect(humanizeCandidateLabel('a slice of pizza', 0)).toBe('A slice of pizza');
  });

  it('falls back to "Option N" for a missing or blank alt', () => {
    expect(humanizeCandidateLabel(undefined, 0)).toBe('Option 1');
    expect(humanizeCandidateLabel('   ', 2)).toBe('Option 3');
  });

  it('truncates a long alt on a word boundary near 60 chars', () => {
    const long =
      'an extremely long photo description that goes on well past sixty characters of text';
    const label = humanizeCandidateLabel(long, 0);
    expect(label.length).toBeLessThanOrEqual(62);
    expect(label.endsWith('…')).toBe(true);
    expect(label).not.toContain('  ');
  });
});

/**
 * THE GRAMMAR FIX. `subject` is a free-text noun phrase written by the media
 * classifier ("a person performing a traditional craft"), and the old template
 * dropped it straight after a possessive — "Which image should drive your a
 * person performing a traditional craft?". Live feedback caught it. Two changes
 * fix it together: the article comes off here, and the phrase now sits after an
 * em dash rather than after "your" (see the question-text tests below), which is
 * what makes the sentence hold for phrases no normalisation could rescue.
 */
describe('normalizeQuestionSubject()', () => {
  it('strips ONE leading article, in any case', () => {
    expect(normalizeQuestionSubject('a person performing a traditional craft')).toBe(
      'person performing a traditional craft',
    );
    expect(normalizeQuestionSubject('An espresso machine')).toBe('espresso machine');
    expect(normalizeQuestionSubject('The lathe cutting a bearing race')).toBe(
      'lathe cutting a bearing race',
    );
    // Only the LEADING one — the articles inside the phrase are load-bearing.
    expect(normalizeQuestionSubject('a chef plating a dish')).toBe('chef plating a dish');
  });

  it('leaves a phrase that does not start with an article alone', () => {
    expect(normalizeQuestionSubject('close-up of steam rising off a flat white')).toBe(
      'close-up of steam rising off a flat white',
    );
    // "another" starts with "an" but is not the article — the \s+ is what says so.
    expect(normalizeQuestionSubject('another angle on the workshop')).toBe(
      'another angle on the workshop',
    );
    // …and neither is "theatre".
    expect(normalizeQuestionSubject('theatre lit from the wings')).toBe(
      'theatre lit from the wings',
    );
  });

  it('keeps capitalisation — a lowercased place or brand name would be a defect', () => {
    // "Tokyo at night" and "Chrome espresso machine" are the same shape, and no
    // dictionary is available here. After an em dash a capital reads fine, so
    // the safe move is to leave it.
    expect(normalizeQuestionSubject('Tokyo at night')).toBe('Tokyo at night');
    expect(normalizeQuestionSubject('the McLaren on a wet track')).toBe('McLaren on a wet track');
  });

  it('collapses whitespace and drops trailing sentence punctuation', () => {
    expect(normalizeQuestionSubject(' a  chef\nplating   a dish. ')).toBe('chef plating a dish');
    expect(normalizeQuestionSubject('a workshop —')).toBe('workshop');
  });

  it('returns empty for nothing usable, and never strips a phrase to nothing', () => {
    expect(normalizeQuestionSubject('')).toBe('');
    expect(normalizeQuestionSubject('   ')).toBe('');
    expect(normalizeQuestionSubject(undefined as unknown as string)).toBe('');
    // An article-only subject keeps the original rather than vanishing.
    expect(normalizeQuestionSubject('the')).toBe('the');
    expect(normalizeQuestionSubject('...')).toBe('...');
  });

  it('bounds a runaway subject on a word boundary', () => {
    const long = `a ${'workshop bench '.repeat(20)}`;
    const out = normalizeQuestionSubject(long);
    expect(out.length).toBeLessThanOrEqual(80);
    expect(out.endsWith(' ')).toBe(false);
    // No half-word left glued to the template's full stop.
    expect(out.endsWith('bench') || out.endsWith('workshop')).toBe(true);
  });
});

describe('buildImageChoiceQuestion()', () => {
  it('marks the first candidate recommended and carries the image fields', () => {
    const q = buildImageChoiceQuestion(CANDIDATES, 'a chrome espresso machine on a cafe counter');
    expect(q.id).toBe(IMAGE_CHOICE_QUESTION_ID);
    expect(q.text).toBe(
      'Pick the image for your scroll-video hero — chrome espresso machine on a cafe counter.',
    );
    expect(q.multiSelect).toBe(false);
    expect(q.options).toHaveLength(4);
    expect(q.options.filter((o) => o.recommended)).toHaveLength(1);
    expect(q.options[0]!.recommended).toBe(true);
    for (const [i, option] of q.options.entries()) {
      expect(option.id).toBe(`img_${i + 1}`);
      expect(option.kind).toBe('image');
      expect(option.imageUrl).toBe(CANDIDATES[i]!.url);
      expect(option.thumbUrl).toBe(CANDIDATES[i]!.thumbUrl);
      expect(option.alt).toBe(CANDIDATES[i]!.alt);
      expect(option.description).toBe(CANDIDATES[i]!.attribution);
      expect(option.label.length).toBeGreaterThan(0);
    }
  });

  // Unsplash's API guidelines require the photographer credit wherever the
  // photo is shown, and the picker grid IS such a place. `description` is the
  // field the frontend card already renders, so this needs no wire change.
  it('carries the photographer credit as the option description', () => {
    const q = buildImageChoiceQuestion(
      [
        { ...photo('a'), attribution: 'Photo by Ansel Adams on Unsplash' },
        { ...photo('b'), attribution: 'Photo by Vivian Maier on Unsplash' },
      ],
      'hero',
    );
    expect(q.options.map((o) => o.description)).toEqual([
      'Photo by Ansel Adams on Unsplash',
      'Photo by Vivian Maier on Unsplash',
    ]);
  });

  it('omits the description rather than emitting an empty credit line', () => {
    const q = buildImageChoiceQuestion(
      [
        { ...photo('a'), attribution: '' },
        { ...photo('b'), attribution: '   ' },
      ],
      'hero',
    );
    expect(q.options[0]!.description).toBeUndefined();
    expect(q.options[1]!.description).toBeUndefined();
  });

  it('bounds the description and the alt — both are arbitrary upstream text', () => {
    const longName = 'Bartholomew'.repeat(20); // 220 chars, unbroken
    const longAlt = 'a very detailed photo description that keeps going '.repeat(6);
    const q = buildImageChoiceQuestion(
      [
        { ...photo('a', longAlt), attribution: `Photo by ${longName} on Unsplash` },
        photo('b'),
      ],
      'hero',
    );
    const option = q.options[0]!;
    // Caps hold even for text with no usable word boundary near the cut.
    expect(option.description!.length).toBeLessThanOrEqual(101);
    expect(option.description!.endsWith('…')).toBe(true);
    expect(option.alt!.length).toBeLessThanOrEqual(121);
    expect(option.alt!.endsWith('…')).toBe(true);
    // …and alt still gets more room than the grid caption.
    expect(option.alt!.length).toBeGreaterThan(option.label.length);
    expect(option.alt).not.toContain('  ');
  });

  it('collapses whitespace in alt the same way it does in the label', () => {
    const q = buildImageChoiceQuestion(
      [photo('a', ' a  cat\non   a   mat '), photo('b')],
      'hero',
    );
    expect(q.options[0]!.alt).toBe('a cat on a mat');
  });

  /**
   * The bug the shape change fixes: an article-led subject after a possessive.
   * "…should drive your a person performing a traditional craft?" shipped.
   */
  it('never wedges an article-led subject after a possessive', () => {
    const q = buildImageChoiceQuestion(CANDIDATES, 'a person performing a traditional craft');
    expect(q.text).toBe(
      'Pick the image for your scroll-video hero — person performing a traditional craft.',
    );
    expect(q.text).not.toContain('your a ');
  });

  it('stays grammatical for subject phrases no normalisation could rescue', () => {
    // The em dash is what buys this: a prepositional phrase, a gerund and a
    // bare proper noun all read correctly after it.
    expect(buildImageChoiceQuestion(CANDIDATES, 'close-up of steam rising off a flat white').text)
      .toBe('Pick the image for your scroll-video hero — close-up of steam rising off a flat white.');
    expect(buildImageChoiceQuestion(CANDIDATES, 'running at dawn on a coastal road').text).toBe(
      'Pick the image for your scroll-video hero — running at dawn on a coastal road.',
    );
    expect(buildImageChoiceQuestion(CANDIDATES, 'Tokyo at night').text).toBe(
      'Pick the image for your scroll-video hero — Tokyo at night.',
    );
  });

  it('drops the subject clause entirely when none is given', () => {
    expect(buildImageChoiceQuestion(CANDIDATES, '  ').text).toBe(
      'Pick the image for your scroll-video hero.',
    );
    expect(buildImageChoiceQuestion(CANDIDATES, undefined as unknown as string).text).toBe(
      'Pick the image for your scroll-video hero.',
    );
  });

  it('sanitises a multi-line / runaway subject and caps the option count at 4', () => {
    const q = buildImageChoiceQuestion(
      [...CANDIDATES, photo('e'), photo('f')],
      `hero\n\nvideo   ${'x'.repeat(200)}`,
    );
    expect(q.options).toHaveLength(4);
    expect(q.text).not.toContain('\n');
    expect(q.text.length).toBeLessThan(130);
  });

  it('never emits an empty alt — it falls back to the label', () => {
    const q = buildImageChoiceQuestion([photo('a', '  '), photo('b', '')], 'hero');
    expect(q.options.map((o) => o.alt)).toEqual(['Option 1', 'Option 2']);
    expect(q.options.map((o) => o.label)).toEqual(['Option 1', 'Option 2']);
  });
});

describe('askImageChoice()', () => {
  const base = {
    projectId: 'proj-1',
    generationId: 'gen-1' as string | null,
    subject: 'scroll video hero',
  };

  it('returns null and emits nothing with fewer than 2 candidates', async () => {
    const { redis } = createFakeRedis();
    const emit = vi.fn();
    for (const candidates of [[], [photo('a')]]) {
      const out = await askImageChoice({
        ...base,
        candidates,
        redis: redis as never,
        emitter: { emit },
        isCancelled: () => false,
      });
      expect(out).toBeNull();
    }
    expect(emit).not.toHaveBeenCalled();
  });

  it('asks, then maps a user answer back to the right candidate (both events once)', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const emitted: Array<{ wire: string; durable: string; payload: unknown }> = [];

    const emit = vi.fn((wire: string, durable: string, payload: unknown) => {
      emitted.push({ wire, durable, payload });
      if (wire === WIRE_EVENT_ASKED) {
        const asked = payload as AstraQuestionPayload;
        // The answers HTTP endpoint resolving it a moment later: user picks #3.
        void store.resolve(
          asked.questionSetId,
          {
            questionSetId: asked.questionSetId,
            source: 'user',
            answers: [{ questionId: IMAGE_CHOICE_QUESTION_ID, optionIds: ['img_3'] }],
          },
          asked.deadlineAt,
        );
      }
    });

    const out = await askImageChoice({
      ...base,
      candidates: CANDIDATES,
      redis: redis as never,
      emitter: { emit },
      isCancelled: () => false,
    });

    expect(out).not.toBeNull();
    expect(out!.chosen.id).toBe('c');
    expect(out!.source).toBe('user');

    expect(emitted.filter((e) => e.wire === WIRE_EVENT_ASKED)).toHaveLength(1);
    expect(emitted.filter((e) => e.wire === WIRE_EVENT_RESOLVED)).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ wire: WIRE_EVENT_ASKED, durable: DURABLE_EVENT_ASKED });
    expect(emitted[1]).toMatchObject({ wire: WIRE_EVENT_RESOLVED, durable: DURABLE_EVENT_RESOLVED });

    const asked = emitted[0]!.payload as AstraQuestionPayload;
    expect(asked.phase).toBe('pre_build');
    expect(asked.questions).toHaveLength(1);
    expect(asked.questions[0]!.options[2]!.imageUrl).toBe(CANDIDATES[2]!.url);
    const deadlineIn = new Date(asked.deadlineAt).getTime() - Date.now();
    expect(deadlineIn).toBeGreaterThan(QUESTION_DEADLINE_MS - 60_000);
    expect(deadlineIn).toBeLessThanOrEqual(QUESTION_DEADLINE_MS);
  }, 15_000);

  it('resolves to the recommended candidate with source "timeout" when cancelled', async () => {
    const { redis } = createFakeRedis();
    const emitted: Array<{ wire: string; payload: unknown }> = [];
    let cancelled = false;
    const emit = vi.fn((wire: string, _durable: string, payload: unknown) => {
      emitted.push({ wire, payload });
      if (wire === WIRE_EVENT_ASKED) cancelled = true;
    });

    const out = await askImageChoice({
      ...base,
      candidates: CANDIDATES,
      redis: redis as never,
      emitter: { emit },
      isCancelled: () => cancelled,
    });

    expect(out).toEqual({ chosen: CANDIDATES[0], source: 'timeout' });
    expect((emitted[1]!.payload as { source: string }).source).toBe('timeout');
    expect(emitted).toHaveLength(2);
  }, 15_000);

  it('falls back to the recommended candidate when the answer is unmappable', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const emit = vi.fn((wire: string, _durable: string, payload: unknown) => {
      if (wire !== WIRE_EVENT_ASKED) return;
      const asked = payload as AstraQuestionPayload;
      void store.resolve(
        asked.questionSetId,
        {
          questionSetId: asked.questionSetId,
          source: 'user',
          answers: [{ questionId: IMAGE_CHOICE_QUESTION_ID, optionIds: ['img_99'] }],
        },
        asked.deadlineAt,
      );
    });

    const out = await askImageChoice({
      ...base,
      candidates: CANDIDATES,
      redis: redis as never,
      emitter: { emit },
      isCancelled: () => false,
    });
    expect(out!.chosen.id).toBe('a');
    expect(out!.source).toBe('user');
  }, 15_000);

  it('uses the recommended candidate WITHOUT asking when the pending set cannot be persisted', async () => {
    const redis = {
      get: async () => null,
      set: async () => {
        throw new Error('redis down');
      },
      zadd: async () => {
        throw new Error('redis down');
      },
    };
    const emit = vi.fn();
    const out = await askImageChoice({
      ...base,
      candidates: CANDIDATES,
      redis: redis as never,
      emitter: { emit },
      isCancelled: () => false,
    });
    expect(out).toEqual({ chosen: CANDIDATES[0], source: 'timeout' });
    expect(emit).not.toHaveBeenCalled();
  });

  it('returns null when something throws (isCancelled blows up) — never rethrows', async () => {
    const { redis } = createFakeRedis();
    const emit = vi.fn();
    const out = await askImageChoice({
      ...base,
      candidates: CANDIDATES,
      redis: redis as never,
      // A logger that throws inside the catch handler would escape the whole
      // function — the "never throws" contract has to survive that too.
      log: THROWING_LOG,
      emitter: { emit },
      isCancelled: () => {
        throw new Error('boom');
      },
    });
    expect(out).toBeNull();
  });

  it('survives a caller-supplied logger that throws on every call', async () => {
    const { redis } = createFakeRedis();
    let cancelled = false;
    const emit = vi.fn(() => {
      cancelled = true;
    });
    const out = await askImageChoice({
      ...base,
      candidates: CANDIDATES,
      redis: redis as never,
      log: THROWING_LOG,
      emitter: { emit },
      isCancelled: () => cancelled,
    });
    expect(out).toEqual({ chosen: CANDIDATES[0], source: 'timeout' });
  }, 15_000);

  it('normalises an unrecognised resolution source to "timeout"', async () => {
    const { redis } = createFakeRedis();
    const store = new QuestionsStore(redis as never);
    const emit = vi.fn((wire: string, _durable: string, payload: unknown) => {
      if (wire !== WIRE_EVENT_ASKED) return;
      const asked = payload as AstraQuestionPayload;
      void store.resolve(
        asked.questionSetId,
        {
          questionSetId: asked.questionSetId,
          // e.g. written by a future build with a source this one doesn't know.
          source: 'telepathy' as never,
          answers: [{ questionId: IMAGE_CHOICE_QUESTION_ID, optionIds: ['img_2'] }],
        },
        asked.deadlineAt,
      );
    });

    const out = await askImageChoice({
      ...base,
      candidates: CANDIDATES,
      redis: redis as never,
      emitter: { emit },
      isCancelled: () => false,
    });
    expect(out).toEqual({ chosen: CANDIDATES[1], source: 'timeout' });
  }, 15_000);

  it('still returns a result when the emitter itself throws', async () => {
    const { redis } = createFakeRedis();
    let cancelled = false;
    const emit = vi.fn(() => {
      cancelled = true;
      throw new Error('sse write failed');
    });
    const out = await askImageChoice({
      ...base,
      candidates: CANDIDATES,
      redis: redis as never,
      emitter: { emit },
      isCancelled: () => cancelled,
    });
    expect(out).toEqual({ chosen: CANDIDATES[0], source: 'timeout' });
  }, 15_000);

  it('drops malformed candidates and caps the set at 4 options', async () => {
    const { redis } = createFakeRedis();
    let cancelled = false;
    const emitted: AstraQuestionPayload[] = [];
    const emit = vi.fn((wire: string, _durable: string, payload: unknown) => {
      if (wire === WIRE_EVENT_ASKED) {
        emitted.push(payload as AstraQuestionPayload);
        cancelled = true;
      }
    });
    const out = await askImageChoice({
      ...base,
      candidates: [
        ...CANDIDATES,
        photo('e'),
        null as unknown as UnsplashPhoto,
        { ...photo('f'), url: '' },
      ],
      redis: redis as never,
      emitter: { emit },
      isCancelled: () => cancelled,
    });
    expect(emitted[0]!.questions[0]!.options).toHaveLength(4);
    expect(out!.chosen.id).toBe('a');
  }, 15_000);
});
