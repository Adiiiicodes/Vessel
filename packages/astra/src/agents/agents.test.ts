import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { disabledTools, evaluate, type PermissionAction } from '../permission/index.js';
import { TEXTS } from '../prompts/index.js';
import {
  AgentTable,
  normalizeAgentConfig,
  parseModel,
  type AgentConfigSource,
  type AgentPaths,
  type RawAgentConfig,
} from './index.js';

const MODEL = 'deepseek/deepseek-v4-pro';
const PERSONA = 'You are Astra, a senior product engineer and art director.';
const SCOPES = ['web', 'experience', '3d', 'experience-db', '3d-db', 'db', 'mobile'];
const SKILLS = ['auth-nextjs', 'charts-and-dataviz', 'drizzle-neon', 'expo-react-native', 'motion', 'react-three-fiber'];

const paths: AgentPaths = {
  dataDir: '/home/astra/.local/share/astra',
  tmpDir: '/tmp/astra',
  toolOutputDir: '/home/astra/.local/share/astra/tool-output',
  worktree: '/',
};

const SHARED_DESIGN = ['/app/shared-design/*', '../shared-design/*', 'app/shared-design/*', 'shared-design/*'];

/** The shape of the sealed config the host builds (48 agents); permissions trimmed to what the tests look at. */
function hostConfig(): AgentConfigSource {
  const agent: Record<string, RawAgentConfig> = {};
  const skillDeny = (allow: string[]): Record<string, PermissionAction> =>
    Object.fromEntries(SKILLS.map((s) => [s, allow.includes(s) ? ('allow' as const) : ('deny' as const)]));
  agent['build'] = { model: MODEL, prompt: PERSONA, permission: { question: 'deny', plan_enter: 'deny' } };
  agent['plan'] = {
    model: MODEL,
    permission: { question: 'deny', plan_exit: 'deny', external_directory: { '/app/backend/*': 'allow' } },
  };
  agent['answer'] = {
    model: MODEL,
    mode: 'primary',
    hidden: true,
    permission: { edit: 'deny', bash: 'deny', webfetch: 'deny', question: 'deny', plan_enter: 'deny' },
  };
  const bases = ['build'];
  for (const scope of SCOPES) {
    for (const ai of [false, true]) {
      const name = `build-${scope}${ai ? '-ai' : ''}`;
      bases.push(name);
      agent[name] = {
        model: MODEL,
        prompt: PERSONA,
        mode: 'primary',
        hidden: true,
        permission: {
          question: 'deny',
          plan_enter: 'deny',
          edit: { 'components/admin/MicrodolphinWatermark.tsx': 'deny' },
          skill: skillDeny(['motion']),
        },
      };
    }
  }
  for (const base of bases) {
    for (const lane of ['web', 'mobile'] as const) {
      const base_ = agent[base];
      if (!base_) continue;
      const edit: Record<string, PermissionAction> = {
        ...(base === 'build' ? {} : { 'components/admin/MicrodolphinWatermark.tsx': 'deny' }),
        ...Object.fromEntries(SHARED_DESIGN.map((p) => [p, 'deny' as const])),
        '*DESIGN.md': 'deny',
        ...(lane === 'web' ? { '/app/mobile-app/*': 'deny' } : {}),
      };
      agent[`${base}-dual-${lane}`] = {
        model: MODEL,
        prompt: PERSONA + ` (${lane} lane)`,
        mode: 'primary',
        hidden: true,
        permission: {
          question: 'deny',
          plan_enter: 'deny',
          edit,
          skill: skillDeny(lane === 'web' ? ['motion', 'drizzle-neon'] : ['motion']),
          task: 'deny',
          external_directory: { '/app/shared-design/*': 'allow', ...(lane === 'web' ? { '/app/backend/*': 'allow' } : {}) },
        },
      };
    }
  }
  agent['design-dual-web'] = {
    model: MODEL,
    mode: 'primary',
    hidden: true,
    prompt: 'You are Astra, the shared art director.',
    permission: {
      question: 'deny',
      task: 'deny',
      plan_enter: 'deny',
      bash: 'deny',
      external_directory: { '/app/shared-design/*': 'allow' },
      edit: { '*': 'deny', ...Object.fromEntries(SHARED_DESIGN.map((p) => [p, 'allow' as const])) },
      skill: skillDeny([]),
    },
  };
  return {
    agent,
    permission: {
      edit: 'allow',
      bash: 'allow',
      webfetch: 'deny',
      read: { '*.env': 'allow', '*.env.*': 'allow' },
      external_directory: { '*': 'deny', '/opt/resources/*': 'allow' },
    },
  };
}

