// Unit tests for image-query planning — the pure JSON parser plus the
// LLM-backed planImageQueries (fetch stubbed to an OpenRouter-shaped response).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseImageQueries, planImageQueries } from '../image-plan.js';

/** An OpenRouter chat-completions response whose content is `text`. */
function orResponse(text: string): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { content: text } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0001 },
    }),
  } as unknown as Response;
}

describe('parseImageQueries()', () => {
  it('parses plain JSON into query/slot pairs', () => {
    const out = parseImageQueries('{"queries":[{"query":"margherita pizza","slot":"hero"}]}', 6);
    expect(out).toEqual([{ query: 'margherita pizza', slot: 'hero' }]);
  });

  it('strips ```json fences and surrounding prose', () => {
    const text = 'Here you go:\n```json\n{"queries":[{"query":"latte art","slot":"gallery"}]}\n```';
    expect(parseImageQueries(text, 6)).toEqual([{ query: 'latte art', slot: 'gallery' }]);
  });

  it('normalises an unknown slot to "gallery"', () => {
    const out = parseImageQueries('{"queries":[{"query":"pizza","slot":"wut"}]}', 6);
    expect(out[0]!.slot).toBe('gallery');
  });

  it('de-duplicates by query (case-insensitive) and caps to maxImages', () => {
    const text =
      '{"queries":[{"query":"Pizza","slot":"hero"},{"query":"pizza","slot":"card"},' +
      '{"query":"salad","slot":"card"},{"query":"pasta","slot":"card"}]}';
    expect(parseImageQueries(text, 2)).toEqual([
      { query: 'Pizza', slot: 'hero' },
      { query: 'salad', slot: 'card' },
    ]);
  });

  it('skips entries with an empty/non-string query', () => {
    const out = parseImageQueries('{"queries":[{"query":"","slot":"hero"},{"slot":"card"},{"query":"tacos","slot":"hero"}]}', 6);
    expect(out).toEqual([{ query: 'tacos', slot: 'hero' }]);
  });

  it('returns [] for garbage or a missing queries array', () => {
    expect(parseImageQueries('not json at all', 6)).toEqual([]);
    expect(parseImageQueries('{"queries":"nope"}', 6)).toEqual([]);
    expect(parseImageQueries('{}', 6)).toEqual([]);
  });
});

describe('planImageQueries()', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const cfg = { apiKey: 'k', model: 'test-model', timeoutMs: 1000, appUrl: 'http://x', maxImages: 6 };

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('returns [] with no api key and never calls the LLM', async () => {
    const out = await planImageQueries('a pizza site', { ...cfg, apiKey: '' });
    expect(out).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns [] for an empty prompt', async () => {
    expect(await planImageQueries('   ', cfg)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns parsed queries from a valid LLM response', async () => {
    fetchMock.mockResolvedValueOnce(
      orResponse('{"queries":[{"query":"margherita pizza","slot":"hero"},{"query":"trattoria interior","slot":"gallery"}]}'),
    );
    const out = await planImageQueries('a cozy pizza restaurant site', cfg);
    expect(out).toEqual([
      { query: 'margherita pizza', slot: 'hero' },
      { query: 'trattoria interior', slot: 'gallery' },
    ]);
  });

  it('returns [] (functional app) when the model returns an empty queries array', async () => {
    fetchMock.mockResolvedValueOnce(orResponse('{"queries":[]}'));
    expect(await planImageQueries('an internal metrics dashboard', cfg)).toEqual([]);
  });

  it('returns [] when the LLM call throws (degraded-safe)', async () => {
    fetchMock.mockRejectedValueOnce(new Error('gateway down'));
    await expect(planImageQueries('a pizza site', cfg)).resolves.toEqual([]);
  });
});
