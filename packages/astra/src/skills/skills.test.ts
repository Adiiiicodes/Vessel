import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromConfig } from '../permission/index.js';
import { makeTempDir } from '../tools/__fixtures__/testkit.js';
import {
  SkillCatalog,
  formatSkills,
  parseMarkdown,
  sanitizeFrontmatter,
  skillsSystemPrompt,
} from './index.js';

function skill(root: string, rel: string, frontmatter: string, body = 'Body text.\n'): string {
  const file = path.join(root, rel, 'SKILL.md');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `---\n${frontmatter}\n---\n${body}`);
  return file;
}

function discover(root: string, extra: { paths?: string[] } = {}): SkillCatalog {
  const home = makeTempDir('astra-home-');
  return SkillCatalog.discover({ directory: root, worktree: root, home, ...extra });
}

describe('frontmatter', () => {
  it('parses name, description and body', () => {
    const parsed = parseMarkdown('---\nname: a\ndescription: does a\n---\nhello\n');
    expect(parsed.data).toEqual({ name: 'a', description: 'does a' });
    expect(parsed.content).toBe('hello\n');
  });

  it('retries values with unquoted colons as block scalars', () => {
    const text = '---\nname: a\ndescription: Use when: editing config\n---\nbody';
    expect(sanitizeFrontmatter(text)).toContain('description: |-\n  Use when: editing config');
    expect(parseMarkdown(text).data).toEqual({ name: 'a', description: 'Use when: editing config' });
  });

  it('leaves quoted values and nested lines alone', () => {
    const text = '---\nname: "a: b"\nlist:\n  - x: y\n---\n';
    expect(sanitizeFrontmatter(text)).toBe(text);
  });
});

describe('SkillCatalog.discover', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('finds SKILL.md files under configured skill paths and records their directories', () => {
    const root = makeTempDir();
    const skills = path.join(root, 'skills');
    skill(skills, 'alpha', 'name: alpha\ndescription: first skill');
    skill(skills, 'deep/beta', 'name: beta\ndescription: second skill');
    skill(skills, '.hidden/gamma', 'name: gamma\ndescription: dot dirs are skipped here');
    const catalog = discover(root, { paths: [skills] });
    expect(catalog.get('alpha')?.description).toBe('first skill');
    expect(catalog.get('alpha')?.content).toBe('Body text.\n');
    expect(catalog.get('alpha')?.location).toBe(path.join(skills, 'alpha', 'SKILL.md'));
    expect(catalog.get('beta')).toBeDefined();
    expect(catalog.get('gamma')).toBeUndefined();
    expect(catalog.dirs()).toEqual([path.join(skills, 'alpha'), path.join(skills, 'deep', 'beta')]);
  });

  it('drops a skill whose frontmatter is not strict YAML, on every discovery (old later-instance list)', () => {
    const root = makeTempDir();
    skill(root, 'skills/ok', 'name: ok\ndescription: fine');
    skill(root, 'skills/bad', 'name: bad\ndescription: Use when: unquoted colon');
    for (let i = 0; i < 2; i++) {
      const catalog = discover(root, { paths: [path.join(root, 'skills')] });
      expect(catalog.all().map((s) => s.name)).toEqual(['ok']);
    }
  });

  it('warns (name, path, error) instead of silently dropping a skill that does not parse', () => {
    const root = makeTempDir();
    const bad = skill(root, 'skills/bad', 'name: bad\ndescription: Use when: unquoted colon');
    const nameless = skill(root, 'skills/nameless', 'description: no name');
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const catalog = discover(root, { paths: [path.join(root, 'skills')] });
    const output = write.mock.calls.map((c) => String(c[0])).join('');
    expect(catalog.all()).toEqual([]);
    expect(catalog.errors.map((e) => e.path)).toEqual([bad, nameless]);
    expect(output).toContain(`astra: skipping skill ${bad}: `);
    expect(output).toContain(`astra: skipping skill ${nameless}: frontmatter has no string \`name\``);
  });

  it('resolves relative paths against the working directory and skips missing ones', () => {
    const root = makeTempDir();
    skill(root, 'local/one', 'name: one\ndescription: d');
    const catalog = discover(root, { paths: ['local', 'does-not-exist'] });
    expect(catalog.get('one')).toBeDefined();
  });

  it('scans .claude/.agents skills in the home directory and up the tree to the worktree', () => {
    const root = makeTempDir();
    const home = makeTempDir('astra-home-');
    skill(path.join(home, '.claude', 'skills'), 'global-one', 'name: global-one\ndescription: g');
    skill(path.join(root, '.agents', 'skills'), 'project-one', 'name: project-one\ndescription: p');
    const catalog = SkillCatalog.discover({ directory: root, worktree: root, home });
    expect(catalog.get('global-one')).toBeDefined();
    expect(catalog.get('project-one')).toBeDefined();
    const without = SkillCatalog.discover({ directory: root, worktree: root, home, disableExternalSkills: true });
    expect(without.get('global-one')).toBeUndefined();
    const noClaude = SkillCatalog.discover({ directory: root, worktree: root, home, disableClaudeCodeSkills: true });
    expect(noClaude.get('global-one')).toBeUndefined();
    expect(noClaude.get('project-one')).toBeDefined();
  });

  it('later discoveries override earlier ones and files without a name are ignored', () => {
    const root = makeTempDir();
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    skill(a, 'x', 'name: same\ndescription: from a');
    skill(b, 'x', 'name: same\ndescription: from b');
    skill(b, 'y', 'description: no name');
    const catalog = discover(root, { paths: [a, b] });
    expect(catalog.get('same')?.description).toBe('from b');
    expect(catalog.all().map((s) => s.name).sort()).toEqual(['same']);
  });

  it('keeps skills without a description but leaves them out of the prompt list', () => {
    const root = makeTempDir();
    skill(root, 's', 'name: quiet');
    const catalog = discover(root, { paths: [root] });
    expect(catalog.get('quiet')).toBeDefined();
    expect(formatSkills(catalog.available(), { verbose: true })).not.toContain('quiet');
  });

  it('ships no built-in skill', () => {
    expect(discover(makeTempDir()).all()).toEqual([]);
  });

  it('reports a clear error for an unknown skill', () => {
    const root = makeTempDir();
    skill(root, 'b', 'name: bbb\ndescription: d');
    skill(root, 'a', 'name: aaa\ndescription: d');
    const catalog = SkillCatalog.discover({ directory: root, worktree: root, home: makeTempDir(), paths: [root] });
    expect(() => catalog.require('zzz')).toThrow('Skill "zzz" not found. Available skills: aaa, bbb');
    expect(() => SkillCatalog.discover({ directory: root, worktree: root, home: makeTempDir() }).require('x')).toThrow(
      'Skill "x" not found. Available skills: none',
    );
  });
});