const table = (): AgentTable => new AgentTable({ config: hostConfig(), paths, skillDirs: ['/opt/resources/skills/motion'] });
const action = (t: AgentTable, name: string, permission: string, pattern: string): PermissionAction => {
  const agent = t.get(name);
  if (!agent) throw new Error(`no agent ${name}`);
  return evaluate(permission, pattern, agent.permission).action;
};

describe('agent table from the host config', () => {
  it('defines the 48 configured agents plus the native ones', () => {
    const t = table();
    const config = hostConfig();
    expect(Object.keys(config.agent ?? {})).toHaveLength(48);
    expect(t.list()).toHaveLength(48 + 5); // general, explore, compaction, title, summary are native only
    for (const native of ['general', 'explore', 'compaction', 'title', 'summary']) expect(t.get(native)?.native).toBe(true);
    expect(t.get('nope')).toBeUndefined();
  });

  it('pins configured agents to the configured model; native subagents follow the caller', () => {
    const t = table();
    expect(t.get('build')?.model).toEqual({ providerID: 'deepseek', modelID: 'deepseek-v4-pro' });
    expect(t.get('build-web-ai-dual-mobile')?.model).toEqual({ providerID: 'deepseek', modelID: 'deepseek-v4-pro' });
    expect(t.get('general')?.model).toBeUndefined();
    expect(t.get('explore')?.model).toBeUndefined();
  });

  it('applies prompt, mode and hidden from the config; keeps the native ones', () => {
    const t = table();
    expect(t.get('build')?.prompt).toBe(PERSONA);
    expect(t.get('build')?.mode).toBe('primary'); // native
    expect(t.get('plan')?.prompt).toBeUndefined(); // native plan has no prompt of its own
    expect(t.get('answer')).toMatchObject({ mode: 'primary', hidden: true });
    expect(t.get('build-3d-db-ai')).toMatchObject({ mode: 'primary', hidden: true });
    expect(t.get('explore')?.prompt).toBe(TEXTS['agents/explore.txt']);
    expect(t.get('title')).toMatchObject({ hidden: true, temperature: 0.5, prompt: TEXTS['agents/title.txt'] });
    expect(t.get('compaction')?.prompt).toBe(TEXTS['agents/compaction.txt']);
    expect(t.get('summary')?.prompt).toBe(TEXTS['agents/summary.txt']);
  });

  it('lists the default agent first, the rest by name, and picks a visible primary as default', () => {
    const t = table();
    const names = t.list().map((a) => a.name);
    expect(names[0]).toBe('build');
    expect(names.slice(1)).toEqual([...names.slice(1)].sort());
    expect(t.defaultAgent()).toBe('build');
    const custom = new AgentTable({ config: { ...hostConfig(), default_agent: 'plan' }, paths, skillDirs: [] });
    expect(custom.list()[0]?.name).toBe('plan');
    expect(custom.defaultAgent()).toBe('plan');
    expect(() => new AgentTable({ config: { default_agent: 'general' }, paths, skillDirs: [] }).defaultInfo()).toThrow(
      'default agent "general" is a subagent',
    );
    expect(() => new AgentTable({ config: { default_agent: 'ghost' }, paths, skillDirs: [] }).defaultInfo()).toThrow(
      'default agent "ghost" not found',
    );
    expect(() => new AgentTable({ config: { default_agent: 'title' }, paths, skillDirs: [] }).defaultInfo()).toThrow(
      'default agent "title" is hidden',
    );
  });

  it('only the doom_loop ask survives the host rules', () => {
    const t = table();
    expect(action(t, 'build', 'doom_loop', '*')).toBe('ask');
    expect(action(t, 'build', 'bash', 'rm -rf /')).toBe('allow');
    expect(action(t, 'build', 'edit', 'src/a.ts')).toBe('allow');
    expect(action(t, 'build', 'read', '.env.local')).toBe('allow');
    expect(action(t, 'build', 'read', '.env')).toBe('allow');
    expect(action(t, 'build', 'task', 'explore')).toBe('allow');
    expect(action(t, 'build', 'skill', 'anything')).toBe('allow');
    expect(action(t, 'build', 'glob', '**')).toBe('allow');
  });

  it('webfetch and question are hidden from every agent', () => {
    const t = table();
    for (const agent of t.list()) {
      const hidden = disabledTools(['webfetch', 'question', 'read'], agent.permission);
      expect(hidden.has('webfetch') || agent.name === 'explore', agent.name).toBe(true);
      expect(hidden.has('question'), agent.name).toBe(true);
      expect(hidden.has('read'), agent.name).toBe(false); // the user read rules (patterns) come after any "*" deny
    }
  });

  it('external_directory: user deny beats the default tmp and skill allows, only /opt/resources and the tool-output dir stay open', () => {
    const t = table();
    expect(action(t, 'build', 'external_directory', '/etc/*')).toBe('deny');
    expect(action(t, 'build', 'external_directory', '/tmp/astra/*')).toBe('deny');
    expect(action(t, 'build', 'external_directory', '/opt/resources/skills/motion/*')).toBe('allow');
    expect(action(t, 'build', 'external_directory', path.join(paths.toolOutputDir, '*'))).toBe('allow');
    expect(action(t, 'plan', 'external_directory', '/app/backend/*')).toBe('allow');
    expect(action(t, 'build', 'external_directory', '/app/backend/*')).toBe('deny');
  });

  it('plan and explore are not read-only at the rule layer: the host edit: allow comes later', () => {
    const t = table();
    expect(action(t, 'plan', 'edit', 'src/app.ts')).toBe('allow');
    expect(action(t, 'explore', 'edit', 'src/app.ts')).toBe('allow');
    expect(action(t, 'explore', 'bash', 'ls')).toBe('allow');
    // and explore's "*": deny still applies to everything the user config does not mention
    expect(action(t, 'explore', 'todowrite', '*')).toBe('deny');
    expect(action(t, 'general', 'todowrite', '*')).toBe('deny');
    expect(action(t, 'build', 'todowrite', '*')).toBe('allow');
  });

  it('answer hides bash and edit', () => {
    const t = table();
    const answer = t.get('answer');
    expect([...disabledTools(['bash', 'edit', 'write', 'read'], answer?.permission ?? [])].sort()).toEqual(['bash', 'edit', 'write']);
  });

  it('scoped build agents deny the watermark file and the skills outside their scope', () => {
    const t = table();
    expect(action(t, 'build-web', 'edit', 'components/admin/MicrodolphinWatermark.tsx')).toBe('deny');
    expect(action(t, 'build-web', 'edit', 'components/Hero.tsx')).toBe('allow');
    expect(disabledTools(['edit'], t.get('build-web')?.permission ?? []).size).toBe(0); // narrow deny does not hide the tool
    expect(action(t, 'build-web', 'skill', 'motion')).toBe('allow');
    expect(action(t, 'build-web', 'skill', 'drizzle-neon')).toBe('deny');
    expect(disabledTools(['skill'], t.get('build-web')?.permission ?? []).size).toBe(0);
    expect(action(t, 'build', 'skill', 'drizzle-neon')).toBe('allow');
  });

  it('dual-lane agents protect shared design files, cannot run tasks, and web adds backend access', () => {
    const t = table();
    for (const p of ['/app/shared-design/DESIGN.md', 'shared-design/tokens.json', 'docs/DESIGN.md']) {
      expect(action(t, 'build-web-dual-web', 'edit', p), p).toBe('deny');
    }
    expect(action(t, 'build-web-dual-web', 'edit', '/app/website/app/page.tsx')).toBe('allow');
    expect(action(t, 'build-web-dual-web', 'edit', '/app/mobile-app/App.tsx')).toBe('deny');
    expect(action(t, 'build-web-dual-mobile', 'edit', '/app/mobile-app/App.tsx')).toBe('allow');
    expect(disabledTools(['task'], t.get('build-web-dual-web')?.permission ?? []).has('task')).toBe(true);
    expect(action(t, 'build-web-dual-web', 'external_directory', '/app/shared-design/*')).toBe('allow');
    expect(action(t, 'build-web-dual-web', 'external_directory', '/app/backend/*')).toBe('allow');
    expect(action(t, 'build-web-dual-mobile', 'external_directory', '/app/backend/*')).toBe('deny');
    expect(action(t, 'build-web-dual-web', 'skill', 'drizzle-neon')).toBe('allow');
    expect(action(t, 'build-web-dual-mobile', 'skill', 'drizzle-neon')).toBe('deny');
  });

  it('design-dual-web can edit only shared design and cannot run bash; the later edit allow keeps the tool visible', () => {
    const t = table();
    const agent = t.get('design-dual-web');
    expect(action(t, 'design-dual-web', 'edit', '/app/website/app/page.tsx')).toBe('deny');
    expect(action(t, 'design-dual-web', 'edit', '/app/shared-design/DESIGN.md')).toBe('allow');
    expect(disabledTools(['bash', 'edit', 'task'], agent?.permission ?? [])).toEqual(new Set(['bash', 'task']));
  });

  it('keeps the tool-output allow even when later rules deny external directories', () => {
    const t = new AgentTable({
      config: { permission: { external_directory: { '*': 'deny' } } },
      paths,
      skillDirs: [],
    });
    expect(action(t, 'build', 'external_directory', path.join(paths.toolOutputDir, '*'))).toBe('allow');
    // unless a rule denies exactly that glob
    const strict = new AgentTable({
      config: { permission: { external_directory: { [path.join(paths.toolOutputDir, '*')]: 'deny' } } },
      paths,
      skillDirs: [],
    });
    expect(action(strict, 'build', 'external_directory', path.join(paths.toolOutputDir, '*'))).toBe('deny');
  });

  it('whitelists skill directories for the default agents', () => {
    const t = new AgentTable({ config: {}, paths, skillDirs: ['/opt/resources/skills/motion'] });
    expect(action(t, 'build', 'external_directory', '/opt/resources/skills/motion/*')).toBe('allow');
    expect(action(t, 'build', 'external_directory', '/tmp/astra/*')).toBe('allow');
    expect(action(t, 'build', 'external_directory', '/etc/*')).toBe('ask');
    expect(action(t, 'explore', 'external_directory', '/etc/*')).toBe('ask');
    expect(action(t, 'build', 'read', '.env')).toBe('ask');
    expect(action(t, 'build', 'read', '.env.example')).toBe('allow');
  });
});

