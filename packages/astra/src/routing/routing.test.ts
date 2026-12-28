// B2-R: policy parsing, structural guards, concurrency slots, and the scenario `explore-on-flash` over HTTP (scripted
// provider: the request log shows which model each call asked for).
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { chatSse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import { resolveFeatures } from '../phase2/features.js';
import { install } from '../phase2/builtin/routing.js';
import { HookRegistry } from '../phase2/hooks.js';
import type { Phase2 } from '../phase2/index.js';
import { DEFAULT_POLICY, Routing, checkSubagentResult, citedPaths, parseRoutingPolicy } from './index.js';

const FLASH = { providerID: 'deepseek', modelID: 'deepseek-flash' };
const never = new AbortController().signal;

describe('parseRoutingPolicy', () => {
  it('defaults to explore -> flash and keeps valid overrides only', () => {
    expect(parseRoutingPolicy(undefined)).toEqual(DEFAULT_POLICY);
    expect(DEFAULT_POLICY.subagents['explore']).toEqual(FLASH);
    const p = parseRoutingPolicy({ subagents: { explore: 'deepseek/other', critic: 'x', bad: 3 }, maxEscalationsPerSession: 0, exploreParallel: 0 });
    expect(p).toEqual({ subagents: { explore: { providerID: 'deepseek', modelID: 'other' } }, maxEscalationsPerSession: 0, exploreParallel: 2 });
  });
});

describe('installer', () => {
  it('builds Routing only with the flag, from features.raw.routing', () => {
    const phase2 = {} as Phase2;
    install(new HookRegistry(), resolveFeatures({ experimental: { astra: { routing: { subagents: {} } } } }), () => undefined, phase2);
    expect(phase2.routing).toBeUndefined();
    const on = resolveFeatures({ experimental: { astra: { routing: { enabled: true, subagents: { review: 'deepseek/deepseek-flash' } } } } });
    install(new HookRegistry(), on, () => undefined, phase2);
    expect(Object.keys(phase2.routing?.policy.subagents ?? {})).toEqual(['review']);
  });
});

describe('structural guard', () => {
  const stat = async (p: string): Promise<unknown> => (p === path.resolve('/app', 'src/a.tsx') || p === '/abs/real.ts' ? {} : undefined);
  const ctx = { directory: '/app', stat };

  it('extracts absolute and relative paths, strips line suffixes and punctuation', () => {
    expect(citedPaths('See `/abs/real.ts:12:3`, and src/a.tsx. Also https://x.dev/a.js and and/or.', '/app')).toEqual(['/abs/real.ts', path.resolve('/app', 'src/a.tsx')]);
  });

  it('a bare file name is a candidate relative to the directory (root-level files are the commonest explore answer)', () => {
    expect(citedPaths('The entry is package.json, also README.md.', '/app')).toEqual([path.resolve('/app', 'package.json'), path.resolve('/app', 'README.md')]);
  });

  it.each([
    ['empty', 'find the files', '   '],
    ['empty', 'anything', 'ok'],
    ['garbled', 'anything', 'the answer is ��� broken'],
    ['garbled', 'anything', 'calling <｜DSML｜function_calls> now please'],
    ['no_existing_path', 'which file has the header?', 'It is in the components folder somewhere, probably.'],
    ['no_existing_path', 'find the file', 'It is in /nowhere/x.ts and ghost/y.ts for sure.'],
  ])('rejects %s: %s', async (reason, prompt, text) => {
    expect(await checkSubagentResult(prompt, text, ctx)).toBe(reason);
  });

  it('accepts a result citing an existing path, and prose when the prompt did not ask for files', async () => {
    expect(await checkSubagentResult('where is the header', 'Header lives in /abs/real.ts line 3.', ctx)).toBeUndefined();
    expect(await checkSubagentResult('where is the header', 'Header lives in src/a.tsx:3', ctx)).toBeUndefined();
    expect(await checkSubagentResult('summarise the design tokens', 'The tokens are colour, spacing and type scale.', ctx)).toBeUndefined();
  });
});

describe('Routing', () => {
  const routing = (over: Record<string, unknown> = {}): Routing => new Routing(parseRoutingPolicy(over));

  it('routes only configured agents to declared models', async () => {
    const r = routing();
    expect((await r.route('s', 'explore', never))?.model).toEqual(FLASH);
    expect(await r.route('s', 'general', never)).toBeUndefined();
    r.available = () => false;
    expect(await r.route('s', 'explore', never)).toBeUndefined();
  });

  it('stops routing a session after maxEscalationsPerSession', async () => {
    const r = routing({ maxEscalationsPerSession: 2, exploreParallel: 9 });
    expect(r.escalated('s')).toBe(1);
    expect((await r.route('s', 'explore', never))?.model).toEqual(FLASH);
    expect(r.escalated('s')).toBe(2);
    expect(await r.route('s', 'explore', never)).toBeUndefined();
    expect((await r.route('other', 'explore', never))?.model).toEqual(FLASH);
  });

  it('caps parallel routed children per session, hands slots on, and cancels waiters on abort', async () => {
    const r = routing({ exploreParallel: 2 });
    const a = await r.route('s', 'explore', never);
    const b = await r.route('s', 'explore', never);
    let third = false;
    const pending = r.route('s', 'explore', never).then((g) => ((third = true), g));
    await Promise.resolve();
    expect(third).toBe(false);
    a?.release();
    a?.release();
    const c = await pending;
    expect(third).toBe(true);
    const abort = new AbortController();
    const waiting = r.route('s', 'explore', abort.signal);
    abort.abort();
    await expect(waiting).rejects.toThrow('Task cancelled');
    b?.release();
    c?.release();
    expect((await r.route('s', 'explore', never))?.model).toEqual(FLASH);
  });
});

// ---- scenario explore-on-flash --------------------------------------------------------------------------------------

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
const flashModel = { limit: { context: 131072, output: 16384 }, cost: { input: 0.3, output: 1.2, cache_read: 0.006 } };

interface Options {
  flag: boolean;
  declareFlash?: boolean;
  /** the explore child's answers in request order, whichever model asks; gets the instance directory */
  child: (dir: string) => string[];
}

async function scenario(o: Options): Promise<Rig> {
  const base = miniConfig();
  if (o.declareFlash !== false) (base['provider'] as { deepseek: { models: Record<string, unknown> } }).deepseek.models['deepseek-flash'] = flashModel;
  const config = miniConfig({
    permission: { edit: 'allow', bash: 'allow', task: 'allow', webfetch: 'deny', external_directory: { '*': 'deny' } },
    provider: base['provider'],
    experimental: { astra: { routing: { enabled: o.flag }, telemetry: { enabled: true } } },
  });
  let parentStep = 0;
  let child: string[] = [];
  rig = await makeRig({
    config,
    provider: (body) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
      let spec: ChatSpec;
      if (JSON.stringify(body['messages']).includes('Find the header')) {
        const text = child.shift();
        if (text === undefined) throw new Error('child script exhausted');
        spec = { text };
      } else if (parentStep++ === 0) {
        spec = { tools: [{ id: 'call_t', name: 'task', args: { description: 'find header', prompt: 'Find the header: which files define it?', subagent_type: 'explore' } }] };
      } else spec = { text: 'parent done' };
      // answer with the model that was asked for, as a real provider does
      return sseResponse(chatSse(spec).replaceAll('"model":"deepseek-v4-pro"', `"model":${JSON.stringify(body['model'])}`));
    },
  });
  child = o.child(rig.dir);
  writeFileSync(path.join(rig.dir, 'header.tsx'), 'export {}\n');
  const session = await rig.createSession();
  const res = await rig.prompt(session.id, { parts: [{ type: 'text', text: 'build it' }], agent: 'build' });
  expect(res.status).toBe(200);
  return rig;
}

