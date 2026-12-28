// Phase 3 `toolProviders` seam (21-phase3-design.md decisions 1 and 2) through the real server, loop and registry: a flagged
// builtin adds tools that are in every request from step 1, sorted, identical across steps, agents and a restart; flags off leave
// the request bodies byte-identical to a run with no installer at all.
import { afterEach, describe, expect, it } from 'vitest';
import { chatSse, makeRig, miniConfig, sseResponse, type ChatSpec, type Rig } from '../session/__fixtures__/rig.js';
import type { ToolPart } from '../store/index.js';
import { defineParams, defineTool, optStr } from '../tools/schema.js';
import type { ToolDefinition } from '../tools/types.js';
import type { Installer } from './index.js';
import { collectProvidedTools } from './tool-providers.js';

let rig: Rig | undefined;
let lastSession = '';
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const isTitle = (body: Record<string, unknown>): boolean => !body['tools'] && JSON.stringify(body['messages']).includes('title generator');
const text = (value: string): { type: 'text'; text: string }[] => [{ type: 'text', text: value }];
const stepBodies = (r: Rig): Record<string, unknown>[] => r.requests.filter((req) => req.body['tools'] !== undefined).map((req) => req.body);
/** the temp root of a rig differs per run and shows in the bash description */
const norm = (value: unknown): string => JSON.stringify(value).replace(/astra-e2e-[A-Za-z0-9]+/g, 'astra-e2e-X');
const toolNames = (body: Record<string, unknown> | undefined): string[] => ((body?.['tools'] ?? []) as { function: { name: string } }[]).map((t) => t.function.name);

const probe = (id: string, output: (args: { q?: string }) => string = () => 'probe ok'): ToolDefinition =>
  defineTool({
    id,
    description: `The ${id} tool.`,
    params: defineParams<{ q?: string }>({ q: optStr('a query') }),
    execute: (args) => Promise.resolve({ title: id, output: output(args), metadata: {} }),
  });

/** a flagged builtin: registers its tools only when `experimental.astra.seamProbe` is true (registration order is deliberately unsorted) */
const flagged = (tools: ToolDefinition[]): Installer => (_registry, features, _log, phase2) => {
  if (features.raw['seamProbe'] === true) phase2.toolProviders.push(() => tools);
};

async function run(options: { install?: Installer; flag?: boolean; script: (dir: string) => ChatSpec[]; prompts?: { text: string; agent: string }[] }): Promise<Rig> {
  let dir = '';
  let steps: ChatSpec[] | undefined;
  let index = 0;
  rig = await makeRig({
    config: miniConfig(options.flag ? { experimental: { astra: { seamProbe: true } } } : {}),
    provider: (body) => {
      if (isTitle(body)) return sseResponse(chatSse({ text: 'A title' }));
      steps ??= options.script(dir);
      const next = steps[index++];
      if (!next) throw new Error('provider script exhausted');
      return sseResponse(chatSse(next));
    },
    runtime: { now: () => new Date('2026-01-02T03:04:05Z'), ...(options.install ? { phase2Hooks: options.install } : {}) },
  });
  dir = rig.dir;
  const session = await rig.createSession();
  for (const prompt of options.prompts ?? [{ text: 'go', agent: 'build' }]) {
    expect((await rig.prompt(session.id, { parts: text(prompt.text), agent: prompt.agent })).status).toBe(200);
  }
  lastSession = session.id;
  return rig;
}

const toolPart = (r: Rig, name: string): ToolPart | undefined => {
  for (const message of r.ctx.store().listMessages(lastSession)) {
    const part = message.parts.find((p): p is ToolPart => p.type === 'tool' && p.tool === name);
    if (part) return part;
  }
  return undefined;
};

