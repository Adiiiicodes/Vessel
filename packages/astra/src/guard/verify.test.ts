// B2-V: verify-before-stop + deterministic-first repair. Unit tests with a fake runner, the host-gate diff test, and the
// scenario `verify-fail-then-fix` over HTTP (scripted provider, real tools, real shell running a tiny node check).
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { chatSse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import { VERIFY_PLAN_TAG, parseVerifyPlan, verifyPlanOf } from './acceptance.js';
import { resolveFeatures } from '../phase2/features.js';
import { HookRegistry, type HookContext } from '../phase2/hooks.js';
import { install } from '../phase2/builtin/verify.js';
import { autofix, diffLines, type Fixer } from './autofix/index.js';
import { importFixer } from './autofix/imports.js';
import {
  DEFAULT_CHECKS,
  NO_SCRIPT,
  failingFiles,
  parseVerifyConfig,
  renderPacket,
  runCheck,
  runChecks,
  shellRunner,
  verifyHooks,
  writeTouchesDir,
  wroteFiles,
  checksForTurn,
  type CheckResult,
  type Runner,
  type VerifyCheck,
} from './verify.js';

const tmp = (): string => mkdtempSync(path.join(os.tmpdir(), 'astra-verify-'));
const never = new AbortController().signal;
const check = (name = 'typecheck'): VerifyCheck => ({ name, cmd: name, timeoutMs: 1000 });
const failed = (output: string, name = 'typecheck'): CheckResult => ({ check: check(name), ok: false, exit: 2, output, ms: 1 });

describe('host gate diff', () => {
  // Vessel's host gate is apps/api/src/services/sandbox/gates/script.gate.ts (the clean-build gate, split
  // into pluggable gates). What must not drift is the marker and the command shape.
  const source = readFileSync(path.resolve(__dirname, '../../../../apps/api/src/services/sandbox/gates/script.gate.ts'), 'utf8');

  it('the default checks use the host gate\'s marker and command shape', () => {
    expect(DEFAULT_CHECKS.map((c) => c.name)).toEqual(['typecheck', 'render', 'build:verify']);
    for (const c of DEFAULT_CHECKS.filter((x) => x.name !== 'render')) expect(c.cmd).toContain(`npm run ${c.name} --silent 2>&1`);
    expect(source).toContain('npm run ${script} --silent 2>&1');
    expect(source).toContain(`export const NO_SCRIPT = '${NO_SCRIPT}'`);
  });
});

describe('the render check', () => {
  // The real command through the real shell, with a stand-in for page-probe.mjs.
  const render = DEFAULT_CHECKS.find((c) => c.name === 'render')!;
  const saved = process.env['PAGE_PROBE_PATH'];
  afterEach(() => {
    if (saved === undefined) delete process.env['PAGE_PROBE_PATH'];
    else process.env['PAGE_PROBE_PATH'] = saved;
  });
  const fakeProbe = (body: string): string => {
    const file = path.join(tmp(), 'page-probe.mjs');
    writeFileSync(file, body);
    return file;
  };

  it('is skipped, never failed, where the image has no probe', async () => {
    process.env['PAGE_PROBE_PATH'] = path.join(tmp(), 'missing.mjs');
    const r = await runCheck(render, tmp(), shellRunner, never);
    expect(r).toMatchObject({ ok: true, skipped: 'no script' });
  });

  it('fails with the probe\'s error lines when the page does not render', async () => {
    process.env['PAGE_PROBE_PATH'] = fakeProbe(
      "if (!process.argv.includes('--gate') || !process.argv[2].startsWith('http://127.0.0.1:3000/')) process.exit(3);\n" +
        "console.log('Render check failed: http://127.0.0.1:3000/ was loaded in a real browser (headless Chromium).');\n" +
        "console.log('error: uncaught exception in the browser on /: TypeError: x is undefined (app/page.tsx:4)');\n" +
        'process.exit(1);\n',
    );
    const r = await runCheck(render, tmp(), shellRunner, never);
    expect(r.ok).toBe(false);
    expect(r.skipped).toBeUndefined();
    const packet = renderPacket(r, 4000);
    expect(packet).toContain('`render`');
    expect(packet).toContain('TypeError: x is undefined');
    expect(packet).toContain('app/page.tsx');
  });

  it('passes when the probe says the page rendered', async () => {
    process.env['PAGE_PROBE_PATH'] = fakeProbe("console.log('render: / ok (HTTP 200, 420 visible characters, 60 visible elements)');\n");
    expect(await runCheck(render, tmp(), shellRunner, never)).toMatchObject({ ok: true, exit: 0 });
  });
});

describe('parseVerifyConfig', () => {
  it('defaults to the host checks and keeps valid overrides only', () => {
    expect(parseVerifyConfig(undefined)).toEqual({ rounds: 2, maxChars: 4000, checks: DEFAULT_CHECKS });
    const c = parseVerifyConfig({ rounds: 3, maxChars: -1, checks: [{ name: 'x', cmd: 'y', timeoutMs: 5 }, { name: 1 }] });
    expect(c).toEqual({ rounds: 3, maxChars: 4000, checks: [{ name: 'x', cmd: 'y', timeoutMs: 5 }] });
  });
});

describe('packet', () => {
  it('names the check and files, keeps error lines only, and is capped', () => {
    const out = ['> app@1 typecheck', 'src/a.tsx(3,4): error TS2304: Cannot find name \'X\'.', 'chatter', './src/b.ts:9:1 Type error: bad'].join('\n');
    expect(failingFiles(out)).toEqual(['src/a.tsx', 'src/b.ts']);
    const p = renderPacket(failed(out), 4000);
    expect(p).toContain('`typecheck` exited 2');
    expect(p).toContain('Files: src/a.tsx, src/b.ts');
    expect(p).toContain('TS2304');
    expect(p).not.toContain('chatter');
    expect(renderPacket(failed('error: ' + 'x'.repeat(9000)), 500).length).toBeLessThan(560);
  });
});

describe('runChecks', () => {
  it('stops at the first real failure, treats a missing script as skipped, and skips on harness failure or timeout', async () => {
    const calls: string[] = [];
    const runner: Runner = async (cmd) => {
      calls.push(cmd);
      if (cmd === 'noscript') return { exit: 0, output: NO_SCRIPT, timedOut: false };
      if (cmd === 'harness') return { exit: 127, output: 'sh: 1: tsc: not found', timedOut: false };
      if (cmd === 'slow') return { exit: null, output: '', timedOut: true };
      return { exit: cmd === 'bad' ? 1 : 0, output: 'error: x', timedOut: false };
    };
    const results = await runChecks(['noscript', 'harness', 'slow', 'bad', 'never'].map(check), '.', runner, never);
    expect(results.map((r) => [r.ok, r.skipped])).toEqual([[true, 'no script'], [false, 'harness'], [false, 'timeout'], [false, undefined]]);
    expect(calls).not.toContain('never');
  });
});

describe('runCheck killed by a signal', () => {
  it('retries a 137 once and passes when the retry is clean', async () => {
    let n = 0;
    const runner: Runner = async () => (++n === 1 ? { exit: 137, output: '', timedOut: false } : { exit: 0, output: '', timedOut: false });
    const r = await runCheck(check('typecheck'), '.', runner, never);
    expect([n, r.ok, r.skipped]).toEqual([2, true, undefined]);
  });
  it('classifies a check killed twice as a harness failure, never a model-facing failure', async () => {
    let n = 0;
    const runner: Runner = async () => (++n, { exit: n === 1 ? 137 : 143, output: '', timedOut: false });
    const results = await runChecks(['typecheck', 'build:verify'].map(check), '.', runner, never);
    expect(results.map((r) => [r.ok, r.skipped])).toEqual([[false, 'killed'], [false, 'killed']]);
    expect(results.find((r) => !r.ok && !r.skipped)).toBeUndefined();
    expect(n).toBe(4);
  });
  it('does not retry a real failure or an aborted run', async () => {
    let n = 0;
    const bad: Runner = async () => (++n, { exit: 2, output: 'error TS1', timedOut: false });
    expect((await runCheck(check('typecheck'), '.', bad, never)).skipped).toBeUndefined();
    expect(n).toBe(1);
    n = 0;
    const ac = new AbortController();
    ac.abort();
    const killed: Runner = async () => (++n, { exit: 137, output: '', timedOut: false });
    await runCheck(check('typecheck'), '.', killed, ac.signal);
    expect(n).toBe(1);
  });
});

describe('autofix', () => {
  const setup = (): { dir: string; file: string } => {
    const dir = tmp();
    mkdirSync(path.join(dir, 'src'));
    const file = path.join(dir, 'src', 'a.ts');
    writeFileSync(file, 'one\ntwo\n');
    return { dir, file };
  };
  const out = (n: number): string => Array.from({ length: n }, (_, i) => `src/a.ts(${i + 1},1): error TS1: e`).join('\n');
  const rewrite = (name: string, text: string): Fixer => ({ name, applies: () => true, run: async ({ files }) => void writeFileSync(files[0]!, text) });
  // the re-run of the failing check: errors = number of lines of a.ts that say BAD
  const runner =
    (dir: string): Runner =>
    async () => {
      const text = readFileSync(path.join(dir, 'src', 'a.ts'), 'utf8');
      const errs = text.split('\n').filter((l) => l.includes('BAD')).length;
      return { exit: errs ? 1 : 0, output: out(errs), timedOut: false };
    };

  it('keeps a fixer that shrinks the error set and reports a resolved check', async () => {
    const { dir, file } = setup();
    writeFileSync(file, 'BAD\nBAD\n');
    const r = await autofix({ cwd: dir, failure: failed(out(2)), runner: runner(dir), signal: never, fixers: [rewrite('good', 'ok\nok\n')] });
    expect(r.kept).toEqual(['good']);
    expect(r.result.ok).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('ok\nok\n');
  });

  it('REVERTS a fixer that makes things worse, and one whose diff is over the cap, and one that throws', async () => {
    const { dir, file } = setup();
    writeFileSync(file, 'BAD\nBAD\n');
    const huge = Array.from({ length: 80 }, () => 'ok').join('\n');
    const r = await autofix({
      cwd: dir,
      failure: failed(out(2)),
      runner: runner(dir),
      signal: never,
      fixers: [
        rewrite('worse', 'BAD\nBAD\nBAD\n'),
        rewrite('big', huge),
        { name: 'boom', applies: () => true, run: async ({ files }) => { writeFileSync(files[0]!, 'zzz'); throw new Error('x'); } },
      ],
    });
    expect(r.kept).toEqual([]);
    expect(r.reverted).toEqual(['worse', 'big', 'boom']);
    expect(readFileSync(file, 'utf8')).toBe('BAD\nBAD\n');
    expect(r.result.ok).toBe(false);
  });

  it('diffLines counts changed lines both ways', () => {
    expect(diffLines('a\nb', 'a\nc')).toBe(2);
    expect(diffLines('a', 'a')).toBe(0);
  });

  it('the import healer adds the import of a component exported under src/ (ui first) and nothing for an unknown name', async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, 'src', 'components', 'ui'), { recursive: true });
    writeFileSync(path.join(dir, 'src', 'components', 'ui', 'button.tsx'), 'export function Button() { return null; }\n');
    writeFileSync(path.join(dir, 'src', 'components', 'Button.tsx'), 'export const Button = () => null;\n');
    const page = path.join(dir, 'src', 'page.tsx');
    writeFileSync(page, "'use client';\nexport default () => <Button><Ghost /></Button>;\n");
    const output = ["src/page.tsx(2,24): error TS2304: Cannot find name 'Button'.", "src/page.tsx(2,32): error TS2304: Cannot find name 'Ghost'."].join('\n');
    expect(importFixer.applies(failed(output), dir)).toBe(true);
    await importFixer.run({ cwd: dir, files: [page], failure: failed(output), runner: runner(dir), signal: never });
    expect(readFileSync(page, 'utf8')).toBe("'use client';\nimport { Button } from '@/components/ui/button';\nexport default () => <Button><Ghost /></Button>;\n");
  });
});

