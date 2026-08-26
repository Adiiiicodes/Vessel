import { describe, it, expect } from 'vitest';
import { buildPromptSuffix } from '../prompt-suffix.util.js';
import type { Question } from '../questions.types.js';

const QUESTIONS: Question[] = [
  {
    id: 'q1',
    text: 'What feeling should your bakery site give visitors?',
    multiSelect: false,
    options: [
      { id: 'a', label: 'Warm and homely', recommended: true },
      { id: 'b', label: 'Modern and minimal' },
    ],
  },
  {
    id: 'q2',
    text: 'Who is this for?',
    multiSelect: true,
    options: [
      { id: 'a', label: 'Families' },
      { id: 'b', label: 'Professionals' },
    ],
  },
];

describe('buildPromptSuffix', () => {
  it('returns empty string for no answers', () => {
    expect(buildPromptSuffix(QUESTIONS, [])).toBe('');
  });

  it('builds a plain-language USER PREFERENCES block', () => {
    const suffix = buildPromptSuffix(QUESTIONS, [
      { questionId: 'q1', optionIds: ['a'] },
      { questionId: 'q2', optionIds: ['a', 'b'] },
    ]);
    expect(suffix).toContain('USER PREFERENCES (from clarifying questions)');
    expect(suffix).toContain('What feeling should your bakery site give visitors? -> Warm and homely');
    expect(suffix).toContain('Who is this for? -> Families, Professionals');
  });

  it('skips answers referencing an unknown question or option', () => {
    const suffix = buildPromptSuffix(QUESTIONS, [
      { questionId: 'nope', optionIds: ['a'] },
      { questionId: 'q1', optionIds: ['nope'] },
    ]);
    expect(suffix).toBe('');
  });

  // CONTRACT.md → "Image options": "Prompt enrichment is label-only ... never
  // imageUrl/thumbUrl. The URL is consumed by the image→video pipeline; putting
  // it in the build prompt pollutes code generation."
  describe('image options are label-only', () => {
    const IMAGE_QUESTIONS: Question[] = [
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
            imageUrl: 'https://images.unsplash.com/photo-1?w=1600&sig=full',
            thumbUrl: 'https://images.unsplash.com/photo-1?w=400&sig=thumb',
            recommended: true,
          },
          {
            id: 'b',
            kind: 'image',
            label: 'Flour-dusted hands',
            imageUrl: 'https://images.unsplash.com/photo-2?w=1600',
            thumbUrl: 'https://images.unsplash.com/photo-2?w=400',
          },
        ],
      },
      {
        id: 'q2',
        text: 'Which shots should we use?',
        multiSelect: true,
        options: [
          { id: 'a', kind: 'image', label: 'Storefront', imageUrl: 'https://images.unsplash.com/photo-3' },
          { id: 'b', kind: 'image', label: 'Oven close-up', imageUrl: 'https://images.unsplash.com/photo-4' },
          // Mixed set: a plain text option alongside image options.
          { id: 'c', label: 'None of these' },
        ],
      },
    ];

    it('uses the option label, exactly as a text option would', () => {
      const suffix = buildPromptSuffix(IMAGE_QUESTIONS, [{ questionId: 'q1', optionIds: ['a'] }]);
      expect(suffix).toContain(
        'Which photo should the hero video be built from? -> Sunlit bakery counter',
      );
    });

    it('never leaks imageUrl, thumbUrl, alt or kind into the prompt suffix', () => {
      const suffix = buildPromptSuffix(IMAGE_QUESTIONS, [
        { questionId: 'q1', optionIds: ['a'] },
        { questionId: 'q2', optionIds: ['a', 'b', 'c'] },
      ]);
      expect(suffix).not.toContain('http');
      expect(suffix).not.toContain('unsplash');
      expect(suffix).not.toContain('imageUrl');
      expect(suffix).not.toContain('thumbUrl');
      expect(suffix).not.toContain('Croissants on a wooden counter'); // `alt` stays out too
      expect(suffix).not.toContain('image'); // the `kind` discriminator never appears
    });

    it('renders a mixed image/text multiSelect answer as a plain label list', () => {
      const suffix = buildPromptSuffix(IMAGE_QUESTIONS, [
        { questionId: 'q2', optionIds: ['a', 'b', 'c'] },
      ]);
      expect(suffix).toContain('Which shots should we use? -> Storefront, Oven close-up, None of these');
    });

    it('produces byte-identical output to the same set stripped of its image fields', () => {
      const stripped: Question[] = IMAGE_QUESTIONS.map((q) => ({
        ...q,
        options: q.options.map(({ id, label, recommended }) => ({
          id,
          label,
          ...(recommended ? { recommended } : {}),
        })),
      }));
      const answers = [
        { questionId: 'q1', optionIds: ['a'] },
        { questionId: 'q2', optionIds: ['a', 'c'] },
      ];
      expect(buildPromptSuffix(IMAGE_QUESTIONS, answers)).toBe(buildPromptSuffix(stripped, answers));
    });
  });
});
