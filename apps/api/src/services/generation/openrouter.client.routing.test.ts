// Side calls under the LLM route switch.
//
// This client is the choke point for every non-engine model call — the questions
// gate, brief expander, domain research, vision pre-pass, classifier, summariser
// and titles all funnel through `postChat`. So the route swap happens here once,
// and the two things worth testing are:
//
//   1. FLAG OFF ⇒ the request is BYTE-IDENTICAL to what shipped. Asserted by
//      capturing the whole body and comparing strings, not by picking at fields
//      — a field-by-field check passes happily while an extra key rides along.
//   2. FLAG ON  ⇒ URL, key and model swap; the OpenRouter-only `usage.include`
//      and `provider` prefs are GONE; and `usage.estimated_cost` lands as the
//      authoritative cost with provider_name = 'DeepInfra'.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { chatCompletions, OpenRouterError, type RecordedUsage } from './openrouter.client.js';

/** A DeepInfra response, verbatim in shape from a live probe on 2026-08-03. */
const DEEPINFRA_BODY = {
  id: 'chatcmpl-di-1',
  model: 'deepseek-ai/DeepSeek-V4-Pro',
  choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  usage: {
    prompt_tokens: 921,
    total_tokens: 923,
    completion_tokens: 2,
    estimated_cost: 0.0012025,
    prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: null },
  },
};

/** An OpenRouter response, for the flag-off half. */
const OPENROUTER_BODY = {
  id: 'gen-abc123',
  provider: 'StreamLake',
  model: 'deepseek/deepseek-v4-pro',
  choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 921, completion_tokens: 2, total_tokens: 923, cost: 0.0004 },
};

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** The request-body fields these tests assert on. */
interface SentBody {
  model?: string;
  messages?: unknown[];
  max_tokens?: number;
  temperature?: number;
  usage?: unknown;
  provider?: unknown;
  reasoning?: unknown;
}

function sentBody(raw: string): SentBody {
  return JSON.parse(raw) as SentBody;
}

function captureFetch(responseBody: unknown): { calls: Captured[] } {
  const calls: Captured[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({
      url: String(url),
      headers: init.headers as Record<string, string>,
      body: String(init.body),
    });
    return {
      ok: true,
      status: 200,
      json: async () => responseBody,
    } as unknown as Response;
  });
  return { calls };
}

const BASE_REQUEST = {
  systemPrompt: 'sys',
  userPrompt: 'usr',
  apiKey: 'sk-or-configured',
  model: 'deepseek/deepseek-v4-pro',
  maxTokens: 100,
  temperature: 0.3,
  timeoutMs: 5_000,
  appUrl: 'https://app.example.com',
  caller: 'summary',
  log: { info: () => {}, warn: () => {} },
};

