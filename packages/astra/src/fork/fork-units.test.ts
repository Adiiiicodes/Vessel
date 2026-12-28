// Pure parts of the fork: merge block determinism, the snapshot audit, worker rules, and the verify/acceptance hooks around workers and merges.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HookRegistry, type HookContext } from '../phase2/hooks.js';
import { resolveFeatures } from '../phase2/features.js';
import { verifyHooks, type Runner } from '../guard/verify.js';
import { acceptanceHooks } from '../phase2/builtin/acceptance.js';
import { evaluate } from '../permission/index.js';
import type { MessageWithParts } from '../store/index.js';
import { webPlan } from '../workplan/__fixtures__/plan.js';
import { MAX_FILE_CHARS, mergeParts, ownedFiles, evalProbe, type WorkerState } from './merge.js';
import { auditAndRestore, takeSnapshot } from './snapshot.js';
import { FORK_JOIN_META, latestForkMergeID, workerRules, workerWritable } from './worker.js';

const tmp = (): string => mkdtempSync(path.join(os.tmpdir(), 'astra-forku-'));
const put = (dir: string, rel: string, text: string): void => {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
};
const state = (over: Partial<WorkerState> = {}): WorkerState => ({ outcome: 'ok', steps: 2, costUsd: 0.01, outputTokens: 10, summary: 'done', assignment: 'UNIT x', ...over });

describe('merge blocks', () => {
  const setup = (): string => {
    const dir = tmp();
    put(dir, 'app/page.tsx', 'export default function Home() { return 1; }\n');
    put(dir, 'app/menu/page.tsx', 'export default function Menu() { return "Sourdough"; }\n');
    put(dir, 'components/units/menu/item.tsx', 'export const Item = 1;\n');
    put(dir, 'app/contact/page.tsx', '// astra:stub unit=contact\n');
    return dir;
  };
  const workers = [
    { unitIds: ['menu'], state: state({ assignment: 'UNIT menu' }) },
    { unitIds: ['home'], state: state({ assignment: 'UNIT home' }) },
    { unitIds: ['contact'], state: state({ outcome: 'failed', reason: 'boom', assignment: 'UNIT contact' }) },
  ];

  it('is a pure function of plan, worker state and files: same inputs, same bytes, whatever the worker order or timing', () => {
    const dir = setup();
    const plan = webPlan();
    const a = mergeParts(plan, workers, [], dir);
    const b = mergeParts(plan, [...workers].reverse().map((w) => ({ ...w, state: { ...w.state, steps: 99, costUsd: 5, outputTokens: 1 } })), [], dir);
    expect(b).toEqual(a);
    // plan order: home, menu, contact; header first
    expect(a.slice(1).map((t) => /unit="([^"]+)"/.exec(t)?.[1])).toEqual(['home', 'menu', 'contact']);
  });

  it('lists owned files in plan order, helper folder included, with sizes and probe lines', () => {
    const dir = setup();
    const menu = webPlan().units[1]!;
    expect(ownedFiles([menu], dir)).toEqual(['app/menu/page.tsx', 'components/units/menu/item.tsx']);
    const block = mergeParts(webPlan(), [workers[0]!], [], dir)[1]!;
    expect(block).toContain(`<file path="app/menu/page.tsx" bytes="${Buffer.byteLength(readFileSync(path.join(dir, 'app/menu/page.tsx'), 'utf8'))}">`);
    expect(block).toContain('<file path="components/units/menu/item.tsx"');
    expect(block).toContain('- ok text in app/menu/page.tsx');
  });

  it('reports failed workers with their reason, stubs as stubs, a violation note, and truncates huge files', () => {
    const dir = setup();
    put(dir, 'components/units/menu/big.tsx', 'x'.repeat(MAX_FILE_CHARS + 10));
    const parts = mergeParts(webPlan(), workers, [{ path: 'app/layout.tsx', change: 'modified', units: ['menu'] }], dir);
    expect(parts[3]).toContain('outcome="failed" reason="boom"');
    expect(parts[3]).toContain('astra:stub unit=contact');
    expect(parts[2]).toContain('truncated="true"');
    expect(parts[parts.length - 1]).toContain('- app/layout.tsx (modified, touched by menu)');
  });

  it('evaluates every probe kind', () => {
    const dir = setup();
    expect(evalProbe({ kind: 'no-stub', file: 'app/contact/page.tsx' }, dir)).toMatchObject({ ok: false });
    expect(evalProbe({ kind: 'no-stub', file: 'app/menu/page.tsx' }, dir).ok).toBe(true);
    expect(evalProbe({ kind: 'export', file: 'app/menu/page.tsx', symbol: 'default' }, dir).ok).toBe(true);
    expect(evalProbe({ kind: 'export', file: 'components/units/menu/item.tsx', symbol: 'Item' }, dir).ok).toBe(true);
    expect(evalProbe({ kind: 'export', file: 'components/units/menu/item.tsx', symbol: 'Nope' }, dir).ok).toBe(false);
    expect(evalProbe({ kind: 'file', path: 'app/page.tsx', minBytes: 9999 }, dir).ok).toBe(false);
    expect(evalProbe({ kind: 'file', path: 'app/missing.tsx' }, dir).line).toContain('does not exist');
    expect(evalProbe({ kind: 'route', path: '/x' }, dir)).toMatchObject({ ok: true, deferred: true });
  });
});

