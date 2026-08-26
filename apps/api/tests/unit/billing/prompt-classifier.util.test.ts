// Unit tests for the prompt classifier. Mocks the chatCompletions primitive
// so no real OpenRouter calls happen.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../src/services/generation/openrouter.client.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/services/generation/openrouter.client.js')
  >('../../../src/services/generation/openrouter.client.js');
  return {
    ...actual,
    chatCompletions: vi.fn(),
  };
});

import { chatCompletions } from '../../../src/services/generation/openrouter.client.js';
import {
  classifyPromptCost,
  parseComplexity,
  loadClassifierConfigFromEnv,
  loadTierTableFromEnv,
  DEFAULT_TIER_TO_COST_CENTS,
  type ClassifierConfig,
} from '../../../src/services/billing/utils/prompt-classifier.util.js';

const FAKE_CONFIG: ClassifierConfig = {
  apiKey: 'test-key',
  model: 'google/gemini-2.0-flash-001',
  timeoutMs: 5_000,
  appUrl: 'https://app.test.local',
};

// Pass an explicit tier table to keep tests env-independent (other tests in
// this file mutate env to verify loadTierTableFromEnv).
const TEST_TIER_TABLE = { trivial: 5, small: 25, medium: 100, large: 400, huge: 900 };

describe('parseComplexity', () => {
  it('extracts tier from clean JSON output', () => {
    expect(parseComplexity('{"complexity": "small"}')).toEqual({
      tier: 'small',
      parseFailed: false,
    });
  });

  it('extracts tier from JSON with extra whitespace', () => {
    expect(parseComplexity('  {"complexity"  :  "medium"}  ')).toEqual({
      tier: 'medium',
      parseFailed: false,
    });
  });

  it('extracts tier when wrapped in markdown fences', () => {
    const text = '```json\n{"complexity": "large"}\n```';
    expect(parseComplexity(text)).toEqual({ tier: 'large', parseFailed: false });
  });

  it('extracts tier from prose with embedded JSON', () => {
    const text = 'Here is the assessment: {"complexity":"huge"} based on the prompt.';
    expect(parseComplexity(text)).toEqual({ tier: 'huge', parseFailed: false });
  });

  it('handles uppercase tier values case-insensitively', () => {
    expect(parseComplexity('{"complexity": "TRIVIAL"}')).toEqual({
      tier: 'trivial',
      parseFailed: false,
    });
  });

  it('falls back to bare-word match when JSON shape is broken', () => {
    expect(parseComplexity('I would say this is medium complexity.')).toEqual({
      tier: 'medium',
      parseFailed: false,
    });
  });

  it('defaults to medium and flags parseFailed when nothing matches', () => {
    expect(parseComplexity('totally unparseable nonsense ¯\\_(ツ)_/¯')).toEqual({
      tier: 'medium',
      parseFailed: true,
    });
  });

  it('defaults to medium for empty string', () => {
    expect(parseComplexity('')).toEqual({ tier: 'medium', parseFailed: true });
  });

  it('rejects unknown tier names (only the 5 known tiers)', () => {
    expect(parseComplexity('{"complexity": "enormous"}')).toEqual({
      tier: 'medium',
      parseFailed: true,
    });
  });
});

describe('loadClassifierConfigFromEnv', () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    process.env = { ...originalEnv };
  });
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('reads from env with sensible defaults', () => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_CLASSIFIER_MODEL;
    delete process.env.APP_FRONTEND_URL;

    const config = loadClassifierConfigFromEnv();
    expect(config.apiKey).toBe('');
    expect(config.model).toBe('google/gemini-2.5-flash');
    expect(config.appUrl).toBe('http://localhost:5173');
    expect(config.timeoutMs).toBe(20_000);
  });

  it('respects env overrides', () => {
    process.env.OPENROUTER_API_KEY = 'sk-xxx';
    process.env.OPENROUTER_CLASSIFIER_MODEL = 'openai/gpt-4o-mini';
    process.env.APP_FRONTEND_URL = 'https://app.example.com';

    const config = loadClassifierConfigFromEnv();
    expect(config.apiKey).toBe('sk-xxx');
    expect(config.model).toBe('openai/gpt-4o-mini');
    expect(config.appUrl).toBe('https://app.example.com');
  });
});

