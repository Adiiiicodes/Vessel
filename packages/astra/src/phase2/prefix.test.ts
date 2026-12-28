// B1-A frozen prefix over HTTP: a scripted provider drives the real server, loop, processor and tools. What is pinned is what the
// provider LOG shows (09 section 8, B1-A): system and tools bytes identical across agents, days, instruction drift and a restart, and
// every request a byte-for-byte extension of the one before it (the property the provider's prefix cache needs). Each scenario also runs
// with the flag off to show the test would see the breaker. The in-process cache model (packages/astra-parity) consumes the same
// request sequences in packages/astra-parity/scenarios/prefix-cache.test.ts.
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { InstructionFs } from '../llm/index.js';
import { chatSse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import { promptText, setPromptSet } from '../prompts/index.js';
import type { ToolPart } from '../store/index.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const ON = { cacheStable: { freezeSystem: true, freezeTools: true, freezeDate: true, persistReminders: true } };
const model = 'deepseek/deepseek-v4-pro';
const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');

type Step = ChatSpec & { before?: () => void };
interface Msg {
  role: string;
  content: unknown;
}
interface Req {
  system: string;
  tools: string;
  messages: Msg[];
}
const steps = (r: Rig): Req[] =>
  r.requests
    .filter((req) => req.body['tools'] !== undefined)
    .map((req) => {
      const messages = req.body['messages'] as Msg[];
      return { system: String(messages[0]?.content), tools: JSON.stringify(req.body['tools']), messages };
    });
const textOf = (m: Msg): string =>
  typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p.text ?? '').join(String.fromCharCode(10)) : JSON.stringify(m.content);
const allText = (req: Req | undefined): string => (req?.messages ?? []).map(textOf).join('\n');
/** request b is request a followed by more messages, byte for byte */
const extendsPrev = (a: Req | undefined, b: Req | undefined): boolean => (a?.messages ?? []).every((m, i) => JSON.stringify(m) === JSON.stringify(b?.messages[i]));
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
const allExtend = (s: Req[]): void => {
  for (let i = 1; i < s.length; i++) expect(extendsPrev(s[i - 1], s[i]), `request ${i} extends request ${i - 1}`).toBe(true);
};

/** `write` calls (cheap, allowed) so that a turn has several steps; the last step of each turn answers. */
const write = (n: number, dir: string): Step => ({ tools: [{ id: `call_${n}`, name: 'write', args: { filePath: path.join(dir, `f${n}.txt`), content: `c${n}` } }] });

async function start(options: {
  flags?: Record<string, unknown> | undefined;
  config?: Record<string, unknown>;
  script: (dir: string) => Step[];
  runtime?: Record<string, unknown>;
}): Promise<{ rig: Rig; sessionID: string }> {
  let dir = '';
  let script: Step[] | undefined;
  let index = 0;
  const config = options.config ?? miniConfig();
  if (options.flags) config['experimental'] = { astra: options.flags };
  rig = await makeRig({
    config,
    provider: (body) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
      script ??= options.script(dir);
      const next = script[index++];
      if (!next) throw new Error('provider script exhausted');
      next.before?.();
      return sseResponse(chatSse(next));
    },
    runtime: { now: () => new Date('2026-03-01T10:00:00Z'), ...(options.runtime ?? {}) },
  });
  dir = rig.dir;
  const session = await rig.createSession();
  return { rig, sessionID: session.id };
}
const say = (r: Rig, sessionID: string, text: string, agent: string): Promise<unknown> => r.prompt(sessionID, { parts: [{ type: 'text', text }], agent });

const twoBuildAgents = (): Record<string, unknown> =>
  miniConfig({
    agent: {
      build: { mode: 'primary', model, prompt: 'You are the base build persona.' },
      'build-web': { mode: 'primary', model, prompt: 'You are the base build persona.\nYou own /app/website only.' },
    },
  });

