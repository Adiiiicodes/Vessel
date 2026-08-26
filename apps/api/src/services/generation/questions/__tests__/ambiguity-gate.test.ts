import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../openrouter.client.js', async () => {
  const actual = await vi.importActual<typeof import('../../openrouter.client.js')>('../../openrouter.client.js');
  return { ...actual, chatCompletions: vi.fn() };
});

import { runAmbiguityGate, parseAmbiguityResponse } from '../ambiguity-gate.js';
import { chatCompletions, OpenRouterError } from '../../openrouter.client.js';

const chatCompletionsMock = vi.mocked(chatCompletions);

const CONFIG = { apiKey: 'k', model: 'm', timeoutMs: 10_000, appUrl: 'https://app.test' };

/** The raw (pre-validation) question shape the model is asked to emit. */
interface RawQuestion {
  id: string;
  text: string;
  multiSelect: boolean;
  options: Array<{ id: string; label: string; recommended?: boolean }>;
}

describe('parseAmbiguityResponse', () => {
  it('parses a clear response', () => {
    expect(parseAmbiguityResponse('{"clear": true}')).toEqual({ clear: true });
  });

  it('parses a question set, tolerating markdown fences', () => {
    const text = [
      '```json',
      JSON.stringify({
        clear: false,
        questions: [
          {
            id: 'q1',
            text: 'What feeling should this give visitors?',
            multiSelect: false,
            options: [
              { id: 'a', label: 'Warm', recommended: true },
              { id: 'b', label: 'Modern' },
            ],
          },
          {
            id: 'q2',
            text: 'Who is this for?',
            multiSelect: false,
            options: [
              { id: 'a', label: 'Families', recommended: true },
              { id: 'b', label: 'Professionals' },
            ],
          },
        ],
      }),
      '```',
    ].join('\n');
    const result = parseAmbiguityResponse(text);
    expect(result.clear).toBe(false);
    if (!result.clear) {
      expect(result.questions).toHaveLength(2);
      expect(result.questions[0]!.options.filter((o) => o.recommended)).toHaveLength(1);
    }
  });

  it('canonicalizes multiple recommended options down to exactly one', () => {
    const text = JSON.stringify({
      clear: false,
      questions: [
        {
          id: 'q1',
          text: 'Pick a vibe',
          multiSelect: false,
          options: [
            { id: 'a', label: 'Warm', recommended: true },
            { id: 'b', label: 'Modern', recommended: true },
          ],
        },
        {
          id: 'q2',
          text: 'Pick an audience',
          multiSelect: false,
          options: [
            { id: 'a', label: 'Families' },
            { id: 'b', label: 'Professionals' },
          ],
        },
      ],
    });
    const result = parseAmbiguityResponse(text);
    expect(result.clear).toBe(false);
    if (!result.clear) {
      expect(result.questions[0]!.options.filter((o) => o.recommended)).toHaveLength(1);
      // No recommended given at all -> the first option is canonicalized as recommended.
      expect(result.questions[1]!.options[0]!.recommended).toBe(true);
    }
  });

  // ── LLM-output dedupe ──────────────────────────────────────────────────────
  // Ids come straight from a model. A repeat is not cosmetic at either level:
  // the frontend keys options by id (so both copies render selected) and
  // prompt-suffix maps an answer back by FIRST match, while a repeated QUESTION
  // id makes the answers endpoint's "every question must be answered" check
  // unsatisfiable — Confirm then 400s forever with no user-side way out.

  it('dedupes options by id within a question, keeping the first', () => {
    const text = JSON.stringify({
      clear: false,
      questions: [
        {
          id: 'q1',
          text: 'Pick a vibe',
          multiSelect: false,
          options: [
            { id: 'a', label: 'Warm', recommended: true },
            { id: 'a', label: 'Warm (again)' },
            { id: 'b', label: 'Modern' },
          ],
        },
        {
          id: 'q2',
          text: 'Pick an audience',
          multiSelect: false,
          options: [
            { id: 'a', label: 'Families', recommended: true },
            { id: 'b', label: 'Professionals' },
          ],
        },
      ],
    });
    const result = parseAmbiguityResponse(text);
    expect(result.clear).toBe(false);
    if (!result.clear) {
      const options = result.questions[0]!.options;
      expect(options.map((o) => o.id)).toEqual(['a', 'b']);
      expect(options[0]!.label).toBe('Warm');
    }
  });

  it('rejects a question whose options collapse to fewer than 2 distinct ids', () => {
    // Two options with one id is one option — not a question.
    const text = JSON.stringify({
      clear: false,
      questions: [
        {
          id: 'q1',
          text: 'Pick a vibe',
          multiSelect: false,
          options: [
            { id: 'a', label: 'Warm', recommended: true },
            { id: 'a', label: 'Warm again' },
          ],
        },
        {
          id: 'q2',
          text: 'Pick an audience',
          multiSelect: false,
          options: [
            { id: 'a', label: 'Families', recommended: true },
            { id: 'b', label: 'Professionals' },
          ],
        },
      ],
    });
    // q1 drops out, leaving 1 usable question — below the 2-question minimum,
    // so the whole set is rejected and the caller fails open.
    expect(() => parseAmbiguityResponse(text)).toThrow();
  });

  it('dedupes questions by id, keeping the first', () => {
    const question = (id: string, text: string): RawQuestion => ({
      id,
      text,
      multiSelect: false,
      options: [
        { id: 'a', label: 'One', recommended: true },
        { id: 'b', label: 'Two' },
      ],
    });
    const text = JSON.stringify({
      clear: false,
      questions: [
        question('q1', 'Vibe?'),
        question('q1', 'Vibe, but asked twice?'),
        question('q2', 'Audience?'),
      ],
    });
    const result = parseAmbiguityResponse(text);
    expect(result.clear).toBe(false);
    if (!result.clear) {
      expect(result.questions.map((q) => q.id)).toEqual(['q1', 'q2']);
      expect(result.questions[0]!.text).toBe('Vibe?');
    }
  });

  it('dedupes BEFORE the 4-question cap, so a duplicate cannot crowd out a real question', () => {
    const question = (id: string): RawQuestion => ({
      id,
      text: `Question ${id}`,
      multiSelect: false,
      options: [
        { id: 'a', label: 'One', recommended: true },
        { id: 'b', label: 'Two' },
      ],
    });
    const text = JSON.stringify({
      clear: false,
      questions: [question('q1'), question('q1'), question('q2'), question('q3'), question('q4')],
    });
    const result = parseAmbiguityResponse(text);
    if (!result.clear) {
      expect(result.questions.map((q) => q.id)).toEqual(['q1', 'q2', 'q3', 'q4']);
    }
  });

  it('throws on garbage text', () => {
    expect(() => parseAmbiguityResponse('not json at all')).toThrow();
  });

  it('throws when fewer than 2 usable questions remain after validation', () => {
    const text = JSON.stringify({ clear: false, questions: [{ id: 'q1', text: 'only one' }] });
    expect(() => parseAmbiguityResponse(text)).toThrow();
  });
});

