// Phase 3 batch A over HTTP: a scripted provider drives the real server, loop, registry and hooks. Pinned: the multi-op tools reach
// the model from step 1 and run through the registry (permissions, events, truncation bypass), the batching nudge is persisted once and
// keeps every request an extension of the one before it (also with cacheStable on and under both prompt sets), the rewrite guard
// refuses the wasteful write once, and with every flag off nothing changes. The cost model at the end is SIMULATED.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setPromptSet } from '../prompts/index.js';
import { chatSse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import type { ToolPart } from '../store/index.js';
import { NUDGE_KIND, REWRITE_EVENT, nudgeText, unchangedShare } from './builtin/batching.js';

let rig: Rig | undefined;
afterEach(async () => {
  setPromptSet('legacy');
  await rig?.close();
  rig = undefined;
});

const CACHE_ON = { cacheStable: { freezeSystem: true, freezeTools: true, freezeDate: true, persistReminders: true } };
/** the title call is the only request without tools */
const isTitle = (body: Record<string, unknown>): boolean => !body['tools'];
interface Msg {
  role: string;
  content: unknown;
}
interface Req {
  system: string;
  tools: string;
  toolNames: string[];
  messages: Msg[];
}
const steps = (r: Rig): Req[] =>
  r.requests
    .filter((req) => req.body['tools'] !== undefined)
    .map((req) => {
      const messages = req.body['messages'] as Msg[];
      const tools = req.body['tools'] as { function: { name: string } }[];
      return { system: String(messages[0]?.content), tools: JSON.stringify(req.body['tools']), toolNames: tools.map((t) => t.function.name), messages };
    });
const textOf = (m: Msg): string => (typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p: { text?: string }) => p.text ?? '').join('\n') : JSON.stringify(m.content));
const allText = (req: Req | undefined): string => (req?.messages ?? []).map(textOf).join('\n');
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
const extendsPrev = (a: Req | undefined, b: Req | undefined): boolean => (a?.messages ?? []).every((m, i) => JSON.stringify(m) === JSON.stringify(b?.messages[i]));
const allExtend = (s: Req[]): void => {
  for (let i = 1; i < s.length; i++) expect(extendsPrev(s[i - 1], s[i]), `request ${i} extends request ${i - 1}`).toBe(true);
};
const norm = (value: unknown): string => JSON.stringify(value).replace(/astra-e2e-[A-Za-z0-9]+/g, 'astra-e2e-X');

type Step = ChatSpec & { before?: () => void };
async function start(options: { flags?: Record<string, unknown>; config?: Record<string, unknown>; script: (dir: string) => Step[] }): Promise<{ rig: Rig; sessionID: string; dir: string }> {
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
    runtime: { now: () => new Date('2026-03-01T10:00:00Z') },
  });
  dir = rig.dir;
  const session = await rig.createSession();
  return { rig, sessionID: session.id, dir };
}
const say = (r: Rig, sessionID: string, text: string, agent = 'build'): Promise<unknown> => r.prompt(sessionID, { parts: [{ type: 'text', text }], agent });
const toolParts = (r: Rig, sessionID: string, tool: string): ToolPart[] =>
  r.ctx.store().listMessages(sessionID).flatMap((m) => m.parts).filter((p): p is ToolPart => p.type === 'tool' && p.tool === tool);
const write = (n: number, dir: string): Step => ({ tools: [{ id: `call_${n}`, name: 'write', args: { filePath: path.join(dir, `f${n}.txt`), content: `c${n}` } }] });
const nudgesStored = (r: Rig, sessionID: string): number =>
  r.ctx.store().listMessages(sessionID).flatMap((m) => m.parts).filter((p) => p.type === 'text' && p.metadata?.['astra_hook'] === NUDGE_KIND).length;
const lines = (n: number, make: (i: number) => string = (i) => `const line${i} = ${i};`): string => Array.from({ length: n }, (_, i) => make(i + 1)).join('\n') + '\n';

