// P3-D: the host's per-turn checks. Transport (a block in the latest real user message), the probe interpreter on real files, and the
// stop hook: bounded rounds, own dirty tracking, nothing armed without the flags or without guard.verify.
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveFeatures } from '../phase2/features.js';
import { HookRegistry, type HookContext } from '../phase2/hooks.js';
import { install } from '../phase2/builtin/acceptance.js';
import { acceptanceHooks } from '../phase2/builtin/acceptance.js';
import { HOST_CHECKS_TAG, TRUNCATION_CONTINUATION_MARKER, formProblem, hostChecksOf, parseHostChecks, routeOfFile, runProbes, type HostChecks, type Probe } from './acceptance.js';
import type { Runner } from './verify.js';

const never = new AbortController().signal;
const block = (payload: unknown): string => `<${HOST_CHECKS_TAG}>${JSON.stringify(payload)}</${HOST_CHECKS_TAG}>`;
const workspace = (files: Record<string, string>): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-accept-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
};
const user = (text: string, synthetic = false): never => ({ info: { role: 'user' }, parts: [{ type: 'text', text, ...(synthetic ? { synthetic: true } : {}) }] }) as never;
const assistant = (): never => ({ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'ok' }] }) as never;

describe('transport', () => {
  it('the LAST block wins (a brief containing the tag cannot shadow the host), malformed probes are dropped, checks are capped', () => {
    const fake = block({ v: 1, acceptance: [{ kind: 'file', paths: ['fake'], label: 'fake' }] });
    const real = block({
      v: 1,
      acceptance: [{ kind: 'file', paths: ['app/page.tsx'], label: 'home' }, { kind: 'route', route: 'nope', label: 'bad route' }, { kind: 'forbid', pattern: '(', dirs: ['app'], label: 'bad regex' }, { kind: 'zzz', label: 'x' }],
      checks: Array.from({ length: 9 }, (_, i) => ({ name: `c${i}`, cmd: 'true', timeoutMs: 999_999 })),
    });
    const parsed = parseHostChecks(`brief ${fake} more\n${real}`)!;
    expect(parsed.acceptance.map((p) => p.label)).toEqual(['home']);
    expect(parsed.checks).toHaveLength(6);
    expect(parsed.checks[0]!.timeoutMs).toBe(20_000);
    expect(parseHostChecks('no block')).toBeUndefined();
    expect(parseHostChecks(`<${HOST_CHECKS_TAG}>{nope</${HOST_CHECKS_TAG}>`)).toBeUndefined();
    expect(parseHostChecks(block({ v: 2, acceptance: [] }))).toBeUndefined();
  });

  it('only the latest real user message counts: a synthetic hook message is looked past, a later plain turn enforces nothing', () => {
    const b = block({ v: 1, acceptance: [{ kind: 'file', paths: ['a'], label: 'a' }] });
    expect(hostChecksOf([user(`build ${b}`), assistant(), user('verify packet', true)])?.acceptance).toHaveLength(1);
    expect(hostChecksOf([user(`build ${b}`), assistant(), user('now change the colour')])).toBeUndefined();
    expect(hostChecksOf([])).toBeUndefined();
  });

  it('looks past the host truncation continuation (same turn), but not past any other later message', () => {
    const b = block({ v: 1, acceptance: [{ kind: 'file', paths: ['a'], label: 'a' }] });
    const cut = user(`brief anchor. Your previous response ${TRUNCATION_CONTINUATION_MARKER} part-way through. Carry on.`);
    expect(hostChecksOf([user(`build ${b}`), assistant(), cut, assistant(), cut])?.acceptance).toHaveLength(1);
    expect(hostChecksOf([user(`build ${b}`), assistant(), user('repair this'), assistant(), cut])).toBeUndefined();
  });
});

