// Doc 38, characterization with the scripted provider (no live model): what a 20k-character brief looks like to the model after the first
// compaction. The brief is the build turn's first user message; the compaction summary REPLACES it, and the only thing that survives is
// what the host wrote to `.astra-engine/pinned.md` (src/services/controller/pinned-facts.ts, `brief.pin`). This pins both halves of that:
// without a pin the late sections are gone from every later request, with the pointer block they are one `read` away.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatSse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';

vi.setConfig({ testTimeout: 30_000 });

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

type Body = { messages: unknown[]; tools?: unknown[] } & Record<string, unknown>;
const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
const isFork = (body: Record<string, unknown>): boolean => body['tools'] !== undefined && JSON.stringify((body['messages'] as unknown[]).at(-1)).includes('Do not call any tools');
const SECTIONS = '## Objective\n- build the site\n## Important Details\n- nine sections\n## Work State\n### Completed\n- writes\n## Next Move\n1. go\n## Relevant Files\n';

const LATE_MARKER = 'SECTION-NINE-MARKER-7f3a: the contact form has a topic select and a press kit link';
/** about 20k characters, the late section last */
const BRIEF = `${Array.from({ length: 9 }, (_, i) => `${i + 1}. Section ${i + 1}\n${'Detail of this section. '.repeat(100)}`).join('\n')}\n${LATE_MARKER}\n`;
const POINTER = '--- THE FULL BRIEF (20000 characters; a summary does not hold it) ---\nThe user\'s brief is the file /app/.astra/product-brief.md.';

async function run(pin: string | undefined): Promise<{ main: Body[]; summary: string }> {
  const config = miniConfig({ compaction: { auto: true, preserve_recent_tokens: 700 } });
  (config['provider'] as { deepseek: { models: { 'deepseek-v4-pro': { limit: unknown } } } }).deepseek.models['deepseek-v4-pro'].limit = { context: 6000, output: 1000 };
  let dir = '';
  const write = (name: string, id: string): NonNullable<ChatSpec['tools']>[number] => ({ id, name: 'write', args: { filePath: path.join(dir, name), content: name.repeat(900) } });
  const main = (): ChatSpec[] => [
    { tools: [write('a.txt', 'c1')], usage: { prompt: 1500, completion: 60, hit: 1024 } },
    { tools: [write('b.txt', 'c2')], usage: { prompt: 2500, completion: 60, hit: 2432 } },
    { tools: [write('c.txt', 'c3')], usage: { prompt: 3500, completion: 60, hit: 3456 } },
    { tools: [{ id: 'c4', name: 'bash', args: { command: 'echo main', description: 'Echo' } }], usage: { prompt: 4950, completion: 60, hit: 4864 } },
    { text: 'all done', usage: { prompt: 900, completion: 5 } },
  ];
  const queues = { main: [] as ChatSpec[], fork: [] as ChatSpec[] };
  rig = await makeRig({
    config,
    env: { ASTRA_FEATURES: 'compaction.fork,compaction.forkMinOutput=50' },
    provider: (body) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
      const next = (isFork(body) ? queues.fork : queues.main).shift();
      if (next === undefined) throw new Error('provider script exhausted');
      return sseResponse(chatSse(next));
    },
    runtime: { now: () => new Date('2026-01-02T03:04:05Z') },
  });
  dir = rig.dir;
  if (pin !== undefined) {
    mkdirSync(path.join(dir, '.astra-engine'), { recursive: true });
    writeFileSync(path.join(dir, '.astra-engine', 'pinned.md'), pin);
  }
  queues.main = main();
  queues.fork = [{ text: `${SECTIONS}${['a.txt', 'b.txt', 'c.txt'].map((f) => `- ${path.join(dir, f)}: written`).join('\n')}`, usage: { prompt: 5000, completion: 40, hit: 4864 } }];
  const session = await rig.createSession();
  const res = await rig.prompt(session.id, { parts: [{ type: 'text', text: BRIEF }], agent: 'build' });
  expect(res.status).toBe(200);
  const bodies = rig.requests.map((r) => r.body as Body);
  return { main: bodies.filter((b) => b.tools !== undefined && !isFork(b)), summary: JSON.stringify(bodies.filter(isFork)) };
}

describe('a 20k-character brief across the first compaction', () => {
  it('is whole in every request before the compaction, and the first message is not kept in the tail after it', async () => {
    const { main } = await run(undefined);
    expect(BRIEF.length).toBeGreaterThan(19_000);
    for (const body of main.slice(0, 4)) expect(JSON.stringify(body.messages)).toContain(LATE_MARKER);
    const after = JSON.stringify((main[4] as Body).messages);
    expect(after).not.toContain(LATE_MARKER); // the brief is gone from the model's context
    expect(after).not.toContain('Detail of this section.');
    expect(after).toContain('## Objective'); // only the summary stands in for it
  });

  it('the host-written pointer is in the summary the next step sees, and the brief itself still is not (so the pointer must say where to read)', async () => {
    const { main } = await run(POINTER);
    const after = JSON.stringify((main[4] as Body).messages);
    expect(after).toContain('THE FULL BRIEF');
    expect(after).toContain('/app/.astra/product-brief.md');
    expect(after).not.toContain(LATE_MARKER);
  });
});
