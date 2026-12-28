// B2-O: spans asserted with the in-memory exporter against the real server/loop/processor/tools (scripted provider),
// the exporters, and the provider-side trace replay.
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BusEvent } from '../events/index.js';
import { resolveFeatures } from '../phase2/features.js';
import { chatSse, errorResponse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import { JsonlSpanExporter, MemoryExporter, OtlpHttpExporter, otlpPayload, parseOtlpHeaders, tracesUrl } from './exporters.js';
import { installObs, resolveExporters } from './install.js';
import { normalizeEvents, parseTrace, recordingFetch, replayFetch } from './trace.js';
import { ObsTracker } from './tracker.js';
import type { ObsSpan } from './types.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const NOW = new Date('2026-01-02T03:04:05Z');
const text = (value: string): { type: 'text'; text: string }[] => [{ type: 'text', text: value }];
const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
const byName = (spans: ObsSpan[], prefix: string): ObsSpan[] => spans.filter((s) => s.name.startsWith(prefix));
const attr = (span: ObsSpan | undefined, key: string): unknown => span?.attributes[key];
const sessionHeader = (init: RequestInit | undefined): string => new Headers(init?.headers as HeadersInit).get('x-session-id') ?? '';

function scripted(steps: ChatSpec[]): (body: Record<string, unknown>) => Response {
  let index = 0;
  return (body) => {
    if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
    const next = steps[index++];
    if (next === undefined) throw new Error('provider script exhausted');
    return sseResponse(chatSse(next));
  };
}

/** a rig with the obs hooks installed over `mem` through the test seam (the flags are not needed there) */
async function start(provider: (body: Record<string, unknown>, init: RequestInit) => Response | Promise<Response>, mem: MemoryExporter): Promise<Rig> {
  rig = await makeRig({
    config: miniConfig(),
    provider,
    runtime: { now: () => NOW, phase2Hooks: (reg) => void installObs(reg, [mem]) },
  });
  return rig;
}

/** a child session answers from its own queue; the parent calls the `task` tool once, then answers */
function delegating(): { provider: (body: Record<string, unknown>, init: RequestInit) => Response; parent: { id: string } } {
  const parent = { id: '' };
  const queues: Record<string, ChatSpec[]> = {};
  return {
    parent,
    provider: (body, init) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'T' }));
      const sid = sessionHeader(init);
      const queue = (queues[sid] ??=
        sid === parent.id
          ? [{ tools: [{ id: 'call_t', name: 'task', args: { description: 'look', prompt: 'say hi', subagent_type: 'general' } }] }, { text: 'parent done' }]
          : [{ text: 'child says hi' }]);
      return sseResponse(chatSse(queue.shift() as ChatSpec));
    },
  };
}

