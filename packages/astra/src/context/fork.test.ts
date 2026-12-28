// The compaction fork (09-phase2-design.md section 3.8) over HTTP: a scripted provider drives the real server, loop,
// processor and compaction with `compaction.fork` on. Pinned: the summary request is the last main request byte for byte plus
// one appended user message (same tools, no `tool_choice`, same provider options), a tool call in the answer is discarded,
// an empty answer is retried once and then falls back to the cold request, the skip paths use the cold request, the
// `max_tokens` clamp, and the retention check.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });
import type { BusEvent } from '../events/index.js';
import { chatSse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import type { MessageWithParts, ToolPart } from '../store/index.js';
import { PINNED_FACTS_FILE } from './compaction.js';
import { checkRetention, forkRequest, writtenFiles } from './fork.js';
import { SUMMARY_TEMPLATE } from './text.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

type Body = { messages: { role: string; content: unknown }[]; tools?: unknown[]; max_tokens?: number } & Record<string, unknown>;
const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
const forkMessage = (body: Record<string, unknown>): boolean => JSON.stringify((body['messages'] as Body['messages']).at(-1)).includes('Do not call any tools');
const isFork = (body: Record<string, unknown>): boolean => body['tools'] !== undefined && forkMessage(body);
const isCold = (body: Record<string, unknown>): boolean => body['tools'] === undefined && !isTitle(body);
const ofType = (r: Rig, type: string): BusEvent[] => r.events.filter((e) => (e.type as string) === type);

const ALL = ['a.txt', 'b.txt', 'c.txt'];
const SECTIONS = '## Objective\n- build\n## Important Details\n- none\n## Work State\n### Completed\n- writes\n## Next Move\n1. go\n## Relevant Files\n';
const goodSummary = (dir: string, files: string[]): string => `${SECTIONS}${files.map((f) => `- ${path.join(dir, f)}: written`).join('\n')}`;
const write = (dir: string, name: string, id: string): NonNullable<ChatSpec['tools']>[number] => ({ id, name: 'write', args: { filePath: path.join(dir, name), content: name.repeat(900) } });

interface Run {
  /** replies of the summary request (fork); a function sees the temp dir */
  fork?: (dir: string) => ChatSpec[];
  cold?: (dir: string) => ChatSpec[];
  /** `compaction.preserve_recent_tokens` */
  preserve?: number;
  context?: number;
  output?: number;
  features?: string;
  /** usage of the 4th step, the one that crosses the window (default 4950 prompt + 60 completion) */
  last?: { prompt: number; completion: number };
  /** content of `.astra-engine/pinned.md` in the instance directory (absent = the host wrote none) */
  pin?: string;
}

/** four writing steps (the 4th crosses the window), the compaction, then one more step */
async function run(options: Run = {}): Promise<{ rig: Rig; sessionID: string; dir: string; main: Body[]; fork: Body[]; cold: Body[] }> {
  const config = miniConfig({ compaction: { auto: true, preserve_recent_tokens: options.preserve ?? 700 } });
  (config['provider'] as { deepseek: { models: { 'deepseek-v4-pro': { limit: unknown } } } }).deepseek.models['deepseek-v4-pro'].limit = {
    context: options.context ?? 6000,
    output: options.output ?? 1000,
  };
  let dir = '';
  const main = (): ChatSpec[] => [
    { tools: [write(dir, 'a.txt', 'c1')], usage: { prompt: 1500, completion: 60, hit: 1024 } },
    { tools: [write(dir, 'b.txt', 'c2')], usage: { prompt: 2500, completion: 60, hit: 2432 } },
    { tools: [write(dir, 'c.txt', 'c3')], usage: { prompt: 3500, completion: 60, hit: 3456 } },
    { tools: [{ id: 'c4', name: 'bash', args: { command: 'echo main', description: 'Echo' } }], usage: { prompt: options.last?.prompt ?? 4950, completion: options.last?.completion ?? 60, hit: Math.min(4864, (options.last?.prompt ?? 4950) - 128) } },
    { text: 'all done', usage: { prompt: 900, completion: 5 } },
  ];
  const queues = { main: [] as ChatSpec[], fork: [] as ChatSpec[], cold: [] as ChatSpec[] };
  rig = await makeRig({
    config,
    env: { ASTRA_FEATURES: options.features ?? 'compaction.fork,compaction.forkMinOutput=50' },
    provider: (body) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
      const queue = isFork(body) ? queues.fork : isCold(body) ? queues.cold : queues.main;
      const next = queue.shift();
      if (next === undefined) throw new Error(`provider script exhausted for a ${isFork(body) ? 'fork' : isCold(body) ? 'cold' : 'main'} request`);
      return sseResponse(chatSse(next));
    },
    runtime: { now: () => new Date('2026-01-02T03:04:05Z') },
  });
  dir = rig.dir;
  if (options.pin !== undefined) {
    mkdirSync(path.join(dir, '.astra-engine'), { recursive: true });
    writeFileSync(path.join(dir, '.astra-engine', 'pinned.md'), options.pin);
  }
  queues.main = main();
  queues.fork = options.fork?.(dir) ?? [{ text: goodSummary(dir, ALL), usage: { prompt: 5000, completion: 40, hit: 4864 } }];
  queues.cold = options.cold?.(dir) ?? [{ text: goodSummary(dir, ALL), usage: { prompt: 4000, completion: 40 } }];
  const session = await rig.createSession();
  const res = await rig.prompt(session.id, { parts: [{ type: 'text', text: 'write some files' }], agent: 'build' });
  expect(res.status).toBe(200);
  const bodies = rig.requests.map((r) => r.body as Body);
  return { rig, sessionID: session.id, dir, main: bodies.filter((b) => b.tools !== undefined && !forkMessage(b)), fork: bodies.filter(isFork), cold: bodies.filter(isCold) };
}

