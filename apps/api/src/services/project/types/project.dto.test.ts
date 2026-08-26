// Regression test for the REPLAY GAP on image question options.
//
// Fastify serializes responses with fast-json-stringify, which walks the
// response SCHEMA and silently drops any property the schema does not declare.
// QuestionOptionSchema only declared id/label/description/recommended, so a
// replayed `question_asked` stream event (GET /projects/:id → messages →
// streamEvents) lost kind/imageUrl/thumbUrl/alt and an image picker
// re-rendered from history as a plain text question with no pictures.
//
// Value.Clean has exactly the same "keep only what the schema declares"
// semantics, so it models the serializer faithfully without pulling
// fast-json-stringify (a transitive fastify dep, not resolvable directly under
// pnpm) into the test.

import { describe, it, expect } from 'vitest';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import { Value } from '@sinclair/typebox/value';
import { StreamEventSchema } from './project.dto.js';

const checker = TypeCompiler.Compile(StreamEventSchema);

function questionAskedEvent(options: unknown[]): Record<string, unknown> {
  return {
    type: 'question_asked',
    questionSetId: 'qs_1',
    phase: 'pre_build',
    deadlineAt: '2026-07-29T10:00:00.000Z',
    questions: [
      {
        id: 'image_choice',
        text: 'Which image should drive your scroll video hero?',
        multiSelect: false,
        options,
      },
    ],
    ts: '2026-07-29T09:55:00.000Z',
  };
}

const IMAGE_OPTION = {
  id: 'img_1',
  label: 'A misty mountain sunrise',
  recommended: true,
  kind: 'image',
  imageUrl: 'https://images.unsplash.com/photo-a?w=1080',
  thumbUrl: 'https://images.unsplash.com/photo-a?w=400',
  alt: 'a misty mountain sunrise over a valley',
};

describe('StreamEventSchema — question_asked image options', () => {
  it('validates an image option carrying kind/imageUrl/thumbUrl/alt', () => {
    expect(checker.Check(questionAskedEvent([IMAGE_OPTION, { ...IMAGE_OPTION, id: 'img_2', recommended: false }]))).toBe(true);
  });

  it('SURVIVES schema-driven serialization — the image fields are not dropped', () => {
    const event = questionAskedEvent([IMAGE_OPTION]);
    const serialized = Value.Clean(StreamEventSchema, structuredClone(event)) as typeof event;
    const option = (
      serialized.questions as Array<{ options: Array<Record<string, unknown>> }>
    )[0]!.options[0]!;

    expect(option).toMatchObject({
      id: 'img_1',
      label: 'A misty mountain sunrise',
      recommended: true,
      kind: 'image',
      imageUrl: 'https://images.unsplash.com/photo-a?w=1080',
      thumbUrl: 'https://images.unsplash.com/photo-a?w=400',
      alt: 'a misty mountain sunrise over a valley',
    });
    expect(checker.Check(serialized)).toBe(true);
  });

  it('still drops genuinely undeclared properties (the mechanism is real, not vacuous)', () => {
    const event = questionAskedEvent([{ ...IMAGE_OPTION, sneaky: 'nope' }]);
    const serialized = Value.Clean(StreamEventSchema, structuredClone(event)) as typeof event;
    const option = (
      serialized.questions as Array<{ options: Array<Record<string, unknown>> }>
    )[0]!.options[0]!;
    expect(option.sneaky).toBeUndefined();
    expect(option.imageUrl).toBe('https://images.unsplash.com/photo-a?w=1080');
  });

  it('keeps plain text options valid — the image fields stay optional', () => {
    const event = questionAskedEvent([
      { id: 'a', label: 'Warm and homely', description: 'Cosy', recommended: true },
      { id: 'b', label: 'Modern and minimal' },
    ]);
    expect(checker.Check(event)).toBe(true);
    const serialized = Value.Clean(StreamEventSchema, structuredClone(event)) as typeof event;
    expect(
      (serialized.questions as Array<{ options: Array<Record<string, unknown>> }>)[0]!.options[0],
    ).toEqual({ id: 'a', label: 'Warm and homely', description: 'Cosy', recommended: true });
  });

  it('rejects an unknown option kind', () => {
    expect(checker.Check(questionAskedEvent([{ ...IMAGE_OPTION, kind: 'video' }]))).toBe(false);
  });
});
