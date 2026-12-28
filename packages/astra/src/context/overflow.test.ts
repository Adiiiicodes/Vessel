import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '../llm/types.js';
import type { TokenUsage } from '../store/model.js';
import { isOverflow, usable } from './overflow.js';

const model = (limit: ModelInfo['limit']): ModelInfo => ({ limit }) as ModelInfo;
const tokens = (t: Partial<TokenUsage> & { cacheRead?: number; cacheWrite?: number }): TokenUsage => ({
  ...(t.total === undefined ? {} : { total: t.total }),
  input: t.input ?? 0,
  output: t.output ?? 0,
  reasoning: t.reasoning ?? 0,
  cache: { read: t.cacheRead ?? 0, write: t.cacheWrite ?? 0 },
});

// 02 section 0: the figures of our catalog (no limit.input, output capped at 16384)
const DEEPSEEK = model({ context: 131072, output: 16384 });
const MOONSHOT = model({ context: 131072, output: 16384 });
const ANTHROPIC = model({ context: 1_000_000, output: 16384 });
const OPENAI = model({ context: 1_050_000, output: 16384 });

describe('usable', () => {
  it.each([
    ['deepseek', DEEPSEEK, 114_688],
    ['moonshot', MOONSHOT, 114_688],
    ['anthropic', ANTHROPIC, 983_616],
    ['openai', OPENAI, 1_033_616],
  ])('%s: context minus min(output, 32000)', (_name, m, expected) => {
    expect(usable({ model: m })).toBe(expected);
  });

  it('an output limit above 32000 is capped at 32000, a zero output limit means 32000', () => {
    expect(usable({ model: model({ context: 200_000, output: 64_000 }) })).toBe(168_000);
    expect(usable({ model: model({ context: 200_000, output: 0 }) })).toBe(168_000);
  });

  it('is 0 for an unknown window and never negative', () => {
    expect(usable({ model: model({ context: 0, output: 16384 }) })).toBe(0);
    expect(usable({ model: model({ context: 10_000, output: 16384 }) })).toBe(0);
  });

  it('limit.input replaces the context and reserves min(20000, output) unless compaction.reserved is set', () => {
    const m = model({ context: 200_000, input: 150_000, output: 16384 });
    expect(usable({ model: m })).toBe(150_000 - 16384);
    expect(usable({ model: model({ context: 200_000, input: 150_000, output: 64_000 }) })).toBe(150_000 - 20_000);
    expect(usable({ model: m, compaction: { reserved: 5000 } })).toBe(145_000);
    // reserved does not apply when there is no limit.input
    expect(usable({ model: DEEPSEEK, compaction: { reserved: 5000 } })).toBe(114_688);
  });

  it('honours the experimental output cap', () => {
    expect(usable({ model: DEEPSEEK, outputTokenMax: 8000 })).toBe(131072 - 8000);
  });
});

describe('isOverflow', () => {
  it('overflows at exactly the usable window, not one token before', () => {
    expect(isOverflow({ model: DEEPSEEK, tokens: tokens({ total: 114_687 }) })).toBe(false);
    expect(isOverflow({ model: DEEPSEEK, tokens: tokens({ total: 114_688 }) })).toBe(true);
  });

  it('counts cache reads and writes when the provider reported no total', () => {
    expect(isOverflow({ model: DEEPSEEK, tokens: tokens({ input: 100, output: 88, cacheRead: 114_000, cacheWrite: 500 }) })).toBe(true);
    expect(isOverflow({ model: DEEPSEEK, tokens: tokens({ input: 100, output: 87, cacheRead: 114_000, cacheWrite: 500 }) })).toBe(false);
  });

  it('a zero total falls through to the sum (truthiness, not presence)', () => {
    expect(isOverflow({ model: DEEPSEEK, tokens: tokens({ total: 0, input: 114_688 }) })).toBe(true);
  });

  it('a reported total wins over the parts', () => {
    expect(isOverflow({ model: DEEPSEEK, tokens: tokens({ total: 10, input: 200_000 }) })).toBe(false);
  });

  it('never overflows when auto is false or the window is unknown', () => {
    expect(isOverflow({ model: DEEPSEEK, compaction: { auto: false }, tokens: tokens({ total: 999_999 }) })).toBe(false);
    expect(isOverflow({ model: model({ context: 0, output: 0 }), tokens: tokens({ total: 999_999 }) })).toBe(false);
    expect(isOverflow({ model: DEEPSEEK, compaction: { auto: true }, tokens: tokens({ total: 999_999 }) })).toBe(true);
  });

  it('per model figures', () => {
    expect(isOverflow({ model: ANTHROPIC, tokens: tokens({ total: 983_615 }) })).toBe(false);
    expect(isOverflow({ model: ANTHROPIC, tokens: tokens({ total: 983_616 }) })).toBe(true);
    expect(isOverflow({ model: OPENAI, tokens: tokens({ total: 1_033_615 }) })).toBe(false);
    expect(isOverflow({ model: OPENAI, tokens: tokens({ total: 1_033_616 }) })).toBe(true);
    expect(isOverflow({ model: MOONSHOT, tokens: tokens({ total: 114_688 }) })).toBe(true);
  });
});