// ---- the hook, driven directly -------------------------------------------------------------------------------------

function hookRig(opts: { autofix?: boolean; rounds?: number; runner: Runner; fixers?: Fixer[]; heartbeatMs?: number; checks?: VerifyCheck[] }): { reg: HookRegistry; appended: string[]; events: string[]; liveness: string[]; ctx: (o?: Partial<HookContext>) => HookContext } {
  const reg = new HookRegistry();
  const appended: string[] = [];
  const events: string[] = [];
  const liveness: string[] = []; // astra.verify.started / .heartbeat / .finished
  reg.register('verify', verifyHooks({ config: { rounds: opts.rounds ?? 2, maxChars: 4000, checks: opts.checks ?? [check()] }, autofix: opts.autofix ?? false, runner: opts.runner, ...(opts.fixers ? { fixers: opts.fixers } : {}), ...(opts.heartbeatMs ? { heartbeatMs: opts.heartbeatMs } : {}) }));
  const ctx = (o: Partial<HookContext> = {}): HookContext =>
    ({
      sessionID: 's1',
      agent: 'build',
      model: { providerID: 'p', modelID: 'm' },
      step: 1,
      signal: never,
      messages: () => [],
      append: (t: string) => void appended.push(t),
      emit: (type: string, props: Record<string, unknown>) => void (type === 'astra.verify' ? events : liveness).push(`${type}:${JSON.stringify(props)}`),
      features: resolveFeatures({}),
      store: { getSession: () => ({ directory: tmp() }) } as never,
      ...o,
    }) as HookContext;
  return { reg, appended, events, liveness, ctx };
}
const wrote = (reg: HookRegistry, ctx: HookContext, tool = 'write'): Promise<void> => reg.postTool(ctx, { tool, args: {}, callID: 'c', result: { output: 'ok' } as never, ms: 1 });
const finish = { reason: 'stop' as const, text: 'done' };