describe('agent switch between build-class agents', () => {
  const script = (dir: string): Step[] => [write(1, dir), { text: 'one' }, write(2, dir), { text: 'two' }, { text: 'three' }];

  it('flag off: the persona differs, so the system message differs between agents', async () => {
    const { rig: r, sessionID } = await start({ config: twoBuildAgents(), script });
    await say(r, sessionID, 'first', 'build');
    await say(r, sessionID, 'second', 'build-web');
    const s = steps(r);
    expect(s[0]?.system).not.toBe(s[s.length - 1]?.system);
  });

  it('flag on: system and tools are identical in every request, each request extends the previous, the overlay is persisted once', async () => {
    const { rig: r, sessionID } = await start({ flags: ON, config: twoBuildAgents(), script });
    await say(r, sessionID, 'first', 'build');
    await say(r, sessionID, 'second', 'build-web');
    await say(r, sessionID, 'third', 'build');
    const s = steps(r);
    expect(s).toHaveLength(5);
    for (const step of s) {
      expect(step.system).toBe(s[0]?.system);
      expect(step.tools).toBe(s[0]?.tools);
    }
    allExtend(s);
    const all = allText(s[s.length - 1]);
    expect(count(all, '<agent-overlay name="build-web"')).toBe(1);
    expect(all).toContain('You own /app/website only.');
    // switching back to the frozen agent announces the revert, once
    expect(count(all, '<agent-overlay name="build"')).toBe(1);
    expect(r.ctx.store().getPrefix(sessionID)?.agent).toBe('build');
  });
});

describe('plan first, build later (09 4.2: freeze at the first build-class step)', () => {
  // no top-level `edit: allow`: the plan agent keeps its native edit deny
  const planConfig = (): Record<string, unknown> => miniConfig({ permission: { bash: 'allow', webfetch: 'deny', external_directory: { '*': 'deny' } } });
  it('plan steps keep their live prompt; the build step freezes; later plan turns reuse the frozen prefix', async () => {
    const { rig: r, sessionID } = await start({ flags: ON, config: planConfig(), script: (dir) => [{ text: 'plan' }, write(1, dir), { text: 'built' }, { text: 'plan again' }] });
    await say(r, sessionID, 'plan it', 'plan');
    expect(r.ctx.store().getPrefix(sessionID)).toBeUndefined();
    await say(r, sessionID, 'build it', 'build');
    expect(r.ctx.store().getPrefix(sessionID)?.agent).toBe('build');
    await say(r, sessionID, 'plan again', 'plan');
    const s = steps(r);
    expect(s[0]?.system).not.toBe(s[1]?.system); // the plan step ran live, as today
    expect(s[3]?.system).toBe(s[1]?.system);
    expect(s[3]?.tools).toBe(s[1]?.tools);
    expect(allText(s[3])).toContain('<agent-overlay name="plan"');
    expect(extendsPrev(s[1], s[2])).toBe(true); // the freeze step persisted the build-switch reminder: it stays where the provider saw it
    expect(extendsPrev(s[2], s[3])).toBe(true);
  });

  it('a frozen tool the current agent may not use is announced in its overlay and refused at execution', async () => {
    const config = miniConfig({
      agent: {
        build: { mode: 'primary', model, prompt: 'You are the base build persona.' },
        reader: { mode: 'primary', model, prompt: 'You are the base build persona.', permission: { edit: 'deny' } },
      },
    });
    const { rig: r, sessionID } = await start({
      flags: ON,
      config,
      script: (dir) => [write(1, dir), { text: 'built' }, { tools: [{ id: 'call_x', name: 'write', args: { filePath: path.join(dir, 'x.txt'), content: 'x' } }] }, { text: 'refused' }],
    });
    await say(r, sessionID, 'build it', 'build');
    await say(r, sessionID, 'now read only', 'reader');
    const s = steps(r);
    expect(s[2]?.tools).toBe(s[0]?.tools); // write is still in the tool list ...
    expect(allText(s[2])).toMatch(/Tools not available in this mode: .*write/); // ... and the overlay says it is off
    const tool = r.ctx
      .store()
      .listMessages(sessionID)
      .flatMap((m) => m.parts)
      .filter((p): p is ToolPart => p.type === 'tool')
      .pop();
    expect(tool?.state.status).toBe('error');
    expect(JSON.stringify(tool?.state)).toContain('The tool write is not available in this mode.');
  });
});