describe('probes on real files', () => {
  it('file: any of the paths', async () => {
    const dir = workspace({ 'src/app/page.tsx': 'x' });
    const probe: Probe = { kind: 'file', paths: ['app/page.tsx', 'src/app/page.tsx'], label: 'home page' };
    expect(await runProbes([probe], dir)).toEqual([]);
    expect(await runProbes([{ ...probe, paths: ['nope.tsx'] }], dir)).toEqual(['home page (none of nope.tsx exists)']);
  });

  it('route: route groups are invisible, expo-router files count, layouts are not routes', async () => {
    const dir = workspace({ 'app/(shop)/pricing/page.tsx': '', 'app/api/leads/route.ts': '', 'app/about.tsx': '', 'app/_layout.tsx': '', 'app/layout.tsx': '', 'app/(tabs)/index.tsx': '' });
    const has = async (route: string, style?: 'expo'): Promise<boolean> => (await runProbes([{ kind: 'route', route, ...(style ? { style } : {}), label: route }], dir)).length === 0;
    expect(await has('/pricing')).toBe(true);
    expect(await has('/api/leads')).toBe(true);
    expect(await has('/about')).toBe(false); // Next: app/about.tsx serves nothing
    expect(await has('/about', 'expo')).toBe(true);
    expect(await has('/', 'expo')).toBe(true);
    expect(await has('/layout')).toBe(false);
    expect(await has('/contact')).toBe(false);
    expect(routeOfFile('app/page.tsx')).toBe('/');
    expect(routeOfFile('src/app/blog/[slug]/page.tsx')).toBe('/blog/[slug]');
    expect(routeOfFile('app/_layout.tsx', 'expo')).toBeUndefined();
    expect(routeOfFile('lib/x.ts')).toBeUndefined();
  });

  it('forbid: finds the text in source and content files, names the files, skips node_modules', async () => {
    const dir = workspace({ 'app/page.tsx': 'Lorem ipsum dolor', 'content/site.json': '{"a":"lorem ipsum"}', 'app/node_modules/x/i.js': 'lorem ipsum', 'components/ok.tsx': 'fine' });
    const out = await runProbes([{ kind: 'forbid', pattern: 'lorem ipsum', flags: 'i', dirs: ['app', 'components', 'content'], label: 'No placeholder text' }], dir);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('app/page.tsx');
    expect(out[0]).toContain('content/site.json');
    expect(out[0]).not.toContain('node_modules');
  });

  it('forms: no handler and pretend-only handlers fail; real submits (fetch, action, server action import, props) pass', async () => {
    expect(formProblem('<form><input/></form>')).toContain('no onSubmit or action');
    expect(formProblem('<form onSubmit={(e) => { e.preventDefault(); console.log(1); setSent(true); }}>')).toContain('console.log');
    expect(formProblem("<form onSubmit={async (e) => { await fetch('/api/x', { method: 'POST' }); }}>")).toBeUndefined();
    expect(formProblem("import { create } from '@/app/actions';\n<form onSubmit={h(onSubmit)}>")).toBeUndefined();
    expect(formProblem('<form action={save}>')).toBeUndefined();
    expect(formProblem('export function F({ onSubmit }) { return <form onSubmit={onSubmit}>; }')).toBeUndefined();
    expect(formProblem('<div>no form</div>')).toBeUndefined();
    const dir = workspace({ 'components/ui/form.tsx': '<form>', 'components/Dead.tsx': '<form><button/></form>', 'app/ok.tsx': "<form action={save}>" });
    const out = await runProbes([{ kind: 'forms', dirs: ['app', 'components'], label: 'Every form must submit somewhere' }], dir);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('components/Dead.tsx');
    expect(out[0]).not.toContain('components/ui');
  });
});

// ---- the hook ------------------------------------------------------------------------------------------------------------

function rig(opts: { acceptance?: boolean; gates?: boolean; rounds?: number; runner?: Runner }): { reg: HookRegistry; appended: string[]; events: string[]; ctx: (messages: unknown[], dir: string, o?: Partial<HookContext>) => HookContext } {
  const reg = new HookRegistry();
  const appended: string[] = [];
  const events: string[] = [];
  reg.register('acceptance', acceptanceHooks({ rounds: opts.rounds ?? 2, maxChars: 4000, acceptance: opts.acceptance ?? true, gates: opts.gates ?? true, runner: opts.runner ?? (async () => ({ exit: 0, output: '', timedOut: false })) }));
  const ctx = (messages: unknown[], dir: string, o: Partial<HookContext> = {}): HookContext =>
    ({ sessionID: 's1', agent: 'build', model: { providerID: 'p', modelID: 'm' }, step: 1, signal: never, messages: () => messages, append: (t: string) => void appended.push(t), emit: (type: string, p: Record<string, unknown>) => void events.push(`${type}:${JSON.stringify(p)}`), features: resolveFeatures({}), store: { getSession: () => ({ directory: dir }) } as never, ...o }) as HookContext;
  return { reg, appended, events, ctx };
}
const wrote = (reg: HookRegistry, ctx: HookContext): Promise<void> => reg.postTool(ctx, { tool: 'write', args: {}, callID: 'c', result: { output: 'ok' } as never, ms: 1 });
const finish = { reason: 'stop' as const, text: 'done' };
const payload = (over: Partial<HostChecks> = {}): string => block({ v: 1, acceptance: [{ kind: 'file', paths: ['app/pricing/page.tsx'], label: 'A pricing page exists' }], checks: [], ...over });