describe('skills prompt text', () => {
  const root = makeTempDir();
  skill(root, 'b-skill', 'name: b-skill\ndescription: B things');
  skill(root, 'a-skill', 'name: a-skill\ndescription: A things');
  const catalog = SkillCatalog.discover({ directory: root, worktree: root, home: makeTempDir(), paths: [root] });

  it('lists skills alphabetically as XML with escaped locations', () => {
    const text = skillsSystemPrompt(catalog, fromConfig({ '*': 'allow' }));
    expect(text?.startsWith('Skills provide specialized instructions and workflows for specific tasks.\nUse the skill tool to load a skill when a task matches its description.\n<available_skills>\n')).toBe(true);
    const names = [...(text ?? '').matchAll(/<name>(.*)<\/name>/g)].map((m) => m[1]);
    expect(names).toEqual(['a-skill', 'b-skill']);
    expect(text).not.toContain('built-in');
    expect(text).toContain(`  <skill>\n    <name>a-skill</name>\n    <description>A things</description>\n    <location>${path.join(root, 'a-skill', 'SKILL.md')}</location>\n  </skill>`);
    expect(text?.endsWith('</available_skills>')).toBe(true);
  });

  it('drops skills the agent denies by name, and everything when skill is denied outright', () => {
    const scoped = skillsSystemPrompt(catalog, fromConfig({ '*': 'allow', skill: { 'b-skill': 'deny' } }));
    expect(scoped).toContain('a-skill');
    expect(scoped).not.toContain('b-skill');
    expect(skillsSystemPrompt(catalog, fromConfig({ skill: 'deny' }))).toBeUndefined();
  });

  it('says so when no skill is available to the agent', () => {
    const rules = fromConfig({ skill: { '*': 'allow', 'a-skill': 'deny', 'b-skill': 'deny' } });
    expect(skillsSystemPrompt(catalog, rules)).toContain('No skills are currently available.');
  });

  it('formats the compact list', () => {
    expect(formatSkills(catalog.available(), { verbose: false })).toBe(
      ['## Available Skills', '- **a-skill**: A things', '- **b-skill**: B things'].join('\n'),
    );
  });
});
