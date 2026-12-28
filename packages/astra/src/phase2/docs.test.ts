// Phase 3 batch B, docs: `docs_search` exists only with `tools.docs` AND a bundle in the image; flag off is byte-identical (tool list and
// request bodies); the tool is frozen into the list from step 1 and works through the real session loop.
import { afterEach, describe, expect, it } from 'vitest';
import { chatSse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import type { ToolPart } from '../store/index.js';
import { makeDocsBundle } from '../tools/docs/__fixtures__/bundle.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
const toolNames = (body: Record<string, unknown> | undefined): string[] => ((body?.['tools'] ?? []) as { function: { name: string } }[]).map((t) => t.function.name);
const norm = (value: unknown): string => JSON.stringify(value).replace(/astra-e2e-[A-Za-z0-9]+/g, 'astra-e2e-X');

async function run(options: { docs?: boolean; env?: NodeJS.ProcessEnv; script: ChatSpec[] }): Promise<{ rig: Rig; sessionId: string; tools: string[][]; toolsBody: unknown[] }> {
  let index = 0;
  rig = await makeRig({
    config: miniConfig(options.docs ? { experimental: { astra: { tools: { docs: true } } } } : {}),
    env: options.env ?? {},
    provider: (body) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
      const next = options.script[index++];
      if (!next) throw new Error('provider script exhausted');
      return sseResponse(chatSse(next));
    },
  });
  const session = await rig.createSession();
  expect((await rig.prompt(session.id, { parts: [{ type: 'text', text: 'go' }], agent: 'build' })).status).toBe(200);
  const bodies = rig.requests.filter((r) => r.body['tools'] !== undefined).map((r) => r.body);
  return { rig, sessionId: session.id, tools: bodies.map(toolNames), toolsBody: bodies.map((b) => b['tools']) };
}

describe('tools.docs gating', () => {
  const env = { ASTRA_DOCS_DIR: makeDocsBundle() };

  it('flag off: no docs_search even with a bundle present; tool list and request bodies byte-identical', async () => {
    const baseline = await run({ script: [{ text: 'ok' }] });
    const baseNames = baseline.tools[0];
    const baseBody = norm(baseline.rig.requests.filter((r) => r.body['tools'] !== undefined).map((r) => r.body));
    await rig?.close();
    rig = undefined;
    const off = await run({ env, script: [{ text: 'ok' }] });
    expect(off.tools[0]).not.toContain('docs_search');
    expect(off.tools[0]).toEqual(baseNames);
    expect(norm(off.rig.requests.filter((r) => r.body['tools'] !== undefined).map((r) => r.body))).toBe(baseBody);
  });

  it('flag on but no bundle in the image: the tool list is unchanged', async () => {
    const baseline = await run({ script: [{ text: 'ok' }] });
    const baseBody = norm(baseline.toolsBody[0]);
    await rig?.close();
    rig = undefined;
    const on = await run({ docs: true, env: { ASTRA_DOCS_DIR: `${env.ASTRA_DOCS_DIR}-missing` }, script: [{ text: 'ok' }] });
    expect(norm(on.toolsBody[0])).toBe(baseBody);
  });

  it('flag on with a bundle: docs_search is in the list from step 1, identical on every step, and a call returns hits', async () => {
    const r = await run({ docs: true, env, script: [{ tools: [{ id: 'call_1', name: 'docs_search', args: { query: 'generateStaticParams', library: 'next' } }] }, { text: 'done' }] });
    expect(r.tools[0]).toContain('docs_search');
    expect(norm(r.toolsBody[1])).toBe(norm(r.toolsBody[0]));
    const call = r.rig.ctx.store().listMessages(r.sessionId).flatMap((m) => m.parts.filter((p): p is ToolPart => p.type === 'tool' && p.tool === 'docs_search'))[0];
    const state = call?.state as { status: string; output?: string };
    expect(state.status).toBe('completed');
    expect(state.output).toContain('routing.md');
  });
});
