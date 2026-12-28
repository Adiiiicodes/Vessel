// A whole Astra server in one process for the session tests: Fastify + store + the real session runtime, the real
// tool registry working in a temp workspace, and a scripted `fetch` standing in for the provider. Nothing here
// touches the network.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AstraEnv } from '../../config/index.js';
import type { BusEvent } from '../../events/index.js';
import { buildServer, type ServerContext } from '../../server/index.js';
import { openStore } from '../../store/index.js';
import type { MessageWithParts, SessionInfo } from '../../store/index.js';
import { createSessionRuntime } from '../runtime.js';
import type { SessionRuntimeOptions } from '../state.js';

export function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** ripgrep for the glob/grep tools: PATH, else `ASTRA_TEST_RG`; undefined skips those scenarios. */
export function findRg(): string | undefined {
  for (const candidate of [process.env['ASTRA_TEST_RG'], 'rg']) {
    if (candidate && spawnSync(candidate, ['--version'], { stdio: 'ignore' }).status === 0) return candidate;
  }
  return undefined;
}

export const sseResponse = (body: string, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers: { 'content-type': 'text/event-stream', ...headers } });

/** A provider error the way fake providers answer: always with `retry-after-ms`, so retries do not wait 2 s. */
export const errorResponse = (status: number, message: string): Response =>
  new Response(JSON.stringify({ error: { message, type: 'error' } }), {
    status,
    headers: { 'content-type': 'application/json', 'retry-after-ms': '1' },
  });

export interface Rig {
  app: FastifyInstance;
  ctx: ServerContext;
  /** `<root>/app`, the instance directory */
  dir: string;
  /** the worktree root handed to the runtime, so tool titles read `app/...` like the captures */
  root: string;
  events: BusEvent[];
  /** every body the provider received, in order (title calls included) */
  requests: { body: Record<string, unknown>; headers: Record<string, string> }[];
  createSession(body?: Record<string, unknown>): Promise<SessionInfo>;
  prompt(sessionID: string, body: Record<string, unknown>): Promise<{ status: number; body: string; json: MessageWithParts | undefined }>;
  post(url: string, body?: unknown): Promise<{ status: number; body: string }>;
  get(url: string): Promise<{ status: number; json: unknown }>;
  /** events of this instance from now on */
  collect(): { events: BusEvent[]; stop(): void };
  close(): Promise<void>;
}

export interface RigOptions {
  config: Record<string, unknown>;
  /** the provider: gets the parsed request body, answers with a Response */
  provider: (body: Record<string, unknown>, init: RequestInit) => Response | Promise<Response>;
  runtime?: Partial<SessionRuntimeOptions>;
  env?: NodeJS.ProcessEnv;
}

