import { describe, expect, it } from 'vitest';
import { TEXTS } from '../prompts/index.js';
import {
  assembleSystemPrompt,
  buildSystemPrompt,
  environmentBlock,
  instructionPaths,
  loadInstructions,
  skillsBlock,
  type InstructionFs,
  type ModelInfo,
} from './index.js';

const model = (providerID: string, id: string): ModelInfo => ({ providerID, id, api: { id, npm: '' } }) as ModelInfo;

function memoryFs(files: Record<string, string>): InstructionFs {
  return {
    exists: (file) => Promise.resolve(file in files),
    read: (file) => Promise.resolve(files[file] ?? ''),
    glob: (pattern, dir) => {
      const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`);
      return Promise.resolve(Object.keys(files).filter((f) => f.startsWith(`${dir}/`) && re.test(f.slice(dir.length + 1))).sort());
    },
  };
}

describe('environmentBlock', () => {
  it('renders the captured env text', () => {
    const text = environmentBlock({ model: model('deepseek', 'deepseek-v4-pro'), directory: '/app', worktree: '/', isGit: false, platform: 'linux', now: new Date(2026, 9, 15) });
    expect(text).toBe(
      [
        'You are powered by the model named deepseek-v4-pro. The exact model ID is deepseek/deepseek-v4-pro',
        'Here is some useful information about the environment you are running in:',
        '<env>',
        '  Working directory: /app',
        '  Workspace root folder: /',
        '  Is directory a git repo: no',
        '  Platform: linux',
        "  Today's date: Thu Oct 15 2026",
        '</env>',
      ].join('\n'),
    );
  });
});

describe('persona selection', () => {
  const blocks = ['ENV'];
  it('uses the agent prompt when set, else the provider default by model id', () => {
    expect(buildSystemPrompt({ model: model('deepseek', 'deepseek-v4-pro'), agentPrompt: 'PERSONA', blocks })).toBe('PERSONA\nENV');
    expect(buildSystemPrompt({ model: model('deepseek', 'deepseek-v4-pro'), blocks })).toBe(`${TEXTS['session/default.txt']}\nENV`);
    expect(buildSystemPrompt({ model: model('moonshot', 'kimi-k3'), blocks })).toBe(`${TEXTS['session/kimi.txt']}\nENV`);
    expect(buildSystemPrompt({ model: model('anthropic', 'claude-sonnet-5-5'), blocks })).toBe(`${TEXTS['session/anthropic.txt']}\nENV`);
    expect(buildSystemPrompt({ model: model('openai', 'gpt-6.1-sol'), blocks })).toBe(`${TEXTS['session/gpt.txt']}\nENV`);
  });

  it('drops empty blocks and appends the per-message system override last', () => {
    expect(buildSystemPrompt({ model: model('x', 'y'), agentPrompt: 'P', blocks: ['A', undefined, '', 'B'], userSystem: 'U' })).toBe('P\nA\nB\nU');
  });
});

describe('instruction files', () => {
  const files = { '/opt/a/SKILL.md': 'alpha\n', '/opt/b.md': 'beta', '/opt/empty.md': '', '/root/.config/astra/AGENTS.md': 'global agents', '/root/.claude/CLAUDE.md': 'claude' };
  const input = { globalConfigDir: '/root/.config/astra', home: '/root', fs: memoryFs(files) };

  it('keeps config order, resolves globs, dedupes and skips missing or empty files', async () => {
    const config = { instructions: ['/opt/a/SKILL.md', '/opt/*.md', '/opt/missing.md', '/opt/b.md'] };
    expect(await instructionPaths({ ...input, config })).toEqual(['/root/.config/astra/AGENTS.md', '/opt/a/SKILL.md', '/opt/b.md', '/opt/empty.md']);
    expect(await loadInstructions({ ...input, config })).toEqual([
      'Instructions from: /root/.config/astra/AGENTS.md\nglobal agents',
      'Instructions from: /opt/a/SKILL.md\nalpha\n',
      'Instructions from: /opt/b.md\nbeta',
    ]);
  });

  it('prefers the global AGENTS.md over ~/.claude/CLAUDE.md, which can be disabled', async () => {
    expect(await instructionPaths({ ...input, config: {} })).toEqual(['/root/.config/astra/AGENTS.md']);
    const onlyClaude = { ...input, fs: memoryFs({ '/root/.claude/CLAUDE.md': 'claude' }) };
    expect(await instructionPaths({ ...onlyClaude, config: {} })).toEqual(['/root/.claude/CLAUDE.md']);
    expect(await instructionPaths({ ...onlyClaude, config: {}, disableClaudeCodePrompt: true })).toEqual([]);
  });

  it('expands ~/ and resolves relative entries inside the global config dir; fetches URLs after files', async () => {
    const fs = memoryFs({ '/root/notes.md': 'home notes', '/root/.config/astra/rules/r.md': 'rule' });
    const config = { instructions: ['~/notes.md', 'rules/*.md', 'https://example.com/x.md'] };
    const out = await loadInstructions({ ...input, fs, config, fetchText: (url) => Promise.resolve(`remote ${url}`) });
    expect(out).toEqual(['Instructions from: /root/notes.md\nhome notes', 'Instructions from: /root/.config/astra/rules/r.md\nrule', 'Instructions from: https://example.com/x.md\nremote https://example.com/x.md']);
  });
});

describe('assembleSystemPrompt', () => {
  it('orders persona, env, instructions, skills and is stable between calls', async () => {
    const args = {
      model: model('deepseek', 'deepseek-v4-pro'),
      agentPrompt: 'PERSONA',
      environment: { model: model('deepseek', 'deepseek-v4-pro'), directory: '/app', worktree: '/', isGit: true, platform: 'linux', now: new Date(2026, 0, 2) },
      instructions: { config: { instructions: ['/opt/a.md'] }, globalConfigDir: '/g', home: '/h', fs: memoryFs({ '/opt/a.md': 'A' }) },
      skillsList: '<available_skills>\n</available_skills>',
      userSystem: 'USER',
    };
    const first = await assembleSystemPrompt(args);
    expect(first).toBe(await assembleSystemPrompt(args));
    expect(first.startsWith('PERSONA\nYou are powered by the model named deepseek-v4-pro')).toBe(true);
    expect(first).toContain('  Is directory a git repo: yes\n');
    expect(first.endsWith(`</env>\nInstructions from: /opt/a.md\nA\n${skillsBlock('<available_skills>\n</available_skills>')}\nUSER`)).toBe(true);
    expect(skillsBlock('X')).toBe('Skills provide specialized instructions and workflows for specific tasks.\nUse the skill tool to load a skill when a task matches its description.\nX');
  });
});