async function summaryMessage(out: { rig: Rig; sessionID: string }): Promise<MessageWithParts> {
  const all = (await out.rig.get(`/session/${out.sessionID}/message`)).json as MessageWithParts[];
  const summaries = all.filter((m) => m.info.role === 'assistant' && m.info.summary);
  expect(summaries).toHaveLength(1);
  return summaries[0] as MessageWithParts;
}
const textOf = (m: MessageWithParts): string[] => m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : []));

describe('the forked summary request', () => {
  it('is the last main request byte for byte plus one user message, with the same tools, options and the main tool_choice (auto)', async () => {
    const out = await run();
    expect(out.cold).toHaveLength(0);
    expect(out.fork).toHaveLength(1);
    const last = out.main[3] as Body; // the step that crossed the window: its request is the stash
    const fork = out.fork[0] as Body;
    expect(fork.messages.slice(0, last.messages.length)).toEqual(last.messages);
    expect(fork.messages).toHaveLength(last.messages.length + 1);
    const appended = fork.messages.at(-1) as { role: string; content: unknown };
    const instruction = JSON.stringify(appended.content);
    expect(appended.role).toBe('user');
    expect(instruction).toContain('Do not call any tools');
    expect(instruction).toContain('Do not mention the summary process');
    expect(instruction).toContain('Create a new anchored summary');
    expect(typeof appended.content === 'string' ? appended.content : (appended.content as { text: string }[]).map((p) => p.text).join('')).toContain(SUMMARY_TEMPLATE);
    // every key but the messages and the output limit is the main request's: tools block, tool_choice (absent, i.e. auto), reasoning
    const keys = (b: Body): Record<string, unknown> => Object.fromEntries(Object.entries(b).filter(([k]) => k !== 'messages' && k !== 'max_tokens'));
    expect(keys(fork)).toEqual(keys(last));
    expect(fork.tools?.length).toBeGreaterThan(0);
    expect(fork['tool_choice']).toBe(last['tool_choice']);
    // the kept tail is named by its first message
    expect(instruction).toMatch(/kept word for word after your summary|Summarize the whole conversation above/);
    // persisted like today's summary: a summary message with the text, then the continue message and the last step
    expect(textOf(await summaryMessage(out))[0]).toContain('## Relevant Files');
    expect(ofType(out.rig, 'session.compacted')).toHaveLength(1);
    expect(ofType(out.rig, 'astra_fork_fallback')).toHaveLength(0);
    expect(ofType(out.rig, 'astra_fork_skipped')).toHaveLength(0);
  });

  it('a head that runs past the stash (no tail kept) still forks: the stash byte for byte, then the newer head messages, then the instruction', async () => {
    // preserve 1 token: no tail fits, so the head includes the step that crossed the window, which the stash (the request SENT for that step) has not seen.
    // This is every compaction whose last step is bigger than the tail budget; it used to skip to a cold 0% summary (`head_not_in_stash`).
    const out = await run({ preserve: 1 });
    expect(ofType(out.rig, 'astra_fork_skipped')).toHaveLength(0);
    expect(out.cold).toHaveLength(0);
    expect(out.fork).toHaveLength(1);
    const last = out.main[3] as Body;
    const fork = out.fork[0] as Body;
    expect(fork.messages.slice(0, last.messages.length)).toEqual(last.messages);
    // stash + the crossing step's assistant message and its tool result + the instruction
    expect(fork.messages.length).toBeGreaterThanOrEqual(last.messages.length + 3);
    expect(JSON.stringify(fork.messages.slice(last.messages.length, -1))).toContain('echo main');
    expect(JSON.stringify(fork.messages.at(-1))).toContain('Summarize the whole conversation above');
    expect(ofType(out.rig, 'session.compacted')).toHaveLength(1);
  });

  it('names the kept tail by its first message and summarises only what precedes it', async () => {
    const out = await run({ preserve: 1800 });
    const instruction = JSON.stringify((out.fork[0] as Body).messages.at(-1)?.content);
    expect(instruction).toContain('are kept word for word after your summary');
    expect(instruction).toMatch(/starting with a (assistant|tool|user) message that begins/);
  });

  it('clamps max_tokens to the window left after the request, never above the model output limit', async () => {
    const out = await run({ context: 6000, output: 1000 });
    const body = out.fork[0] as Body;
    const instruction = JSON.stringify(body.messages.at(-1)?.content);
    const text = typeof body.messages.at(-1)?.content === 'string' ? (body.messages.at(-1)?.content as string) : (body.messages.at(-1)?.content as { text: string }[]).map((p) => p.text).join('');
    expect(instruction.length).toBeGreaterThan(1000);
    // the stash step reported 4950 prompt tokens; the instruction is estimated at 3.7 chars per token
    const room = 6000 - 4950 - Math.ceil(text.length / 3.7);
    expect(room).toBeGreaterThan(50);
    expect(body.max_tokens).toBe(Math.min(1000, room));
    // a big reply put the window over with a small prompt: the model's own output limit is the bound
    const wide = await run({ last: { prompt: 3000, completion: 2200 } });
    expect((wide.fork[0] as Body).max_tokens).toBe(1000);
  });

  it('discards a tool call that comes with the summary text: no tool part, nothing executed, one summary', async () => {
    const out = await run({
      fork: (dir) => [{ text: goodSummary(dir, ALL), tools: [{ id: 'x1', name: 'bash', args: { command: 'echo SHOULD-NOT-RUN', description: 'No' } }], usage: { prompt: 5000, completion: 40, hit: 4864 } }],
    });
    expect(out.fork).toHaveLength(1);
    const summary = await summaryMessage(out);
    expect(summary.parts.some((p) => p.type === 'tool')).toBe(false);
    expect(textOf(summary)).toHaveLength(1);
    expect(ofType(out.rig, 'astra_fork_fallback')).toHaveLength(0);
    expect(out.rig.events.filter((e) => e.type === 'session.error')).toHaveLength(0);
  });
});