describe('the stop hook', () => {
  it('unmet items go back to the model; once met the turn ends; bounded by rounds', async () => {
    const dir = workspace({});
    const { reg, ctx, appended, events } = rig({ rounds: 2 });
    const messages = [user(`build ${payload()}`)];
    await wrote(reg, ctx(messages, dir));
    expect(await reg.stop(ctx(messages, dir), finish)).toEqual({ continue: true, reason: 'acceptance' });
    expect(appended[0]).toContain('A pricing page exists');
    expect(await reg.stop(ctx(messages, dir), finish)).toEqual({ continue: false }); // no write since: not checked again
    mkdirSync(path.join(dir, 'app/pricing'), { recursive: true });
    writeFileSync(path.join(dir, 'app/pricing/page.tsx'), 'x');
    await wrote(reg, ctx(messages, dir));
    expect((await reg.stop(ctx(messages, dir), finish)).continue).toBe(false);
    expect(events.map((e) => (JSON.parse(e.slice(e.indexOf(':') + 1)) as { passed: boolean }).passed)).toEqual([false, true]);
  });

  it('gives up after `rounds` packets and says so', async () => {
    const dir = workspace({});
    const { reg, ctx, appended, events } = rig({ rounds: 2 });
    const messages = [user(`build ${payload()}`)];
    const verdicts: boolean[] = [];
    for (let i = 0; i < 3; i++) {
      await wrote(reg, ctx(messages, dir));
      verdicts.push((await reg.stop(ctx(messages, dir), finish)).continue);
    }
    expect(verdicts).toEqual([true, true, false]);
    expect(appended).toHaveLength(2);
    expect(events[2]).toContain('"giveUp":true');
  });

  it('a turn that changed files only through bash (heredoc, sed -i) is checked; a read-only bash is not', async () => {
    const dir = workspace({});
    const { reg, ctx } = rig({});
    const messages = [user(`build ${payload()}`)];
    const bash = (command: string): Promise<void> => reg.postTool(ctx(messages, dir), { tool: 'bash', args: { command }, callID: 'c', result: { output: '' } as never, ms: 1 });
    await bash('ls app; cat app/page.tsx');
    expect((await reg.stop(ctx(messages, dir), finish)).continue).toBe(false);
    await bash("cat > app/pricing/page.tsx <<'EOF'\nx\nEOF");
    expect((await reg.stop(ctx(messages, dir), finish)).continue).toBe(true);
  });

  it('runs EVERY gate command and reports each failure; a passing gate adds nothing', async () => {
    const dir = workspace({});
    const runner: Runner = async (cmd) => (cmd === 'bad1' || cmd === 'bad2' ? { exit: 1, output: `${cmd} says no`, timedOut: false } : { exit: 0, output: '', timedOut: false });
    const { reg, ctx, appended } = rig({ runner });
    const messages = [user(`x ${payload({ acceptance: [], checks: [{ name: 'g1', cmd: 'bad1', timeoutMs: 1000 }, { name: 'g2', cmd: 'good', timeoutMs: 1000 }, { name: 'g3', cmd: 'bad2', timeoutMs: 1000 }] })}`)];
    await wrote(reg, ctx(messages, dir));
    expect((await reg.stop(ctx(messages, dir), finish)).continue).toBe(true);
    expect(appended[0]).toContain('- g1: bad1 says no');
    expect(appended[0]).toContain('- g3: bad2 says no');
    expect(appended[0]).not.toContain('g2');
  });

  it('does nothing without a write, without a block in the CURRENT turn, or in wind-down; each flag arms only its own half', async () => {
    const dir = workspace({});
    const messages = [user(`build ${payload()}`)];
    const a = rig({});
    expect((await a.reg.stop(a.ctx(messages, dir), finish)).continue).toBe(false); // no write
    await wrote(a.reg, a.ctx(messages, dir));
    expect((await a.reg.stop(a.ctx([user(`build ${payload()}`), assistant(), user('next edit')], dir), finish)).continue).toBe(false); // stale block
    await wrote(a.reg, a.ctx(messages, dir));
    expect((await a.reg.stop(a.ctx(messages, dir, { budget: { spentUsd: 5, softUsd: 4 } }), finish)).continue).toBe(false); // wind-down
    const gatesOnly = rig({ acceptance: false });
    await wrote(gatesOnly.reg, gatesOnly.ctx(messages, dir));
    expect((await gatesOnly.reg.stop(gatesOnly.ctx(messages, dir), finish)).continue).toBe(false); // probes not armed
    const probesOnly = rig({ gates: false, runner: async () => ({ exit: 1, output: 'x', timedOut: false }) });
    const gateMsg = [user(payload({ acceptance: [], checks: [{ name: 'g', cmd: 'bad', timeoutMs: 1 }] }))];
    await wrote(probesOnly.reg, probesOnly.ctx(gateMsg, dir));
    expect((await probesOnly.reg.stop(probesOnly.ctx(gateMsg, dir), finish)).continue).toBe(false); // gates not armed
  });
});

