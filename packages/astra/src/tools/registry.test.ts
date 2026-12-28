import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AgentTable, type AgentConfigSource } from '../agents/index.js';
import { makeHarness } from './__fixtures__/testkit.js';
import { ToolRegistry, usesApplyPatch, type RegistryDeps } from './registry.js';
import type { ToolDefinition } from './types.js';

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8')) as Record<string, unknown>;
const oldSchemas = fixture('old-tool-schemas.json');
const oldDescriptions = fixture('old-tool-descriptions.json') as Record<string, string>;

const MODEL = 'deepseek/deepseek-v4-pro';
const config: AgentConfigSource = {
  agent: {
    build: { model: MODEL, prompt: 'persona', permission: { question: 'deny', plan_enter: 'deny' } },
    plan: { model: MODEL, permission: { question: 'deny', plan_exit: 'deny' } },
    answer: {
      model: MODEL,
      mode: 'primary',
      hidden: true,
      permission: { edit: 'deny', bash: 'deny', webfetch: 'deny', question: 'deny', plan_enter: 'deny' },
    },
    'build-web-dual-web': {
      model: MODEL,
      mode: 'primary',
      hidden: true,
      permission: { question: 'deny', plan_enter: 'deny', task: 'deny', edit: { 'shared-design/*': 'deny' } },
    },
    'design-dual-web': {
      model: MODEL,
      mode: 'primary',
      hidden: true,
      permission: { question: 'deny', task: 'deny', plan_enter: 'deny', bash: 'deny', edit: { '*': 'deny', 'shared-design/*': 'allow' } },
    },
  },
  permission: {
    edit: 'allow',
    bash: 'allow',
    webfetch: 'deny',
    read: { '*.env': 'allow', '*.env.*': 'allow' },
    external_directory: { '*': 'deny', '/opt/resources/*': 'allow' },
  },
};

function setup(options: { websearch?: boolean; limits?: { maxLines?: number; maxBytes?: number } } = {}): {
  registry: ToolRegistry;
  agents: AgentTable;
  h: ReturnType<typeof makeHarness>;
} {
  const h = makeHarness(options.limits ? { limits: options.limits } : {});
  const agents = new AgentTable({
    config,
    paths: { ...h.deps.paths, worktree: h.dir },
    skillDirs: [],
  });
  const deps: RegistryDeps = {
    ...h.deps,
    agents: { get: (name) => agents.get(name), list: () => agents.list() },
    enableWebSearch: options.websearch ?? false,
  };
  return { registry: new ToolRegistry(deps), agents, h };
}

const names = (tools: ToolDefinition[]): string[] => tools.map((t) => t.id);

describe('tool selection', () => {
  it('registry order, with invalid first and the gpt-only/flag-only tools present', () => {
    const { registry } = setup({ websearch: true });
    expect(registry.ids()).toEqual(['invalid', 'question', 'bash', 'read', 'glob', 'grep', 'edit', 'write', 'task', 'todowrite', 'websearch', 'skill', 'apply_patch']);
    expect(setup().registry.ids()).not.toContain('websearch');
  });

  it('deepseek build agent sees exactly the nine tools of the real capture, sorted', () => {
    const { registry, agents } = setup();
    const build = agents.get('build');
    if (!build) throw new Error('build');
    const tools = registry.modelTools({ modelId: 'deepseek-v4-pro', agent: build });
    expect(names(tools)).toEqual(['bash', 'edit', 'glob', 'grep', 'read', 'skill', 'task', 'todowrite', 'write']);
  });

  it('gpt-* models (not gpt-4, not oss) get apply_patch instead of edit and write', () => {
    expect(usesApplyPatch('gpt-6.1-sol')).toBe(true);
    expect(usesApplyPatch('gpt-5-codex')).toBe(true);
    expect(usesApplyPatch('gpt-4o')).toBe(false);
    expect(usesApplyPatch('gpt-oss-120b')).toBe(false);
    expect(usesApplyPatch('claude-sonnet-5')).toBe(false);
    const { registry, agents } = setup();
    const build = agents.get('build');
    if (!build) throw new Error('build');
    expect(names(registry.modelTools({ modelId: 'gpt-6.1-sol', agent: build }))).toEqual([
      'apply_patch', 'bash', 'glob', 'grep', 'read', 'skill', 'task', 'todowrite',
    ]);
    expect(names(registry.modelTools({ modelId: 'gpt-4o', agent: build }))).toContain('edit');
  });

  it('permission-denied tools are hidden per agent', () => {
    const { registry, agents } = setup();
    const visible = (agent: string, modelId = 'deepseek-v4-pro'): string[] => {
      const info = agents.get(agent);
      if (!info) throw new Error(agent);
      return names(registry.modelTools({ modelId, agent: info }));
    };
    expect(visible('answer')).toEqual(['glob', 'grep', 'read', 'skill', 'task', 'todowrite']);
    expect(visible('answer', 'gpt-6.1-sol')).not.toContain('apply_patch');
    expect(visible('build-web-dual-web')).not.toContain('task');
    expect(visible('build-web-dual-web')).toContain('edit'); // narrow deny does not hide
    expect(visible('design-dual-web')).toEqual(['edit', 'glob', 'grep', 'read', 'skill', 'todowrite', 'write']);
  });

  it('session rules (child sessions) hide tools too', () => {
    const { registry, agents } = setup();
    const general = agents.get('general');
    if (!general) throw new Error('general');
    const session = AgentTable.subagentSessionPermission({ parentSessionPermission: [], subagent: general });
    const tools = registry.modelTools({ modelId: 'deepseek-v4-pro', agent: general, sessionPermission: session });
    expect(names(tools)).not.toContain('task');
    expect(names(tools)).not.toContain('todowrite');
    expect(names(tools)).toContain('read');
  });
});

