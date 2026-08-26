// The ledger's `provider` column must name the gateway that actually served the
// call.
//
// It did not. `SideCallRecorder.record` hardcoded `provider: 'openrouter'`, so
// the moment DEEPINFRA_ENABLED=true shipped, every side call kept recording
// OpenRouter: run 2d464e3b's image_plan / brief_expander / title_generation /
// post_gen_summary rows all read `provider='openrouter'` while the boot line
// said `side_call_base_url=deepinfra` and the responses came back with
// DeepInfra's `chatcmpl-` ids and `estimated_cost`. The HTTP was right; the
// column was a constant.
//
// Two halves, tested separately because they are two different bugs waiting to
// happen: the client must REPORT the route it took, and the recorder must WRITE
// what it was told rather than what it assumes.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { chatCompletions, type RecordedUsage } from '../generation/openrouter.client.js';
import { SideCallRecorder } from './side-call-recorder.js';

const DEEPINFRA_BODY = {
  id: 'chatcmpl-di-1',
  model: 'google/gemini-2.5-flash',
  choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, estimated_cost: 0.0001 },
};

const OPENROUTER_BODY = {
  id: 'gen-abc123',
  provider: 'Google',
  model: 'google/gemini-2.5-flash',
  choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cost: 0.0002 },
};

const ORIGINAL_ENV = { ...process.env };

function stubFetch(body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => body }) as unknown as Response),
  );
}

async function callAndCapture(): Promise<RecordedUsage> {
  let captured: RecordedUsage | undefined;
  await chatCompletions({
    systemPrompt: 's',
    userPrompt: 'u',
    apiKey: 'sk-test',
    model: 'google/gemini-2.5-flash',
    maxTokens: 5,
    temperature: 0,
    timeoutMs: 5_000,
    appUrl: 'https://app.test',
    caller: 'post_generation_summary',
    log: { info: vi.fn(), warn: vi.fn() },
    onUsage: (u) => {
      captured = u;
    },
  });
  if (!captured) throw new Error('onUsage was never called');
  return captured;
}

beforeEach(() => {
  process.env = { ...ORIGINAL_ENV };
});
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the client reports the gateway it actually used', () => {
  it('reports deepinfra when the route is deepinfra', async () => {
    process.env['DEEPINFRA_ENABLED'] = 'true';
    process.env['DEEPINFRA_API_KEY'] = 'di-key';
    stubFetch(DEEPINFRA_BODY);

    const usage = await callAndCapture();

    expect(usage.provider).toBe('deepinfra');
    // The disambiguating evidence asked for in the report: a `chatcmpl-` id is
    // DeepInfra, a `gen-` id is OpenRouter.
    expect(usage.providerGenId).toMatch(/^chatcmpl-/);
    expect(usage.providerName).toBe('DeepInfra');
  });

  it('reports openrouter when the flag is off', async () => {
    delete process.env['DEEPINFRA_ENABLED'];
    stubFetch(OPENROUTER_BODY);

    const usage = await callAndCapture();

    expect(usage.provider).toBe('openrouter');
    expect(usage.providerGenId).toMatch(/^gen-/);
    expect(usage.providerName).toBe('Google');
  });
});

describe('the recorder writes the reported gateway, not a constant', () => {
  const ctx = {
    generationId: 'g1',
    projectId: 'p1',
    userId: 'u1',
    isRefinement: false,
  };

  it('stamps deepinfra on a deepinfra side call', () => {
    const rec = new SideCallRecorder(ctx);
    rec.record('post_gen_summary', {
      model: 'google/gemini-2.5-flash',
      tokensIn: 10,
      tokensOut: 2,
      costUsd: 0.0001,
      provider: 'deepinfra',
      providerGenId: 'chatcmpl-di-1',
      providerName: 'DeepInfra',
    });
    expect(rec.drain()[0]?.provider).toBe('deepinfra');
  });

  it('stamps openrouter on an openrouter side call', () => {
    const rec = new SideCallRecorder(ctx);
    rec.record('brief_expander', {
      model: 'google/gemini-2.5-flash',
      tokensIn: 10,
      tokensOut: 2,
      costUsd: 0.0002,
      provider: 'openrouter',
      providerGenId: 'gen-abc123',
      providerName: 'Google',
    });
    expect(rec.drain()[0]?.provider).toBe('openrouter');
  });

  // Back-compat: a hand-built usage object (tests, non-client callers) keeps the
  // previous meaning rather than recording null.
  it('defaults to openrouter when the caller did not say', () => {
    const rec = new SideCallRecorder(ctx);
    rec.record('title_generation', {
      model: 'm',
      tokensIn: 1,
      tokensOut: 1,
      costUsd: 0,
    });
    expect(rec.drain()[0]?.provider).toBe('openrouter');
  });

  // Media spend is not a gateway call at all and must be untouched by this.
  it('leaves media spend recorded against fal', () => {
    const rec = new SideCallRecorder(ctx);
    rec.recordMedia({ stage: 'media_image', units: 2, costUsd: 0.02, model: 'fal/flux' });
    expect(rec.drain()[0]?.provider).toBe('fal');
  });
});
