// Unit tests of the Phase 2 seams that need no server: flag reader, hook registry, telemetry helpers, exit check.
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { AssistantMessage, UserMessage } from '../store/index.js';
import { shouldExit } from '../session/stop.js';
import { FEATURE_DEFAULTS, parseFeatureEnv, resolveFeatures } from './features.js';
import { HookRegistry, type HookContext, type StepReport } from './hooks.js';
import { activeToolList, appendTrace, buildRecord, hashJson, PrefixTracker, toolsHash, traceFile } from './telemetry.js';

describe('feature flags', () => {
  it('are off by default (bar tools.failFast, next test) and keep the raw experimental.astra block', () => {
    const features = resolveFeatures({});
    const { raw, ...flags } = features;
    expect(flags).toEqual(FEATURE_DEFAULTS);
    expect(raw).toEqual({});
    expect(features.telemetry.enabled).toBe(false);
    expect(features.compaction.fork).toBe(false);
    expect(features.guard).toEqual({ stuck: false, verify: false, autofix: false, rewrite: false });
    expect(features.tools.multiOp).toBe(false);
    expect(features.prompt.batchNudge).toBe(false);
    expect(features.sse).toEqual({ replayEvents: 0, toolInputDeltas: false });
  });

  it('tools.failFast is the one default-ON flag: on with nothing set, off when the env says so (the parity rig pins it off)', () => {
    expect(resolveFeatures({}).tools.failFast).toBe(true);
    expect(resolveFeatures({ envValue: 'tools.failFast=false' }).tools.failFast).toBe(false);
    expect(resolveFeatures({ envValue: '{"tools":{"failFast":false}}' }).tools.failFast).toBe(false);
  });

  it('read the sealed config block, then the env overrides it', () => {
    const experimental = { astra: { telemetry: { enabled: true, trace: '/tmp/a' }, compaction: { fork: true }, verify: { rounds: 2 } } };
    const fromConfig = resolveFeatures({ experimental });
    expect(fromConfig.telemetry).toEqual({ enabled: true, trace: '/tmp/a' });
    expect(fromConfig.compaction.fork).toBe(true);
    expect(fromConfig.raw['verify']).toEqual({ rounds: 2 });

    const ignored: string[] = [];
    const merged = resolveFeatures({
      experimental,
      envValue: 'telemetry.enabled=false, sse.replayEvents=500, guard.stuck, nope.flag, bash.maxTimeoutMs=abc',
      onIgnored: (p) => ignored.push(p),
    });
    expect(merged.telemetry.enabled).toBe(false);
    expect(merged.telemetry.trace).toBe('/tmp/a');
    expect(merged.sse.replayEvents).toBe(500);
    expect(resolveFeatures({ envValue: 'sse.toolInputDeltas' }).sse.toolInputDeltas).toBe(true);
    expect(resolveFeatures({ envValue: 'sse.toolInputDeltas=0,sse.replayEvents=7' }).sse).toEqual({ replayEvents: 7, toolInputDeltas: false });
    expect(merged.guard.stuck).toBe(true);
    expect(merged.bash.maxTimeoutMs).toBe(0);
    expect(ignored.sort()).toEqual(['bash.maxTimeoutMs', 'nope']);
  });

  it('accept a JSON object in the env var and ignore garbage', () => {
    expect(parseFeatureEnv('{"telemetry":{"enabled":true}}')).toEqual({ telemetry: { enabled: true } });
    expect(resolveFeatures({ envValue: '{"telemetry":{"enabled":true}}' }).telemetry.enabled).toBe(true);
    expect(parseFeatureEnv('{broken')).toEqual({});
    expect(parseFeatureEnv(undefined)).toEqual({});
    expect(resolveFeatures({ experimental: 'x', envValue: '   ' })).toMatchObject({ telemetry: { enabled: false } });
  });
});

const ctxOf = (signal: AbortSignal = new AbortController().signal): HookContext => ({
  sessionID: 'ses_1',
  agent: 'build',
  model: { providerID: 'deepseek', modelID: 'deepseek-v4-pro' },
  step: 1,
  signal,
  messages: () => [],
  append: () => undefined,
  emit: () => undefined,
  features: resolveFeatures({}),
});