describe('retry and fallback', () => {
  it('retries once on the fork when the model only calls a tool, then uses the second answer (no fallback)', async () => {
    const out = await run({
      fork: (dir) => [
        { tools: [{ id: 'x1', name: 'bash', args: { command: 'echo no', description: 'No' } }], usage: { prompt: 5000, completion: 30, hit: 4864 } },
        { text: goodSummary(dir, ALL), usage: { prompt: 5000, completion: 40, hit: 4864 } },
      ],
    });
    expect(out.fork).toHaveLength(2);
    expect(out.fork[1]).toEqual(out.fork[0]);
    expect(out.cold).toHaveLength(0);
    expect(ofType(out.rig, 'astra_fork_fallback')).toHaveLength(0);
    expect(textOf(await summaryMessage(out)).filter(Boolean)).toHaveLength(1);
    expect((await summaryMessage(out)).parts.some((p) => p.type === 'tool')).toBe(false);
  });

  it('falls back to the cold request (and says so) when the retry is empty too', async () => {
    const tool = { id: 'x1', name: 'bash', args: { command: 'echo no', description: 'No' } };
    const out = await run({
      fork: () => [
        { tools: [tool], usage: { prompt: 5000, completion: 30, hit: 4864 } },
        { tools: [tool], usage: { prompt: 5000, completion: 30, hit: 4864 } },
      ],
      cold: (dir) => [{ text: goodSummary(dir, ALL), usage: { prompt: 4000, completion: 40 } }],
    });
    expect(out.fork).toHaveLength(2);
    expect(out.cold).toHaveLength(1);
    // today's cold request: the compaction agent's system text, no tools
    expect(JSON.stringify(out.cold[0]?.messages[0])).toContain('summar');
    const fallback = ofType(out.rig, 'astra_fork_fallback');
    expect(fallback).toHaveLength(1);
    expect(fallback[0]?.properties).toMatchObject({ reason: 'no_summary' });
    expect(textOf(await summaryMessage(out)).filter(Boolean)).toHaveLength(1);
    expect(ofType(out.rig, 'session.compacted')).toHaveLength(1);
  });

  it('falls back straight away (no retry) when the forked request fails at the provider', async () => {
    const out = await run({ fork: () => [], cold: (dir) => [{ text: goodSummary(dir, ALL), usage: { prompt: 4000, completion: 40 } }] });
    // an exhausted fork script throws inside the fake provider: a provider error, not an empty answer
    expect(out.fork).toHaveLength(1);
    expect(out.cold).toHaveLength(1);
    expect(ofType(out.rig, 'astra_fork_fallback')[0]?.properties).toMatchObject({ reason: 'error' });
  });

  it('completes a summary that misses written files from the tool log: one fork request, no retry, no cold request', async () => {
    const out = await run({
      fork: (dir) => [{ text: goodSummary(dir, ['a.txt']), usage: { prompt: 5000, completion: 40, hit: 4864 } }],
    });
    expect(out.fork).toHaveLength(1);
    expect(out.cold).toHaveLength(0);
    expect(ofType(out.rig, 'astra_fork_fallback')).toHaveLength(0);
    const text = textOf(await summaryMessage(out)).join('\n');
    expect(text).toContain('b.txt');
    expect(text).toContain('c.txt');
    expect(text).toContain('added from the tool log');
    expect(ofType(out.rig, 'session.compacted')).toHaveLength(1);
  });

  it('retries, then falls back, when the summary misses a template section (retention check)', async () => {
    const noSections = (dir: string): string => `## Objective\n- build\n${ALL.map((f) => path.join(dir, f)).join('\n')}`;
    const out = await run({
      fork: (dir) => [
        { text: noSections(dir), usage: { prompt: 5000, completion: 40, hit: 4864 } },
        { text: noSections(dir), usage: { prompt: 5000, completion: 40, hit: 4864 } },
      ],
    });
    expect(out.fork).toHaveLength(2);
    expect(out.cold).toHaveLength(1);
    const fallback = ofType(out.rig, 'astra_fork_fallback')[0]?.properties as { reason: string; missing: string[] };
    expect(fallback.reason).toBe('retention');
    expect(fallback.missing).toContain('## Work State');
    expect(textOf(await summaryMessage(out)).filter(Boolean)).toHaveLength(1);
  });
});