describe('nudgeText and unchangedShare', () => {
  it('names only the multi tools the request offers', () => {
    expect(nudgeText(['read', 'edit'])).toContain('single response');
    expect(nudgeText(['read_many', 'multiedit', 'write_files'])).toMatch(/read_many.*multiedit.*write_files/);
    const gpt = nudgeText(['read_many', 'apply_patch']);
    expect(gpt).toContain('read_many');
    expect(gpt).not.toContain('multiedit');
  });

  it('counts the share of the new lines already in the old content, ignoring blank lines and not counting repeats twice', () => {
    expect(unchangedShare('a\nb\nc\n', 'a\nb\nc\n')).toBe(1);
    expect(unchangedShare('a\nb\nc\n', 'x\ny\nz\n')).toBe(0);
    expect(unchangedShare('a\nb\n\n\nc', 'a\n\nb\nc\nd')).toBe(0.75);
    expect(unchangedShare('}\n', '}\n}\n}\n}\n')).toBe(0.25); // one `}` in the file cannot vouch for four
    expect(unchangedShare('a\n', '')).toBe(0);
  });
});

describe('prompt.batchNudge', () => {
  const script = (dir: string): Step[] => [write(1, dir), write(2, dir), write(3, dir), { text: 'done' }];

  it('flag off: no nudge and the same request bodies as a run with no flags', async () => {
    const plain = await start({ script });
    await say(plain.rig, plain.sessionID, 'go');
    const baseline = norm(steps(plain.rig).map((s) => s.messages));
    await plain.rig.close();
    rig = undefined;
    const off = await start({ flags: { prompt: { batchNudge: false }, tools: { multiOp: false }, guard: { rewrite: false } }, script });
    await say(off.rig, off.sessionID, 'go');
    expect(norm(steps(off.rig).map((s) => s.messages))).toBe(baseline);
    expect(nudgesStored(off.rig, off.sessionID)).toBe(0);
  });

  describe.each([
    ['cacheStable off, legacy prompts', { prompt: { batchNudge: true } }],
    ['cacheStable on, legacy prompts', { prompt: { batchNudge: true }, ...CACHE_ON }],
    ['cacheStable on, astra-v1 prompts', { prompt: { batchNudge: true }, prompts: { set: 'astra-v1' }, ...CACHE_ON }],
  ])('flag on (%s)', (_name, flags) => {
    it('persists exactly one nudge after the first tool step, and every request extends the previous one', async () => {
      const { rig: r, sessionID } = await start({ flags, script });
      await say(r, sessionID, 'go');
      const s = steps(r);
      expect(s).toHaveLength(4);
      const nudge = nudgeText(s[0]?.toolNames ?? []);
      expect(count(allText(s[0]), nudge)).toBe(0); // the first step carries none: it arrives after it
      for (const req of s.slice(1)) expect(count(allText(req), nudge)).toBe(1);
      expect(nudgesStored(r, sessionID)).toBe(1);
      allExtend(s);
      // the prefix the provider caches never moves
      for (const req of s) {
        expect(req.system).toBe(s[0]?.system);
        expect(req.tools).toBe(s[0]?.tools);
      }
      // request 1 gains exactly the step-0 assistant message, its tool result and the nudge
      expect((s[1]?.messages.length ?? 0) - (s[0]?.messages.length ?? 0)).toBe(3);
    });
  });

  it('is not sent again by a later turn of the same session', async () => {
    const { rig: r, sessionID } = await start({ flags: { prompt: { batchNudge: true } }, script: (dir) => [write(1, dir), { text: 'one' }, write(2, dir), { text: 'two' }] });
    await say(r, sessionID, 'first');
    await say(r, sessionID, 'second');
    expect(nudgesStored(r, sessionID)).toBe(1);
    const last = steps(r).at(-1);
    expect(count(allText(last), nudgeText(last?.toolNames ?? []))).toBe(1);
    allExtend(steps(r));
  });

  it('skips the plan agent and a step that ended the turn without calling tools', async () => {
    const config = miniConfig({ permission: { bash: 'allow', webfetch: 'deny', external_directory: { '*': 'deny' } } });
    const { rig: r, sessionID } = await start({ flags: { prompt: { batchNudge: true } }, config, script: (dir) => [{ tools: [{ id: 'g1', name: 'glob', args: { pattern: '*', path: dir } }] }, { text: 'plan done' }, { text: 'chat only' }] });
    await say(r, sessionID, 'plan it', 'plan');
    expect(nudgesStored(r, sessionID)).toBe(0);
    await say(r, sessionID, 'just talk', 'build');
    expect(nudgesStored(r, sessionID)).toBe(0);
  });

  it('with the multi tools on, the nudge names them', async () => {
    const { rig: r, sessionID } = await start({ flags: { prompt: { batchNudge: true }, tools: { multiOp: true } }, script });
    await say(r, sessionID, 'go');
    expect(allText(steps(r).at(-1))).toContain('one multiedit call');
  });
});

