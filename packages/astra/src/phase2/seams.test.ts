// The Phase 2 seams over HTTP: a scripted provider drives the real server, loop, processor, tools and compaction.
// What is pinned: flags off change nothing observable, telemetry is emitted only with the flag (and never changes the
// request bodies), the hook call sites fire with the documented payloads, and the stash holds the prepared request.
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BusEvent } from '../events/index.js';
import { chatSse, makeRig, miniConfig, sseResponse, until, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import type { ToolPart } from '../store/index.js';
import type { Installer, Phase2 } from './index.js';
import type { TelemetryRecord } from './telemetry.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const NOW = new Date('2026-01-02T03:04:05Z');
const text = (value: string): { type: 'text'; text: string }[] => [{ type: 'text', text: value }];
const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
const stepRequests = (r: Rig): Rig['requests'] => r.requests.filter((request) => request.body['tools'] !== undefined);
const records = (r: Rig): TelemetryRecord[] =>
  r.events.filter((e) => (e.type as string) === 'astra.step.telemetry').map((e) => e.properties as unknown as TelemetryRecord);
/** step, summary and child records; the title call has its own (`titles`) */
const telemetry = (r: Rig): TelemetryRecord[] => records(r).filter((rec) => rec.kind !== 'title');
const titles = (r: Rig): TelemetryRecord[] => records(r).filter((rec) => rec.kind === 'title');
const ofType = <T extends BusEvent['type']>(r: Rig, type: T): BusEvent<T>[] => r.events.filter((e): e is BusEvent<T> => e.type === type);

function scripted(steps: ChatSpec[]): (body: Record<string, unknown>) => Response {
  let index = 0;
  return (body) => {
    if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
    const next = steps[index++];
    if (next === undefined) throw new Error('provider script exhausted');
    return sseResponse(chatSse(next));
  };
}

interface Run {
  config?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  install?: Installer;
  log?: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;
  script?: (dir: string) => ChatSpec[];
  prompt?: string;
}

/** write a file, then answer: two provider steps (the shape of the captured scenario b without the read). */
async function run(options: Run = {}): Promise<{ rig: Rig; sessionID: string; answer: string }> {
  let dir = '';
  const script = (): ChatSpec[] =>
    options.script
      ? options.script(dir)
      : [
          { tools: [{ id: 'call_1', name: 'write', args: { filePath: path.join(dir, 'a.txt'), content: 'hi' } }], usage: { prompt: 5000, completion: 60, hit: 4096 } },
          { text: 'done', usage: { prompt: 5200, completion: 10, hit: 5120 } },
        ];
  let provider: ((body: Record<string, unknown>) => Response) | undefined;
  rig = await makeRig({
    config: options.config ?? miniConfig(),
    provider: (body) => (provider ??= scripted(script()))(body),
    ...(options.env ? { env: options.env } : {}),
    runtime: { now: () => NOW, ...(options.install ? { phase2Hooks: options.install } : {}), ...(options.log ? { log: options.log } : {}) },
  });
  dir = rig.dir;
  const session = await rig.createSession();
  const res = await rig.prompt(session.id, { parts: text(options.prompt ?? 'write a file'), agent: 'build' });
  expect(res.status).toBe(200);
  const answer = res.json?.parts.find((p) => p.type === 'text');
  return { rig, sessionID: session.id, answer: answer?.type === 'text' ? answer.text : '' };
}

/** the temp root of a rig differs per run (it is also escaped once more inside tool-call arguments): make bodies comparable */
const normalised = (r: Rig): string[] => stepRequests(r).map((req) => JSON.stringify(req.body).replace(/astra-e2e-[A-Za-z0-9]+/g, 'astra-e2e-X'));

const firstDiff = (a: string, b: string): string => {
  if (a === b) return 'identical';
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `differs at ${i}: ${JSON.stringify(a.slice(Math.max(0, i - 60), i + 80))} vs ${JSON.stringify(b.slice(Math.max(0, i - 60), i + 80))}`;
};

describe('flags off (the default)', () => {
  it('emit no telemetry, register no hook, stash nothing', async () => {
    let seen: Phase2 | undefined;
    const { rig: r } = await run({ install: (_reg, _features, _log, phase2) => void (seen = phase2) });
    expect(telemetry(r)).toEqual([]);
    expect(seen?.features.telemetry.enabled).toBe(false);
    for (const point of ['requestPrepare', 'preTool', 'postTool', 'preStep', 'postStep', 'stop', 'preCompaction', 'postCompaction'] as const) {
      expect(seen?.hooks.has(point), point).toBe(false);
    }
    expect(seen?.stash.size).toBe(0);
    expect(stepRequests(r)).toHaveLength(2);
  });
});

describe('telemetry', () => {
  it('is emitted per step with tokens, cache hit/miss, cost, model, duration, tool calls and prefix hashes, and mirrored to the JSONL sink', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-tel-'));
    const config = miniConfig({ experimental: { astra: { telemetry: { enabled: true, trace: dir } } } });
    const { rig: r, sessionID } = await run({ config });
    const records = telemetry(r);
    expect(records).toHaveLength(2);
    const [first, second] = records as [TelemetryRecord, TelemetryRecord];
    expect([first.index, second.index]).toEqual([0, 1]);
    expect(first).toMatchObject({
      sessionID,
      kind: 'step',
      agent: 'build',
      model: 'deepseek/deepseek-v4-pro',
      servedModel: 'deepseek-v4-pro',
      reason: 'tool-calls',
      cacheHit: 4096,
      cacheMiss: 904,
      tokens: { input: 904, output: 60, reasoning: 0, cache: { read: 4096, write: 0 } },
      toolCalls: [{ tool: 'write', ok: true }],
    });
    expect(first.hitRatio).toBeCloseTo(4096 / 5000, 6);
    expect(second).toMatchObject({ reason: 'stop', cacheHit: 5120, cacheMiss: 80, toolCalls: [] });
    expect(first.cost).toBeGreaterThan(0);
    expect(first.durationMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(first.requestedAt)).toBeLessThanOrEqual(Date.parse(first.respondedAt));
    // the prefix is stable across the two steps; history grew by append only
    expect(first.prefix?.systemHash).toBe(second.prefix?.systemHash);
    expect(first.prefix?.toolsHash).toBe(second.prefix?.toolsHash);
    expect(first.prefix?.toolsHash).toMatch(/^[0-9a-f]{16}$/);
    expect([first.prefix?.firstDivergedSegment, second.prefix?.firstDivergedSegment]).toEqual(['first', 'none']);
    expect(second.prefix?.messages).toBeGreaterThan(first.prefix?.messages ?? 0);
    // the sink holds exactly the event payloads, one line each
    const lines = readFileSync(path.join(dir, `${sessionID}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as unknown);
    expect(lines.filter((l) => (l as TelemetryRecord).kind !== 'title')).toEqual(records.map((record) => JSON.parse(JSON.stringify(record)) as unknown));
  });

  it('meters the title call as kind `title` (tokens, cost, model, cache) only with the flag, with its own index counter', async () => {
    const off = await run();
    expect(records(off.rig)).toEqual([]);
    await off.rig.close();
    rig = undefined;

    const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-tel-title-'));
    const { rig: r, sessionID } = await run({ config: miniConfig({ experimental: { astra: { telemetry: { enabled: true, trace: dir } } } }) });
    const [title, ...rest] = titles(r);
    expect(rest).toEqual([]);
    expect(title).toMatchObject({ sessionID, kind: 'title', agent: 'title', model: 'deepseek/deepseek-v4-pro', reason: 'stop', toolCalls: [] });
    expect(title?.tokens.input).toBeGreaterThanOrEqual(0);
    expect(title?.cost).toBeGreaterThanOrEqual(0);
    expect(title?.cacheHit).toBe(title?.tokens.cache.read);
    expect(title?.cacheMiss).toBe(title?.tokens.input);
    expect(title?.prefix).toBeUndefined();
    // titles count apart, so the step records stay 0-based like the eval fixtures
    expect(title?.index).toBe(0);
    expect(telemetry(r).map((rec) => rec.index)).toEqual([0, 1]);
    expect(readFileSync(path.join(dir, `${sessionID}.jsonl`), 'utf8').trim().split(String.fromCharCode(10))).toHaveLength(3);
  });

  it('turns on from env ASTRA_FEATURES alone, and does not change a single request body', async () => {
    const off = await run();
    const offBodies = normalised(off.rig);
    expect(telemetry(off.rig)).toEqual([]);
    await off.rig.close();
    rig = undefined;

    const on = await run({ env: { ASTRA_FEATURES: 'telemetry.enabled' } });
    expect(telemetry(on.rig)).toHaveLength(2);
    expect(offBodies).toHaveLength(2);
    normalised(on.rig).forEach((body, i) => expect(firstDiff(body, offBodies[i] as string), `request ${i}`).toBe('identical'));
    expect(on.answer).toBe(off.answer);
  });

  it('marks a subagent session step as `child` and a compaction summary as `summary`', async () => {
    const env = { ASTRA_FEATURES: 'telemetry.enabled' };
    let parentID = '';
    const queues: Record<string, ChatSpec[]> = {};
    rig = await makeRig({
      config: miniConfig(),
      env,
      provider: (body, init) => {
        if (isTitle(body)) return sseResponse(chatSse({ text: 'T' }));
        const sid = new Headers(init.headers as HeadersInit).get('x-session-id') ?? '';
        const queue = (queues[sid] ??= sid === parentID
          ? [{ tools: [{ id: 'call_t', name: 'task', args: { description: 'look', prompt: 'say hi', subagent_type: 'general' } }] }, { text: 'parent done' }]
          : [{ text: 'child says hi' }]);
        return sseResponse(chatSse(queue.shift() as ChatSpec));
      },
      runtime: { now: () => NOW },
    });
    const session = await rig.createSession();
    parentID = session.id;
    await rig.prompt(session.id, { parts: text('delegate'), agent: 'build' });
    const kinds = telemetry(rig).map((r) => [r.kind, r.sessionID === session.id ? 'parent' : 'child']);
    expect(kinds).toEqual(expect.arrayContaining([['step', 'parent'], ['child', 'child']]));
    expect(kinds.filter(([k]) => k === 'child')).toHaveLength(1);
  });
});

describe('hook call sites', () => {
  it('preStep/postStep/preTool/postTool fire with their payloads, in order, around real steps', async () => {
    const calls: string[] = [];
    let report: unknown;
    let post: unknown;
    const { rig: r } = await run({
      install: (reg) =>
        reg.register('probe', {
          preStep: (ctx) => void calls.push(`preStep:${ctx.step}:${ctx.agent}`),
          preTool: (_ctx, call) => void calls.push(`preTool:${call.tool}`),
          postTool: (_ctx, call) => {
            calls.push(`postTool:${call.tool}`);
            post = call;
          },
          postStep: (_ctx, step) => {
            calls.push(`postStep:${step.finish}`);
            report ??= step;
          },
        }),
    });
    expect(calls).toEqual(['preStep:1:build', 'preTool:write', 'postTool:write', 'postStep:tool-calls', 'preStep:2:build', 'postStep:stop']);
    const call = post as { tool: string; ms: number; result: { title: string; output: string } };
    expect(call.tool).toBe('write');
    expect(call.ms).toBeGreaterThanOrEqual(0);
    expect(call.result.output.length).toBeGreaterThan(0);
    expect(report).toMatchObject({ kind: 'step', finish: 'tool-calls', hit: 4096, miss: 904, toolCalls: [{ tool: 'write', ok: true }] });
    expect((report as { request: { tools: { id: string }[] } }).request.tools.map((t) => t.id)).toContain('write');
    expect((report as { request: { tools: { id: string }[] } }).request.tools.map((t) => t.id)).not.toContain('invalid');
    expect(stepRequests(r)).toHaveLength(2);
  });

  it('preTool can deny a call (the tool part ends in an error carrying the reason) and a throwing hook never breaks the turn', async () => {
    const { rig: r, sessionID, answer } = await run({
      install: (reg) => {
        reg.register('boom', { preTool: () => { throw new Error('hook bug'); }, postStep: () => { throw new Error('hook bug 2'); } });
        reg.register('deny', { preTool: (_ctx, call) => (call.tool === 'write' ? { deny: 'writes are blocked here' } : undefined) });
      },
    });
    expect(answer).toBe('done');
    const part = r.ctx.store().listMessages(sessionID).flatMap((m) => m.parts).find((p): p is ToolPart => p.type === 'tool' && p.tool === 'write');
    expect(part?.state).toMatchObject({ status: 'error', error: 'writes are blocked here' });
  });

  it('requestPrepare can replace the system text of a step before it is sent', async () => {
    const { rig: r } = await run({ install: (reg) => reg.register('sys', { requestPrepare: (_ctx, req) => ({ system: `${req.system}\nEXTRA RULE` }) }) });
    for (const request of stepRequests(r)) {
      const system = (request.body['messages'] as { role: string; content: string }[])[0];
      expect(system?.role).toBe('system');
      expect(system?.content.endsWith('\nEXTRA RULE')).toBe(true);
    }
  });

  it('a stop hook that appends a message keeps the loop going for one more step', async () => {
    let asked = 0;
    const { rig: r, answer } = await run({
      script: () => [{ text: 'first draft' }, { text: 'checked' }],
      install: (reg) =>
        reg.register('verify', {
          stop: (ctx, finish) => {
            asked++;
            if (asked > 1) return { continue: false };
            ctx.append(`check your work (${finish.reason}: ${finish.text})`, { kind: 'verify' });
            return { continue: true, reason: 'verify' };
          },
        }),
    });
    expect(asked).toBe(2);
    expect(answer).toBe('checked');
    expect(stepRequests(r)).toHaveLength(2);
    expect(JSON.stringify(stepRequests(r)[1]?.body['messages'])).toContain('check your work (stop: first draft)');
  });

  it('a stop hook that asks to continue without appending anything cannot spin the loop', async () => {
    const warnings: string[] = [];
    const { rig: r, answer } = await run({
      log: (level, message) => void (level === 'warn' && warnings.push(message)),
      script: () => [{ text: 'only answer' }],
      install: (reg) => reg.register('liar', { stop: () => ({ continue: true, reason: 'oops' }) }),
    });
    expect(answer).toBe('only answer');
    expect(stepRequests(r)).toHaveLength(1);
    expect(warnings).toEqual(['stop hook asked to continue without appending a message']);
  });
});

describe('compaction seams', () => {
  const tiny = (): Record<string, unknown> => {
    const config = miniConfig();
    (config['provider'] as { deepseek: { models: { 'deepseek-v4-pro': { limit: unknown } } } }).deepseek.models['deepseek-v4-pro'].limit = { context: 3000, output: 500 };
    return config;
  };
  const compactingProvider = (): ChatSpec[] => [
    { text: 'a long answer', usage: { prompt: 2600, completion: 20 } },
    { text: 'SUMMARY OF THE WORK', usage: { prompt: 300, completion: 10 } },
    { text: 'all done', usage: { prompt: 400, completion: 5 } },
  ];

  it('preCompaction/postCompaction see the plan and the result, and the summary step is reported as kind summary', async () => {
    const seen: { plan?: unknown; result?: unknown } = {};
    const { rig: r, answer } = await run({
      config: tiny(),
      env: { ASTRA_FEATURES: 'telemetry.enabled' },
      script: compactingProvider,
      install: (reg) =>
        reg.register('compaction-probe', {
          preCompaction: (_ctx, plan) => void (seen.plan = plan),
          postCompaction: (_ctx, result) => void (seen.result = result),
        }),
    });
    expect(answer).toBe('all done');
    expect(seen.plan).toMatchObject({ fork: false });
    expect((seen.plan as { headTokens: number }).headTokens).toBeGreaterThan(0);
    expect(seen.result).toMatchObject({ summaryTokens: 10 });
    expect((seen.result as { cost: number }).cost).toBeGreaterThan(0);
    expect(telemetry(r).map((rec) => rec.kind)).toEqual(['step', 'summary', 'step']);
    // the default summary request is today's: no tools, the compaction agent's own system text
    const summary = r.requests.find((req) => req.body['tools'] === undefined && !isTitle(req.body));
    expect(summary).toBeDefined();
    expect(JSON.stringify(summary?.body['messages'])).toContain('Do not mention the summary process');
  });

  it('a preCompaction skip ends the attempt before any summary request is made', async () => {
    const { rig: r } = await run({
      config: tiny(),
      script: compactingProvider,
      install: (reg) => reg.register('veto', { preCompaction: () => ({ skip: true }) }),
    });
    await until(() => r.requests.filter((req) => !isTitle(req.body)).length >= 1, 'the first request');
    expect(r.requests.filter((req) => !isTitle(req.body) && req.body['tools'] === undefined)).toHaveLength(0);
    expect(ofType(r, 'session.compacted')).toHaveLength(0);
  });
});

describe('request stash', () => {
  it('holds the last main-step request (system, tools, messages, prepared options) only with compaction.fork on', async () => {
    let seen: Phase2 | undefined;
    const { rig: r, sessionID } = await run({
      env: { ASTRA_FEATURES: 'compaction.fork' },
      install: (_reg, _features, _log, phase2) => void (seen = phase2),
    });
    const stashed = seen?.stash.get(sessionID);
    expect(stashed).toBeDefined();
    const last = stepRequests(r).at(-1)?.body as { messages: { role: string; content: string }[]; tools: { function: { name: string } }[] };
    expect(stashed?.input.system).toBe(last.messages[0]?.content);
    expect(stashed?.input.tools.map((t) => t.id)).toEqual(expect.arrayContaining(last.tools.map((t) => t.function.name)));
    expect(stashed?.input.messages.length).toBe(last.messages.length - 1);
    expect(stashed?.prepared?.messages[0]).toEqual({ role: 'system', content: stashed?.input.system });
    expect(stashed?.prepared?.providerOptions).toBeDefined();
    expect(stashed?.prepared?.options).toBeDefined();
  });
});

describe('abortTurn seam and the invalid echo cap', () => {
  it('a stuck abort ends the turn with info.error StuckLoopError, session.error once, idle', async () => {
    const config = { ...miniConfig(), experimental: { astra: { stuck: { repeat: 1, maxEscalations: 1 } } } };
    rig = await makeRig({
      config,
      env: { ASTRA_FEATURES: 'guard.stuck' },
      provider: scripted([{ tools: [{ id: 'c1', name: 'bash', args: { command: 'echo hi', description: 'hi' } }] }, { text: 'never reached' }]),
    });
    const session = await rig.createSession();
    const res = await rig.prompt(session.id, { parts: text('loop'), agent: 'build' });
    const info = res.json?.info as { error?: { name: string; data: { message: string } }; finish?: string; time: { completed?: number } };
    expect(info.error?.name).toBe('StuckLoopError');
    expect(info.error?.data.message).toContain('Stuck loop');
    expect(info.finish).toBe('error');
    expect(info.time.completed).toBeDefined();
    expect(ofType(rig, 'session.error')).toHaveLength(1);
    expect(stepRequests(rig)).toHaveLength(1);
    expect((await rig.get('/session/status')).json).toEqual({});
  });

  const echoed = async (env: NodeJS.ProcessEnv): Promise<string> => {
    rig = await makeRig({
      config: miniConfig(),
      env,
      provider: scripted([{ tools: [{ id: 'c1', name: 'write', args: `{"filePath":"a.txt","content":"${'x'.repeat(5000)}` }] }, { text: 'done' }]),
    });
    const session = await rig.createSession();
    await rig.prompt(session.id, { parts: text('write'), agent: 'build' });
    const part = rig.ctx.store().listMessages(session.id).flatMap((m) => m.parts).find((p): p is ToolPart => p.type === 'tool' && p.tool === 'invalid');
    return JSON.stringify((part?.state as { input: unknown }).input);
  };

  it('caps the tool-part input with invalid.echoCapChars and leaves it whole with the flag off', async () => {
    const whole = await echoed({});
    expect(whole.length).toBeGreaterThan(5000);
    await rig?.close();
    const capped = await echoed({ ASTRA_FEATURES: 'invalid.echoCapChars=800' });
    expect(capped.length).toBeLessThan(1200);
    expect(capped).toContain('characters omitted');
  });
});
