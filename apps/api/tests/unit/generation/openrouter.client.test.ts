// Unit tests for the OpenRouter client.
// Mocks fetch via globalThis to cover every error code path without network.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  chatCompletions,
  generateSummary,
  OpenRouterError,
  type ChatCompletionsRequest,
  type SummaryRequest,
} from '../../../src/services/generation/openrouter.client.js';

// ── Helpers ────────────────────────────────────────────────────────────────────

function baseRequest(overrides: Partial<SummaryRequest> = {}): SummaryRequest {
  return {
    userPrompt: 'Build me a todo app',
    finalEventPayload: '{"files":["app.ts"]}',
    apiKey: 'test-key',
    model: 'meta-llama/llama-3.2-3b-instruct:free',
    timeoutMs: 5_000,
    appUrl: 'https://app.test.local',
    ...overrides,
  };
}

function mockFetchReturning(response: Partial<Response> & { _json?: unknown }): void {
  const fakeResponse = {
    ok: response.status ? response.status >= 200 && response.status < 300 : true,
    status: response.status ?? 200,
    json: vi.fn().mockResolvedValue(response._json ?? {}),
    ...response,
  };
  globalThis.fetch = vi.fn().mockResolvedValue(fakeResponse) as unknown as typeof fetch;
}

let savedFetch: typeof fetch;
beforeEach(() => {
  savedFetch = globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = savedFetch;
  vi.useRealTimers();
});

// ── Happy path ─────────────────────────────────────────────────────────────────

describe('generateSummary — success', () => {
  it('returns trimmed text from choices[0].message.content', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: '  Built a React todo app.  ' } }] },
    });
    const result = await generateSummary(baseRequest());
    expect(result.text).toBe('Built a React todo app.');
  });

  it('captures usage cost and tokens when present in response', async () => {
    mockFetchReturning({
      status: 200,
      _json: {
        choices: [{ message: { content: 'Summary text' } }],
        usage: { prompt_tokens: 150, completion_tokens: 80, total_tokens: 230, total_cost: 0.00045 },
      },
    });
    const result = await generateSummary(baseRequest());

    expect(result.text).toBe('Summary text');
    expect(result.costUsd).toBe(0.00045);
    expect(result.tokensIn).toBe(150);
    expect(result.tokensOut).toBe(80);
  });

  it('returns null cost/tokens when usage block is missing', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: 'Summary' } }] },
    });
    const result = await generateSummary(baseRequest());

    expect(result.costUsd).toBeNull();
    expect(result.tokensIn).toBeNull();
    expect(result.tokensOut).toBeNull();
  });

  it('returns null for non-numeric or NaN cost/token values', async () => {
    mockFetchReturning({
      status: 200,
      _json: {
        choices: [{ message: { content: 'Summary' } }],
        usage: { prompt_tokens: 'oops', completion_tokens: NaN, total_cost: null },
      },
    });
    const result = await generateSummary(baseRequest());

    expect(result.costUsd).toBeNull();
    expect(result.tokensIn).toBeNull();
    expect(result.tokensOut).toBeNull();
  });

  it('captures partial usage data — cost present, tokens missing', async () => {
    mockFetchReturning({
      status: 200,
      _json: {
        choices: [{ message: { content: 'Summary' } }],
        usage: { total_cost: 0.0001 },
      },
    });
    const result = await generateSummary(baseRequest());

    expect(result.costUsd).toBe(0.0001);
    expect(result.tokensIn).toBeNull();
    expect(result.tokensOut).toBeNull();
  });

  it('sends correct URL, headers, and body shape', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: 'Summary text' } }] },
    });
    await generateSummary(baseRequest());

    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');

    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key');
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['HTTP-Referer']).toBe('https://app.test.local');
    expect(headers['X-Title']).toBe('microdolphin-core-services');

    const body = JSON.parse((init as RequestInit).body as string) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
      max_tokens: number;
      temperature: number;
    };
    expect(body.model).toBe('meta-llama/llama-3.2-3b-instruct:free');
    expect(body.messages).toHaveLength(2);
    expect(body.messages[0]!.role).toBe('system');
    expect(body.messages[1]!.role).toBe('user');
    expect(body.messages[1]!.content).toContain('User asked: Build me a todo app');
    expect(body.messages[1]!.content).toContain('Generated artifact:');
    expect(body.messages[1]!.content).toContain('{"files":["app.ts"]}');
    expect(body.max_tokens).toBe(200);
    expect(body.temperature).toBe(0.3);
  });

  it('omits "User asked:" prefix when userPrompt is null', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: 'Summary' } }] },
    });
    await generateSummary(baseRequest({ userPrompt: null }));

    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    const body = JSON.parse(init.body as string) as { messages: Array<{ content: string }> };
    expect(body.messages[1]!.content).not.toContain('User asked:');
    expect(body.messages[1]!.content).toContain('Generated artifact:');
  });

  it('omits "User asked:" prefix when userPrompt is empty string', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: 'Summary' } }] },
    });
    await generateSummary(baseRequest({ userPrompt: '' }));

    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    const body = JSON.parse(init.body as string) as { messages: Array<{ content: string }> };
    expect(body.messages[1]!.content).not.toContain('User asked:');
  });
});

