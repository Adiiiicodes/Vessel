import { describe, expect, it } from 'vitest';
import type { ResolvedConfig } from '../config/index.js';
import { ConfigStore } from '../config/index.js';
import { resolveModel, runStep, type StepEvent } from './index.js';

const config: ResolvedConfig = new ConfigStore(
  {
    dbPath: ':memory:',
    enableExa: false,
    globalConfigDir: '/none',
    configContent: JSON.stringify({
      agent: {},
      provider: { deepseek: { npm: '@ai-sdk/openai-compatible', api: 'https://api.deepseek.com', env: ['DEEPSEEK_API_KEY'], models: { 'deepseek-v4-pro': { limit: { context: 131072, output: 16384 }, options: { reasoningEffort: 'low' } } } } },
    }),
  },
  {},
).get('/app');
const model = resolveModel(config, { providerID: 'deepseek', modelID: 'deepseek-v4-pro' }, { DEEPSEEK_API_KEY: 'k' });

const chunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'deepseek-v4-pro', choices: [{ index: 0, delta, finish_reason: finish }], usage: null })}\n\n`;

/** A response that sends one text chunk and then hangs, like a stalled provider; follows the request's abort signal. */
function hangingFetch(): typeof fetch {
  return (_input, init) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(chunk({ role: 'assistant', content: 'partial' })));
        init?.signal?.addEventListener('abort', () => controller.error(new DOMException('This operation was aborted', 'AbortError')), { once: true });
      },
    });
    return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
  };
}

const base = {
  model,
  sessionID: 'ses_1',
  agent: { name: 'build' },
  user: { id: 'msg_1' },
  system: 'sys',
  messages: [{ role: 'user' as const, content: 'hi' }],
  tools: [],
};

describe('abort', () => {
  it('rejects with an AbortError (not a retryable provider error) when aborted mid-stream', async () => {
    const controller = new AbortController();
    const events: StepEvent[] = [];
    const run = runStep({ ...base, signal: controller.signal, fetch: hangingFetch() }, (event) => {
      events.push(event);
      if (event.type === 'text-delta') controller.abort();
    });
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(events.some((e) => e.type === 'text-delta' && e.text === 'partial')).toBe(true);
    expect(events.some((e) => e.type === 'finish-step')).toBe(false);
  });

  it('rejects with an AbortError when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runStep({ ...base, signal: controller.signal, fetch: hangingFetch() }, () => undefined)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