const PIN = 'PINNED FACTS (from your first prompt)\n- [hero] https://images.unsplash.com/photo-1503240778100-fd245e17a273?w=1080\n- backend.verify.json format: /opt/resources/skills/drizzle-neon/references/backend-verification.md';

describe('pinned facts survive the compaction summary (doc 36 section 7, rank 2)', () => {
  const lastMain = (out: { main: Body[] }): string => JSON.stringify(out.main.at(-1));

  it('on the fork path the host-written pin is appended to the stored summary and reaches the next request in full', async () => {
    const out = await run({ pin: PIN });
    expect(out.fork).toHaveLength(1);
    const text = textOf(await summaryMessage(out)).join('\n');
    expect(text).toContain('photo-1503240778100-fd245e17a273?w=1080'); // the full URL, not `photo-...`
    expect(text).toContain('backend-verification.md');
    expect(text.endsWith(`${PIN}\n`)).toBe(true);
    // the request after the compaction carries it, through the summary
    expect(lastMain(out)).toContain('photo-1503240778100-fd245e17a273?w=1080');
    expect(ofType(out.rig, 'session.compacted')).toHaveLength(1);
  });

  it('on the cold path (fork off) it is appended the same way', async () => {
    const out = await run({ pin: PIN, features: 'telemetry.enabled' });
    expect(out.fork).toHaveLength(0);
    expect(out.cold).toHaveLength(1);
    expect(textOf(await summaryMessage(out)).join('\n')).toContain(PIN);
    expect(lastMain(out)).toContain('backend-verification.md');
  });

  it('is not repeated when the summary already holds it, and adds nothing when the host wrote no file', async () => {
    const already = await run({ pin: PIN, fork: (dir) => [{ text: `${goodSummary(dir, ALL)}\n${PIN}`, usage: { prompt: 5000, completion: 40, hit: 4864 } }] });
    expect(textOf(await summaryMessage(already)).join('\n').split('PINNED FACTS (from your first prompt)')).toHaveLength(2);
    await rig?.close();
    const none = await run();
    expect(textOf(await summaryMessage(none)).join('\n')).not.toContain('PINNED FACTS');
    expect(lastMain(none)).not.toContain('PINNED FACTS');
  });

  it('reads the file the host writes (src/services/controller/pinned-facts.ts PINNED_FACTS_PATH)', () => {
    expect(PINNED_FACTS_FILE.split(path.sep).join('/')).toBe('.astra-engine/pinned.md');
  });

  it('an empty pin file adds nothing', async () => {
    const out = await run({ pin: '  \n' });
    expect(textOf(await summaryMessage(out)).join('\n').trimEnd()).toBe(goodSummary(out.dir, ALL).trimEnd());
  });
});