describe('runAmbiguityGate', () => {
  beforeEach(() => {
    chatCompletionsMock.mockReset();
  });

  it('returns clear for an empty prompt without calling the model', async () => {
    const result = await runAmbiguityGate('', CONFIG);
    expect(result).toEqual({ clear: true });
    expect(chatCompletionsMock).not.toHaveBeenCalled();
  });

  it('passes through a clear model response', async () => {
    chatCompletionsMock.mockResolvedValue({ text: '{"clear": true}', costUsd: 0.001, tokensIn: 10, tokensOut: 5 });
    const result = await runAmbiguityGate('Build me a bakery site', CONFIG);
    expect(result).toEqual({ clear: true });
  });

  it('passes through a valid ambiguous response', async () => {
    chatCompletionsMock.mockResolvedValue({
      text: JSON.stringify({
        clear: false,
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
          {
            id: 'q2',
            text: 'Audience?',
            multiSelect: false,
            options: [
              { id: 'a', label: 'Families', recommended: true },
              { id: 'b', label: 'Professionals' },
            ],
          },
        ],
      }),
      costUsd: 0.001,
      tokensIn: 10,
      tokensOut: 5,
    });
    const result = await runAmbiguityGate('make me an app', CONFIG);
    expect(result.clear).toBe(false);
  });

  it('fails open (clear) on an OpenRouter timeout', async () => {
    chatCompletionsMock.mockRejectedValue(new OpenRouterError('timeout', 504, 'timed out'));
    const result = await runAmbiguityGate('build something', CONFIG);
    expect(result).toEqual({ clear: true });
  });

  it('fails open (clear) on an unparsable model response', async () => {
    chatCompletionsMock.mockResolvedValue({ text: 'not json', costUsd: null, tokensIn: null, tokensOut: null });
    const result = await runAmbiguityGate('build something', CONFIG);
    expect(result).toEqual({ clear: true });
  });
});