export async function makeRig(options: RigOptions): Promise<Rig> {
  const root = tempDir('astra-e2e-');
  const dir = path.join(root, 'app');
  mkdirSync(dir, { recursive: true });
  const env: AstraEnv = {
    dbPath: path.join(root, 'engine', 'astra.db'),
    configContent: JSON.stringify(options.config),
    enableExa: false,
    globalConfigDir: path.join(root, 'global-config'),
  };
  const requests: Rig['requests'] = [];
  const fetchImpl = ((input: unknown, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers as HeadersInit).forEach((value, key) => (headers[key] = value));
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ body, headers });
    return Promise.resolve(options.provider(body, init ?? {}));
  }) as typeof fetch;

  const opened = openStore(env.dbPath);
  const app = buildServer({
    env,
    processEnv: {},
    store: opened.store,
    runtime: (ctx) =>
      createSessionRuntime({
        ctx,
        env: { ...process.env, SHELL: '', DEEPSEEK_API_KEY: 'test-key', ANTHROPIC_API_KEY: 'test-key', OPENAI_API_KEY: 'test-key', ...options.env },
        fetch: fetchImpl,
        worktree: () => root,
        home: path.join(root, 'home'),
        toolPaths: {
          dataDir: path.join(root, 'data'),
          tmpDir: path.join(root, 'tmp'),
          toolOutputDir: path.join(root, 'data', 'tool-output'),
        },
        ...(findRg() ? { rg: findRg() as string } : {}),
        sleep: () => Promise.resolve(),
        ...options.runtime,
      }),
  });
  const ctx = app.astra;
  const events: BusEvent[] = [];
  const unsubscribe = ctx.bus.subscribe((event) => {
    if (event.location?.directory === dir) events.push(event);
  });

  const call = async (method: 'GET' | 'POST', url: string, body?: unknown): Promise<{ status: number; body: string }> => {
    const res = await app.inject({
      method,
      url,
      ...(body === undefined ? {} : { payload: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    return { status: res.statusCode, body: res.body };
  };
  const q = `directory=${encodeURIComponent(dir)}`;

  return {
    app,
    ctx,
    dir,
    root,
    events,
    requests,
    async createSession(body = {}) {
      const res = await call('POST', `/session?${q}`, body);
      return JSON.parse(res.body) as SessionInfo;
    },
    async prompt(sessionID, body) {
      const res = await call('POST', `/session/${sessionID}/message?${q}`, body);
      return { ...res, json: res.status === 200 ? (JSON.parse(res.body) as MessageWithParts) : undefined };
    },
    post: (url, body) => call('POST', url.includes('?') ? url : `${url}?${q}`, body),
    async get(url) {
      const res = await call('GET', url.includes('?') ? url : `${url}?${q}`);
      return { status: res.status, json: res.body ? (JSON.parse(res.body) as unknown) : undefined };
    },
    collect() {
      const mine: BusEvent[] = [];
      const stop = ctx.bus.subscribe((event) => {
        if (event.location?.directory === dir) mine.push(event);
      });
      return { events: mine, stop };
    },
    async close() {
      unsubscribe();
      await app.close();
      opened.store.close();
    },
  };
}

/** Wait until `predicate` holds (events arrive from forked work such as the title call). */
export async function until(predicate: () => boolean, what: string, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export interface ChatSpec {
  reasoning?: string;
  text?: string;
  tools?: { id: string; name: string; args: Record<string, unknown> | string }[];
  finish?: 'stop' | 'tool_calls' | 'length' | 'content_filter';
  usage?: { prompt: number; completion: number; hit?: number };
}

/** An OpenAI-compatible chat-completions SSE body in the shape DeepSeek sent (07 section 3). */
export function chatSse(spec: ChatSpec): string {
  const frames: unknown[] = [];
  const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage: unknown = null): unknown => ({
    id: 'resp-0001',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'deepseek-v4-pro',
    system_fingerprint: 'fp',
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
    usage,
  });
  frames.push(chunk({ role: 'assistant', content: null, reasoning_content: '' }));
  for (const word of spec.reasoning?.match(/\S+\s*/g) ?? []) frames.push(chunk({ content: null, reasoning_content: word }));
  for (const word of spec.text?.match(/\S+\s*/g) ?? []) frames.push(chunk({ content: word, reasoning_content: null }));
  (spec.tools ?? []).forEach((tool, index) => {
    const args = typeof tool.args === 'string' ? tool.args : JSON.stringify(tool.args);
    frames.push(chunk({ tool_calls: [{ index, id: tool.id, type: 'function', function: { name: tool.name, arguments: '' } }] }));
    for (let i = 0; i < args.length; i += 3) frames.push(chunk({ tool_calls: [{ index, function: { arguments: args.slice(i, i + 3) } }] }));
  });
  const usage = spec.usage ?? { prompt: 100, completion: 5, hit: 0 };
  const hit = usage.hit ?? 0;
  frames.push(
    chunk({ content: '', reasoning_content: null }, spec.finish ?? (spec.tools?.length ? 'tool_calls' : 'stop'), {
      prompt_tokens: usage.prompt,
      completion_tokens: usage.completion,
      total_tokens: usage.prompt + usage.completion,
      prompt_tokens_details: { cached_tokens: hit },
      completion_tokens_details: { reasoning_tokens: 0 },
      prompt_cache_hit_tokens: hit,
      prompt_cache_miss_tokens: usage.prompt - hit,
    }),
  );
  return frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n';
}

/** A small sealed-config stand-in for the synthetic tests (the e2e parity tests use the captured real one). */
export function miniConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: 'deepseek/deepseek-v4-pro',
    small_model: 'deepseek/deepseek-v4-pro',
    agent: { build: { mode: 'primary', model: 'deepseek/deepseek-v4-pro', prompt: 'You are a test persona.' } },
    permission: { edit: 'allow', bash: 'allow', webfetch: 'deny', external_directory: { '*': 'deny' } },
    compaction: { auto: true },
    provider: {
      deepseek: {
        npm: '@ai-sdk/openai-compatible',
        api: 'http://provider.invalid',
        env: ['DEEPSEEK_API_KEY'],
        models: {
          'deepseek-v4-pro': {
            limit: { context: 131072, output: 16384 },
            options: { reasoningEffort: 'low' },
            cost: { input: 0.66, output: 1.98, cache_read: 0.022 },
          },
        },
      },
    },
    ...overrides,
  };
}