describe('snapshot audit', () => {
  it('restores modified, removed and added files outside the allowed paths and leaves owned ones alone', () => {
    const dir = tmp();
    const snap = tmp();
    put(dir, 'app/layout.tsx', 'layout');
    put(dir, 'app/menu/page.tsx', 'stub');
    put(dir, 'lib/util.ts', 'util');
    put(dir, 'node_modules/x/index.js', 'ignored');
    expect(takeSnapshot(dir, snap)).toBe(3);
    writeFileSync(path.join(dir, 'app/layout.tsx'), 'hacked');
    writeFileSync(path.join(dir, 'app/menu/page.tsx'), 'real work');
    rmSync(path.join(dir, 'lib/util.ts'));
    put(dir, 'lib/new.ts', 'stray');
    put(dir, 'components/units/menu/a.tsx', 'helper');
    writeFileSync(path.join(dir, 'node_modules/x/index.js'), 'changed but never tracked');
    const violations = auditAndRestore(dir, snap, ['app/menu/page.tsx', 'components/units/menu/**']);
    expect(violations).toEqual([
      { path: 'app/layout.tsx', change: 'modified' },
      { path: 'lib/new.ts', change: 'added' },
      { path: 'lib/util.ts', change: 'removed' },
    ]);
    expect(readFileSync(path.join(dir, 'app/layout.tsx'), 'utf8')).toBe('layout');
    expect(readFileSync(path.join(dir, 'lib/util.ts'), 'utf8')).toBe('util');
    expect(readFileSync(path.join(dir, 'app/menu/page.tsx'), 'utf8')).toBe('real work');
    expect(readFileSync(path.join(dir, 'components/units/menu/a.tsx'), 'utf8')).toBe('helper');
    expect(() => readFileSync(path.join(dir, 'lib/new.ts'))).toThrow();
    expect(auditAndRestore(dir, snap, ['app/menu/page.tsx', 'components/units/menu/**'])).toEqual([]);
  });
});

describe('worker rules', () => {
  it('deny edit everywhere and allow the owned paths, built like the writers build their patterns', () => {
    const worktree = tmp();
    const directory = path.join(worktree, 'app');
    const rules = workerRules({ directory, worktree, writable: workerWritable(['menu'], ['app/menu/page.tsx']) });
    const asks = (file: string): string => evaluate('edit', path.relative(worktree, path.join(directory, file)), rules).action;
    expect(asks('app/menu/page.tsx')).toBe('allow');
    expect(asks('components/units/menu/x/y.tsx')).toBe('allow');
    expect(asks('.astra-work/menu/notes.md')).toBe('allow');
    expect(asks('app/contact/page.tsx')).toBe('deny');
    expect(asks('components/units/contact/a.tsx')).toBe('deny');
    expect(asks('package.json')).toBe('deny');
    expect(rules[rules.length - 1]?.pattern).not.toBe('*'); // the tools stay visible to the model
  });
});