describe('tools hidden from the first build-class agent', () => {
  it('a tool the first agent could not use joins the frozen set once; later agents keep it (no lost capability)', async () => {
    const config = miniConfig({
      agent: {
        reader: { mode: 'primary', model, prompt: 'You are the base build persona.', permission: { edit: 'deny' } },
        build: { mode: 'primary', model, prompt: 'You are the base build persona.' },
      },
    });
    const { rig: r, sessionID } = await start({ flags: ON, config, script: (dir) => [{ text: 'read only' }, write(1, dir), { text: 'built' }, { text: 'again' }] });
    await say(r, sessionID, 'look', 'reader');
    await say(r, sessionID, 'build', 'build');
    await say(r, sessionID, 'again', 'build');
    const s = steps(r);
    const names = (req: Req | undefined): string[] => (JSON.parse(req?.tools ?? '[]') as { function: { name: string } }[]).map((t) => t.function.name);
    expect(names(s[0])).not.toContain('write');
    expect(names(s[1])).toContain('write');
    expect(s[2]?.tools).toBe(s[1]?.tools); // one re-store, then stable
    expect(s[3]?.tools).toBe(s[1]?.tools);
    expect(s[3]?.system).toBe(s[0]?.system);
    const written = r.ctx.store().listMessages(sessionID).flatMap((m) => m.parts).filter((p): p is ToolPart => p.type === 'tool' && p.tool === 'write');
    expect(written[0]?.state.status).toBe('completed');
  });
});

describe('date rollover', () => {
  const DAY1 = new Date('2026-03-01T12:00:00Z');
  const DAY2 = new Date('2026-03-03T12:00:00Z'); // two days apart: a different local date in every time zone
  let now = DAY1;
  const script = (dir: string): Step[] => [
    write(1, dir),
    { ...write(2, dir), before: () => (now = DAY2) }, // the day changes while the turn runs
    write(3, dir),
    { text: 'turn one done' },
    { text: 'turn two done' },
  ];
  const run = async (flags?: Record<string, unknown>): Promise<Req[]> => {
    now = DAY1;
    const { rig: r, sessionID } = await start({ flags, script, runtime: { now: () => now } });
    await say(r, sessionID, 'work', 'build');
    await say(r, sessionID, 'more', 'build');
    return steps(r);
  };

  it("flag off: Today's date changes the system message mid-session", async () => {
    const s = await run();
    expect(new Set(s.map((x) => x.system)).size).toBe(2);
  });

  it('flag on: system is frozen; the new day reaches the model once, one step later, as an appended message', async () => {
    const s = await run(ON);
    for (const step of s) expect(step.system).toBe(s[0]?.system);
    allExtend(s);
    const mentions = s.map((x) => count(allText(x), `<env-update date="${DAY2.toDateString()}"`));
    expect(mentions).toEqual([0, 0, 0, 1, 1]); // seen at request 3, delivered after it
  });

  it("flag on: a day that changes between turns is delivered with the new turn's own user message", async () => {
    let t = DAY1;
    const { rig: r, sessionID } = await start({ flags: ON, script: () => [{ text: 'a' }, { text: 'b' }], runtime: { now: () => t } });
    await say(r, sessionID, 'day one', 'build');
    t = DAY2;
    await say(r, sessionID, 'day three', 'build');
    const s = steps(r);
    expect(s[1]?.system).toBe(s[0]?.system);
    expect(extendsPrev(s[0], s[1])).toBe(true);
    expect(count(allText(s[1]), `Today's date is now ${DAY2.toDateString()}`)).toBe(1);
  });
});