describe('config agents and normalisation', () => {
  it('creates new agents in mode "all" and supports disable', () => {
    const t = new AgentTable({
      config: { agent: { reviewer: { description: 'reviews', prompt: 'p', model: 'anthropic/claude-x' }, explore: { disable: true } } },
      paths,
      skillDirs: [],
    });
    expect(t.get('reviewer')).toMatchObject({ mode: 'all', native: false, description: 'reviews', model: { providerID: 'anthropic', modelID: 'claude-x' } });
    expect(t.get('explore')).toBeUndefined();
  });

  it('converts deprecated tools to permissions, maxSteps to steps, unknown keys to options', () => {
    const n = normalizeAgentConfig({ tools: { write: false, bash: true }, maxSteps: 7, permission: { bash: 'ask' }, options: { a: 1 }, custom: 'x' });
    expect(n.permission).toEqual({ edit: 'deny', bash: 'ask' });
    expect(n.steps).toBe(7);
    expect(n.options).toEqual({ a: 1, custom: 'x' });
    const t = new AgentTable({ config: { agent: { build: { options: { b: { c: 1 } }, steps: 3 } } }, paths, skillDirs: [] });
    expect(t.get('build')).toMatchObject({ steps: 3, options: { b: { c: 1 } } });
  });

  it('parseModel splits at the first slash only', () => {
    expect(parseModel('openrouter/anthropic/claude')).toEqual({ providerID: 'openrouter', modelID: 'anthropic/claude' });
  });

  it('derives subagent session permissions from the parent session', () => {
    const t = table();
    const general = t.get('general');
    if (!general) throw new Error('general');
    const parent = [
      { permission: 'edit', pattern: 'x', action: 'deny' as const },
      { permission: 'bash', pattern: '*', action: 'allow' as const },
      { permission: 'external_directory', pattern: '/a/*', action: 'allow' as const },
    ];
    expect(AgentTable.subagentSessionPermission({ parentSessionPermission: parent, subagent: general })).toEqual([
      { permission: 'edit', pattern: 'x', action: 'deny' },
      { permission: 'external_directory', pattern: '/a/*', action: 'allow' },
      // general's own rules mention neither task nor (via deny) todowrite? it lists todowrite, so only task is added
      { permission: 'task', pattern: '*', action: 'deny' },
    ]);
  });
});

