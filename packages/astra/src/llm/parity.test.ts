// Byte parity of the request layer against the wire captures of the old harness (07-real-wire-captures.md):
// every captured provider request (20, DeepSeek) is rebuilt from the stored session state of its scenario and the body
// our layer sends through the AI SDK is compared to the captured body. Only CRLF and the product name are normalised.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigStore } from '../config/index.js';
import type { ResolvedConfig } from '../config/index.js';
import type { MessageWithParts, StepFinishPart } from '../store/model.js';
import {
  assembleSystemPrompt,
  buildTitleStepInput,
  cleanTitle,
  resolveModel,
  runStep,
  titleContext,
  toModelMessages,
  type InstructionFs,
  type LlmTool,
  type ModelInfo,
  type StepEvent,
  type StepInput,
} from './index.js';

const OUT = fileURLToPath(new URL('../../../astra-parity/capture/out/', import.meta.url));

const SCENARIOS: { name: string; variant: 'main' | 'trunc' | 'extra' }[] = [
  { name: 'a-text', variant: 'main' },
  { name: 'b-tool-write-read', variant: 'main' },
  { name: 'c-edit', variant: 'main' },
  { name: 'd-bash', variant: 'main' },
  { name: 'e-truncation', variant: 'trunc' },
  { name: 'f-parallel-tools', variant: 'extra' },
  { name: 'g-glob-grep', variant: 'extra' },
];

const lf = (s: string): string => s.replace(/\r\n/g, '\n');
// same chain as prompts/gen-texts.mjs
const product = (s: string): string => s.replace(/opencode/g, 'Astra').replace(/OpenCode/g, 'Astra').replace(/OPENCODE/g, 'ASTRA');
const normaliseText = (s: string): string => product(lf(s));
/** CRLF and the product name are normalised inside every JSON string; structure and key order are compared as sent. */
function normalise(json: string): string {
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return normaliseText(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  return JSON.stringify(walk(JSON.parse(json)));
}

function firstDiff(actual: string, expected: string): string {
  let i = 0;
  while (i < actual.length && i < expected.length && actual[i] === expected[i]) i++;
  return `first difference at ${i} (actual ${actual.length} chars, expected ${expected.length})\n  actual:   ${JSON.stringify(actual.slice(Math.max(0, i - 80), i + 120))}\n  expected: ${JSON.stringify(expected.slice(Math.max(0, i - 80), i + 120))}`;
}

const read = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;

interface Capture {
  request: { headers: Record<string, string>; body: { messages: { role: string; content: unknown }[]; tools?: { function: { name: string; description: string; parameters: Record<string, unknown> } }[] } & Record<string, unknown> };
  response: { status: number; body: string };
  usage: Record<string, number>;
  costUsd: { offpeak: number; peak: number };
}

const configs = new Map<string, ResolvedConfig>();
function configFor(variant: string): ResolvedConfig {
  const hit = configs.get(variant);
  if (hit) return hit;
  const content = readFileSync(`${OUT}_config/sealed-config.${variant}.json`, 'utf8');
  const store = new ConfigStore({ dbPath: ':memory:', configContent: content, enableExa: false, globalConfigDir: `${OUT}__none__` }, {});
  const config = store.get('/app');
  configs.set(variant, config);
  return config;
}

/**
 * The old container's instruction files, pinned as they were when the captures were taken (`_resources/` beside them). Reading the live
 * `sandbox-base/resources` copies made every skill edit look like a request-layer regression; this test proves the wire layer, not skill text.
 */
const VIRTUAL_FILES: Record<string, string> = {
  '/opt/resources/skills/ui-ux-design/SKILL.md': `${OUT}_resources/skills/ui-ux-design/SKILL.md`,
  '/opt/resources/GENERATED-ASSETS.md': `${OUT}_resources/GENERATED-ASSETS.md`,
};
const virtualFs: InstructionFs = {
  exists: (file) => Promise.resolve(file in VIRTUAL_FILES),
  read: (file) => Promise.resolve(VIRTUAL_FILES[file] ? lf(readFileSync(VIRTUAL_FILES[file]!, 'utf8')) : ''),
  glob: (pattern, dir) => {
    const full = posix.join(dir, pattern);
    return Promise.resolve(full in VIRTUAL_FILES ? [full] : []);
  },
};

function toolsFrom(capture: Capture): LlmTool[] {
  const tools: LlmTool[] = (capture.request.body.tools ?? []).map((t) => ({
    id: t.function.name,
    description: t.function.description,
    jsonSchema: t.function.parameters,
  }));
  // the repair target is registered with the real tool table but never offered to the model
  tools.push({
    id: 'invalid',
    description: 'Do not use',
    jsonSchema: { type: 'object', properties: { tool: { type: 'string' }, error: { type: 'string' } }, required: ['tool', 'error'] },
    execute: (input) => Promise.resolve({ title: 'Invalid Tool', output: `The arguments provided to the tool are invalid: ${(input as { error: string }).error}`, metadata: {} }),
  });
  return tools;
}

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function fakeFetch(capture: Capture, sent: Sent[]): typeof fetch {
  return (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers as HeadersInit).forEach((value, key) => (headers[key] = value));
    sent.push({ url: String(input), headers, body: String(init?.body) });
    return Promise.resolve(new Response(capture.response.body, { status: capture.response.status, headers: { 'content-type': 'text/event-stream' } }));
  };
}