const models = (r: Rig): unknown[] => r.requests.filter((q) => !isTitle(q.body)).map((q) => q.body['model']);
const escalations = (r: Rig): Record<string, unknown>[] => r.events.filter((e) => (e.type as string) === 'astra.routing.escalated').map((e) => e.properties as Record<string, unknown>);
const servedModels = (r: Rig): unknown[] =>
  r.events.flatMap((e) => {
    const part = (e.properties as { part?: { type?: string; provider?: { model?: string } } }).part;
    return e.type === 'message.part.updated' && part?.type === 'step-finish' ? [part.provider?.model] : [];
  });
const good = (dir: string): string => `The header is defined in ${path.join(dir, 'header.tsx')}:1 as a plain module.`;
const bad = 'The header is somewhere in the components folder, I believe.';

describe('scenario explore-on-flash', () => {
  it('flag on, good flash answer: the child runs on flash and nothing escalates', async () => {
    const r = await scenario({ flag: true, child: (dir) => [good(dir)] });
    expect(models(r)).toEqual(['deepseek-v4-pro', 'deepseek-flash', 'deepseek-v4-pro']);
    expect(servedModels(r)).toContain('deepseek-flash');
    expect(escalations(r)).toEqual([]);
  });

  it('flag on, bad flash answer: escalates once to the caller model in a fresh child, counted in an event', async () => {
    const r = await scenario({ flag: true, child: (dir) => [bad, good(dir)] });
    expect(models(r)).toEqual(['deepseek-v4-pro', 'deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-pro']);
    const [event, ...rest] = escalations(r);
    expect(rest).toEqual([]);
    expect(event).toMatchObject({ call: 'subagent:explore', from: 'deepseek/deepseek-flash', to: 'deepseek/deepseek-v4-pro', reason: 'no_existing_path', count: 1 });
    const children = r.events.filter((e) => e.type === 'session.created' && (e.properties as { info: { parentID?: string } }).info.parentID);
    expect(children).toHaveLength(2);
    // the parent got the good answer from the retry
    const parentFinal = r.requests.filter((q) => !isTitle(q.body)).at(-1);
    expect(JSON.stringify(parentFinal?.body['messages'])).toContain('header.tsx');
  });

  it('flag off (policy block present): the child runs on the caller model, no event', async () => {
    const r = await scenario({ flag: false, child: () => [bad] });
    expect(models(r)).toEqual(['deepseek-v4-pro', 'deepseek-v4-pro', 'deepseek-v4-pro']);
    expect(escalations(r)).toEqual([]);
  });

  it('flag on but flash not declared in the config: not routed, no failure', async () => {
    const r = await scenario({ flag: true, declareFlash: false, child: () => [bad] });
    expect(models(r)).toEqual(['deepseek-v4-pro', 'deepseek-v4-pro', 'deepseek-v4-pro']);
    expect(escalations(r)).toEqual([]);
  });
});