// ── Usage logging ───────────────────────────────────────────────────────────────

describe('openrouter_usage logging', () => {
  it('emits one openrouter_usage line with tokens and cost', async () => {
    mockFetchReturning({
      status: 200,
      _json: {
        choices: [{ message: { content: 'Summary text' } }],
        usage: { prompt_tokens: 150, completion_tokens: 80, total_tokens: 230, cost: 0.0009 },
      },
    });
    const info = vi.fn();
    await generateSummary(baseRequest({ log: { info } }));

    expect(info).toHaveBeenCalledTimes(1);
    const [fields, msg] = info.mock.calls[0]!;
    expect(msg).toBe('openrouter_usage');
    expect(fields).toMatchObject({
      service: 'core-services',
      provider: 'openrouter',
      caller: 'summary',
      model: 'meta-llama/llama-3.2-3b-instruct:free',
      prompt_tokens: 150,
      completion_tokens: 80,
      total_tokens: 230,
      cost_usd: 0.0009,
    });
    expect(typeof (fields as { latency_ms: unknown }).latency_ms).toBe('number');
  });

  it('reads cost from usage.cost (the accounting opt-in field)', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: 'Summary' } }], usage: { cost: 0.0012 } },
    });
    expect((await generateSummary(baseRequest())).costUsd).toBe(0.0012);
  });

  it('opts into usage accounting (usage.include=true) in the request body', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: 'Summary' } }] },
    });
    await generateSummary(baseRequest());
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    const body = JSON.parse(init.body as string) as { usage?: { include?: boolean } };
    expect(body.usage?.include).toBe(true);
  });

  it('logs zeros when the usage block is absent (still one line)', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: 'Summary' } }] },
    });
    const info = vi.fn();
    await generateSummary(baseRequest({ log: { info } }));
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]![0]).toMatchObject({ cost_usd: 0, prompt_tokens: 0, completion_tokens: 0 });
  });
});

// ── Error mapping ──────────────────────────────────────────────────────────────

describe('generateSummary — error mapping', () => {
  it('throws missing_api_key (500) when apiKey is empty, with no fetch made', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    await expect(generateSummary(baseRequest({ apiKey: '' }))).rejects.toMatchObject({
      code: 'missing_api_key',
      status: 500,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('maps 401 → unauthorized (401)', async () => {
    mockFetchReturning({ status: 401, _json: { error: 'bad key' } });
    await expect(generateSummary(baseRequest())).rejects.toMatchObject({
      code: 'unauthorized',
      status: 401,
    });
  });

  it('maps 403 → unauthorized (401)', async () => {
    mockFetchReturning({ status: 403 });
    await expect(generateSummary(baseRequest())).rejects.toMatchObject({
      code: 'unauthorized',
      status: 401,
    });
  });

  it('maps 429 → rate_limited (429)', async () => {
    mockFetchReturning({ status: 429 });
    await expect(generateSummary(baseRequest())).rejects.toMatchObject({
      code: 'rate_limited',
      status: 429,
    });
  });

  it('maps 500 → upstream_error (502)', async () => {
    mockFetchReturning({ status: 500 });
    await expect(generateSummary(baseRequest())).rejects.toMatchObject({
      code: 'upstream_error',
      status: 502,
    });
  });

  it('maps 503 → upstream_error (502)', async () => {
    mockFetchReturning({ status: 503 });
    await expect(generateSummary(baseRequest())).rejects.toMatchObject({
      code: 'upstream_error',
      status: 502,
    });
  });

  it('maps non-2xx, non-mapped status → upstream_error (502)', async () => {
    mockFetchReturning({ status: 418 });
    await expect(generateSummary(baseRequest())).rejects.toMatchObject({
      code: 'upstream_error',
      status: 502,
    });
  });

  it('maps fetch rejection → network_error (503)', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
    await expect(generateSummary(baseRequest())).rejects.toMatchObject({
      code: 'network_error',
      status: 503,
    });
  });

  it('maps AbortError → timeout (504)', async () => {
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    globalThis.fetch = vi.fn().mockRejectedValue(abortErr) as unknown as typeof fetch;
    await expect(generateSummary(baseRequest())).rejects.toMatchObject({
      code: 'timeout',
      status: 504,
    });
  });

  it('maps malformed body (no choices) → bad_response (502)', async () => {
    mockFetchReturning({ status: 200, _json: { not: 'a chat completion' } });
    await expect(generateSummary(baseRequest())).rejects.toMatchObject({
      code: 'bad_response',
      status: 502,
    });
  });

  it('maps empty content → bad_response (502)', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: '   ' } }] },
    });
    await expect(generateSummary(baseRequest())).rejects.toMatchObject({
      code: 'bad_response',
      status: 502,
    });
  });

  it('maps unparseable JSON → bad_response (502)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockRejectedValue(new Error('Unexpected token')),
    }) as unknown as typeof fetch;
    await expect(generateSummary(baseRequest())).rejects.toMatchObject({
      code: 'bad_response',
      status: 502,
    });
  });

  it('returns OpenRouterError instances with `name` set', async () => {
    mockFetchReturning({ status: 429 });
    try {
      await generateSummary(baseRequest());
      expect.fail('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(OpenRouterError);
      expect((err as OpenRouterError).name).toBe('OpenRouterError');
    }
  });
});