/**
 * The gate's system prompt is CONTENT, and content regressions are invisible to
 * `tsc`. Founder feedback (2026-07-29): "there should be no strict sections, we
 * will get all the info from the user only, by asking him questions" — so the
 * page's STRUCTURE became a thing this gate may ask about. These pin both halves
 * of that: the new topics exist, and the fast path that keeps the gate silent on
 * a clear prompt was not traded away to get them.
 *
 * Owner decision (2026-08-02): the old standard was "default to clear" — a
 * vague bias that quietly discouraged asking. The new standard is a materiality
 * TEST: ask whenever a reasonable builder could take the brief two genuinely
 * different, user-visible ways. These pin the new wording and confirm every
 * hard rule the old prompt had survives the rewrite intact.
 */
describe('the gate prompt — the materiality test replaces "default to clear"', () => {
  const systemPrompt = async (): Promise<string> => {
    chatCompletionsMock.mockReset();
    chatCompletionsMock.mockResolvedValue({
      text: '{"clear": true}',
      costUsd: 0.001,
      tokensIn: 10,
      tokensOut: 5,
    });
    await runAmbiguityGate('a landing page for a bakery', CONFIG);
    return String(chatCompletionsMock.mock.calls[0]![0].systemPrompt);
  };

  it('states the materiality test: two genuinely different, user-visible directions', async () => {
    const p = await systemPrompt();
    expect(p).toMatch(/ask when it would be MATERIAL/i);
    expect(p).toMatch(/two genuinely different directions/);
    expect(p).toMatch(/VISIBLE to the user in the finished product/);
    // The old "default to clear" framing is gone — replaced by the test above.
    expect(p).not.toMatch(/default to clear/i);
  });

  it('explicitly rejects "when in doubt, ask" while still expecting clear to be common', async () => {
    const p = await systemPrompt();
    expect(p).toMatch(/NOT "when in doubt, ask"/);
    expect(p).toMatch(/most prompts pass this test easily/);
  });

  it('still refuses technical questions and questions the prompt already answers', async () => {
    const p = await systemPrompt();
    expect(p).toMatch(/Never ask about anything\s+technical \(frameworks, databases, hosting\)/);
    expect(p).toMatch(/Never ask\s+something the prompt already answers/);
    expect(p).toMatch(/pick only the 2-4 that would most change what gets built/);
  });

  it('may ask about the page shape, the content blocks, and how bold the motion is', async () => {
    const p = await systemPrompt();
    expect(p).toMatch(/SHAPE OF THE PAGE ITSELF/);
    expect(p).toMatch(/story-driven scroll film/);
    expect(p).toMatch(/WHICH CONTENT BLOCKS/);
    expect(p).toMatch(/testimonials, pricing/);
    expect(p).toMatch(/HOW BOLD THE MOTION/);
    expect(p).toMatch(/THE USER OWNS THE STRUCTURE OF THEIR PAGE/);
  });

  it('keeps the original topics and the wire contract intact', async () => {
    const p = await systemPrompt();
    expect(p).toMatch(/vibe or style, who it is for, must-have vs nice-to-have/);
    expect(p).toMatch(/\{"clear": true\}/);
    expect(p).toMatch(/2-4 questions, 2-4 options each/);
    expect(p).toMatch(/exactly one option per question has "recommended": true/);
  });

  it('does not ask about layout mechanics — that is craft, not the user call', async () => {
    const p = await systemPrompt();
    expect(p).toMatch(/never ask about layout mechanics/);
  });
});