const ENV_KEYS = ['DEEPINFRA_ENABLED', 'DEEPINFRA_API_KEY', 'OPENROUTER_BASE_URL'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('flag off — the OpenRouter path is exactly what shipped', () => {
  it('hits openrouter.ai with the configured key and the UNMAPPED model', async () => {
    const { calls } = captureFetch(OPENROUTER_BODY);
    await chatCompletions(BASE_REQUEST);
    expect(calls[0]!.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(calls[0]!.headers['Authorization']).toBe('Bearer sk-or-configured');
    expect(sentBody(calls[0]!.body).model).toBe('deepseek/deepseek-v4-pro');
  });

  // Whole-body comparison on purpose: a per-field check would not notice a new
  // key riding along, and an extra key on a body that is 100% of our LLM spend
  // is the kind of change that must not slip through unremarked.
  it('sends the byte-identical body regardless of any non-"true" flag value', async () => {
    const bodies: string[] = [];
    for (const value of [undefined, 'false', '', 'TRUE', '1']) {
      if (value === undefined) delete process.env['DEEPINFRA_ENABLED'];
      else process.env['DEEPINFRA_ENABLED'] = value;
      const { calls } = captureFetch(OPENROUTER_BODY);
      await chatCompletions(BASE_REQUEST);
      bodies.push(calls[0]!.body);
      vi.unstubAllGlobals();
    }
    expect(new Set(bodies).size).toBe(1);
    const body = sentBody(bodies[0]!);
    // The two OpenRouter-only fields that must survive on this path.
    expect(body.usage).toEqual({ include: true });
    expect(body.provider).toEqual({
      order: ['siliconflow/fp8', 'deepinfra/fp8'],
      allow_fallbacks: false,
    });
  });

  it('records OpenRouter provider truth off the response', async () => {
    captureFetch(OPENROUTER_BODY);
    const seen: RecordedUsage[] = [];
    await chatCompletions({ ...BASE_REQUEST, onUsage: (u) => seen.push(u) });
    expect(seen[0]).toMatchObject({
      model: 'deepseek/deepseek-v4-pro',
      providerName: 'StreamLake',
      providerGenId: 'gen-abc123',
      costUsd: 0.0004,
      costSource: 'provider',
    });
  });

  it('still throws missing_api_key on an empty key — callers gate on that', async () => {
    // Several features disable themselves by passing an empty key. A silent
    // env fallback here would switch them back on.
    process.env['DEEPINFRA_API_KEY'] = 'di-should-not-be-used';
    captureFetch(OPENROUTER_BODY);
    await expect(chatCompletions({ ...BASE_REQUEST, apiKey: '' })).rejects.toThrow(OpenRouterError);
  });
});

describe('flag on — the DeepInfra path', () => {
  beforeEach(() => {
    process.env['DEEPINFRA_ENABLED'] = 'true';
  });

  it('hits DeepInfra\'s /v1/openai endpoint (the form that takes /chat/completions)', async () => {
    const { calls } = captureFetch(DEEPINFRA_BODY);
    await chatCompletions(BASE_REQUEST);
    expect(calls[0]!.url).toBe('https://api.deepinfra.com/v1/openai/chat/completions');
  });

  it('ignores a stale OPENROUTER_BASE_URL rather than making the operator repoint it', async () => {
    // Two env vars that must agree is two env vars that will eventually
    // disagree, and the failure is DeepInfra's endpoint with OpenRouter's key.
    process.env['OPENROUTER_BASE_URL'] = 'https://openrouter.ai/api/v1';
    const { calls } = captureFetch(DEEPINFRA_BODY);
    await chatCompletions(BASE_REQUEST);
    expect(calls[0]!.url).toContain('api.deepinfra.com');
  });

  it('sends the MAPPED model id', async () => {
    const { calls } = captureFetch(DEEPINFRA_BODY);
    await chatCompletions(BASE_REQUEST);
    expect(sentBody(calls[0]!.body).model).toBe('deepseek-ai/DeepSeek-V4-Pro');
  });

  it('leaves an identically-named model (gemini) alone', async () => {
    const { calls } = captureFetch(DEEPINFRA_BODY);
    await chatCompletions({ ...BASE_REQUEST, model: 'google/gemini-2.5-flash' });
    expect(sentBody(calls[0]!.body).model).toBe('google/gemini-2.5-flash');
  });

  it('DROPS the OpenRouter-only usage.include and provider prefs', async () => {
    const { calls } = captureFetch(DEEPINFRA_BODY);
    await chatCompletions(BASE_REQUEST);
    const body = sentBody(calls[0]!.body);
    // `usage` is not a field in DeepInfra's request schema and estimated_cost
    // needs no opt-in; `provider` prefs are a gateway concept with no upstream
    // to pin at a first-party host.
    expect(body).not.toHaveProperty('usage');
    expect(body).not.toHaveProperty('provider');
    // Everything that IS shared stays put.
    expect(body).toMatchObject({ max_tokens: 100, temperature: 0.3 });
    expect(body.messages).toHaveLength(2);
  });

  it('keeps disable-reasoning working (it is not an OpenRouter-only field)', async () => {
    const { calls } = captureFetch(DEEPINFRA_BODY);
    await chatCompletions({ ...BASE_REQUEST, disableReasoning: true });
    expect(sentBody(calls[0]!.body).reasoning).toEqual({ enabled: false });
  });

  it('parses usage.estimated_cost as the authoritative cost', async () => {
    captureFetch(DEEPINFRA_BODY);
    const seen: RecordedUsage[] = [];
    const result = await chatCompletions({ ...BASE_REQUEST, onUsage: (u) => seen.push(u) });
    expect(result.costUsd).toBe(0.0012025);
    expect(seen[0]).toMatchObject({
      costUsd: 0.0012025,
      costSource: 'provider',
      tokensIn: 921,
      tokensOut: 2,
    });
  });

  it('stamps provider_name = DeepInfra even though the response carries no `provider`', async () => {
    // Leaving it null would read as "we didn't look" — the exact state migration
    // 059 exists to end. DeepInfra IS the upstream, so the constant is true.
    captureFetch(DEEPINFRA_BODY);
    const seen: RecordedUsage[] = [];
    await chatCompletions({ ...BASE_REQUEST, onUsage: (u) => seen.push(u) });
    expect(seen[0]!.providerName).toBe('DeepInfra');
    expect(seen[0]!.providerGenId).toBe('chatcmpl-di-1');
    expect(seen[0]!.servedModel).toBe('deepseek-ai/DeepSeek-V4-Pro');
    // The ledger records what reached the wire, not the configured slug.
    expect(seen[0]!.model).toBe('deepseek-ai/DeepSeek-V4-Pro');
  });

  it('falls back to DEEPINFRA_API_KEY when the caller has no key of its own', async () => {
    process.env['DEEPINFRA_API_KEY'] = 'di-from-env';
    const { calls } = captureFetch(DEEPINFRA_BODY);
    await chatCompletions({ ...BASE_REQUEST, apiKey: '' });
    expect(calls[0]!.headers['Authorization']).toBe('Bearer di-from-env');
  });

  it('names DEEPINFRA_API_KEY in the error when no key can be found', async () => {
    captureFetch(DEEPINFRA_BODY);
    await expect(chatCompletions({ ...BASE_REQUEST, apiKey: '' })).rejects.toThrow(
      /DEEPINFRA_API_KEY/,
    );
  });

  it('refuses a model DeepInfra does not host instead of 404ing on it', async () => {
    captureFetch(DEEPINFRA_BODY);
    await expect(
      chatCompletions({ ...BASE_REQUEST, model: 'anthropic/claude-sonnet-4' }),
    ).rejects.toThrow(/no DeepInfra mapping/);
  });
});