// ── finish_reason plumbing (Train #19 — truncation detection) ──────────────────
//
// generation c2dd2738 hit the conversion brief's hard max_tokens ceiling mid the
// 13-screen JSON array; the response was truncated, JSON.parse threw, and the
// failure was indistinguishable from a genuinely bad response because nothing
// read `choices[0].finish_reason`. chatCompletions() now surfaces it so a caller
// can tell "cut off by the token budget" apart from "the model returned garbage".

function baseChatRequest(overrides: Partial<ChatCompletionsRequest> = {}): ChatCompletionsRequest {
  return {
    systemPrompt: 'system',
    userPrompt: 'user',
    apiKey: 'test-key',
    model: 'test/model',
    maxTokens: 100,
    temperature: 0.2,
    timeoutMs: 5_000,
    appUrl: 'https://app.test.local',
    ...overrides,
  };
}

describe('chatCompletions — finish_reason', () => {
  it('surfaces finish_reason "length" (truncated by max_tokens)', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: '{"purpose":"X"' }, finish_reason: 'length' }] },
    });
    const result = await chatCompletions(baseChatRequest());
    expect(result.finishReason).toBe('length');
  });

  it('surfaces finish_reason "stop" for a normal completion', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: '{"purpose":"X"}' }, finish_reason: 'stop' }] },
    });
    const result = await chatCompletions(baseChatRequest());
    expect(result.finishReason).toBe('stop');
  });

  it('defaults finish_reason to null when the field is absent', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: '{"purpose":"X"}' } }] },
    });
    const result = await chatCompletions(baseChatRequest());
    expect(result.finishReason).toBeNull();
  });
});

// ── Provider pinning on side calls (2026-08-03) ────────────────────────────────
//
// Host-side side calls (questions gate, brief expander, domain research,
// summary, titles) went out with NO provider preferences, so OpenRouter was free
// to serve them from whichever upstream it liked. Measured that day: DeepSeek
// traffic was landing on Novita at $1.168/M prompt against first-party's
// $0.435/M, and 27x worse on cache reads. These calls are small but constant
// across every generation, which is the worst possible shape for a cold prefix
// cache. See src/services/controller/openrouter-provider-prefs.ts.

function lastRequestBody(): Record<string, unknown> {
  const call = (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1);
  const init = call![1] as { body: string };
  return JSON.parse(init.body) as Record<string, unknown>;
}

describe('chatCompletions — OpenRouter provider pinning', () => {
  it('pins a deepseek side call (v4-pro) to SiliconFlow then DeepInfra with fallbacks OFF', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: 'ok' } }] },
    });
    await chatCompletions(baseChatRequest({ model: 'deepseek/deepseek-v4-pro' }));

    expect(lastRequestBody()['provider']).toEqual({
      order: ['siliconflow/fp8', 'deepinfra/fp8'],
      allow_fallbacks: false,
    });
  });

  it('pins the flash model the same way (streamlake is its only listed endpoint)', async () => {
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: 'ok' } }] },
    });
    await chatCompletions(baseChatRequest({ model: 'deepseek/deepseek-v4-flash' }));

    expect(lastRequestBody()['provider']).toEqual({
      order: ['deepseek', 'streamlake'],
      allow_fallbacks: false,
    });
  });

  it('leaves a non-deepseek side call (Gemini vision) completely unpinned', async () => {
    // Nothing has been priced or probed for these, and an unmeasured pin is what
    // caused the original bug — the body must stay byte-identical to what shipped.
    mockFetchReturning({
      status: 200,
      _json: { choices: [{ message: { content: 'ok' } }] },
    });
    await chatCompletions(baseChatRequest({ model: 'google/gemini-2.5-flash' }));

    expect(lastRequestBody()).not.toHaveProperty('provider');
  });
});