describe('skipped (astra_fork_skipped, the cold request is used)', () => {
  it('when the output room is under compaction.forkMinOutput', async () => {
    const out = await run({ features: 'compaction.fork,compaction.forkMinOutput=900' });
    expect(out.fork).toHaveLength(0);
    expect(out.cold).toHaveLength(1);
    expect(ofType(out.rig, 'astra_fork_skipped')[0]?.properties).toMatchObject({ reason: 'output_room' });
    expect(ofType(out.rig, 'session.compacted')).toHaveLength(1);
  });

  it('the flag off sends the cold request and emits no fork event', async () => {
    const out = await run({ features: 'telemetry.enabled' });
    expect(out.fork).toHaveLength(0);
    expect(out.cold).toHaveLength(1);
    expect(ofType(out.rig, 'astra_fork_skipped')).toHaveLength(0);
    expect(ofType(out.rig, 'astra_fork_fallback')).toHaveLength(0);
  });
});

describe('forkRequest skip reasons', () => {
  const model = { id: 'm', providerID: 'p', limit: { context: 131072, output: 16384 } } as never;
  const base = { history: [], tailStartId: undefined, previousSummary: undefined, agentPrompt: undefined, model, overflow: false, minOutput: 4000 };
  it('overflow, no stash, other model', async () => {
    expect(await forkRequest({ ...base, stash: undefined, overflow: true })).toEqual({ skip: 'overflow' });
    expect(await forkRequest({ ...base, stash: undefined })).toEqual({ skip: 'no_stash' });
    const stash = { input: { model: { id: 'other', providerID: 'p' } }, at: 0 } as never;
    expect(await forkRequest({ ...base, stash })).toEqual({ skip: 'model_mismatch' });
  });
  it('a head the stash is not a prefix of (unrelated messages)', async () => {
    const stash = { input: { model: { id: 'm', providerID: 'p' }, messages: [{ role: 'user', content: 'unrelated' }] }, at: 0 } as never;
    const history = [{ info: { id: 'u1', role: 'user', sessionID: 's', time: { created: 1 }, agent: 'build', model: { providerID: 'p', modelID: 'm' } }, parts: [{ id: 'p1', messageID: 'u1', sessionID: 's', type: 'text', text: 'hello' }] }] as never;
    expect(await forkRequest({ ...base, stash, history })).toEqual({ skip: 'head_not_in_stash' });
  });
});