describe('instruction drift', () => {
  const files = new Map<string, string>();
  const fs: InstructionFs = {
    exists: (f) => Promise.resolve(files.has(f)),
    read: (f) => Promise.resolve(files.get(f) ?? ''),
    glob: (pattern, dir) => Promise.resolve([...files.keys()].filter((f) => f === `${dir}/${pattern}`)),
  };
  const config = (): Record<string, unknown> => miniConfig({ instructions: ['/virtual/CONTRACT.md'] });
  const script = (dir: string): Step[] => [
    write(1, dir),
    { ...write(2, dir), before: () => files.set('/virtual/CONTRACT.md', 'The page must have a hero.') },
    write(3, dir),
    { text: 'done' },
  ];

  it('flag off: the new file rewrites the system message', async () => {
    files.clear();
    const { rig: r, sessionID } = await start({ config: config(), script, runtime: { instructionFs: fs } });
    await say(r, sessionID, 'go', 'build');
    expect(new Set(steps(r).map((x) => x.system)).size).toBe(2);
  });

  it('flag on: system frozen, the file arrives once as an appended update, history only grows', async () => {
    files.clear();
    const { rig: r, sessionID } = await start({ flags: ON, config: config(), script, runtime: { instructionFs: fs } });
    await say(r, sessionID, 'go', 'build');
    const s = steps(r);
    expect(s).toHaveLength(4);
    for (const step of s) expect(step.system).toBe(s[0]?.system);
    allExtend(s);
    expect(s.map((x) => count(allText(x), 'The page must have a hero.'))).toEqual([0, 0, 0, 1]); // appears before request 3, delivered after it
    expect(count(allText(s[3]), '<instructions-update')).toBe(1);
  });

  it('instructionDrift=ignore: nothing is announced', async () => {
    files.clear();
    const flags = { cacheStable: { ...ON.cacheStable, instructionDrift: 'ignore' } };
    const { rig: r, sessionID } = await start({ flags, config: config(), script, runtime: { instructionFs: fs } });
    await say(r, sessionID, 'go', 'build');
    expect(steps(r).some((x) => allText(x).includes('hero'))).toBe(false);
  });
});

describe('restart', () => {
  it('a new runtime instance (disposed directory) loads the frozen prefix from the store: same system and tools', async () => {
    const { rig: r, sessionID } = await start({ flags: ON, config: twoBuildAgents(), script: (dir) => [write(1, dir), { text: 'one' }, { text: 'two' }] });
    await say(r, sessionID, 'first', 'build');
    const before = r.ctx.store().getPrefix(sessionID);
    expect(before).toBeDefined();
    expect((await r.post('/global/dispose')).status).toBe(200);
    await say(r, sessionID, 'second', 'build-web');
    const s = steps(r);
    expect(s[2]?.system).toBe(s[0]?.system);
    expect(s[2]?.tools).toBe(s[0]?.tools);
    expect(r.ctx.store().getPrefix(sessionID)?.systemHash).toBe(before?.systemHash);
    expect(extendsPrev(s[1], s[2])).toBe(true);
  });
});