describe('verify and acceptance around workers and merges', () => {
  const never = new AbortController().signal;
  const merged = (id: string): MessageWithParts => ({
    info: { id, role: 'user', sessionID: 's', time: { created: 1 }, agent: 'build', model: { providerID: 'p', modelID: 'm' } },
    parts: [{ id: 'prt1', messageID: id, sessionID: 's', type: 'text', text: 'merge', synthetic: true, metadata: { [FORK_JOIN_META]: 'fk_1' } }],
  });
  const ctxOf = (messages: MessageWithParts[], metadata?: Record<string, unknown>): HookContext =>
    ({
      sessionID: 's',
      agent: 'build',
      model: { providerID: 'p', modelID: 'm' },
      step: 1,
      signal: never,
      messages: () => messages,
      append: () => undefined,
      emit: () => undefined,
      features: resolveFeatures({}),
      store: { getSession: () => ({ directory: tmp(), ...(metadata ? { metadata } : {}) }) } as never,
    }) as HookContext;
  const finish = { reason: 'stop' as const, text: 'done' };

  it('verify skips a worker even after it wrote, and checks a parent that only received a merge, once per merge', async () => {
    let runs = 0;
    const runner: Runner = () => Promise.resolve((runs++, { exit: 0, output: '', timedOut: false }));
    const reg = new HookRegistry();
    reg.register('verify', verifyHooks({ config: { rounds: 2, maxChars: 4000, checks: [{ name: 'typecheck', cmd: 'x', timeoutMs: 1000 }] }, autofix: false, runner }));
    const worker = ctxOf([], { role: 'worker' });
    await reg.postTool(worker, { tool: 'write', args: {}, callID: 'c', result: { output: 'ok' } as never, ms: 1 });
    await reg.stop(worker, finish);
    expect(runs).toBe(0);

    const parent = ctxOf([merged('msg_1')]);
    await reg.stop(parent, finish);
    expect(runs).toBe(1);
    await reg.stop(parent, finish);
    expect(runs).toBe(1);
    await reg.stop(ctxOf([merged('msg_1'), merged('msg_2')]), finish);
    expect(runs).toBe(2);
    expect(latestForkMergeID([merged('msg_1'), merged('msg_2')])).toBe('msg_2');
  });

  it('acceptance skips workers and counts a merge as a write', async () => {
    const reg = new HookRegistry();
    const seen: string[] = [];
    reg.register('acceptance', acceptanceHooks({ rounds: 2, maxChars: 4000, acceptance: true, gates: true, runner: () => Promise.resolve({ exit: 0, output: '', timedOut: false }), log: (_l, m) => void seen.push(m) }));
    const hostBlock = `<astra_host_checks>${JSON.stringify({ v: 1, acceptance: [{ kind: 'file', paths: ['definitely-missing.txt'], label: 'file' }], checks: [] })}</astra_host_checks>`;
    const user: MessageWithParts = { info: { id: 'msg_0', role: 'user', sessionID: 's', time: { created: 1 }, agent: 'build', model: { providerID: 'p', modelID: 'm' } }, parts: [{ id: 'prt0', messageID: 'msg_0', sessionID: 's', type: 'text', text: `build ${hostBlock}` }] };
    const events: string[] = [];
    const withEmit = (c: HookContext): HookContext => ({ ...c, emit: (type: string) => void events.push(type) });
    await reg.stop(withEmit(ctxOf([user, merged('msg_9')], { role: 'worker' })), finish);
    expect(events).toEqual([]);
    await reg.stop(withEmit(ctxOf([user, merged('msg_9')])), finish);
    expect(events).toEqual(['astra.acceptance']);
  });
});