describe('verify stop gate liveness (doc 32 item 6)', () => {
  it('brackets a slow gate with started/finished and beats while it runs, so the host does not read silence as a stall', async () => {
    const { reg, ctx, liveness } = hookRig({ heartbeatMs: 20, runner: async () => { await new Promise((r) => setTimeout(r, 120)); return { exit: 0, output: '', timedOut: false }; } });
    await wrote(reg, ctx());
    await reg.stop(ctx(), finish);
    const kinds = liveness.map((e) => e.slice(0, e.indexOf(':')));
    expect(kinds[0]).toBe('astra.verify.started');
    expect(kinds.at(-1)).toBe('astra.verify.finished');
    expect(kinds.filter((k) => k === 'astra.verify.heartbeat').length).toBeGreaterThanOrEqual(2);
    expect(liveness[0]).toContain('"budgetMs":1000'); // the single test check timeout
  });
  it('still emits finished and stops beating when the gate is aborted', async () => {
    const ac = new AbortController();
    const { reg, ctx, liveness } = hookRig({ heartbeatMs: 10, runner: async () => { ac.abort(); return { exit: 1, output: 'x', timedOut: false }; } });
    await wrote(reg, ctx());
    await reg.stop(ctx({ signal: ac.signal }), finish);
    const after = liveness.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(liveness.length).toBe(after); // interval cleared
    expect(liveness.at(-1)).toContain('astra.verify.finished');
  });
  it('emits nothing when the gate does not run (no prior write)', async () => {
    const { reg, ctx, liveness } = hookRig({ runner: async () => ({ exit: 0, output: '', timedOut: false }) });
    await reg.stop(ctx(), finish);
    expect(liveness).toEqual([]);
  });
  it('the longest default step is the budget the host boot guard compares against', () => {
    expect(Math.max(...DEFAULT_CHECKS.map((c) => c.timeoutMs))).toBe(300_000);
  });
});