describe('flags off', () => {
  it('register no hook', async () => {
    let any = true;
    rig = await makeRig({
      config: miniConfig(),
      provider: scripted([{ text: 'hi' }]),
      runtime: { phase2Hooks: (reg) => void (any = (['preStep', 'postStep', 'preTool', 'postTool'] as const).some((p) => reg.has(p))) },
    });
    const session = await rig.createSession();
    await rig.prompt(session.id, { parts: text('hello'), agent: 'build' });
    expect(any).toBe(false);
  });

  it('resolve to no sink, even with OTEL env vars set', () => {
    expect(resolveExporters(resolveFeatures({}), { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x' })).toEqual([]);
  });
});

describe('spans', () => {
  it('a text turn is invoke_agent > chat with GenAI usage attributes', async () => {
    const mem = new MemoryExporter();
    const r = await start(scripted([{ text: 'hello there', usage: { prompt: 5000, completion: 40, hit: 4096 } }]), mem);
    const session = await r.createSession();
    await r.prompt(session.id, { parts: text('hi'), agent: 'build' });
    const [chat] = byName(mem.spans, 'chat');
    const [root] = byName(mem.spans, 'invoke_agent');
    expect(mem.spans).toHaveLength(2);
    expect(root).toMatchObject({ name: 'invoke_agent build', kind: 'internal', status: 'unset' });
    expect(chat).toMatchObject({ name: 'chat deepseek-v4-pro', kind: 'client', parentSpanId: root?.spanId, traceId: root?.traceId });
    expect(chat?.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'deepseek',
      'gen_ai.request.model': 'deepseek-v4-pro',
      'gen_ai.response.model': 'deepseek-v4-pro',
      'gen_ai.response.finish_reasons': ['stop'],
      'gen_ai.conversation.id': session.id,
      'gen_ai.usage.input_tokens': 5000,
      'gen_ai.usage.output_tokens': 40,
      'gen_ai.usage.cache_read.input_tokens': 4096,
      'gen_ai.usage.cache_creation.input_tokens': 0,
      'astra.kind': 'step',
      'astra.step.index': 0,
      'astra.cache.hit_tokens': 4096,
      'astra.cache.miss_tokens': 904,
      'astra.prefix.diverged': 'first',
    });
    expect(attr(chat, 'astra.cache.hit_ratio')).toBeCloseTo(4096 / 5000, 6);
    expect(attr(chat, 'astra.cost.usd') as number).toBeGreaterThan(0);
    expect(attr(chat, 'astra.prefix.system_hash')).toMatch(/^[0-9a-f]{16}$/);
    expect(attr(root, 'astra.turn.steps')).toBe(1);
    expect(attr(root, 'gen_ai.usage.input_tokens')).toBe(5000);
    expect(root?.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(root?.spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('a tool turn is one trace: chat(tool-calls) > execute_tool, then chat(stop), under one invoke_agent', async () => {
    const mem = new MemoryExporter();
    let dir = '';
    const script = scripted([
      { tools: [{ id: 'call_1', name: 'write', args: { filePath: 'a.txt', content: 'hi' } }], usage: { prompt: 5000, completion: 60, hit: 4096 } },
      { text: 'done', usage: { prompt: 5200, completion: 10, hit: 5120 } },
    ]);
    const r = await start((body) => script(body), mem);
    dir = r.dir;
    const session = await r.createSession();
    await r.prompt(session.id, { parts: text('write a file'), agent: 'build' });
    expect(dir).toBe(r.dir);
    const [root] = byName(mem.spans, 'invoke_agent');
    const chats = byName(mem.spans, 'chat');
    const [tool] = byName(mem.spans, 'execute_tool');
    expect(mem.spans).toHaveLength(4);
    expect(new Set(mem.spans.map((s) => s.traceId)).size).toBe(1);
    expect(chats.map((c) => attr(c, 'gen_ai.response.finish_reasons'))).toEqual([['tool-calls'], ['stop']]);
    expect(chats.every((c) => c.parentSpanId === root?.spanId)).toBe(true);
    expect(tool).toMatchObject({ name: 'execute_tool write', kind: 'internal', status: 'unset', parentSpanId: chats[0]?.spanId });
    expect(tool?.attributes).toMatchObject({ 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'write', 'gen_ai.tool.call.id': 'call_1', 'gen_ai.tool.type': 'function' });
    expect(tool && chats[0] && tool.startMs >= chats[0].startMs && tool.endMs <= chats[0].endMs).toBe(true);
    expect(attr(root, 'astra.turn.steps')).toBe(2);
    expect(attr(chats[1], 'astra.prefix.diverged')).toBe('none');
  });

  it('a failing tool is an execute_tool span in error status and the turn goes on', async () => {
    const mem = new MemoryExporter();
    const script = scripted([{ tools: [{ id: 'call_x', name: 'read', args: { filePath: 'missing.txt' } }] }, { text: 'sorry' }]);
    const r = await start((body) => script(body), mem);
    const session = await r.createSession();
    await r.prompt(session.id, { parts: text('read it'), agent: 'build' });
    const [tool] = byName(mem.spans, 'execute_tool');
    expect(tool?.status).toBe('error');
    expect(attr(tool, 'error.type')).toBe('tool_error');
    expect(byName(mem.spans, 'invoke_agent')[0]?.status).toBe('unset');
  });

  it('a subagent session hangs under the parent task tool span, in the parent trace', async () => {
    const mem = new MemoryExporter();
    const d = delegating();
    const r = await start(d.provider, mem);
    const session = await r.createSession();
    d.parent.id = session.id;
    await r.prompt(session.id, { parts: text('delegate'), agent: 'build' });
    const roots = byName(mem.spans, 'invoke_agent');
    const task = byName(mem.spans, 'execute_tool task')[0];
    const parentRoot = roots.find((s) => attr(s, 'astra.session.kind') === 'main');
    const childRoot = roots.find((s) => attr(s, 'astra.session.kind') === 'child');
    expect(roots).toHaveLength(2);
    expect(task?.attributes['gen_ai.tool.call.id']).toBe('call_t');
    expect(childRoot?.parentSpanId).toBe(task?.spanId);
    expect(new Set(mem.spans.map((s) => s.traceId)).size).toBe(1);
    expect(attr(childRoot, 'gen_ai.conversation.id')).not.toBe(session.id);
    const childChat = mem.spans.find((s) => s.name.startsWith('chat') && s.parentSpanId === childRoot?.spanId);
    expect(attr(childChat, 'astra.kind')).toBe('child');
    expect(parentRoot?.parentSpanId).toBeUndefined();
  });

  it('a provider error closes the dangling step and turn as errors at the next step; the next turn is healthy', async () => {
    const mem = new MemoryExporter();
    let calls = 0;
    const r = await start((body) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'T' }));
      return calls++ === 0 ? errorResponse(401, 'bad key') : sseResponse(chatSse({ text: 'fine' }));
    }, mem);
    const session = await r.createSession();
    await r.prompt(session.id, { parts: text('one'), agent: 'build' });
    expect(mem.spans).toHaveLength(0); // no hook fires after a provider error: nothing to export yet
    await r.prompt(session.id, { parts: text('two'), agent: 'build' });
    const roots = byName(mem.spans, 'invoke_agent');
    const chats = byName(mem.spans, 'chat');
    expect(roots.map((s) => s.status)).toEqual(['error', 'unset']);
    expect(chats.map((s) => s.status)).toEqual(['error', 'unset']);
    expect(attr(chats[0], 'error.type')).toBeTruthy();
    expect(chats[0]?.statusMessage).toContain('bad key');
  });

  it('ASTRA_FEATURES=obs.jsonl=<dir> alone turns it on through the builtin installer, and does not change the request bodies', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-obs-'));
    const bodies: string[][] = [];
    for (const env of [{}, { ASTRA_FEATURES: `obs.jsonl=${dir}` }]) {
      const seen: string[] = [];
      const script = scripted([{ text: 'hi there' }]);
      rig = await makeRig({ config: miniConfig(), provider: (body) => (seen.push(JSON.stringify(body).replace(/astra-e2e-[A-Za-z0-9]+/g, 'X')), script(body)), env, runtime: { now: () => NOW } });
      const session = await rig.createSession();
      await rig.prompt(session.id, { parts: text('hello'), agent: 'build' });
      bodies.push(seen.filter((b) => !b.includes('title generator')));
      await rig.close();
      rig = undefined;
    }
    expect(bodies[1]).toEqual(bodies[0]);
    const lines = readFileSync(path.join(dir, 'spans.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as ObsSpan);
    expect(lines.map((s) => s.name)).toEqual(['chat deepseek-v4-pro', 'invoke_agent build']);
  });

  it('sweep closes a silent step as incomplete', () => {
    const mem = new MemoryExporter();
    let clock = 0;
    const tracker = new ObsTracker({ exporter: mem, now: () => clock, staleMs: 1000 });
    const ctx = { sessionID: 's1', agent: 'build', model: { providerID: 'p', modelID: 'm' }, step: 1, messages: () => [] } as never;
    void tracker.hooks().preStep?.(ctx);
    clock = 500;
    tracker.sweep();
    expect(mem.spans).toHaveLength(0);
    clock = 2000;
    tracker.sweep();
    expect(mem.spans.map((s) => [s.name, s.status, s.attributes['error.type']])).toEqual([
      ['chat m', 'error', 'incomplete'],
      ['invoke_agent build', 'error', 'incomplete'],
    ]);
    return tracker.shutdown();
  });
});

describe('hooks contract worked example (14-hooks-and-observability 1.6)', () => {
  it('a preTool module denies .env writes through the phase2Hooks seam and the turn goes on', async () => {
    const script = scripted([{ tools: [{ id: 'call_e', name: 'write', args: { filePath: '.env.local', content: 'X=1' } }] }, { text: 'ok' }]);
    let denied = 0;
    rig = await makeRig({
      config: miniConfig(),
      provider: (body) => script(body),
      runtime: {
        phase2Hooks: (reg) =>
          reg.register('env-guard', {
            preTool(_ctx, call) {
              const target = (call.args as { filePath?: unknown } | null)?.filePath;
              if (call.tool !== 'write' || typeof target !== 'string' || !/(^|[\\/])\.env(\.|$)/.test(target)) return;
              denied++;
              return { deny: 'Writing .env files is not allowed here.' };
            },
          }),
      },
    });
    const session = await rig.createSession();
    const res = await rig.prompt(session.id, { parts: text('write env'), agent: 'build' });
    expect(res.status).toBe(200);
    expect(denied).toBe(1);
  });
});

describe('exporters', () => {
  const span: ObsSpan = {
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    parentSpanId: 'c'.repeat(16),
    name: 'chat m',
    kind: 'client',
    startMs: 1_700_000_000_123,
    endMs: 1_700_000_000_456,
    attributes: { s: 'x', n: 5, f: 0.5, b: true, a: ['stop'] },
    status: 'error',
    statusMessage: 'boom',
  };

  it('otlpPayload is OTLP JSON: hex ids, nano strings, int64 as strings, integer enums', () => {
    const out = otlpPayload([span], 'astra') as { resourceSpans: { scopeSpans: { spans: Record<string, unknown>[] }[] }[] };
    const s = out.resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(s).toMatchObject({
      traceId: span.traceId,
      parentSpanId: span.parentSpanId,
      kind: 3,
      startTimeUnixNano: '1700000000123000000',
      endTimeUnixNano: '1700000000456000000',
      status: { code: 2, message: 'boom' },
    });
    expect(s?.['attributes']).toEqual([
      { key: 's', value: { stringValue: 'x' } },
      { key: 'n', value: { intValue: '5' } },
      { key: 'f', value: { doubleValue: 0.5 } },
      { key: 'b', value: { boolValue: true } },
      { key: 'a', value: { arrayValue: { values: [{ stringValue: 'stop' }] } } },
    ]);
  });

  it('batches into one POST of /v1/traces with headers, returns at once, and counts drops', async () => {
    const posts: { url: string; headers: Record<string, string>; body: string }[] = [];
    let fail = false;
    const fetchStub = ((url: string, init: RequestInit) => {
      posts.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      return Promise.resolve(new Response('', { status: fail ? 500 : 200 }));
    }) as unknown as typeof fetch;
    const exporter = new OtlpHttpExporter({ url: tracesUrl('http://collector:4318/'), headers: parseOtlpHeaders('authorization=Bearer t, x-k=v'), fetch: fetchStub, batchSize: 3, flushMs: 60_000 });
    exporter.export([span]);
    exporter.export([span]);
    expect(posts).toHaveLength(0);
    exporter.export([span]); // batch full
    await exporter.flush();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ url: 'http://collector:4318/v1/traces', headers: { 'content-type': 'application/json', authorization: 'Bearer t', 'x-k': 'v' } });
    const sent = JSON.parse(posts[0]?.body ?? '{}') as { resourceSpans: { scopeSpans: { spans: unknown[] }[] }[] };
    expect(sent.resourceSpans[0]?.scopeSpans[0]?.spans).toHaveLength(3);
    expect([exporter.sent, exporter.dropped]).toEqual([3, 0]);
    fail = true;
    exporter.export([span, span, span]);
    await exporter.flush();
    expect([exporter.sent, exporter.dropped]).toEqual([3, 3]);
    const down = new OtlpHttpExporter({ url: 'http://x', fetch: (() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch, maxQueue: 2, flushMs: 60_000 });
    down.export([span, span, span]); // one over the queue cap
    await down.flush();
    expect(down.dropped).toBe(3);
  });

  it('JSONL exporter appends one span per line; an unwritable target is counted, not thrown', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-obs-'));
    const file = new JsonlSpanExporter(dir);
    file.export([span, span]);
    expect(readFileSync(path.join(dir, 'spans.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
    const bad = new JsonlSpanExporter(path.join(dir, 'spans.jsonl', 'x', 'y.jsonl'));
    bad.export([span]);
    expect(bad.failed).toBe(1);
  });

  it('flags pick the sinks: obs.otlpEndpoint, env OTEL_* with obs.otel, obs.jsonl', () => {
    const names = (experimental: unknown, env: NodeJS.ProcessEnv = {}): string[] =>
      resolveExporters(resolveFeatures({ experimental: { astra: experimental } }), env).map((e) => e.constructor.name);
    expect(names({ obs: { otlpEndpoint: 'http://c:4318' } })).toEqual(['OtlpHttpExporter']);
    expect(names({ obs: { otel: true } }, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' })).toEqual(['OtlpHttpExporter']);
    expect(names({ obs: { otel: true } })).toEqual([]);
    expect(names({ obs: { jsonl: '/tmp/s.jsonl' } })).toEqual(['JsonlSpanExporter']);
  });
});

describe('trace replay', () => {
  /** write a file, delegate to a subagent, answer: three parent steps, one child step, one title call */
  function scenario(): (parent: () => string) => typeof fetch {
    return (parentID) => {
      const queues = new Map<string, ChatSpec[]>();
      return ((_url: unknown, init?: RequestInit): Promise<Response> => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (isTitle(body)) return Promise.resolve(sseResponse(chatSse({ text: 'A title' })));
        const sid = sessionHeader(init);
        const queue =
          queues.get(sid) ??
          (sid === parentID()
            ? [
                { tools: [{ id: 'call_1', name: 'write', args: { filePath: 'a.txt', content: 'hi' } }], usage: { prompt: 5000, completion: 60, hit: 4096 } },
                { tools: [{ id: 'call_t', name: 'task', args: { description: 'look', prompt: 'say hi', subagent_type: 'general' } }], usage: { prompt: 5100, completion: 30, hit: 5000 } },
                { text: 'all done', usage: { prompt: 5400, completion: 10, hit: 5200 } },
              ]
            : [{ text: 'child says hi', usage: { prompt: 900, completion: 5 } }]);
        queues.set(sid, queue);
        return Promise.resolve(sseResponse(chatSse(queue.shift() as ChatSpec)));
      }) as typeof fetch;
    };
  }

  async function run(provider: (parent: () => string) => typeof fetch): Promise<{ events: BusEvent[]; root: string; spans: ObsSpan[] }> {
    const mem = new MemoryExporter();
    let parent = '';
    const fetchImpl = provider(() => parent);
    const r = (rig = await makeRig({
      config: miniConfig(),
      provider: (body, init) => fetchImpl('http://provider/chat', { ...init, body: JSON.stringify(body) }),
      runtime: { now: () => NOW, phase2Hooks: (reg) => void installObs(reg, [mem]) },
    }));
    const session = await r.createSession();
    parent = session.id;
    expect((await r.prompt(session.id, { parts: text('write then delegate'), agent: 'build' })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50)); // the forked title call finishes after the turn
    const out = { events: [...r.events], root: r.root, spans: mem.spans };
    await r.close();
    rig = undefined;
    return out;
  }

  const normalised = (x: { events: BusEvent[]; root: string }): string[] => normalizeEvents(x.events, [x.root]);

  it('normalises the root-relative session path on POSIX and Windows roots alike', () => {
    for (const root of ['/tmp/astra-e2e-c7AXhK', 'C:\\Users\\me\\AppData\\Local\\Temp\\astra-e2e-c7AXhK']) {
      const rel = root.replaceAll('\\', '/').replace(/^([A-Za-z]:)?\//, '');
      expect(normalizeEvents([{ path: `${rel}/app` }], [root])).toEqual(['{"path":"$DIR/app"}']);
    }
  });
  const shape = (spans: ObsSpan[]): unknown[] =>
    spans.map((s) => [s.name, s.attributes['gen_ai.usage.input_tokens'], s.attributes['gen_ai.usage.output_tokens']]).sort((a, b) => String(a).localeCompare(String(b)));

  it('a recorded scenario re-run from its trace alone yields identical normalised events (and the same span shape)', async () => {
    const lines: string[] = [];
    const recorded = await run((parent) => recordingFetch(scenario()(parent), (line) => lines.push(line)));
    expect(lines).toHaveLength(5);
    const trace = parseTrace(lines.join(''));
    expect(trace.map((e) => [e.session, e.cls]).sort()).toEqual([[0, 'aux'], [0, 'chat'], [0, 'chat'], [0, 'chat'], [1, 'chat']].sort());
    const expected = normalised(recorded);
    expect(expected.length).toBeGreaterThan(20);
    for (let i = 0; i < 3; i++) {
      const replayed = await run(() => replayFetch(trace));
      expect(normalised(replayed)).toEqual(expected);
      expect(shape(replayed.spans)).toEqual(shape(recorded.spans));
    }
  }, 30_000);

  it('replay of an exhausted trace fails the request instead of inventing an answer', async () => {
    await expect(replayFetch([])('http://x', { headers: { 'x-session-id': 's' }, body: '{"tools":[]}' })).rejects.toThrow('trace exhausted');
  });
});
