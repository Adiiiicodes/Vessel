// Phase 3 batch C gating: inspect_preview, find_image and vision_critique exist only with their flags, find_image / vision_critique also
// need a broker, and with every flag off the tool list is byte-identical to a build without this batch.
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { chatSse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import type { ToolPart } from '../store/index.js';

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
const toolNames = (body: Record<string, unknown> | undefined): string[] => ((body?.['tools'] ?? []) as { function: { name: string } }[]).map((t) => t.function.name);
const norm = (value: unknown): string => JSON.stringify(value).replace(/astra-e2e-[A-Za-z0-9]+/g, 'astra-e2e-X');
const fakeProbe = fileURLToPath(new URL('../tools/preview/__fixtures__/fake-probe.mjs', import.meta.url));
const BROKER = { ASTRA_BROKER_URL: 'http://127.0.0.1:1/internal/astra-broker', ASTRA_BROKER_TOKEN: 'tok' };

async function run(options: { astra?: Record<string, unknown>; env?: NodeJS.ProcessEnv; script: ChatSpec[] }): Promise<{ rig: Rig; sessionId: string; toolsBody: unknown[]; names: string[][] }> {
  let index = 0;
  rig = await makeRig({
    config: miniConfig(options.astra ? { experimental: { astra: options.astra } } : {}),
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
  return { rig, sessionId: session.id, toolsBody: bodies.map((b) => b['tools']), names: bodies.map(toolNames) };
}

const ALL = { tools: { inspectPreview: true, findImage: true }, critic: { vision: true } };
const NEW_TOOLS = ['inspect_preview', 'find_image', 'vision_critique'];

describe('phase 3 batch C gating', () => {
  it('flags off: none of the three tools, even with a broker, and the tool list is byte-identical to a plain sandbox', async () => {
    const baseline = await run({ script: [{ text: 'ok' }] });
    const base = norm(baseline.toolsBody[0]);
    await rig?.close();
    rig = undefined;
    const off = await run({ env: BROKER, script: [{ text: 'ok' }] });
    for (const id of NEW_TOOLS) expect(off.names[0]).not.toContain(id);
    expect(norm(off.toolsBody[0])).toBe(base);
  });

  it('all flags, no broker: only inspect_preview (it needs none); with a broker: all three, from step 1 and identical on every step', async () => {
    const noBroker = await run({ astra: ALL, script: [{ text: 'ok' }] });
    expect(noBroker.names[0]).toContain('inspect_preview');
    expect(noBroker.names[0]).not.toContain('find_image');
    expect(noBroker.names[0]).not.toContain('vision_critique');
    await rig?.close();
    rig = undefined;
    const on = await run({ astra: ALL, env: BROKER, script: [{ tools: [{ id: 'call_1', name: 'inspect_preview', args: {} }] }, { text: 'done' }] });
    expect(on.names[0]).toEqual(expect.arrayContaining(NEW_TOOLS));
    expect(norm(on.toolsBody[1])).toBe(norm(on.toolsBody[0]));
  });

  it('each flag turns on only its own tool', async () => {
    const only = await run({ astra: { critic: { vision: true } }, env: BROKER, script: [{ text: 'ok' }] });
    expect(only.names[0]).toContain('vision_critique');
    expect(only.names[0]).not.toContain('inspect_preview');
    expect(only.names[0]).not.toContain('find_image');
  });

  // failFast off: the fake probe has no dev server behind it; with it on the test passed only when something listened on :3000.
  it('end to end: the model calls inspect_preview and gets the findings as the tool result', async () => {
    const r = await run({ astra: { tools: { inspectPreview: true, failFast: false } }, env: { PAGE_PROBE_PATH: fakeProbe, PATH: process.env['PATH'] }, script: [{ tools: [{ id: 'call_1', name: 'inspect_preview', args: { routes: ['/'] } }] }, { text: 'done' }] });
    const parts = r.rig.ctx.store().listMessages(r.sessionId).flatMap((m) => m.parts.filter((p): p is ToolPart => p.type === 'tool' && p.tool === 'inspect_preview'));
    const state = parts[0]?.state as { status: string; output?: string };
    expect(state.status).toBe('completed');
    expect(state.output).toMatch(/\/: \d+ problem\(s\)/);
    expect(state.output).toContain('horizontal overflow at 375px');
  });
});