describe('verify hook', () => {
  it('never runs without a prior write (a failed write does not count), nor while aborted', async () => {
    let runs = 0;
    const { reg, ctx } = hookRig({ runner: async () => (runs++, { exit: 1, output: 'error: x', timedOut: false }) });
    expect(await reg.stop(ctx(), finish)).toEqual({ continue: false });
    await reg.postTool(ctx(), { tool: 'write', args: {}, callID: 'c', result: { error: 'denied' }, ms: 1 });
    await reg.postTool(ctx(), { tool: 'read', args: {}, callID: 'c', result: { output: 'x' } as never, ms: 1 });
    expect(await reg.stop(ctx(), finish)).toEqual({ continue: false });
    expect(runs).toBe(0);
    const ac = new AbortController();
    ac.abort();
    await wrote(reg, ctx());
    expect((await reg.stop(ctx({ signal: ac.signal }), finish)).continue).toBe(false);
    expect(runs).toBe(0);
  });

  it.each(['write', 'edit', 'apply_patch', 'multiedit', 'write_files'])('a turn whose only write went through %s still triggers verify', async (tool) => {
    let runs = 0;
    const { reg, ctx } = hookRig({ runner: async () => (runs++, { exit: 0, output: '', timedOut: false }) });
    await wrote(reg, ctx(), tool);
    await reg.stop(ctx(), finish);
    expect(runs).toBe(1);
  });

  it.each([
    "cat > /app/backend/src/db/accounts.ts <<'EOF'\nexport const a = 1;\nEOF",
    'cd /app/website && cat >> lib/validations.ts <<EOF',
    'cd /app/backend/src && sed -i "/export { consents }/d" db/schema.ts && rm routes/items.ts',
    "cd /app/mobile-app && python3 - <<'E'\np='a.ts'\ns=open(p).read()\nopen(p,'w').write(s)\nE",
    'mkdir -p app/recipes && touch app/recipes/page.tsx',
    'git apply fix.patch',
    'pnpm add zod',
  ])('a bash command that changes files counts as a write: %s', (command) => {
    expect(wroteFiles('bash', { command }, undefined)).toBe(true);
  });

  it.each([
    'cd /app/mobile-app && ls; cat lib/api.ts | head -40; grep -n "=> {" -A3 lib/api.ts',
    'sed -n 60,200p lib/api.ts; grep -rn "testID" app | head',
    'npx tsc --noEmit 2>&1 | head -20',
    'ls missing 2>/dev/null; cat x > /dev/null',
    'curl -s http://127.0.0.1:3000/ -o /dev/null -w "%{http_code}"',
  ])('a read-only bash command does not: %s', (command) => {
    expect(wroteFiles('bash', { command }, undefined)).toBe(false);
  });

  it('a turn whose only writes were bash heredocs still triggers verify (live run 2026-10-26: runs=0 on a 15-call mobile build)', async () => {
    let runs = 0;
    const { reg, ctx } = hookRig({ runner: async () => (runs++, { exit: 0, output: '', timedOut: false }) });
    await reg.postTool(ctx(), { tool: 'bash', args: { command: 'ls app' }, callID: 'c', result: { output: 'x' } as never, ms: 1 });
    expect(await reg.stop(ctx(), finish)).toEqual({ continue: false });
    expect(runs).toBe(0);
    await reg.postTool(ctx(), { tool: 'bash', args: { command: "cat > app/page.tsx <<'EOF'\nx\nEOF" }, callID: 'c', result: { output: '' } as never, ms: 1 });
    await reg.stop(ctx(), finish);
    expect(runs).toBe(1);
  });

  it('a write outside the session directory does not trigger verify (the design agent cannot fix the build it would be sent to)', async () => {
    let runs = 0;
    const dir = tmp();
    const { reg, ctx } = hookRig({ runner: async () => (runs++, { exit: 1, output: 'error: x', timedOut: false }) });
    const inCtx = ctx({ store: { getSession: () => ({ directory: dir }) } as never });
    const wrote2 = (args: unknown, tool = 'write'): Promise<void> => reg.postTool(inCtx, { tool, args, callID: 'c', result: { output: 'ok' } as never, ms: 1 });
    await wrote2({ filePath: path.join(dir, '..', 'shared-design', 'DESIGN.md') });
    await wrote2({ edits: [{ filePath: path.join(dir, '..', 'shared-design', 'tokens.json') }] }, 'multiedit');
    await wrote2({ files: [{ filePath: path.join(dir, '..', 'shared-design', 'a.md') }] }, 'write_files');
    expect(await reg.stop(inCtx, finish)).toEqual({ continue: false });
    expect(runs).toBe(0);
    await wrote2({ filePath: path.join(dir, 'app', 'page.tsx') }); // inside: verify runs
    await reg.stop(inCtx, finish);
    expect(runs).toBe(1);
    expect(writeTouchesDir({ filePath: path.join(dir, 'x.ts') }, undefined)).toBe(true); // unknown directory: old behaviour
    expect(writeTouchesDir({}, dir)).toBe(true); // apply_patch or an unknown shape: old behaviour
  });

  it('fails -> appends the packet and continues; after the fix passes -> stops; no re-run without a new write', async () => {
    let broken = true;
    let runs = 0;
    const { reg, ctx, appended, events } = hookRig({ runner: async () => (runs++, broken ? { exit: 1, output: 'a.ts(1,1): error TS1: bad', timedOut: false } : { exit: 0, output: '', timedOut: false }) });
    await wrote(reg, ctx());
    const first = await reg.stop(ctx(), finish);
    expect(first).toEqual({ continue: true, reason: 'verify' });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toContain('TS1: bad');
    expect((await reg.stop(ctx(), finish)).continue).toBe(false); // no write since: not verified again
    expect(runs).toBe(1);
    broken = false;
    await wrote(reg, ctx(), 'edit');
    expect((await reg.stop(ctx(), finish)).continue).toBe(false);
    expect(runs).toBe(2);
    expect(events.map((e) => (JSON.parse(e.slice(e.indexOf(":") + 1)) as { passed: boolean }).passed)).toEqual([false, true]);
  });

  it('is bounded: after `rounds` packets the turn ends with a note, and the budget resets for the next break', async () => {
    const { reg, ctx, appended, events } = hookRig({ rounds: 2, runner: async () => ({ exit: 1, output: 'a.ts(1,1): error TS1: bad', timedOut: false }) });
    const verdicts: boolean[] = [];
    for (let i = 0; i < 3; i++) {
      await wrote(reg, ctx());
      verdicts.push((await reg.stop(ctx(), finish)).continue);
    }
    expect(verdicts).toEqual([true, true, false]);
    expect(appended).toHaveLength(2);
    expect(events[2]).toContain('"giveUp":true');
    expect(events[2]).toContain('the turn ends with a broken build');
    await wrote(reg, ctx());
    expect((await reg.stop(ctx(), finish)).continue).toBe(true);
  });

  it('with autofix on, only the residue reaches the model; a fully fixed check sends nothing', async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, 'src'));
    const file = path.join(dir, 'src', 'a.ts');
    writeFileSync(file, 'BAD\nBAD\n');
    const runner: Runner = async () => {
      const errs = readFileSync(file, 'utf8').split('\n').filter((l) => l === 'BAD').length;
      return { exit: errs ? 1 : 0, output: Array.from({ length: errs }, (_, i) => `src/a.ts(${i + 1},1): error TS1: e${i}`).join('\n'), timedOut: false };
    };
    const fix = (name: string, text: string): Fixer => ({ name, applies: () => true, run: async () => void writeFileSync(file, text) });
    const store = { getSession: () => ({ directory: dir }) } as never;

    const partial = hookRig({ autofix: true, runner, fixers: [fix('half', 'BAD\nok\n')] });
    await wrote(partial.reg, partial.ctx({ store }));
    expect((await partial.reg.stop(partial.ctx({ store }), finish)).continue).toBe(true);
    expect(partial.appended[0]).toContain('e0');
    expect(partial.appended[0]).not.toContain('e1');
    expect(partial.events[0]).toContain('"autofix":{"resolved":1,"reverted":0}');

    writeFileSync(file, 'BAD\nBAD\n');
    const full = hookRig({ autofix: true, runner, fixers: [fix('all', 'ok\nok\n')] });
    await wrote(full.reg, full.ctx({ store }));
    expect((await full.reg.stop(full.ctx({ store }), finish)).continue).toBe(false);
    expect(full.appended).toEqual([]);
  });

  it('flags off: the builtin installer registers nothing', () => {
    const reg = new HookRegistry();
    install(reg, resolveFeatures({}), () => undefined, undefined as never);
    expect(reg.has('stop')).toBe(false);
    install(reg, resolveFeatures({ experimental: { astra: { guard: { verify: true } } } }), () => undefined, undefined as never);
    expect(reg.has('stop')).toBe(true);
  });
});

