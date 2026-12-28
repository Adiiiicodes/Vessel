// B1-C stuck detector: the pure detector, then the hooks it installs (flag off = nothing registered).
import { describe, expect, it } from 'vitest';
import { resolveFeatures } from '../phase2/features.js';
import { HookRegistry, type HookContext, type StepReport } from '../phase2/hooks.js';
import { install } from '../phase2/builtin/stuck.js';
import { parseStuckConfig, StuckDetector, STUCK_DEFAULTS, type ToolObservation } from './stuck.js';

const grep = (): ToolObservation => ({ tool: 'grep', args: { pattern: 'foo', path: '/app/src' }, ok: true, output: 'same result' });

describe('StuckDetector', () => {
  it('nudges at the 4th identical call, escalates at the 8th, aborts at the 12th', () => {
    const d = new StuckDetector(STUCK_DEFAULTS);
    const verdicts: Array<number | undefined> = [];
    for (let step = 1; step <= 12; step++) {
      d.observe(grep());
      verdicts.push(d.take(step)?.level);
    }
    expect(verdicts).toEqual([undefined, undefined, undefined, 1, undefined, undefined, undefined, 2, undefined, undefined, undefined, 3]);
  });

  it('marks level 3 as abort and level 1 as a plain nudge', () => {
    const d = new StuckDetector(STUCK_DEFAULTS);
    const out = [];
    for (let step = 1; step <= 12; step++) {
      d.observe(grep());
      const v = d.take(step);
      if (v) out.push(v);
    }
    expect(out.map((v) => v.abort)).toEqual([false, false, true]);
    expect(out[0]?.message).toContain('same arguments 4 times with the same result');
    expect(out[2]?.message).toContain('Stuck loop');
  });

  it('starts over at the nudge when the next trigger is far away', () => {
    const d = new StuckDetector({ ...STUCK_DEFAULTS, repeat: 2, window: 4, pingPongCycles: 2 });
    d.observe(grep());
    d.observe(grep());
    expect(d.take(1)?.level).toBe(1);
    d.observe(grep());
    d.observe(grep());
    expect(d.take(40)?.level).toBe(1);
  });

  it('does not trigger on different arguments or different results', () => {
    const d = new StuckDetector(STUCK_DEFAULTS);
    for (let i = 0; i < 20; i++) d.observe({ tool: 'grep', args: { pattern: `p${i}` }, ok: true, output: 'x' });
    for (let i = 0; i < 20; i++) d.observe({ tool: 'bash', args: { command: 'ls' }, ok: true, output: `out ${i}` });
    expect(d.take(1)).toBeUndefined();
  });

  it('normalizes args: whitespace, backslashes, key order and timeout are ignored', () => {
    const d = new StuckDetector({ ...STUCK_DEFAULTS, repeat: 3 });
    d.observe({ tool: 'grep', args: { pattern: 'a', path: 'C:\\x' }, ok: true, output: 'r' });
    d.observe({ tool: 'grep', args: { path: 'C:/x ', pattern: ' a', timeout: 5 }, ok: true, output: 'r' });
    d.observe({ tool: 'grep', args: { pattern: 'a', path: 'C:/x', timeout: 9000 }, ok: true, output: 'r' });
    expect(d.take(1)?.kind).toBe('repeat');
  });

  it('flags the same failing bash command at the 3rd failure, not a succeeding one', () => {
    const fail = (): ToolObservation => ({ tool: 'bash', args: { command: 'npm test' }, ok: false, output: 'FAIL', exit: 1 });
    const d = new StuckDetector(STUCK_DEFAULTS);
    d.observe(fail());
    d.observe(fail());
    expect(d.take(1)).toBeUndefined();
    d.observe(fail());
    expect(d.take(2)).toMatchObject({ kind: 'failure', count: 3, tool: 'bash' });

    const ok = new StuckDetector({ ...STUCK_DEFAULTS, repeat: 99 });
    for (let i = 0; i < 6; i++) ok.observe({ tool: 'bash', args: { command: 'npm test' }, ok: true, output: 'ok', exit: 0 });
    expect(ok.take(1)).toBeUndefined();
  });

  it('flags read churn, but not a re-read after a write', () => {
    const read = (text = 'content'): ToolObservation => ({ tool: 'read', args: { filePath: '/app/a.ts' }, ok: true, output: text });
    const d = new StuckDetector({ ...STUCK_DEFAULTS, repeat: 99 });
    d.observe(read());
    d.observe(read());
    d.observe(read());
    expect(d.take(1)?.kind).toBe('read-churn');

    const legit = new StuckDetector({ ...STUCK_DEFAULTS, repeat: 99 });
    for (let i = 0; i < 5; i++) {
      legit.observe(read());
      legit.observe({ tool: 'edit', args: { filePath: '/app/a.ts', oldString: `a${i}`, newString: `b${i}` }, ok: true, output: 'ok' });
    }
    expect(legit.take(1)).toBeUndefined();

    const changed = new StuckDetector(STUCK_DEFAULTS);
    for (let i = 0; i < 6; i++) changed.observe(read(`v${i}`));
    expect(changed.take(1)).toBeUndefined();
  });

  it('flags oscillating edits and ping-pong, and exempts polling', () => {
    const edit = (old: string, neu: string): ToolObservation => ({ tool: 'edit', args: { filePath: '/app/a.ts', oldString: old, newString: neu }, ok: true, output: 'ok' });
    const d = new StuckDetector(STUCK_DEFAULTS);
    for (const [a, b] of [['x', 'y'], ['y', 'x'], ['x', 'y']] as const) d.observe(edit(a, b));
    expect(d.take(1)?.kind).toBe('oscillation');

    const p = new StuckDetector(STUCK_DEFAULTS);
    for (let i = 0; i < 12; i++) p.observe({ tool: 'glob', args: { pattern: i % 2 ? 'a' : 'b' }, ok: true, output: `out ${i}` });
    expect(p.take(1)?.kind).toBe('pingpong');

    const poll = new StuckDetector({ ...STUCK_DEFAULTS, polling: ['todoread'] });
    for (let i = 0; i < 20; i++) {
      poll.observe({ tool: 'bash', args: { command: 'sleep 1' }, ok: true, output: '' });
      poll.observe({ tool: 'bash', args: { command: 'curl -s localhost:3000/health' }, ok: true, output: 'ok' });
      poll.observe({ tool: 'todoread', args: {}, ok: true, output: '[]' });
    }
    expect(poll.take(1)).toBeUndefined();
  });

  it('reads thresholds from config and ignores junk', () => {
    expect(parseStuckConfig(undefined)).toEqual(STUCK_DEFAULTS);
    expect(parseStuckConfig({ repeat: 2, failures: 'x', window: -1, polling: ['a', 3] })).toEqual({ ...STUCK_DEFAULTS, repeat: 2, polling: ['a'] });
  });
});

