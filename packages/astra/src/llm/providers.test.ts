// Request bodies for the providers that have no wire capture (anthropic, openai Responses, moonshot) plus model
// resolution. These pin the current behaviour of the transforms the old harness applied; they are regression
// goldens, not parity proof (07 section 8: other providers were never captured).
import { describe, expect, it } from 'vitest';
import type { ResolvedConfig } from '../config/index.js';
import { ConfigStore } from '../config/index.js';
import type { MessageWithParts } from '../store/model.js';
import { ModelNotFoundError, resolveModel, runStep, toModelMessages, type LlmTool, type ModelInfo } from './index.js';

const SEALED = {
  model: 'deepseek/deepseek-v4-pro',
  agent: {},
  provider: {
    deepseek: { npm: '@ai-sdk/openai-compatible', api: 'https://api.deepseek.com', env: ['DEEPSEEK_API_KEY'], models: { 'deepseek-v4-pro': { limit: { context: 131072, output: 16384 }, options: { reasoningEffort: 'low' }, cost: { input: 0.66, output: 1.98, cache_read: 0.022 } } } },
    anthropic: {
      npm: '@ai-sdk/anthropic',
      api: 'https://api.anthropic.com/v1',
      env: ['ANTHROPIC_API_KEY'],
      models: {
        'claude-sonnet-5-5': { limit: { context: 1000000, output: 16384 }, options: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'medium' } },
        'claude-opus-5-5': { limit: { context: 1000000, output: 16384 } },
      },
    },
    openai: { npm: '@ai-sdk/openai', api: 'https://api.openai.com/v1', env: ['OPENAI_API_KEY'], models: { 'gpt-6.1-sol': { limit: { context: 1050000, output: 16384 }, options: { reasoningEffort: 'medium' } } } },
    moonshot: { npm: '@ai-sdk/openai-compatible', api: 'https://api.moonshot.ai/v1', env: ['MOONSHOT_API_KEY'], models: { 'kimi-k3': { limit: { context: 131072, output: 16384 }, options: { reasoningEffort: 'high' } } } },
  },
};

const config: ResolvedConfig = new ConfigStore(
  { dbPath: ':memory:', configContent: JSON.stringify(SEALED), enableExa: false, globalConfigDir: '/none' },
  {},
).get('/app');
const env = { ANTHROPIC_API_KEY: 'ak', OPENAI_API_KEY: 'ok', MOONSHOT_API_KEY: 'mk', DEEPSEEK_API_KEY: 'dk' };

const schema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: { filePath: { type: 'string', description: 'p' }, offset: { minimum: 0, type: 'integer', maximum: 9007199254740991 } },
  required: ['filePath'],
};
const tools: LlmTool[] = [
  { id: 'write', description: 'w', jsonSchema: schema },
  { id: 'read', description: 'r', jsonSchema: schema },
  { id: 'invalid', description: 'Do not use', jsonSchema: { type: 'object', properties: {}, required: [] } },
];

const history: MessageWithParts[] = [
  { info: { id: 'msg_1', sessionID: 'ses_1', role: 'user', time: { created: 1 }, agent: 'build', model: { providerID: 'x', modelID: 'y' } }, parts: [{ id: 'prt_1', sessionID: 'ses_1', messageID: 'msg_1', type: 'text', text: 'hello' }] },
];

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

async function send(model: ModelInfo, extra: { small?: boolean; messages?: MessageWithParts[] } = {}): Promise<Sent> {
  let sent: Sent | undefined;
  const f: typeof fetch = (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers as HeadersInit).forEach((v, k) => (headers[k] = v));
    sent = { url: String(input), headers, body: JSON.parse(String(init?.body)) as Record<string, unknown> };
    return Promise.resolve(new Response('{"error":{"message":"stop here"}}', { status: 500 }));
  };
  await runStep(
    {
      model,
      sessionID: 'ses_1',
      agent: { name: 'build' },
      user: { id: 'msg_1' },
      system: 'SYSTEM',
      messages: await toModelMessages(extra.messages ?? history, model),
      tools: extra.small ? [] : tools,
      ...(extra.small ? { small: true } : {}),
      signal: new AbortController().signal,
      fetch: f,
    },
    () => undefined,
  ).catch(() => undefined);
  return sent!;
}

describe('resolveModel', () => {
  it('builds capabilities, costs and keys from config alone', () => {
    const model = resolveModel(config, { providerID: 'deepseek', modelID: 'deepseek-v4-pro' }, env);
    expect(model.api).toEqual({ id: 'deepseek-v4-pro', url: 'https://api.deepseek.com', npm: '@ai-sdk/openai-compatible' });
    expect(model.cost).toEqual({ input: 0.66, output: 1.98, cache: { read: 0.022, write: 0 } });
    expect(model.capabilities.interleaved).toEqual({ field: 'reasoning_content' });
    expect(model.capabilities.input.image).toBe(false);
    expect(model.providerOptions['apiKey']).toBe('dk');
  });

  it('interleaves reasoning only for DeepSeek and adds the loader defaults', () => {
    expect(resolveModel(config, { providerID: 'moonshot', modelID: 'kimi-k3' }, env).capabilities.interleaved).toBe(false);
    const anthropic = resolveModel(config, { providerID: 'anthropic', modelID: 'claude-sonnet-5-5' }, env);
    expect(anthropic.providerOptions['headers']).toEqual({ 'anthropic-beta': 'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14' });
    expect(resolveModel(config, { providerID: 'openai', modelID: 'gpt-6.1-sol' }, env).providerOptions['headerTimeout']).toBe(10_000);
  });

  it('fails for unknown models', () => {
    expect(() => resolveModel(config, { providerID: 'deepseek', modelID: 'nope' }, env)).toThrow(ModelNotFoundError);
  });
});