describe('tools.multiOp', () => {
  it('flag off: the tool list has none of them; flag on: all three from step 1 on, sorted, identical across steps', async () => {
    const off = await start({ script: () => [{ text: 'hi' }] });
    await say(off.rig, off.sessionID, 'go');
    expect(steps(off.rig)[0]?.toolNames).not.toContain('multiedit');
    await off.rig.close();
    rig = undefined;
    const on = await start({ flags: { tools: { multiOp: true } }, script: (dir) => [write(1, dir), { text: 'done' }] });
    await say(on.rig, on.sessionID, 'go');
    const s = steps(on.rig);
    expect(s[0]?.toolNames).toEqual(expect.arrayContaining(['multiedit', 'read_many', 'write_files']));
    expect(s[0]?.toolNames).toEqual([...(s[0]?.toolNames ?? [])].sort());
    expect(s[1]?.tools).toBe(s[0]?.tools);
  });

  it('write_files, read_many and multiedit run through the registry: events per file, a single result part each', async () => {
    const { rig: r, sessionID, dir } = await start({
      flags: { tools: { multiOp: true } },
      script: (d) => [
        { tools: [{ id: 'w', name: 'write_files', args: { files: [{ filePath: path.join(d, 'a.ts'), content: 'let a = 1;\nlet b = 2;\n' }, { filePath: path.join(d, 'src', 'b.ts'), content: 'export const b = 2;\n' }] } }] },
        { tools: [{ id: 'r', name: 'read_many', args: { paths: [{ filePath: path.join(d, 'a.ts') }, { filePath: path.join(d, 'src', 'b.ts') }] } }] },
        {
          tools: [
            { id: 'm', name: 'multiedit', args: { edits: [{ filePath: path.join(d, 'a.ts'), oldString: 'let a = 1;', newString: 'let a = 10;' }, { filePath: path.join(d, 'src', 'b.ts'), oldString: '= 2', newString: '= 20' }] } },
          ],
        },
        { text: 'done' },
      ],
    });
    const collected = r.collect();
    await say(r, sessionID, 'go');
    collected.stop();
    expect(readFileSync(path.join(dir, 'a.ts'), 'utf8')).toBe('let a = 10;\nlet b = 2;\n');
    expect(readFileSync(path.join(dir, 'src', 'b.ts'), 'utf8')).toBe('export const b = 20;\n');
    for (const name of ['write_files', 'read_many', 'multiedit']) expect(toolParts(r, sessionID, name)[0]?.state.status, name).toBe('completed');
    const read = toolParts(r, sessionID, 'read_many')[0]?.state as { output: string };
    expect(read.output).toContain('--- file 2 of 2 ---');
    expect(read.output).toContain('1: export const b = 2;');
    const edited = collected.events.filter((e) => e.type === 'file.edited').map((e) => (e.properties as { file: string }).file);
    expect(edited.filter((f) => f.endsWith('a.ts'))).toHaveLength(2); // written, then edited
    expect(edited).toHaveLength(4);
  });

  it('a path the edit rules deny fails the multiedit with the error edit gives, and writes nothing', async () => {
    const config = miniConfig({ permission: { edit: { '*': 'allow', 'app/secret/*': 'deny' }, bash: 'allow', webfetch: 'deny', external_directory: { '*': 'deny' } } });
    let before = '';
    const { rig: r, sessionID, dir } = await start({
      flags: { tools: { multiOp: true } },
      config,
      script: (d) => [
        { before: () => (before = d), tools: [{ id: 'e', name: 'edit', args: { filePath: path.join(d, 'secret', 'k.txt'), oldString: 'a', newString: 'b' } }] },
        {
          tools: [
            { id: 'm', name: 'multiedit', args: { edits: [{ filePath: path.join(d, 'ok.txt'), oldString: 'a', newString: 'b' }, { filePath: path.join(d, 'secret', 'k.txt'), oldString: 'a', newString: 'b' }] } },
          ],
        },
        { tools: [{ id: 'w', name: 'write_files', args: { files: [{ filePath: path.join(d, 'secret', 'n.txt'), content: 'x' }] } }] },
        { text: 'done' },
      ],
    });
    mkdirSync(path.join(dir, 'secret'), { recursive: true });
    writeFileSync(path.join(dir, 'ok.txt'), 'a\n');
    writeFileSync(path.join(dir, 'secret', 'k.txt'), 'a\n');
    await say(r, sessionID, 'go');
    expect(before).toBe(dir);
    const viaEdit = toolParts(r, sessionID, 'edit')[0]?.state as { status: string; error: string };
    const viaMulti = toolParts(r, sessionID, 'multiedit')[0]?.state as { status: string; error: string };
    const viaWriteFiles = toolParts(r, sessionID, 'write_files')[0]?.state as { status: string; error: string };
    expect(viaEdit.status).toBe('error');
    expect(viaMulti.status).toBe('error');
    expect(viaMulti.error).toBe(viaEdit.error);
    expect(viaWriteFiles.error).toContain('prevents you from using this specific tool call');
    expect(readFileSync(path.join(dir, 'ok.txt'), 'utf8')).toBe('a\n');
    expect(readFileSync(path.join(dir, 'secret', 'k.txt'), 'utf8')).toBe('a\n');
  });

  it('an agent whose edit permission is denied outright keeps read_many but is not offered multiedit or write_files', async () => {
    const config = miniConfig({ permission: { edit: 'deny', bash: 'allow', webfetch: 'deny', external_directory: { '*': 'deny' } } });
    const { rig: r, sessionID } = await start({ flags: { tools: { multiOp: true } }, config, script: () => [{ text: 'hi' }] });
    await say(r, sessionID, 'go');
    const names = steps(r)[0]?.toolNames ?? [];
    expect(names).toContain('read_many');
    for (const hidden of ['edit', 'write', 'multiedit', 'write_files']) expect(names).not.toContain(hidden);
  });
});