/** the provider turns one tool message holding N results into N `tool` messages */
const expandedCount = (messages: { role: string; content: unknown }[]): number =>
  messages.reduce((n, m) => n + (m.role === 'tool' && Array.isArray(m.content) ? m.content.length : 1), 0);

const sessionOf = (capture: Capture): string => capture.request.headers['x-session-id']!;

describe('wire parity with the captured old-harness requests', () => {
  if (!existsSync(OUT)) {
    it.skip('captures not present', () => undefined);
    return;
  }

  for (const scenario of SCENARIOS) {
    describe(scenario.name, () => {
      const dir = `${OUT}${scenario.name}/`;
      const stored = read<MessageWithParts[]>(`${dir}harness-messages.json`);
      const files = readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).sort();
      const config = configFor(scenario.variant);
      const model: ModelInfo = resolveModel(config, { providerID: 'deepseek', modelID: 'deepseek-v4-pro' }, { DEEPSEEK_API_KEY: 'test-key' });
      const build = config.agent['build']!;

      for (const file of files) {
        const capture = read<Capture>(dir + file);
        const isTitle = !capture.request.body.tools;

        it(`${file} (${isTitle ? 'title' : 'step'}) sends byte-identical body`, async () => {
          const sent: Sent[] = [];
          const events: StepEvent[] = [];
          const sessionID = sessionOf(capture);
          const base = { fetch: fakeFetch(capture, sent), signal: new AbortController().signal };
          const sentBody = (): string => sent[0]!.body;

          let expectedFinish: StepFinishPart | undefined;
          let stepInput: StepInput;
          if (isTitle) {
            // the title request is built from the history up to the first real user message of the session
            const ctx = titleContext({ title: `New session - ${new Date(0).toISOString()}`, history: stored });
            expect(ctx).toBeDefined();
            stepInput = await buildTitleStepInput({ model, sessionID, ctx: ctx!, ...base });
          } else {
            // history = stored messages before the assistant message this request produced
            const wanted = capture.request.body.messages.length - 1;
            let cut = -1;
            for (let i = 0; i < stored.length; i++) {
              if (stored[i]!.info.role !== 'assistant') continue;
              const converted = await toModelMessages(stored.slice(0, i), model);
              if (expandedCount(converted) === wanted) {
                cut = i;
                break;
              }
            }
            expect(cut, 'no stored prefix matches the captured message count').toBeGreaterThan(-1);
            const messages = await toModelMessages(stored.slice(0, cut), model);
            expectedFinish = stored[cut]!.parts.find((p): p is StepFinishPart => p.type === 'step-finish');
            const system = await assembleSystemPrompt({
              model,
              agentPrompt: build.prompt,
              environment: { model, directory: '/app', worktree: '/', isGit: false, platform: 'linux', now: new Date(2026, 9, 15) },
              instructions: { config, globalConfigDir: '/root/.config/astra', home: '/root', fs: virtualFs },
              // the skills list is the skills module's output: taken from the capture and re-wrapped by assemble
              skillsList: skillsListOf(capture),
            });
            stepInput = {
              model,
              sessionID,
              agent: { name: 'build', ...(build.prompt ? { prompt: build.prompt } : {}) },
              user: { id: 'msg_user' },
              system,
              messages,
              tools: toolsFrom(capture),
              ...base,
            };
          }

          const result = await runStep(stepInput, (e) => void events.push(e));
          expect(sent).toHaveLength(1);

          const actual = normalise(sentBody());
          const expected = normalise(JSON.stringify(capture.request.body));
          if (actual !== expected) throw new Error(firstDiff(actual, expected));

          // headers the provider sees
          expect(sent[0]!.url).toBe('http://host.docker.internal:18080/chat/completions');
          expect(sent[0]!.headers['x-session-id']).toBe(sessionID);
          expect(sent[0]!.headers['x-session-affinity']).toBe(sessionID);
          expect(sent[0]!.headers['content-type']).toBe('application/json');
          expect(sent[0]!.headers['authorization']).toBe('Bearer test-key');

          // response side: usage, finish reason, provider identity, cost
          // tokens straight from the provider usage object (also covers the unmetered title calls)
          const u = capture.usage;
          const reasoning = (capture.usage as unknown as { completion_tokens_details: { reasoning_tokens: number } }).completion_tokens_details.reasoning_tokens;
          expect(result.tokens).toEqual({
            total: u['total_tokens'],
            input: u['prompt_tokens']! - u['prompt_cache_hit_tokens']!,
            output: u['completion_tokens']! - reasoning,
            reasoning,
            cache: { write: 0, read: u['prompt_cache_hit_tokens'] },
          });
          if (!isTitle) {
            expect(expectedFinish, 'stored step-finish part').toBeDefined();
            expect(sentBody().length).toBeGreaterThan(30_000);
          }
          if (expectedFinish) {
            expect(result.tokens).toEqual(expectedFinish.tokens);
            expect(result.cost).toBe(expectedFinish.cost);
            expect(result.provider).toEqual(expectedFinish.provider);
            expect(result.reason).toBe(expectedFinish.reason);
          }
          if (isTitle) {
            const text = events.filter((e): e is Extract<StepEvent, { type: 'text-delta' }> => e.type === 'text-delta').map((e) => e.text).join('');
            expect(cleanTitle(text)).toBeTruthy();
            if (scenario.name === 'a-text') expect(cleanTitle(text)).toBe('Ok reply instruction');
          }
        });
      }
    });
  }

  it('repairs a length-truncated tool call to the invalid tool with the stored input', async () => {
    const dir = `${OUT}e-truncation/`;
    const stored = read<MessageWithParts[]>(`${dir}harness-messages.json`);
    const config = configFor('trunc');
    const model = resolveModel(config, { providerID: 'deepseek', modelID: 'deepseek-v4-pro' }, { DEEPSEEK_API_KEY: 'k' });
    // 003 is the first truncated step (assistant message #2 of the session holds the stored invalid part)
    const capture = read<Capture>(`${dir}003.json`);
    const storedInvalid = stored[2]!.parts.find((p) => p.type === 'tool');
    expect(storedInvalid && storedInvalid.type === 'tool' ? storedInvalid.tool : undefined).toBe('invalid');
    const events: StepEvent[] = [];
    const sent: Sent[] = [];
    await runStep(
      {
        model,
        sessionID: sessionOf(capture),
        agent: { name: 'build' },
        user: { id: 'msg_user' },
        system: 'sys',
        messages: await toModelMessages(stored.slice(0, 2), model),
        tools: toolsFrom(capture),
        signal: new AbortController().signal,
        fetch: fakeFetch(capture, sent),
      },
      (e) => void events.push(e),
    );
    const call = events.find((e): e is Extract<StepEvent, { type: 'tool-call' }> => e.type === 'tool-call');
    expect(call?.name).toBe('invalid');
    const finish = events.find((e): e is Extract<StepEvent, { type: 'finish-step' }> => e.type === 'finish-step');
    expect(finish?.reason).toBe('length');
    const input = call?.input as { tool: string; error: string };
    const part = storedInvalid && storedInvalid.type === 'tool' ? storedInvalid.state.input : undefined;
    expect(input.tool).toBe('write');
    // identical to the stored text, including the (Bun-style) native JSON error tail
    expect(input.error).toBe((part as { error: string }).error);
    expect(events.some((e) => e.type === 'tool-result' && e.name === 'invalid')).toBe(true);
  });
});

/** The `<available_skills>...</available_skills>` list as captured (the skills module formats it, not this layer). */
function skillsListOf(capture: Capture): string {
  const system = capture.request.body.messages[0]!.content as string;
  const start = system.indexOf('<available_skills>');
  const end = system.indexOf('</available_skills>') + '</available_skills>'.length;
  return system.slice(start, end);
}