describe('hook registry', () => {
  it('runs the hooks of a point in registration order and reports what is registered', async () => {
    const registry = new HookRegistry();
    const order: string[] = [];
    expect(registry.has('preStep')).toBe(false);
    registry.register('a', { preStep: () => void order.push('a') });
    registry.register('b', { postTool: () => undefined });
    registry.register('c', { preStep: async () => (await Promise.resolve(), void order.push('c')) });
    registry.register('d', { preStep: () => void order.push('d') });
    expect(registry.has('preStep')).toBe(true);
    expect(registry.has('stop')).toBe(false);
    await registry.preStep(ctxOf());
    expect(order).toEqual(['a', 'c', 'd']);
  });

  it('isolates a throwing hook: it is logged and the others still run', async () => {
    const logs: { message: string; data?: Record<string, unknown> }[] = [];
    const registry = new HookRegistry((_level, message, data) => logs.push({ message, ...(data ? { data } : {}) }));
    const seen: string[] = [];
    registry.register('boom', { preStep: () => { throw new Error('kaboom'); } });
    registry.register('async-boom', { preStep: () => Promise.reject(new Error('later')) });
    registry.register('ok', { preStep: () => void seen.push('ok') });
    await registry.preStep(ctxOf());
    expect(seen).toEqual(['ok']);
    expect(logs.map((l) => [l.message, l.data?.['hook'], l.data?.['error']])).toEqual([
      ['hook failed', 'boom', 'kaboom'],
      ['hook failed', 'async-boom', 'later'],
    ]);
  });

  it('times a hook out, aborts its signal, and carries on', async () => {
    const logs: string[] = [];
    const registry = new HookRegistry((_l, _m, data) => logs.push(String(data?.['error'])));
    let hookSignal: AbortSignal | undefined;
    const seen: string[] = [];
    registry.register('hang', { preStep: (c) => { hookSignal = c.signal; return new Promise<void>(() => undefined); } }, { timeoutMs: 20 });
    registry.register('after', { preStep: () => void seen.push('after') });
    const started = Date.now();
    await registry.preStep(ctxOf());
    expect(Date.now() - started).toBeLessThan(1500);
    expect(hookSignal?.aborted).toBe(true);
    expect(seen).toEqual(['after']);
    expect(logs).toEqual(['timed out after 20 ms']);
  });

  it('gives a hook a signal that follows the turn abort', async () => {
    const registry = new HookRegistry();
    const turn = new AbortController();
    let aborted: boolean | undefined;
    registry.register('watch', { preStep: async (c) => { turn.abort(); await Promise.resolve(); aborted = c.signal.aborted; } });
    await registry.preStep(ctxOf(turn.signal));
    expect(aborted).toBe(true);
  });

  it('unregisters', async () => {
    const registry = new HookRegistry();
    const seen: string[] = [];
    const off = registry.register('a', { preStep: () => void seen.push('a') });
    off();
    expect(registry.has('preStep')).toBe(false);
    await registry.preStep(ctxOf());
    expect(seen).toEqual([]);
  });

  it('merges requestPrepare per field (first defined wins), takes the first preTool deny, and any stop continue', async () => {
    const registry = new HookRegistry();
    registry.register('a', { requestPrepare: () => ({ system: 'A' }), preTool: () => undefined, stop: () => ({ continue: false }) });
    registry.register('b', { requestPrepare: () => ({ system: 'B', tools: [] }), preTool: () => ({ deny: 'no writes' }), stop: () => ({ continue: true, reason: 'verify' }) });
    registry.register('c', { requestPrepare: () => undefined, preTool: () => ({ deny: 'second' }), stop: () => ({ continue: true, reason: 'later' }) });
    expect(await registry.requestPrepare(ctxOf(), { system: '0', tools: [], messages: [] })).toEqual({ system: 'A', tools: [] });
    expect(await registry.preTool(ctxOf(), { tool: 'write', args: {}, callID: 'c1' })).toEqual({ deny: 'no writes' });
    expect(await registry.stop(ctxOf(), { reason: 'stop', text: '' })).toEqual({ continue: true, reason: 'verify' });
    expect(await registry.preCompaction(ctxOf(), { headTokens: 1, fork: false })).toEqual({ skip: false });
  });
});