describe('guard.rewrite', () => {
  const big = lines(100);
  const tweaked = big.replace('const line50 = 50;', 'const line50 = 5000;');
  const seed = (dir: string, name = 'page.tsx', content = big): string => {
    const file = path.join(dir, name);
    writeFileSync(file, content);
    return file;
  };
  const stateOf = (r: Rig, sessionID: string, tool: string, at = 0): { status: string; error?: string } => toolParts(r, sessionID, tool)[at]?.state as { status: string; error?: string };

  it('flag off: the rewrite goes through', async () => {
    let file = '';
    const { rig: r, sessionID } = await start({ script: (dir) => [{ before: () => (file = seed(dir)), tools: [{ id: 'w', name: 'write', args: { filePath: path.join(dir, 'page.tsx'), content: tweaked } }] }, { text: 'done' }] });
    await say(r, sessionID, 'go');
    expect(stateOf(r, sessionID, 'write').status).toBe('completed');
    expect(readFileSync(file, 'utf8')).toBe(tweaked);
  });

  it('refuses a near-identical rewrite of a large existing file once, then lets the identical retry through; counts and emits the rejection', async () => {
    let dirRef = '';
    const { rig: r, sessionID, dir } = await start({
      flags: { guard: { rewrite: true } },
      script: (d) => {
        dirRef = d;
        const args = { filePath: path.join(d, 'page.tsx'), content: tweaked };
        return [{ before: () => seed(d), tools: [{ id: 'w1', name: 'write', args }] }, { tools: [{ id: 'w2', name: 'write', args }] }, { text: 'done' }];
      },
    });
    await say(r, sessionID, 'go');
    expect(dirRef).toBe(dir);
    const first = stateOf(r, sessionID, 'write', 0);
    expect(first.status).toBe('error');
    expect(first.error).toContain('Not written');
    expect(first.error).toContain('edit');
    expect(stateOf(r, sessionID, 'write', 1).status).toBe('completed');
    expect(readFileSync(path.join(dir, 'page.tsx'), 'utf8')).toBe(tweaked);
    const events = r.events.filter((e) => (e.type as string) === REWRITE_EVENT).map((e) => e.properties as Record<string, unknown>);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ tool: 'write', lines: 100, count: 1 });
  });

  it('lets through whole new files, genuine rewrites (little overlap), small files and the threshold from experimental.astra.rewrite.minLines', async () => {
    const { rig: r, sessionID, dir } = await start({
      flags: { guard: { rewrite: true }, rewrite: { minLines: 10 } },
      script: (d) => [
        {
          before: () => {
            seed(d, 'big.ts');
            seed(d, 'small.ts', lines(9));
            seed(d, 'mid.ts', lines(20));
          },
          tools: [
            { id: 'n', name: 'write', args: { filePath: path.join(d, 'brand-new.ts'), content: big } }, // new file
            { id: 'g', name: 'write', args: { filePath: path.join(d, 'big.ts'), content: lines(100, (i) => `export function other${i}() { return ${i * 7}; }`) } }, // genuine rewrite
            { id: 's', name: 'write', args: { filePath: path.join(d, 'small.ts'), content: lines(9).replace('line3', 'LINE3') } }, // under the threshold
            { id: 'm', name: 'write', args: { filePath: path.join(d, 'mid.ts'), content: lines(20).replace('line3', 'LINE3') } }, // over the lowered threshold
          ],
        },
        { text: 'done' },
      ],
    });
    await say(r, sessionID, 'go');
    const outcomes = toolParts(r, sessionID, 'write').map((p) => p.state.status);
    expect(outcomes).toEqual(['completed', 'completed', 'completed', 'error']);
    expect(readFileSync(path.join(dir, 'mid.ts'), 'utf8')).toBe(lines(20)); // the refused write changed nothing
  });

  it('also inspects every write_files entry', async () => {
    const { rig: r, sessionID, dir } = await start({
      flags: { guard: { rewrite: true }, tools: { multiOp: true } },
      script: (d) => [{ before: () => seed(d), tools: [{ id: 'w', name: 'write_files', args: { files: [{ filePath: path.join(d, 'fresh.ts'), content: 'x\n' }, { filePath: path.join(d, 'page.tsx'), content: tweaked }] } }] }, { text: 'done' }],
    });
    await say(r, sessionID, 'go');
    expect(stateOf(r, sessionID, 'write_files').error).toContain('Not written: ');
    expect(readFileSync(path.join(dir, 'page.tsx'), 'utf8')).toBe(big);
    expect(() => readFileSync(path.join(dir, 'fresh.ts'))).toThrow(); // the whole call was refused
  });
});