describe('wire parity with the old harness', () => {
  it('every tool JSON schema is byte-identical to the old definitions (key order included)', () => {
    const { registry } = setup({ websearch: true });
    const seen = new Set<string>();
    for (const tool of registry.all()) {
      seen.add(tool.id);
      expect(JSON.stringify(tool.jsonSchema), tool.id).toBe(JSON.stringify(oldSchemas[tool.id]));
    }
    expect([...seen].sort()).toEqual(Object.keys(oldSchemas).sort());
  });

  it('tool descriptions match the captured wire text (bash differs only by platform/tmp, tested separately)', () => {
    const { registry, agents } = setup();
    const build = agents.get('build');
    if (!build) throw new Error('build');
    const tools = registry.modelTools({ modelId: 'deepseek-v4-pro', agent: build });
    for (const tool of tools) {
      if (tool.id === 'bash') continue;
      expect(tool.description, tool.id).toBe(oldDescriptions[tool.id]);
    }
    expect(tools.find((t) => t.id === 'bash')?.description.startsWith('Executes a given bash command in a persistent shell session')).toBe(true);
  });

  it('the task description lists the non-primary agents the caller may invoke', () => {
    const { registry, agents } = setup();
    const build = agents.get('build');
    if (!build) throw new Error('build');
    // plan denies task for general in its own rules; build does not
    expect(registry.tools({ modelId: 'x', agent: build }).find((t) => t.id === 'task')?.description).toBe(oldDescriptions['task']);
    const plan = agents.get('plan');
    if (!plan) throw new Error('plan');
    const planTask = registry.tools({ modelId: 'x', agent: plan }).find((t) => t.id === 'task')?.description ?? '';
    expect(planTask).toContain('- explore:');
    expect(planTask).not.toContain('- general:');
  });
});

describe('wrapper (execute / run)', () => {
  const big = (lines: number, metadata: Record<string, unknown> = {}): ToolDefinition => ({
    id: 'big',
    description: 'd',
    jsonSchema: {},
    run: async () => ({ title: 't', output: Array.from({ length: lines }, (_, i) => `row ${i + 1}`).join('\n'), metadata }),
  });

  it('head-truncates to 2000 lines and saves the full output', async () => {
    const { registry, h } = setup();
    const result = await registry.execute(big(3000), {}, h.ctx);
    expect(result.metadata['truncated']).toBe(true);
    const file = String(result.metadata['outputPath']);
    expect(path.dirname(file)).toBe(h.outputDir);
    expect(result.output.startsWith('row 1\n')).toBe(true);
    expect(result.output).toContain('row 2000\n\n...1000 lines truncated...\n\n');
    expect(result.output).not.toContain('row 2001');
    // build can run tasks, so the hint points at the task tool
    expect(result.output).toContain(`The tool call succeeded but the output was truncated. Full output saved to: ${file}\nUse the Task tool to have explore agent process this file with Grep and Read (with offset/limit). Do NOT read the full file yourself - delegate to save context.`);
    expect(readFileSync(file, 'utf8').split('\n')).toHaveLength(3000);
  });

  it('uses the Grep/Read hint for agents that cannot run tasks and the byte limit for wide output', async () => {
    const { registry, h } = setup({ limits: { maxBytes: 100 } });
    const result = await registry.execute(big(50), {}, { ...h.ctx, agent: 'build-web-dual-web' });
    expect(result.output).toContain('Use Grep to search the full content or Read with offset/limit to view specific sections.');
    expect(result.output).toMatch(/\.\.\.\d+ bytes truncated\.\.\./);
  });

  it('leaves small output alone but still records truncated: false', async () => {
    const { registry, h } = setup();
    const result = await registry.execute(big(5), {}, h.ctx);
    expect(result.output.split('\n')).toHaveLength(5);
    expect(result.metadata).toEqual({ truncated: false });
  });

  it('does not touch results that decided about truncation themselves', async () => {
    const { registry, h } = setup();
    const result = await registry.execute(big(3000, { truncated: false }), {}, h.ctx);
    expect(result.output.split('\n')).toHaveLength(3000);
  });

  it('run folds thrown errors into the outcome, and aborts into the interrupted marker', async () => {
    const { registry, h } = setup();
    const failing: ToolDefinition = { id: 'f', description: '', jsonSchema: {}, run: async () => Promise.reject(new Error('boom')) };
    expect(await registry.run(failing, {}, h.ctx)).toEqual({ status: 'error', error: 'boom' });
    h.controller.abort();
    expect(await registry.run(failing, {}, h.ctx)).toEqual({
      status: 'error',
      error: 'Tool execution aborted',
      metadata: { interrupted: true },
    });
    const ok = await setup().registry.run(big(1), {}, setup().h.ctx);
    expect(ok.status).toBe('completed');
  });

  it('the invalid tool reports bad arguments as an ordinary result', async () => {
    const { registry, h } = setup();
    const invalid = registry.all().find((t) => t.id === 'invalid');
    if (!invalid) throw new Error('invalid');
    const outcome = await registry.run(invalid, { tool: 'write', error: 'Invalid input for tool write: JSON parsing failed' }, h.ctx);
    expect(outcome).toMatchObject({
      status: 'completed',
      result: { title: 'Invalid Tool', output: 'The arguments provided to the tool are invalid: Invalid input for tool write: JSON parsing failed', metadata: { truncated: false } },
    });
  });
});
