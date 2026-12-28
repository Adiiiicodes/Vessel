import { describe, expect, it } from 'vitest';
import { assembleSystemPrompt, scopeInstructions, type InstructionFs } from './system-prompt.js';
import type { ModelInfo } from './types.js';

// Lane-scoped instructions (cost-quality round 13, package 1 step D): a lane of a split workspace with a frozen API contract reads only its own half's CONTRACT.md.

const model = { providerID: 'anthropic', id: 'claude-sonnet-5-5', api: { id: 'claude-sonnet-5-5', npm: '' } } as ModelInfo;
const LIST = [
  '/opt/resources/skills/ui-ux-design/SKILL.md', '/opt/resources/GENERATED-ASSETS.md', '/opt/resources/SECURITY.md',
  '/app/CONTRACT.md', '/app/website/CONTRACT.md', '/app/backend/CONTRACT.md', '/app/mobile-app/CONTRACT.md', '/app/web/CONTRACT.md',
  '/app/shared-design/DESIGN.md', '/app/shared-design/tokens.json',
];
const FROZEN = '/app/shared-design/API-CONTRACT.md';

function memoryFs(files: string[]): InstructionFs {
  return {
    exists: (file) => Promise.resolve(files.includes(file)),
    read: (file) => Promise.resolve(files.includes(file) ? `text of ${file}` : ''),
    glob: (pattern, dir) => Promise.resolve(files.filter((f) => f === `${dir}/${pattern}`)),
  };
}
const input = (files: string[]): Parameters<typeof scopeInstructions>[0] => ({ config: { instructions: LIST }, globalConfigDir: '/cfg', home: '/home', fs: memoryFs(files) });
const kept = async (directory: string, files: string[]): Promise<string[]> => (await scopeInstructions(input(files), directory)).config.instructions ?? [];

describe('scopeInstructions', () => {
  const ALL = [...LIST, FROZEN];

  it('a lane keeps its own half\'s CONTRACT.md and not the other halves\'', async () => {
    expect(await kept('/app/website', ALL)).toEqual(LIST.filter((p) => !['/app/backend/CONTRACT.md', '/app/mobile-app/CONTRACT.md', '/app/web/CONTRACT.md'].includes(p)));
    expect(await kept('/app/mobile-app', ALL)).toEqual(LIST.filter((p) => !['/app/website/CONTRACT.md', '/app/backend/CONTRACT.md', '/app/web/CONTRACT.md'].includes(p)));
  });

  it('the backend lane also drops the UI-only files, and keeps the security rules and its own contract', async () => {
    const backend = await kept('/app/backend', ALL);
    expect(backend).toEqual(['/opt/resources/SECURITY.md', '/app/CONTRACT.md', '/app/backend/CONTRACT.md']);
  });

  it('keeps the whole list for a session that is not one lane of a frozen split workspace', async () => {
    expect(await kept('/app', ALL)).toEqual(LIST); // a single app, a single site, a repair rooted at /app
    expect(await kept('/app/web', ALL)).toEqual(LIST);
    expect(await kept('/app/website', LIST)).toEqual(LIST); // no frozen contract: the website still owns the backend
    expect(await kept('/app/backend/', LIST)).toEqual(LIST);
  });

  it('a turn that resumes a lane (same directory) sees the same list, so no instruction file is new to the session', async () => {
    const first = await kept('/app/website', ALL);
    const resumed = await kept('/app/website', ALL);
    expect(resumed).toEqual(first);
    expect(first.every((p) => LIST.includes(p))).toBe(true);
  });

  it('the system prompt of a lane holds only its own contract', async () => {
    const files = ALL;
    const system = await assembleSystemPrompt({
      model, agentPrompt: 'PERSONA', environment: { model, directory: '/app/backend', worktree: '/', isGit: false, platform: 'linux', now: new Date('2026-11-13') },
      instructions: input(files),
    });
    expect(system).toContain('Instructions from: /app/backend/CONTRACT.md');
    expect(system).not.toContain('/app/website/CONTRACT.md');
    expect(system).not.toContain('/app/mobile-app/CONTRACT.md');
    expect(system).not.toContain('DESIGN.md');
    expect(system).not.toContain('ui-ux-design');
    const web = await assembleSystemPrompt({
      model, agentPrompt: 'PERSONA', environment: { model, directory: '/app/website', worktree: '/', isGit: false, platform: 'linux', now: new Date('2026-11-13') },
      instructions: input(files),
    });
    expect(web).toContain('Instructions from: /app/website/CONTRACT.md');
    expect(web).toContain('Instructions from: /app/shared-design/DESIGN.md');
    expect(web).not.toContain('/app/backend/CONTRACT.md');
  });
});