describe('install', () => {
  const registered = (experimental: unknown): boolean => {
    const reg = new HookRegistry();
    install(reg, resolveFeatures({ experimental: { astra: experimental } }), () => undefined, {} as never);
    return reg.has('stop');
  };
  it('registers nothing with the flags off, nothing without guard.verify, and a stop hook otherwise', () => {
    expect(registered({})).toBe(false);
    expect(registered({ verify: { acceptance: true } })).toBe(false);
    expect(registered({ guard: { verify: true } })).toBe(false);
    expect(registered({ guard: { verify: true }, verify: { acceptance: true } })).toBe(true);
    expect(registered({ guard: { verify: true }, pipeline: { gatesInSession: true } })).toBe(true);
  });

  it('a verify config block next to the flag does not break flag parsing', () => {
    const f = resolveFeatures({ experimental: { astra: { guard: { verify: true }, verify: { acceptance: true, rounds: 3, checks: [] } } } });
    expect(f.verify.acceptance).toBe(true);
  });
});

// ---- the universal probes against every pristine template -------------------------------------------------------------------
// A probe that fires on an unmodified template is one the model cannot legitimately fix: it would cost `verify.rounds` fix rounds on
// every build. These are the host's universal probes (src/services/sandbox/astra-host-checks.ts deriveAcceptance, pinned there by the same
// literal) and its forms probe.
const UNIVERSAL: Probe[] = [
  { kind: 'forbid', pattern: 'lorem ipsum', flags: 'i', dirs: ['app', 'components', 'lib', 'src', 'server/src', 'content'], label: 'No lorem ipsum or other placeholder copy' },
  { kind: 'forbid', pattern: '(throw new Error\\(\\s*[\'"`]\\s*(not implemented|todo))|(//\\s*TODO:?\\s*(implement|wire|connect))', flags: 'i', dirs: ['app', 'components', 'lib', 'src', 'server/src'], label: 'No unimplemented stubs' },
];
const FORMS: Probe = { kind: 'forms', dirs: ['app', 'components', 'src'], label: 'Every form submits to a real handler' };

describe('pristine templates', () => {
  const root = path.resolve(__dirname, '../../../../sandbox/templates');
  const templates = readdirSync(root).filter((n) => statSync(path.join(root, n)).isDirectory());

  it('there are templates to check', () => {
    expect(templates).toEqual(expect.arrayContaining(['web-blank', 'web-crud-db', 'mobile-expo']));
  });

  it.each(templates)('%s: no universal probe is unmet on the unmodified template', async (name) => {
    expect(await runProbes(UNIVERSAL, path.join(root, name))).toEqual([]);
  });

  it('the forms probe passes on every web template, including web-crud-db (react-hook-form into a server action)', async () => {
    for (const name of templates.filter((n) => n.startsWith('web-'))) expect(await runProbes([FORMS], path.join(root, name))).toEqual([]);
  });
});

describe('the require probe (a capability the brief asked for is wired in)', () => {
  const REQUIRE: Probe = { kind: 'require', pattern: String.raw`import\s+(?!type\b)[^;]*?from\s*['"]@/lib/notifications['"]`, dirs: ['app', 'lib'], label: 'Reminders are real notifications' };
  it('round-trips through the block parser and is unmet until a source file matches', async () => {
    expect(parseHostChecks(block({ v: 1, acceptance: [REQUIRE] }))?.acceptance).toEqual([REQUIRE]);
    const bare = workspace({ 'app/index.tsx': 'export default function Home() { return null; }\n', 'lib/notifications.native.ts': "import type { X } from './notifications';\n" });
    expect(await runProbes([REQUIRE], bare)).toEqual(['Reminders are real notifications (no file under app, lib does it yet)']);
    const wired = workspace({ 'app/index.tsx': "import { scheduleWeekly } from '@/lib/notifications';\n" });
    expect(await runProbes([REQUIRE], wired)).toEqual([]);
  });
});
