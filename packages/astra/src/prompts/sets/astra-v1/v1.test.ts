import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentTable, type AgentConfigSource, type AgentInfo } from '../../../agents/index.js';
import { SUMMARY_SECTIONS } from '../../../context/fork.js';
import { buildSummaryPrompt, SUMMARY_TEMPLATE } from '../../../context/text.js';
import { MAX_STEPS_PROMPT, assembleSystemPrompt, environmentBlock, skillsBlock, withMaxStepsReminder, type InstructionFs, type ModelInfo } from '../../../llm/index.js';
import { parseSystem } from '../../../prefix/system.js';
import { resolveFeatures } from '../../../phase2/features.js';
import { makeHarness } from '../../../tools/__fixtures__/testkit.js';
import { ToolRegistry } from '../../../tools/registry.js';
import type { ToolDefinition } from '../../../tools/types.js';
import { TEXTS, promptSet, promptText, providerSystemPrompt, setPromptSet, v1Text } from '../../index.js';
import { V1_PARAMS } from './params.js';
import { V1_TEXTS } from './texts.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '../../../../scripts/ngram-check.mjs');

afterEach(() => void setPromptSet('legacy'));

const MODEL = 'deepseek/deepseek-v4-pro';
const config: AgentConfigSource = {
  agent: { build: { model: MODEL, prompt: 'persona', permission: { question: 'deny', plan_enter: 'deny' } } },
  permission: { edit: 'allow', bash: 'allow', webfetch: 'deny', question: 'deny' },
};

function registryFor(set: 'legacy' | 'astra-v1', websearch = false): { registry: ToolRegistry; agents: AgentTable; build: AgentInfo } {
  setPromptSet(set);
  const h = makeHarness({});
  const agents = new AgentTable({ config, paths: { ...h.deps.paths, worktree: h.dir }, skillDirs: [] });
  const registry = new ToolRegistry({ ...h.deps, agents: { get: (name) => agents.get(name), list: () => agents.list() }, enableWebSearch: websearch });
  const build = agents.get('build');
  if (!build) throw new Error('build agent');
  return { registry, agents, build };
}

const modelTools = (set: 'legacy' | 'astra-v1', modelId: string): ToolDefinition[] => {
  const { registry, build } = registryFor(set);
  return registry.modelTools({ modelId, agent: build });
};

/** Recursively drops every `description` key (the only thing the set may change in a schema). */
const stripDescriptions = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stripDescriptions);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'description').map(([k, v]) => [k, stripDescriptions(v)]));
};

const payload = (tools: ToolDefinition[]): string => JSON.stringify(tools.map((t) => ({ name: t.id, description: t.description, parameters: t.jsonSchema })));

describe('selection', () => {
  it('defaults to legacy; only the exact value astra-v1 selects the new set', () => {
    expect(resolveFeatures({}).prompts.set).toBe('legacy');
    expect(resolveFeatures({ envValue: 'prompts.set=astra-v1' }).prompts.set).toBe('astra-v1');
    expect(resolveFeatures({ experimental: { astra: { prompts: { set: 'astra-v1' } } } }).prompts.set).toBe('astra-v1');
    expect(setPromptSet('astra-v2')).toBe('legacy');
    expect(setPromptSet(undefined)).toBe('legacy');
    expect(setPromptSet('astra-v1')).toBe('astra-v1');
    expect(promptSet()).toBe('astra-v1');
  });

  it('legacy: every lookup returns the carried-over text', () => {
    setPromptSet('legacy');
    for (const key of Object.keys(V1_TEXTS)) if (key in TEXTS) expect(promptText(key as keyof typeof TEXTS), key).toBe(TEXTS[key as keyof typeof TEXTS]);
    expect(providerSystemPrompt('claude-sonnet-5')).toBe(TEXTS['session/anthropic.txt']);
    expect(withMaxStepsReminder([]).at(-1)).toEqual({ role: 'assistant', content: MAX_STEPS_PROMPT });
  });
});