describe('retention check', () => {
  const part = (tool: string, input: Record<string, unknown>, status: 'completed' | 'error' = 'completed'): MessageWithParts => ({
    info: { id: 'm1', role: 'assistant' } as never,
    parts: [{ id: 'p', messageID: 'm1', sessionID: 's', type: 'tool', callID: 'c', tool, state: { status, input, output: '', title: '', metadata: {}, time: { start: 1, end: 2 } } } as ToolPart],
  });
  const head = [
    part('write', { filePath: '/app/src/a.ts', content: 'x' }),
    part('edit', { filePath: '/app/src/b.ts', oldString: 'a', newString: 'b' }),
    part('apply_patch', { patchText: '*** Begin Patch\n*** Add File: c.ts\n+x\n*** Update File: d/e.ts\n@@\n-a\n+b\n*** End Patch' }),
    part('write', { filePath: '/app/failed.ts', content: 'x' }, 'error'),
    part('read', { filePath: '/app/read-only.ts' }),
  ];
  const summary = (files: string): string => `${SECTIONS}${files}`;

  it('collects the files of completed write, edit and apply_patch parts only', () => {
    expect(writtenFiles(head)).toEqual(['/app/src/a.ts', '/app/src/b.ts', 'c.ts', 'd/e.ts']);
  });
  it('passes with all five sections and every written file (full path, or relative to a root)', () => {
    const ok = checkRetention({ head, summary: summary('- /app/src/a.ts\n- src/b.ts\n- c.ts\n- d/e.ts'), roots: ['/app'] });
    expect(ok).toEqual({ ok: true, missingSections: [], missingFiles: [] });
  });
  it('fails on a missing file and on a missing section', () => {
    const bad = checkRetention({ head, summary: summary('- /app/src/a.ts\n- c.ts'), roots: ['/app'] });
    expect(bad.ok).toBe(false);
    expect(bad.missingFiles).toEqual(['/app/src/b.ts', 'd/e.ts']);
    const noSections = checkRetention({ head, summary: '/app/src/a.ts /app/src/b.ts c.ts d/e.ts', roots: [] });
    expect(noSections.missingSections).toHaveLength(5);
  });
  it('handles Windows paths', () => {
    expect(checkRetention({ head: [part('write', { filePath: 'C:\\app\\a.ts' })], summary: summary('- C:/app/a.ts'), roots: [] }).ok).toBe(true);
  });
});