describe('telemetry helpers', () => {
  const tool = (id: string, description = id): Parameters<typeof toolsHash>[0][number] => ({ id, description, jsonSchema: { type: 'object', properties: { x: { type: 'string' } } } });

  it('fingerprint the tools block as sent: no `invalid`, no turn-hidden tools, sorted', () => {
    const tools = [tool('write'), tool('invalid'), tool('bash'), tool('edit')];
    expect(activeToolList(tools, { edit: false }).map((t) => t.id)).toEqual(['bash', 'write']);
    expect(toolsHash(activeToolList(tools))).toBe(toolsHash(activeToolList([...tools].reverse())));
    expect(toolsHash([tool('bash')])).not.toBe(toolsHash([tool('bash', 'changed')]));
    expect(hashJson('a')).toMatch(/^[0-9a-f]{16}$/);
  });

  it('tracker names the first diverged segment against the previous request', () => {
    const t = new PrefixTracker();
    const user = (text: string): { role: 'user'; content: string } => ({ role: 'user', content: text });
    const history = [user('one'), { role: 'assistant' as const, content: 'two' }, user('three')];
    expect(t.observe('s', 'sys', 'tools', history.slice(0, 1)).segment).toBe('first');
    expect(t.observe('s', 'sys', 'tools', history).segment).toBe('none');
    expect(t.observe('s', 'sys', 'tools', [...history, user('four')]).segment).toBe('none');
    expect(t.observe('s', 'sys2', 'tools', [...history, user('four')]).segment).toBe('system');
    expect(t.observe('s', 'sys2', 'tools2', [...history, user('four')]).segment).toBe('tools');
    expect(t.observe('s', 'sys2', 'tools2', [history[0]!, user('edited'), user('three'), user('four')]).segment).toBe('history@1');
    // compaction rewrites the history: shorter than before, same head
    expect(t.observe('s', 'sys2', 'tools2', [history[0]!]).segment).toBe('history@1');
    // another key has its own previous request
    expect(t.observe('s:summary', 'sys', 'tools', history).segment).toBe('first');
  });

  const report: StepReport = {
    kind: 'step',
    messageID: 'msg_1',
    finish: 'tool-calls',
    tokens: { input: 93, output: 40, reasoning: 8, cache: { read: 11008, write: 0 } },
    costUsd: 0.001,
    hit: 11008,
    miss: 93,
    servedModel: 'deepseek-v4-pro',
    requestedAt: Date.UTC(2026, 9, 16, 1, 0, 0),
    respondedAt: Date.UTC(2026, 9, 16, 1, 0, 2),
    durationMs: 2000,
    toolCalls: [{ tool: 'bash', ok: true, durationMs: 15 }],
    request: { system: 'sys', tools: [], messages: [] },
  };

  it('a record is a superset of the eval TraceStep (same keys as the eval fixtures) with hit/miss and prefix fingerprints', () => {
    const record = buildRecord({ index: 0, sessionID: 'ses_1', agent: 'build', model: 'deepseek/deepseek-v4-pro', report });
    expect(record).toMatchObject({
      index: 0,
      tokens: { input: 93, output: 40, reasoning: 8, cache: { read: 11008, write: 0 } },
      cost: 0.001,
      reason: 'tool-calls',
      toolCalls: [{ tool: 'bash', ok: true, durationMs: 15 }],
      durationMs: 2000,
      kind: 'step',
      cacheHit: 11008,
      cacheMiss: 93,
      requestedAt: '2026-10-16T01:00:00.000Z',
    });
    expect(record.hitRatio).toBeCloseTo(11008 / 11101, 6);
    const fixture = fileURLToPath(new URL('../../../astra-eval/fixtures/traces/good.trace.json', import.meta.url));
    if (existsSync(fixture)) {
      const trace = JSON.parse(readFileSync(fixture, 'utf8')) as { steps: Record<string, unknown>[] };
      const evalKeys = new Set(trace.steps.flatMap((s) => Object.keys(s)));
      for (const key of evalKeys) expect(Object.keys(record), `eval TraceStep field ${key}`).toContain(key);
      expect(Object.keys((trace.steps[0] as { tokens: object }).tokens).sort()).toEqual(Object.keys(record.tokens).sort());
    }
  });

  it('writes one JSON line per record, a file or a per-session directory, and never throws', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-trace-'));
    const record = buildRecord({ index: 0, sessionID: 'ses_9', agent: 'build', model: 'm', report });
    expect(appendTrace(dir, record)).toBeUndefined();
    expect(appendTrace(dir, { ...record, index: 1 })).toBeUndefined();
    const lines = readFileSync(traceFile(dir, 'ses_9'), 'utf8').trim().split('\n');
    expect(lines.map((l) => (JSON.parse(l) as { index: number }).index)).toEqual([0, 1]);
    expect(traceFile('/x/run.jsonl', 'ses_9')).toBe('/x/run.jsonl');
    // a path under a regular file cannot be created
    expect(appendTrace(path.join(traceFile(dir, 'ses_9'), 'nested'), record)).toEqual(expect.any(String));
  });
});

describe('default exit check', () => {
  const user = { id: 'msg_b' } as UserMessage;
  const done = { id: 'msg_c', parentID: 'msg_b', finish: 'stop' } as AssistantMessage;
  it('exits only on a non-tool-calls finish without live tools and without a newer user message', () => {
    expect(shouldExit({ lastUser: user, lastAssistant: done, hasToolCalls: false })).toBe(true);
    expect(shouldExit({ lastUser: user, lastAssistant: { ...done, finish: 'tool-calls' }, hasToolCalls: false })).toBe(false);
    expect(shouldExit({ lastUser: user, lastAssistant: done, hasToolCalls: true })).toBe(false);
    expect(shouldExit({ lastUser: { id: 'msg_d' } as UserMessage, lastAssistant: done, hasToolCalls: false })).toBe(false);
    expect(shouldExit({ lastUser: user, lastAssistant: { id: 'msg_c', parentID: 'msg_b' } as AssistantMessage, hasToolCalls: false })).toBe(false);
    expect(shouldExit({ lastUser: user, lastAssistant: undefined, hasToolCalls: false })).toBe(false);
  });
});