describe('SIMULATED cost model: one 11-operation change set, serial tools vs multi tools', () => {
  // SIMULATED: the provider script is hand-written from doc 17 (R1: 11 operations in 11 steps, P5 batched them into 3). Output tokens are
  // estimated as characters / 4 for every tool-call argument plus a fixed 250 tokens of reasoning and call envelope per step. The point is
  // the shape (steps, output tokens, wire size), not a measured price.
  const REASONING_PER_STEP = 250;
  const tokensOf = (spec: ChatSpec): number =>
    REASONING_PER_STEP + Math.ceil((spec.tools ?? []).reduce((sum, t) => sum + (typeof t.args === 'string' ? t.args : JSON.stringify(t.args)).length, 0) / 4);
  const withUsage = (spec: ChatSpec): ChatSpec => ({ ...spec, usage: { prompt: 4000, completion: tokensOf(spec), hit: 0 } });
  const FILES = 5;
  const body = (i: number): string => lines(30, (n) => `export const f${i}_${n} = ${n};`);

  const serial = (d: string): ChatSpec[] => [
    ...Array.from({ length: FILES }, (_, i) => withUsage({ tools: [{ id: `r${i}`, name: 'read', args: { filePath: path.join(d, `f${i}.ts`) } }] })),
    ...Array.from({ length: FILES }, (_, i) => withUsage({ tools: [{ id: `e${i}`, name: 'edit', args: { filePath: path.join(d, `f${i}.ts`), oldString: `f${i}_3 = 3`, newString: `f${i}_3 = 33` } }] })),
    withUsage({ tools: [{ id: 'w', name: 'write', args: { filePath: path.join(d, 'index.ts'), content: 'export {};\n' } }] }),
    withUsage({ text: 'done' }),
  ];
  const batched = (d: string): ChatSpec[] => [
    withUsage({ tools: [{ id: 'r', name: 'read_many', args: { paths: Array.from({ length: FILES }, (_, i) => ({ filePath: path.join(d, `f${i}.ts`) })) } }] }),
    withUsage({
      tools: [
        { id: 'm', name: 'multiedit', args: { edits: Array.from({ length: FILES }, (_, i) => ({ filePath: path.join(d, `f${i}.ts`), oldString: `f${i}_3 = 3`, newString: `f${i}_3 = 33` })) } },
        { id: 'w', name: 'write_files', args: { files: [{ filePath: path.join(d, 'index.ts'), content: 'export {};\n' }] } },
      ],
    }),
    withUsage({ text: 'done' }),
  ];

  const measure = async (flags: Record<string, unknown> | undefined, script: (d: string) => ChatSpec[]): Promise<{ steps: number; outputTokens: number; files: string[] }> => {
    const { rig: r, sessionID, dir } = await start({
      ...(flags ? { flags } : {}),
      script: (d) => {
        for (let i = 0; i < FILES; i++) writeFileSync(path.join(d, `f${i}.ts`), body(i));
        return script(d);
      },
    });
    await say(r, sessionID, 'go');
    const assistants = r.ctx.store().listMessages(sessionID).filter((m) => m.info.role === 'assistant');
    const outputTokens = assistants.reduce((sum, m) => sum + (m.info.role === 'assistant' ? m.info.tokens.output : 0), 0);
    const files = Array.from({ length: FILES }, (_, i) => readFileSync(path.join(dir, `f${i}.ts`), 'utf8'));
    await r.close();
    rig = undefined;
    return { steps: steps(r).length, outputTokens, files };
  };

  it('same files on disk, a third of the steps, fewer output tokens', async () => {
    const a = await measure(undefined, serial);
    const b = await measure({ tools: { multiOp: true } }, batched);
    expect(b.files).toEqual(a.files); // identical result
    expect(a.steps).toBe(12);
    expect(b.steps).toBe(3);
    // SIMULATED numbers of this scenario: 12 steps and about 3300 output tokens serial, 3 steps and about 1050 with the multi tools
    expect(b.outputTokens).toBeLessThan(a.outputTokens * 0.4);
  });
});
