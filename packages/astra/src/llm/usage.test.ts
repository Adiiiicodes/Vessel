import { describe, expect, it } from 'vitest';
import { getUsage, normalizeUsage, providerIdentity, type ModelInfo } from './index.js';

const deepseek = { cost: { input: 0.66, output: 1.9800000000000002, cache: { read: 0.022, write: 0 } } } as ModelInfo;

describe('getUsage', () => {
  it('matches the captured harness numbers (a-text/002: 10099 in, 384 cached, 2 out)', () => {
    const usage = normalizeUsage({
      inputTokens: 10099,
      outputTokens: 2,
      totalTokens: 10101,
      inputTokenDetails: { cacheReadTokens: 384 },
      outputTokenDetails: { reasoningTokens: 0 },
    });
    const { cost, tokens } = getUsage({ model: deepseek, usage: usage! });
    expect(tokens).toEqual({ total: 10101, input: 9715, output: 2, reasoning: 0, cache: { read: 384, write: 0 } });
    // exact decimal sum: plain float arithmetic gives 0.006424308000000001
    expect(cost).toBe(0.006424308);
  });

  it('splits reasoning out of output and charges it at the output rate', () => {
    // e-truncation/002: 10111 in, 9984 cached, 178 completion of which 131 reasoning
    const { cost, tokens } = getUsage({
      model: deepseek,
      usage: { inputTokens: 10111, outputTokens: 178, totalTokens: 10289, reasoningTokens: 131, cacheReadInputTokens: 9984 },
    });
    expect(tokens).toEqual({ total: 10289, input: 127, output: 47, reasoning: 131, cache: { read: 9984, write: 0 } });
    // the value the old harness stored for e-truncation/002 (its Decimal arithmetic, rounded to a double)
    expect(cost).toBe(0.0006559080000000001);
  });

  it('subtracts cache writes too and reads Anthropic cache creation from metadata', () => {
    const model = { cost: { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } } } as ModelInfo;
    const { cost, tokens } = getUsage({
      model,
      usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, cacheReadInputTokens: 200 },
      metadata: { anthropic: { cacheCreationInputTokens: 300 } },
    });
    expect(tokens).toEqual({ total: 1100, input: 500, output: 100, reasoning: 0, cache: { read: 200, write: 300 } });
    // 500*3 + 100*15 + 200*0.3 + 300*3.75, per million
    expect(cost).toBe(0.004185);
  });

  it('never goes negative and survives missing numbers', () => {
    const { tokens, cost } = getUsage({ model: deepseek, usage: { inputTokens: 5, cacheReadInputTokens: 50 } });
    expect(tokens.input).toBe(0);
    expect(tokens.total).toBeUndefined();
    expect(cost).toBeGreaterThanOrEqual(0);
    expect(getUsage({ model: deepseek, usage: {} }).cost).toBe(0);
  });
});

describe('normalizeUsage / providerIdentity', () => {
  it('reads both the detailed and the deprecated AI SDK fields', () => {
    expect(normalizeUsage({ inputTokens: 1, outputTokens: 2, cachedInputTokens: 3, reasoningTokens: 4 })).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheReadInputTokens: 3,
      reasoningTokens: 4,
    });
    expect(normalizeUsage({})).toBeUndefined();
    expect(normalizeUsage(undefined)).toBeUndefined();
  });

  it('reports the response id and model only when present', () => {
    expect(providerIdentity({ id: 'abc', modelId: 'deepseek-v4-pro', timestamp: 1 })).toEqual({ id: 'abc', model: 'deepseek-v4-pro' });
    expect(providerIdentity({ id: '', modelId: '' })).toBeUndefined();
    expect(providerIdentity(undefined)).toBeUndefined();
  });
});