// ---- scenario verify-fail-then-fix ------------------------------------------------------------------------------------

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');

async function scenario(flag: boolean): Promise<{ rig: Rig; answer: string; dir: string }> {
  let dir = '';
  const steps = (): ChatSpec[] => {
    const target = path.join(dir, 'a.ts');
    return [
      { tools: [{ id: 'call_1', name: 'write', args: { filePath: target, content: 'BROKEN\n' } }] },
      { text: 'first draft done' },
      { tools: [{ id: 'call_2', name: 'write', args: { filePath: target, content: 'fine\n' } }] },
      { text: 'fixed' },
    ];
  };
  let script: ChatSpec[] | undefined;
  const check = `node -e "const t=require('fs').readFileSync('a.ts','utf8');if(t.includes('BROKEN')){console.log('a.ts(1,1): error TS9999: broken');process.exit(1)}"`;
  const experimental = { astra: { guard: { verify: flag }, verify: { rounds: 2, checks: [{ name: 'typecheck', cmd: check, timeoutMs: 30000 }] } } };
  rig = await makeRig({
    config: miniConfig({ experimental }),
    provider: (body) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
      script ??= steps();
      const next = script.shift();
      if (!next) throw new Error('provider script exhausted');
      return sseResponse(chatSse(next));
    },
  });
  dir = rig.dir;
  const session = await rig.createSession();
  const res = await rig.prompt(session.id, { parts: [{ type: 'text', text: 'write a.ts' }], agent: 'build' });
  expect(res.status).toBe(200);
  const answer = res.json?.parts.filter((p) => p.type === 'text').map((p) => (p.type === 'text' ? p.text : '')).join('') ?? '';
  return { rig, answer, dir };
}