describe('anthropic request', () => {
  it('sends max_tokens, adaptive thinking, effort, cache control on the system and the last two messages', async () => {
    const model = resolveModel(config, { providerID: 'anthropic', modelID: 'claude-sonnet-5-5' }, env);
    const { url, headers, body } = await send(model);
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(headers['anthropic-beta']).toContain('interleaved-thinking-2025-05-14');
    expect(headers['x-api-key']).toBe('ak');
    expect(headers['x-session-id']).toBe('ses_1');
    expect(body['max_tokens']).toBe(16384);
    expect(body['thinking']).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(body['output_config']).toEqual({ effort: 'medium' });
    expect(body['system']).toEqual([{ type: 'text', text: 'SYSTEM', cache_control: { type: 'ephemeral' } }]);
    expect(JSON.stringify(body['messages'])).toContain('"cache_control":{"type":"ephemeral"}');
    expect((body['tools'] as { name: string }[]).map((t) => t.name)).toEqual(['read', 'write']);
    expect(body).not.toHaveProperty('temperature');
  });
});

describe('openai request', () => {
  it('uses the Responses API without max tokens, with store:false, a cache key and strict:false sanitised tools', async () => {
    const model = resolveModel(config, { providerID: 'openai', modelID: 'gpt-6.1-sol' }, env);
    const { url, headers, body } = await send(model);
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(headers['originator']).toBe('astra');
    expect(headers['session-id']).toBe('ses_1');
    expect(headers['authorization']).toBe('Bearer ok');
    expect(body).not.toHaveProperty('max_output_tokens');
    expect(body['store']).toBe(false);
    expect(body['prompt_cache_key']).toBe('ses_1');
    expect(body['reasoning']).toEqual({ effort: 'medium' });
    expect((body['input'] as { role: string }[])[0]).toEqual({ role: 'developer', content: 'SYSTEM' });
    const sent = body['tools'] as { name: string; strict: boolean; parameters: Record<string, unknown> }[];
    expect(sent.map((t) => t.name)).toEqual(['read', 'write']);
    expect(sent.every((t) => t.strict === false)).toBe(true);
    // Codex-style lowering: no $schema, no integer bounds, `type` after properties/required
    expect(sent[0]!.parameters).toEqual({ properties: { filePath: { type: 'string', description: 'p' }, offset: { type: 'integer' } }, required: ['filePath'], type: 'object' });
    expect(Object.keys(sent[0]!.parameters)).toEqual(['properties', 'required', 'type']);
  });

  it('keeps store:false but sends no cache key on small (title) calls', async () => {
    const model = resolveModel(config, { providerID: 'openai', modelID: 'gpt-6.1-sol' }, env);
    const { body } = await send(model, { small: true });
    expect(body['store']).toBe(false);
    expect(body).not.toHaveProperty('prompt_cache_key');
    expect(body).not.toHaveProperty('tools');
  });
});

describe('moonshot request', () => {
  it('is a plain chat completion with reasoning_effort and without echoed empty reasoning', async () => {
    const model = resolveModel(config, { providerID: 'moonshot', modelID: 'kimi-k3' }, env);
    const assistant: MessageWithParts = {
      info: { id: 'msg_2', sessionID: 'ses_1', role: 'assistant', time: { created: 2 }, parentID: 'msg_1', modelID: 'kimi-k3', providerID: 'moonshot', mode: 'build', agent: 'build', path: { cwd: '/app', root: '/' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish: 'stop' },
      parts: [
        { id: 'prt_2', sessionID: 'ses_1', messageID: 'msg_2', type: 'step-start' },
        { id: 'prt_3', sessionID: 'ses_1', messageID: 'msg_2', type: 'text', text: 'hi' },
      ],
    };
    // with reasoning the SDK itself echoes it back as reasoning_content (nothing in our transform does for moonshot)
    const reasoned: MessageWithParts = {
      ...assistant,
      info: { ...assistant.info, id: 'msg_2b' },
      parts: [
        { id: 'prt_r', sessionID: 'ses_1', messageID: 'msg_2b', type: 'reasoning', text: 'let me think', time: { start: 1 } },
        { id: 'prt_t', sessionID: 'ses_1', messageID: 'msg_2b', type: 'text', text: 'hi' },
      ],
    };
    const next: MessageWithParts = { ...history[0]!, info: { ...history[0]!.info, id: 'msg_3' }, parts: [{ id: 'prt_4', sessionID: 'ses_1', messageID: 'msg_3', type: 'text', text: 'again' }] };
    const { url, body } = await send(model, { messages: [history[0]!, assistant, next] });
    expect(url).toBe('https://api.moonshot.ai/v1/chat/completions');
    expect(body['reasoning_effort']).toBe('high');
    expect(body['max_tokens']).toBe(16384);
    expect(body['stream_options']).toEqual({ include_usage: true });
    const messages = body['messages'] as Record<string, unknown>[];
    expect(messages[2]).toEqual({ role: 'assistant', content: 'hi' });
    const withReasoning = (await send(model, { messages: [history[0]!, reasoned, next] })).body['messages'] as Record<string, unknown>[];
    expect(withReasoning[2]).toEqual({ role: 'assistant', content: 'hi', reasoning_content: 'let me think' });
  });
});