describe('agent scope change with different skill denies (P5: the refine turn missed the cache on <available_skills>)', () => {
  function skillConfig(root: string): Record<string, unknown> {
    for (const name of ['alpha', 'beta']) {
      const dirName = path.join(root, name);
      mkdirSync(dirName, { recursive: true });
      writeFileSync(path.join(dirName, 'SKILL.md'), `---\nname: ${name}\ndescription: the ${name} skill\n---\nBody of ${name}.\n`);
    }
    return miniConfig({
      skills: { paths: [root] },
      agent: {
        build: { mode: 'primary', model, prompt: 'You are the base build persona.', permission: { skill: { '*': 'allow', beta: 'deny' } } },
        refine: { mode: 'primary', model, prompt: 'You are the base build persona.', permission: { skill: { '*': 'allow', alpha: 'deny' } } },
      },
    });
  }
  const script = (): Step[] => [{ text: 'one' }, { tools: [{ id: 'call_s', name: 'skill', args: { name: 'alpha' } }] }, { text: 'two' }];
  const skillsOf = (system: string): string[] => [...system.matchAll(/<name>(.*?)<\/name>/g)].map((m) => m[1] as string);
  const root = (tag: string): string => path.join(os.tmpdir(), `astra-skills-${process.pid}-${Date.now()}-${tag}`);

  it('flag off: each agent lists a different skill set, so the system message differs (the P5 cold prefix)', async () => {
    const { rig: r, sessionID } = await start({ config: skillConfig(root('a')), script });
    await say(r, sessionID, 'repair', 'build');
    await say(r, sessionID, 'refine', 'refine');
    const s = steps(r);
    expect(skillsOf(s[0]?.system ?? '')).toEqual(['alpha']);
    expect(skillsOf(s[1]?.system ?? '')).toEqual(['beta']);
  });

  it('flag on: the skills list is part of the frozen prefix; the refine turn announces its scope and the denied skill is refused at the tool', async () => {
    const { rig: r, sessionID } = await start({ flags: ON, config: skillConfig(root('b')), script });
    await say(r, sessionID, 'repair', 'build');
    await say(r, sessionID, 'refine', 'refine');
    const s = steps(r);
    expect(s[1]?.system).toBe(s[0]?.system);
    expect(s[1]?.tools).toBe(s[0]?.tools);
    expect(skillsOf(s[1]?.system ?? '')).toEqual(['alpha']);
    expect(extendsPrev(s[0], s[1])).toBe(true);
    expect(allText(s[1])).toContain('Skills you may use in this mode: beta.');
    // alpha is listed in the frozen prefix but denied for refine: refused at execution, not by omission
    const tool = r.ctx
      .store()
      .listMessages(sessionID)
      .flatMap((m) => m.parts)
      .filter((p): p is ToolPart => p.type === 'tool' && p.tool === 'skill')
      .pop();
    expect(tool?.state.status).toBe('error');
  });
});

describe('flags off', () => {
  it('registers nothing and writes no prefix row', async () => {
    const { rig: r, sessionID } = await start({ script: () => [{ text: 'hi' }] });
    await say(r, sessionID, 'go', 'build');
    expect(r.ctx.store().getPrefix(sessionID)).toBeUndefined();
  });
});

describe.each(['legacy', 'astra-v1'])('persistReminders resolves the reminder text of the active prompt set (%s)', (set) => {
  afterEach(() => void setPromptSet('legacy'));
  it('a plan turn after the freeze persists the plan reminder of that set on its user message', async () => {
    const config = miniConfig({ permission: { bash: 'allow', webfetch: 'deny', external_directory: { '*': 'deny' } } });
    const { rig: r, sessionID } = await start({ flags: { ...ON, prompts: { set } }, config, script: (dir) => [write(1, dir), { text: 'built' }, { text: 'planned' }] });
    await say(r, sessionID, 'build it', 'build');
    await say(r, sessionID, 'plan it', 'plan');
    const reminder = promptText('session/plan.txt');
    const stored = r.ctx
      .store()
      .listMessages(sessionID)
      .filter((m) => m.info.role === 'user')
      .flatMap((m) => m.parts)
      .filter((p) => p.type === 'text' && p.synthetic === true && p.text === reminder);
    expect(stored).toHaveLength(1);
    // the in-memory copy the loop re-adds is stripped: the reminder reaches the provider once
    expect(count(allText(steps(r).pop()), reminder)).toBe(1);
  });
});