describe('toolProviders seam', () => {
  it('flag off: the request bodies are byte-identical to a run with no installer', async () => {
    const script = (): ChatSpec[] => [{ text: 'one' }];
    const plain = await run({ script });
    const baseline = norm(stepBodies(plain)[0]?.['tools']);
    await plain.close();
    rig = undefined;
    const off = await run({ install: flagged([probe('seam_b'), probe('seam_a')]), script });
    expect(toolNames(stepBodies(off)[0])).not.toContain('seam_a');
    expect(norm(stepBodies(off)[0]?.['tools'])).toBe(baseline);
  });

  it('flag on: the tools are in every request from step 1, sorted into the list, identical across steps and agents', async () => {
    const r = await run({
      install: flagged([probe('seam_b'), probe('seam_a')]),
      flag: true,
      script: () => [{ tools: [{ id: 'call_1', name: 'seam_a', args: { q: 'x' } }] }, { text: 'done' }, { text: 'plan answer' }],
      prompts: [
        { text: 'go', agent: 'build' },
        { text: 'now plan', agent: 'plan' },
      ],
    });
    const bodies = stepBodies(r);
    expect(bodies).toHaveLength(3);
    for (const body of bodies) {
      const names = toolNames(body);
      expect(names).toEqual([...names].sort());
      expect(names).toEqual(expect.arrayContaining(['seam_a', 'seam_b']));
    }
    const tools = bodies.map((b) => norm(b['tools']));
    expect(tools[1]).toBe(tools[0]); // fixed across steps
    expect(toolNames(bodies[2])).toEqual(expect.arrayContaining(['seam_a', 'seam_b'])); // and visible to the plan agent (default rules allow)
    expect(toolPart(r, 'seam_a')?.state).toMatchObject({ status: 'completed', output: 'probe ok' });
  });

  it('survives a restart (disposed directory): the new instance offers the same tools', async () => {
    const r = await run({ install: flagged([probe('seam_a')]), flag: true, script: () => [{ text: 'one' }, { text: 'two' }] });
    const before = norm(stepBodies(r)[0]?.['tools']);
    expect((await r.post('/global/dispose')).status).toBe(200);
    const session = await r.createSession();
    expect((await r.prompt(session.id, { parts: text('again'), agent: 'build' })).status).toBe(200);
    expect(norm(stepBodies(r)[1]?.['tools'])).toBe(before);
  });

  it('a provided tool gets the standard truncation wrapper', async () => {
    const big = Array.from({ length: 3000 }, (_, i) => `row ${i + 1}`).join('\n');
    const r = await run({
      install: flagged([probe('seam_big', () => big)]),
      flag: true,
      script: () => [{ tools: [{ id: 'call_1', name: 'seam_big', args: {} }] }, { text: 'done' }],
    });
    const state = toolPart(r, 'seam_big')?.state as { status: string; output: string; metadata: Record<string, unknown> };
    expect(state.status).toBe('completed');
    expect(state.metadata['truncated']).toBe(true);
    expect(state.output).toContain('row 2000');
    expect(state.output).not.toContain('row 2001\n');
  });

  it('the permission name is the tool id: a deny rule on it hides the tool', async () => {
    const denied = miniConfig({ experimental: { astra: { seamProbe: true } }, permission: { edit: 'allow', bash: 'allow', seam_a: 'deny', external_directory: { '*': 'deny' } } });
    let seen: string[] = [];
    rig = await makeRig({
      config: denied,
      provider: (body) => {
        if (!isTitle(body)) seen = toolNames(body);
        return sseResponse(chatSse({ text: 'ok' }));
      },
      runtime: { phase2Hooks: flagged([probe('seam_a'), probe('seam_b')]) },
    });
    const session = await rig.createSession();
    expect((await rig.prompt(session.id, { parts: text('go'), agent: 'build' })).status).toBe(200);
    expect(seen).toContain('seam_b');
    expect(seen).not.toContain('seam_a');
  });
});

describe('collectProvidedTools', () => {
  it('sorts by id, keeps the first of a duplicate, and skips a provider that throws', () => {
    const logs: string[] = [];
    const log = (_level: string, message: string): number => logs.push(message);
    const tools = collectProvidedTools(
      [() => [probe('zeta'), probe('alpha')], () => { throw new Error('boom'); }, () => [probe('alpha'), probe('mid')]],
      { env: {} },
      log,
    );
    expect(tools.map((t) => t.id)).toEqual(['alpha', 'mid', 'zeta']);
    expect(logs).toEqual(['tool provider failed', 'duplicate provided tool ignored']);
  });

  it('no provider, no tools', () => {
    expect(collectProvidedTools([], { env: {} }, () => 0)).toEqual([]);
  });
});