/**
 * Run context. The gate used to see nothing but the prompt, which meant it
 * could not tell a 3D build from a plain one and had no idea what the user had
 * already been asked. Both showed up as the same symptom — questions that
 * ignore what the user has already told the product.
 */
describe('the gate prompt — run context (build type, film switch, history)', () => {
  async function userPrompt(
    prompt: string,
    context?: Parameters<typeof runAmbiguityGate>[3],
  ): Promise<string> {
    chatCompletionsMock.mockReset();
    chatCompletionsMock.mockResolvedValue({
      text: '{"clear": true}',
      costUsd: 0.001,
      tokensIn: 10,
      tokensOut: 5,
    });
    await runAmbiguityGate(prompt, CONFIG, undefined, context);
    return String(chatCompletionsMock.mock.calls[0]![0].userPrompt);
  }

  it('sends the bare brief when there is no context — unchanged behaviour', async () => {
    const p = await userPrompt('a landing page for a bakery');
    expect(p).toBe('Build request:\na landing page for a bakery');
  });

  it('says nothing extra for a non-3D build', async () => {
    const p = await userPrompt('a bakery site', { motionLevel: 'animated' });
    expect(p).not.toMatch(/3D build type/);
  });

  it('tells the model the user picked 3D, and what is worth asking about it', async () => {
    const p = await userPrompt('a bakery site', { motionLevel: '3d' });
    expect(p).toMatch(/picked the 3D build type/);
    expect(p).toMatch(/how it should feel/);
    // Still not a form: the question must be written for THIS brief.
    expect(p).toMatch(/words THIS brief invites/);
    expect(p).toMatch(/do not ask it at all when the brief already says/);
  });

  it('offers the paid film cautiously when the switch is OFF', async () => {
    const p = await userPrompt('a bakery site', {
      motionLevel: '3d',
      filmAlreadyRequested: false,
    });
    expect(p).toMatch(/costs extra credits/);
    expect(p).toMatch(/never as the recommended option/);
  });

  it('never re-asks for a film the user already switched on', async () => {
    // They answered this with a control. Asking again reads as not listening --
    // and an accidental "no" would cancel something they deliberately bought.
    const p = await userPrompt('a bakery site', {
      motionLevel: '3d',
      filmAlreadyRequested: true,
    });
    expect(p).toMatch(/ALREADY turned the scroll film on/);
    expect(p).toMatch(/do not ask whether they want/);
    expect(p).not.toMatch(/never as the recommended option/);
  });

  it('lists what this project was already asked, newest first', async () => {
    const p = await userPrompt('make the hero bolder', {
      previouslyAsked: ['Who is this for?', 'How bold should the motion be?'],
    });
    expect(p).toMatch(/ALREADY ASKED on this project/);
    expect(p).toMatch(/- Who is this for\?/);
    expect(p).toMatch(/- How bold should the motion be\?/);
    expect(p).toMatch(/do not ask a reworded version/);
  });

  it('omits the history block entirely when there is none', async () => {
    expect(await userPrompt('a bakery site', { previouslyAsked: [] })).not.toMatch(
      /ALREADY ASKED/,
    );
    expect(await userPrompt('a bakery site', { previouslyAsked: ['  ', ''] })).not.toMatch(
      /ALREADY ASKED/,
    );
  });

  it('caps the history so a long-running project cannot crowd out the brief', async () => {
    const many = Array.from({ length: 30 }, (_, i) => `Question number ${i}?`);
    const p = await userPrompt('a bakery site', { previouslyAsked: many });
    expect(p).toMatch(/Question number 0\?/);
    expect(p).toMatch(/Question number 11\?/);
    expect(p).not.toMatch(/Question number 12\?/);
  });
});