interface Log {
  appended: string[];
  emitted: Array<[string, Record<string, unknown>]>;
}
type AbortError = { name: string; data: { message: string } };

const ctxOf = (step: number, log: Log, abortTurn?: (error: AbortError) => void): HookContext =>
  ({
    sessionID: 'ses_1',
    agent: 'build',
    model: { providerID: 'p', modelID: 'm' },
    step,
    signal: new AbortController().signal,
    messages: () => [],
    append: (text: string) => void log.appended.push(text),
    emit: (type: string, properties: Record<string, unknown>) => void log.emitted.push([type, properties]),
    features: resolveFeatures({}),
    ...(abortTurn ? { abortTurn } : {}),
  }) as HookContext;

const newLog = (): Log => ({ appended: [], emitted: [] });
const stepReport = { kind: 'step' } as StepReport;
const toolResult = { title: 't', output: 'same', metadata: {} };
const noop = (): void => undefined;

describe('stuck hooks', () => {
  it('registers nothing with the flag off', () => {
    const registry = new HookRegistry();
    install(registry, resolveFeatures({}), noop, undefined as never);
    expect(registry.has('postTool')).toBe(false);
    expect(registry.has('postStep')).toBe(false);
    expect(registry.has('preTool')).toBe(false);
  });

  it('nudges persistently at the 4th identical call and aborts at the 3rd escalation', async () => {
    const registry = new HookRegistry();
    install(registry, resolveFeatures({ envValue: 'guard.stuck' }), noop, undefined as never);
    const log = newLog();
    const aborted: AbortError[] = [];
    for (let step = 1; step <= 12; step++) {
      const ctx = ctxOf(step, log, (e) => void aborted.push(e));
      await registry.postTool(ctx, { tool: 'grep', args: { pattern: 'foo' }, callID: `c${step}`, result: toolResult, ms: 1 });
      await registry.postStep(ctx, stepReport);
      if (step < 4) expect(log.appended).toHaveLength(0);
      if (step === 4) expect(log.appended).toHaveLength(1);
      if (step === 8) expect(log.appended).toHaveLength(2);
    }
    expect(log.appended[0]).toContain('change approach');
    expect(log.appended[1]).toContain('still stuck');
    expect(log.appended).toHaveLength(2);
    expect(aborted).toHaveLength(1);
    expect(aborted[0]?.name).toBe('StuckLoopError');
    expect(aborted[0]?.data.message).toContain('Stuck loop');
    expect(log.emitted.map(([t]) => t)).toEqual(['astra.guard.stuck']);
    // the turn is over: further tools are refused
    const verdict = await registry.preTool(ctxOf(13, log), { tool: 'grep', args: {}, callID: 'x' });
    expect(verdict?.deny).toContain('stuck');
  });

  it('treats a non-zero bash exit as a failure', async () => {
    const registry = new HookRegistry();
    install(registry, resolveFeatures({ envValue: 'guard.stuck' }), noop, undefined as never);
    const log = newLog();
    for (let step = 1; step <= 3; step++) {
      const ctx = ctxOf(step, log);
      await registry.postTool(ctx, { tool: 'bash', args: { command: 'npm test' }, callID: `c${step}`, result: { title: 'b', output: `FAIL ${step}`, metadata: { exit: 1 } }, ms: 1 });
      await registry.postStep(ctx, stepReport);
    }
    expect(log.appended).toHaveLength(1);
    expect(log.appended[0]).toContain('failed each time');
  });
});