describe('scenario verify-fail-then-fix', () => {
  it('flag on: broken write -> stop hook runs the check -> synthetic message -> model fixes -> check passes -> stop', async () => {
    const { rig: r, answer, dir } = await scenario(true);
    const steps = r.requests.filter((q) => q.body['tools'] !== undefined);
    expect(steps).toHaveLength(4);
    expect(JSON.stringify(steps[2]?.body['messages'])).toContain('Verification failed');
    expect(JSON.stringify(steps[2]?.body['messages'])).toContain('TS9999');
    expect(JSON.stringify(steps[3]?.body['messages'])).toContain('fine');
    expect(answer).toContain('fixed');
    expect(readFileSync(path.join(dir, 'a.ts'), 'utf8')).toBe('fine\n');
    const verdicts = r.events.filter((e) => (e.type as string) === 'astra.verify').map((e) => (e.properties as { passed: boolean }).passed);
    expect(verdicts).toEqual([false, true]);
  });

  it('flag off: byte-identical behaviour, the broken draft ends the turn and no check runs', async () => {
    const { rig: r } = await scenario(false);
    // the script has 4 steps; without verify the loop stops after the second
    expect(r.requests.filter((q) => q.body['tools'] !== undefined)).toHaveLength(2);
    expect(r.events.some((e) => (e.type as string) === 'astra.verify')).toBe(false);
  });
});