describe('loadTierTableFromEnv', () => {
  const originalEnv = { ...process.env };
  beforeEach(() => {
    process.env = { ...originalEnv };
  });
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('returns defaults when no env vars are set', () => {
    delete process.env.BILLING_CLASSIFIER_TIER_TRIVIAL_CENTS;
    delete process.env.BILLING_CLASSIFIER_TIER_HUGE_CENTS;

    const table = loadTierTableFromEnv();
    expect(table).toEqual(DEFAULT_TIER_TO_COST_CENTS);
  });

  it('respects env overrides for individual tiers', () => {
    process.env.BILLING_CLASSIFIER_TIER_MEDIUM_CENTS = '200';

    const table = loadTierTableFromEnv();
    expect(table.medium).toBe(200);
    expect(table.trivial).toBe(5); // default preserved for unset tiers
  });
});

describe('classifyPromptCost', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns the right cost cents for each tier', async () => {
    const cases: Array<{ tier: string; expectedCents: number }> = [
      { tier: 'trivial', expectedCents: 5 },
      { tier: 'small',   expectedCents: 25 },
      { tier: 'medium',  expectedCents: 100 },
      { tier: 'large',   expectedCents: 400 },
      { tier: 'huge',    expectedCents: 900 },
    ];

    for (const c of cases) {
      vi.mocked(chatCompletions).mockResolvedValueOnce({
        text: `{"complexity":"${c.tier}"}`,
        costUsd: 0.0001,
        tokensIn: 50,
        tokensOut: 12,
      });

      const result = await classifyPromptCost('build me a thing', FAKE_CONFIG, TEST_TIER_TABLE);
      expect(result.complexity).toBe(c.tier);
      expect(result.estimatedCostCents).toBe(c.expectedCents);
      expect(result.parseFailed).toBe(false);
    }
  });

  it('captures classifier cost in cents from OpenRouter response', async () => {
    vi.mocked(chatCompletions).mockResolvedValue({
      text: '{"complexity":"medium"}',
      costUsd: 0.00045, // $0.00045 → 0.045 cents → rounds to 0
      tokensIn: 100,
      tokensOut: 20,
    });

    const result = await classifyPromptCost('something', FAKE_CONFIG, TEST_TIER_TABLE);
    expect(result.classifierCostCents).toBe(0); // sub-cent rounds to 0
  });

  it('captures classifier cost as 0 when OpenRouter returns no cost field', async () => {
    vi.mocked(chatCompletions).mockResolvedValue({
      text: '{"complexity":"large"}',
      costUsd: null,
      tokensIn: null,
      tokensOut: null,
    });

    const result = await classifyPromptCost('something', FAKE_CONFIG, TEST_TIER_TABLE);
    expect(result.classifierCostCents).toBe(0);
    expect(result.estimatedCostCents).toBe(400); // tier still applied
  });

  it('flags parseFailed and defaults to medium tier on garbage response', async () => {
    vi.mocked(chatCompletions).mockResolvedValue({
      text: 'not json at all', // also no bare-word match
      costUsd: 0.0001,
      tokensIn: 50,
      tokensOut: 12,
    });

    const result = await classifyPromptCost('something', FAKE_CONFIG, TEST_TIER_TABLE);
    expect(result.complexity).toBe('medium');
    expect(result.estimatedCostCents).toBe(100);
    expect(result.parseFailed).toBe(true);
  });

  it('forwards prompt and config to chatCompletions correctly', async () => {
    vi.mocked(chatCompletions).mockResolvedValue({
      text: '{"complexity":"small"}',
      costUsd: 0.0001, tokensIn: 50, tokensOut: 12,
    });

    await classifyPromptCost('Build a todo app with React', FAKE_CONFIG, TEST_TIER_TABLE);

    const call = vi.mocked(chatCompletions).mock.calls[0]![0];
    expect(call.userPrompt).toBe('Build a todo app with React');
    expect(call.apiKey).toBe(FAKE_CONFIG.apiKey);
    expect(call.model).toBe(FAKE_CONFIG.model);
    expect(call.maxTokens).toBe(50);
    expect(call.temperature).toBe(0.1);
    expect(call.systemPrompt).toContain('estimate code-generation complexity');
  });

  it('respects a custom tier table override', async () => {
    vi.mocked(chatCompletions).mockResolvedValue({
      text: '{"complexity":"medium"}',
      costUsd: 0.0001, tokensIn: 50, tokensOut: 12,
    });

    const customTable = { trivial: 1, small: 5, medium: 50, large: 500, huge: 5000 };
    const result = await classifyPromptCost('something', FAKE_CONFIG, customTable);
    expect(result.estimatedCostCents).toBe(50);
  });

  it('propagates OpenRouter errors instead of swallowing them', async () => {
    vi.mocked(chatCompletions).mockRejectedValue(new Error('upstream 500'));

    await expect(classifyPromptCost('x', FAKE_CONFIG, TEST_TIER_TABLE)).rejects.toThrow('upstream 500');
  });
});
