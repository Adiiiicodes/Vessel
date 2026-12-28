// Token and cost accounting of one step (02 section 7.4, 01 section 5.1). The math follows the old `getUsage`:
// AI SDK v6 reports `inputTokens` including cache reads/writes, so the non-cached input is the difference, reasoning
// is split out of the output total, and cost is an exact decimal sum so the stored number matches the old harness.
import type { TokenUsage } from '../store/model.js';
import type { ModelInfo } from './types.js';

/** Provider usage normalised the way the old LLM adapter did (`usage()` in session/llm/ai-sdk.ts). */
export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value);
const num = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined);

/** From the AI SDK `finish-step` usage object. Returns undefined when it carries nothing. */
export function normalizeUsage(raw: unknown): Usage | undefined {
  if (!isRec(raw)) return undefined;
  const inputDetails = isRec(raw['inputTokenDetails']) ? raw['inputTokenDetails'] : {};
  const outputDetails = isRec(raw['outputTokenDetails']) ? raw['outputTokenDetails'] : {};
  const entries: [keyof Usage, number | undefined][] = [
    ['inputTokens', num(raw['inputTokens'])],
    ['outputTokens', num(raw['outputTokens'])],
    ['totalTokens', num(raw['totalTokens'])],
    ['reasoningTokens', num(outputDetails['reasoningTokens']) ?? num(raw['reasoningTokens'])],
    ['cacheReadInputTokens', num(inputDetails['cacheReadTokens']) ?? num(raw['cachedInputTokens'])],
    ['cacheWriteInputTokens', num(inputDetails['cacheWriteTokens'])],
  ];
  const out: Usage = {};
  let any = false;
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    out[key] = value;
    any = true;
  }
  return any ? out : undefined;
}

// ---- exact decimal arithmetic (decimal.js semantics: 20 significant digits, round half up) ----

const PRECISION = 20;

class Dec {
  constructor(
    private readonly digits: bigint,
    private readonly exp: number,
  ) {}

  static of(value: number): Dec {
    if (!Number.isFinite(value)) return new Dec(0n, 0);
    const text = value.toString().toLowerCase();
    const [mantissa = '0', exponent = '0'] = text.split('e');
    const negative = mantissa.startsWith('-');
    const [whole = '0', frac = ''] = mantissa.replace('-', '').split('.');
    const digits = BigInt(whole + frac) * (negative ? -1n : 1n);
    return new Dec(digits, Number(exponent) - frac.length).round();
  }

  private round(): Dec {
    const abs = this.digits < 0n ? -this.digits : this.digits;
    const text = abs.toString();
    if (text.length <= PRECISION) return this;
    const drop = text.length - PRECISION;
    const unit = 10n ** BigInt(drop);
    let kept = abs / unit;
    if (abs % unit >= unit / 2n) kept += 1n;
    return new Dec(this.digits < 0n ? -kept : kept, this.exp + drop);
  }

  mul(other: Dec): Dec {
    return new Dec(this.digits * other.digits, this.exp + other.exp).round();
  }

  /** division by an exact power of ten */
  div10(pow: number): Dec {
    return new Dec(this.digits, this.exp - pow);
  }

  add(other: Dec): Dec {
    const exp = Math.min(this.exp, other.exp);
    const a = this.digits * 10n ** BigInt(this.exp - exp);
    const b = other.digits * 10n ** BigInt(other.exp - exp);
    return new Dec(a + b, exp).round();
  }

  toNumber(): number {
    return Number(`${this.digits}e${this.exp}`);
  }
}

const safe = (value: number): number => (Number.isFinite(value) ? Math.max(0, value) : 0);

/** One step's tokens and cost. `metadata` is the AI SDK provider metadata (Anthropic reports cache writes there). */
export function getUsage(input: { model: ModelInfo; usage: Usage; metadata?: Record<string, unknown> | undefined }): {
  cost: number;
  tokens: TokenUsage;
} {
  const inputTokens = safe(input.usage.inputTokens ?? 0);
  const outputTokens = safe(input.usage.outputTokens ?? 0);
  const reasoningTokens = safe(input.usage.reasoningTokens ?? 0);
  const cacheRead = safe(input.usage.cacheReadInputTokens ?? 0);
  const anthropicMeta = input.metadata?.['anthropic'];
  const fromMetadata = isRec(anthropicMeta) ? anthropicMeta['cacheCreationInputTokens'] : undefined;
  const cacheWrite = safe(Number(input.usage.cacheWriteInputTokens ?? fromMetadata ?? 0));

  const tokens: TokenUsage = {
    ...(input.usage.totalTokens === undefined ? {} : { total: input.usage.totalTokens }),
    input: safe(inputTokens - cacheRead - cacheWrite),
    output: safe(outputTokens - reasoningTokens),
    reasoning: reasoningTokens,
    cache: { write: cacheWrite, read: cacheRead },
  };

  // ponytail: no context-size price tiers (the sealed config never sets them).
  const rate = input.model.cost;
  const part = (count: number, price: number): Dec => Dec.of(count).mul(Dec.of(price)).div10(6);
  const cost = part(tokens.input, rate.input)
    .add(part(tokens.output, rate.output))
    .add(part(tokens.cache.read, rate.cache.read))
    .add(part(tokens.cache.write, rate.cache.write))
    // reasoning is charged at the output rate
    .add(part(tokens.reasoning, rate.output))
    .toNumber();
  return { cost: safe(cost), tokens };
}

/** `step-finish.provider`: the id and model the provider reported, absent when it reported neither. */
export function providerIdentity(response: unknown): { id?: string; model?: string } | undefined {
  if (!isRec(response)) return undefined;
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);
  const id = text(response['id']);
  const model = text(response['modelId'] ?? response['model']);
  if (id === undefined && model === undefined) return undefined;
  return { ...(id === undefined ? {} : { id }), ...(model === undefined ? {} : { model }) };
}