const sealed = path.resolve(import.meta.dirname ?? '.', '../../../astra-parity/capture/out/_config/sealed-config.main.json');
(existsSync(sealed) ? describe : describe.skip)('the real sealed config captured from the old harness', () => {
  const config = existsSync(sealed) ? (JSON.parse(readFileSync(sealed, 'utf8')) as AgentConfigSource) : {};
  const t = new AgentTable({ config, paths, skillDirs: ['/opt/resources/skills/motion'] });

  it('has the 48 agents, all pinned to the planner/default model', () => {
    expect(Object.keys(config.agent ?? {})).toHaveLength(48);
    for (const name of Object.keys(config.agent ?? {})) expect(t.get(name)?.model?.providerID, name).toBe('deepseek');
  });

  it('hides exactly the tools the old harness hid from the model for build and answer', () => {
    const tools = ['bash', 'read', 'glob', 'grep', 'edit', 'write', 'task', 'todowrite', 'skill', 'webfetch', 'question', 'apply_patch'];
    expect([...disabledTools(tools, t.get('build')?.permission ?? [])].sort()).toEqual(['question', 'webfetch']);
    expect([...disabledTools(tools, t.get('answer')?.permission ?? [])].sort()).toEqual(['apply_patch', 'bash', 'edit', 'question', 'webfetch', 'write']);
    expect([...disabledTools(tools, t.get('build-web-dual-web')?.permission ?? [])].sort()).toEqual(['question', 'task', 'webfetch']);
    expect([...disabledTools(tools, t.get('design-dual-web')?.permission ?? [])].sort()).toEqual(['bash', 'question', 'task', 'webfetch']);
  });
});