describe('shellRunner environment', () => {
  it('runs verify commands without the harness secrets (model-authored package.json scripts run here)', async () => {
    process.env['ZZ_TEST_API_KEY'] = 'sk-planted-secret';
    process.env['ZZ_TEST_PLAIN'] = 'kept';
    try {
      const r = await shellRunner('echo "[$ZZ_TEST_API_KEY|$ZZ_TEST_PLAIN]"', { cwd: tmp(), timeoutMs: 20_000, signal: never });
      expect(r.output).toContain('[|kept]');
      expect(r.output).not.toContain('sk-planted-secret');
    } finally {
      delete process.env['ZZ_TEST_API_KEY'];
      delete process.env['ZZ_TEST_PLAIN'];
    }
  });
});

// ---- the per-turn verify plan (doc 41 row 73): the lean pipeline runs its own type check and page sweep, so the in-turn production build is skipped ----

const planBlock = (only: string[]): string => `<${VERIFY_PLAN_TAG}>${JSON.stringify({ v: 1, only })}</${VERIFY_PLAN_TAG}>`;
const userMsg = (text: string): never => ({ info: { role: 'user' }, parts: [{ type: 'text', text }] }) as never;
const assistantMsg = (): never => ({ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'ok' }] }) as never;
const two = (): VerifyCheck[] => [check('typecheck'), check('build:verify')];
const recorder = (failOn?: string): { ran: string[]; runner: Runner } => {
  const ran: string[] = [];
  return { ran, runner: async (cmd) => { ran.push(cmd); return cmd === failOn ? { exit: 2, output: 'src/a.tsx(1,1): error TS2304: x', timedOut: false } : { exit: 0, output: '', timedOut: false }; } };
};