describe('tools under astra-v1', () => {
  for (const modelId of ['deepseek-v4-pro', 'gpt-6.1-sol']) {
    it(`${modelId}: same tools, names, parameters, required and key order; only descriptions differ`, () => {
      const legacy = modelTools('legacy', modelId);
      const v1 = modelTools('astra-v1', modelId);
      expect(v1.map((t) => t.id)).toEqual(legacy.map((t) => t.id));
      for (const [i, tool] of v1.entries()) {
        const old = legacy[i] as ToolDefinition;
        expect(JSON.stringify(stripDescriptions(tool.jsonSchema)), tool.id).toBe(JSON.stringify(stripDescriptions(old.jsonSchema)));
        expect(tool.description, tool.id).not.toBe(old.description);
        expect(tool.description.length, tool.id).toBeGreaterThan(40);
      }
      if (modelId.startsWith('gpt')) expect(v1.map((t) => t.id)).toContain('apply_patch');
    });
  }

  it('every argument description of every tool is replaced, and every table entry is used', () => {
    const { registry, build } = registryFor('legacy', true);
    const all = registry.tools({ modelId: 'deepseek-v4-pro', agent: build }).concat(registry.tools({ modelId: 'gpt-6.1-sol', agent: build }));
    const described = new Set<string>();
    const walk = (tool: string, schema: Record<string, unknown>, prefix: string): void => {
      const props = (schema['properties'] ?? {}) as Record<string, Record<string, unknown>>;
      for (const [name, prop] of Object.entries(props)) {
        if (typeof prop['description'] === 'string') described.add(`${tool}:${prefix}${name}`);
        const items = prop['items'] as Record<string, unknown> | undefined;
        if (items) walk(tool, items, `${prefix}${name}.`);
      }
    };
    for (const tool of all) if (tool.id !== 'invalid') walk(tool.id, tool.jsonSchema, '');
    expect([...described].filter((key) => !(key in V1_PARAMS))).toEqual([]);
    expect(Object.keys(V1_PARAMS).filter((key) => !described.has(key))).toEqual([]);
  });

  it('tools payload is about 3k tokens (<= 12.1k chars) and at least 40% smaller than legacy', () => {
    const legacy = payload(modelTools('legacy', 'deepseek-v4-pro')).length;
    const v1 = payload(modelTools('astra-v1', 'deepseek-v4-pro')).length;
    expect(v1).toBeLessThanOrEqual(12_100);
    expect(v1).toBeLessThan(legacy * 0.6);
  });

  it('carries the content goals: parallel calls, absolute paths, ambiguity, large files in parts', () => {
    const text = Object.fromEntries(modelTools('astra-v1', 'deepseek-v4-pro').map((t) => [t.id, t.description]));
    expect(text['bash']).toMatch(/several bash calls in one step/);
    expect(text['read']).toMatch(/absolute/);
    expect(text['edit']).toMatch(/exactly once/);
    expect(text['edit']).toMatch(/replaceAll/);
    expect(text['write']).toMatch(/in parts/);
    expect(text['task']).toMatch(/together in one step/);
    for (const tool of Object.values(text)) expect(tool).not.toMatch(/\{\{|\$\{/);
  });

  it('task lists the callable subagents under the v1 header with v1 descriptions; websearch gets the year', () => {
    const { registry, build } = registryFor('astra-v1', true);
    const tools = registry.modelTools({ modelId: 'deepseek-v4-pro', agent: build });
    const task = tools.find((t) => t.id === 'task')?.description ?? '';
    expect(task).toContain(`${v1Text('tools/task-agents.txt')}\n`);
    expect(task).toContain(`- explore: ${v1Text('agents/explore.description.txt')}`);
    expect(task).toContain(`- general: ${v1Text('agents/general.description.txt')}`);
    const search = registry.tools({ modelId: 'deepseek-v4-pro', agent: build }).find((t) => t.id === 'websearch')?.description ?? '';
    expect(search).toContain(String(new Date().getFullYear()));
    expect(search).not.toContain('{{');
  });

  it('bash description is filled from the host limits', () => {
    const bash = modelTools('astra-v1', 'deepseek-v4-pro').find((t) => t.id === 'bash')?.description ?? '';
    expect(bash).not.toMatch(/\{\{/);
    expect(bash).toContain('120000');
  });
});

const model = (providerID: string, id: string): ModelInfo => ({ providerID, id, api: { id, npm: '' } }) as ModelInfo;
const memoryFs = (files: Record<string, string>): InstructionFs => ({
  exists: (file) => Promise.resolve(file in files),
  read: (file) => Promise.resolve(files[file] ?? ''),
  glob: (pattern, dir) => {
    const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
    return Promise.resolve(Object.keys(files).filter((f) => f.startsWith(`${dir}/`) && re.test(f.slice(dir.length + 1))).sort());
  },
});

describe('system prompt and agents under astra-v1', () => {
  it('assembles persona, env, instructions and skills, and the prefix parser still finds every piece', async () => {
    setPromptSet('astra-v1');
    const m = model('deepseek', 'deepseek-v4-pro');
    const system = await assembleSystemPrompt({
      model: m,
      environment: { model: m, directory: '/app', worktree: '/', isGit: true, platform: 'linux', now: new Date(2026, 0, 2) },
      instructions: { config: { instructions: ['/opt/a.md'] }, globalConfigDir: '/g', home: '/h', fs: memoryFs({ '/opt/a.md': 'A' }) },
      skillsList: '<available_skills>\n  <skill>\n    <name>ui-ux</name>\n  </skill>\n</available_skills>',
    });
    expect(system.startsWith(`${V1_TEXTS['session/default.txt']}\nYou are powered by the model named deepseek-v4-pro`)).toBe(true);
    expect(system).toContain("\n  Today's date: Fri Jan 02 2026\n</env>\n");
    const parsed = parseSystem(system);
    expect(parsed.persona).toBe(V1_TEXTS['session/default.txt']);
    expect(parsed.date).toBe('Fri Jan 02 2026');
    expect(parsed.instructions).toEqual([{ path: '/opt/a.md', content: 'A' }]);
    expect(parsed.skillNames).toEqual(['ui-ux']);
    expect(skillsBlock('X').startsWith('Skills provide specialized instructions and workflows for specific tasks.\n')).toBe(true);
    expect(environmentBlock({ model: m, directory: '/app', worktree: '/', isGit: false, platform: 'linux', now: new Date(2026, 9, 15) })).toContain('Git repository: no');
  });

  it('one neutral provider prompt for every model id', () => {
    setPromptSet('astra-v1');
    for (const id of ['deepseek-v4-pro', 'kimi-k3', 'claude-sonnet-5', 'gpt-6.1-sol', 'gpt-4o', 'gemini-3']) expect(providerSystemPrompt(id), id).toBe(V1_TEXTS['session/default.txt']);
  });

  it('agent table prompts and the plan/max-steps texts come from the set', () => {
    const { agents } = registryFor('astra-v1');
    expect(agents.get('compaction')?.prompt).toBe(V1_TEXTS['agents/compaction.txt']);
    expect(agents.get('title')?.prompt).toBe(V1_TEXTS['agents/title.txt']);
    expect(agents.get('summary')?.prompt).toBe(V1_TEXTS['agents/summary.txt']);
    expect(agents.get('explore')?.prompt).toBe(V1_TEXTS['agents/explore.txt']);
    expect(withMaxStepsReminder([]).at(-1)).toEqual({ role: 'assistant', content: V1_TEXTS['llm/max-steps.txt'] });
    expect(promptText('session/plan.txt')).toBe(V1_TEXTS['session/plan.txt']);
  });
});

describe('summary template under astra-v1', () => {
  it('keeps the five headings the retention check looks for, in order, and asks for every written file', () => {
    const template = V1_TEXTS['context/summary-template.txt'];
    let at = -1;
    for (const heading of SUMMARY_SECTIONS) {
      const next = template.indexOf(heading);
      expect(next, heading).toBeGreaterThan(at);
      at = next;
    }
    expect(template).toMatch(/full path of every file created, edited, moved or deleted/);
  });

  it('builds the new and update prompts; legacy builds the old ones', () => {
    setPromptSet('astra-v1');
    expect(buildSummaryPrompt({ context: [] })).toBe(`${V1_TEXTS['context/summary-new.txt']}\n\n${V1_TEXTS['context/summary-template.txt']}`);
    const update = buildSummaryPrompt({ previousSummary: 'PREV $& $1', context: ['EXTRA'] });
    expect(update).toContain('<previous-summary>\nPREV $& $1\n</previous-summary>');
    expect(update.endsWith(`${V1_TEXTS['context/summary-template.txt']}\n\nEXTRA`)).toBe(true);
    setPromptSet('legacy');
    expect(buildSummaryPrompt({ context: [] })).toBe(`Create a new anchored summary from the conversation history.\n\n${SUMMARY_TEMPLATE}`);
  });
});

describe('texts', () => {
  it('only known placeholders appear, and none of the v1 texts names a CLI project resource', () => {
    const known = new Set(['shell', 'os', 'tmp', 'timeoutMs', 'maxLines', 'maxBytes', 'year', 'previous', 'modelApiId', 'modelId', 'directory', 'worktree', 'git', 'platform', 'date']);
    for (const [key, text] of Object.entries(V1_TEXTS)) {
      for (const match of text.matchAll(/\{\{(\w+)\}\}/g)) expect(known.has(match[1] as string), `${key} ${match[0]}`).toBe(true);
      expect(/anomalyco|\/help|\/bug/i.test(text), key).toBe(false);
      expect(text.endsWith('\n'), key).toBe(false);
    }
  });
});

describe('ngram-check', () => {
  it('passes for the shipped astra-v1 texts', () => {
    const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it('fails when a v1 text copies eight words of the legacy text', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ngram-'));
    try {
      const copied = TEXTS['tools/glob.txt'].split(/\s+/).slice(6, 20).join(' ');
      writeFileSync(path.join(dir, 'copied.txt'), `Some new words first. ${copied} And some more new words.`);
      const run = spawnSync(process.execPath, [script, '--v1', dir], { encoding: 'utf8' });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('shared 8-gram');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