describe('verify plan', () => {
  it('parses a plan, takes the last block, and drops anything malformed', () => {
    expect(parseVerifyPlan(`brief ${planBlock(['x'])} ${planBlock(['typecheck'])}`)).toEqual({ only: ['typecheck'] });
    expect(parseVerifyPlan('none')).toBeUndefined();
    expect(parseVerifyPlan(`<${VERIFY_PLAN_TAG}>{nope</${VERIFY_PLAN_TAG}>`)).toBeUndefined();
    expect(parseVerifyPlan(`<${VERIFY_PLAN_TAG}>{"v":2,"only":["a"]}</${VERIFY_PLAN_TAG}>`)).toBeUndefined();
    expect(parseVerifyPlan(`<${VERIFY_PLAN_TAG}>{"v":1,"only":[]}</${VERIFY_PLAN_TAG}>`)).toBeUndefined();
  });

  it('is scoped to its turn: a later turn with no block (a refine) is not narrowed, a truncation continuation is the same turn', () => {
    const turn = userMsg(`build ${planBlock(['typecheck'])}`);
    expect(verifyPlanOf([turn, assistantMsg()])).toEqual({ only: ['typecheck'] });
    expect(verifyPlanOf([turn, assistantMsg(), userMsg('now change the colour')])).toBeUndefined();
    expect(verifyPlanOf([turn, assistantMsg(), userMsg('Your previous response hit the output limit and was cut off part-way. Carry on.')])).toEqual({ only: ['typecheck'] });
  });

  it('checksForTurn narrows by name and never to nothing', () => {
    expect(checksForTurn(two(), { only: ['typecheck'] }).map((c) => c.name)).toEqual(['typecheck']);
    expect(checksForTurn(two(), undefined)).toHaveLength(2);
    expect(checksForTurn(two(), { only: ['lint'] })).toHaveLength(2);
  });

  it('runs typecheck only when the turn carries the plan, and says so in the liveness event', async () => {
    const r = recorder();
    const { reg, ctx, liveness } = hookRig({ checks: two(), runner: r.runner });
    const c = ctx({ messages: () => [userMsg(`build ${planBlock(['typecheck'])}`)] });
    await wrote(reg, c);
    await reg.stop(c, finish);
    expect(r.ran).toEqual(['typecheck']);
    expect(liveness[0]).toContain('"checks":["typecheck"]');
    expect(liveness[0]).toContain('"budgetMs":1000');
  });

  it('a failing typecheck still goes back to the model under the plan, and the build never runs', async () => {
    const r = recorder('typecheck');
    const { reg, ctx, appended } = hookRig({ checks: two(), runner: r.runner });
    const c = ctx({ messages: () => [userMsg(`build ${planBlock(['typecheck'])}`)] });
    await wrote(reg, c);
    const out = await reg.stop(c, finish);
    expect(r.ran).toEqual(['typecheck']);
    expect(out).toEqual({ continue: true, reason: 'verify' });
    expect(appended[0]).toContain('`typecheck` exited 2');
  });

  it('a refine or repair turn without the plan runs every check (full behaviour when the host sends no plan)', async () => {
    const r = recorder();
    const { reg, ctx } = hookRig({ checks: two(), runner: r.runner });
    const c = ctx({ messages: () => [userMsg(`build ${planBlock(['typecheck'])}`), assistantMsg(), userMsg('make the header sticky')] });
    await wrote(reg, c);
    await reg.stop(c, finish);
    expect(r.ran).toEqual(['typecheck', 'build:verify']);
  });

  it('a repair turn that carries the plan is narrowed the same way', async () => {
    const r = recorder();
    const { reg, ctx } = hookRig({ checks: two(), runner: r.runner });
    const c = ctx({ messages: () => [userMsg('first'), assistantMsg(), userMsg(`Fix these errors. ${planBlock(['typecheck'])}`)] });
    await wrote(reg, c);
    await reg.stop(c, finish);
    expect(r.ran).toEqual(['typecheck']);
  });
});
