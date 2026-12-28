import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import matter from 'gray-matter';
import { disabledTools, evaluate, type PermissionRuleset } from '../permission/index.js';

/**
 * Skill discovery. Skills are `SKILL.md` files with YAML frontmatter (`name`, `description`) found in:
 *  1. `~/.claude/skills` and `~/.agents/skills`, then `.claude/` and `.agents/` directories between the working
 *     directory and the worktree root (the project-level scan is not affected by project-config switches);
 *  2. config directories (`{skill,skills}/**`), when the host passes any;
 *  3. every directory listed in the config's `skills.paths` (`**\/SKILL.md`).
 * Later discoveries override earlier ones with the same name. One skill ships inside the harness.
 */

export interface SkillInfo {
  name: string;
  description?: string | undefined;
  location: string;
  content: string;
}

export interface SkillError {
  path: string;
  message: string;
}

/** Other coding agents accept unquoted colons in frontmatter values; retry those as block scalars. */
export function sanitizeFrontmatter(content: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  const frontmatter = match?.[1];
  if (frontmatter === undefined) return content;
  const result = frontmatter.split(/\r?\n/).flatMap((line) => {
    if (line.trim().startsWith('#') || line.trim() === '' || /^\s+/.test(line)) return [line];
    const entry = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (!entry) return [line];
    const key = entry[1] ?? '';
    const value = (entry[2] ?? '').trim();
    if (value === '' || value === '>' || value === '|' || value.startsWith('"') || value.startsWith("'")) return [line];
    if (!value.includes(':')) return [line];
    return [`${key}: |-`, `  ${value}`];
  });
  return content.replace(frontmatter, () => result.join('\n'));
}

export function parseMarkdown(content: string): { data: Record<string, unknown>; content: string } {
  try {
    const parsed = matter(content);
    return { data: parsed.data as Record<string, unknown>, content: parsed.content };
  } catch {
    const parsed = matter(sanitizeFrontmatter(content));
    return { data: parsed.data as Record<string, unknown>, content: parsed.content };
  }
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Every SKILL.md under `root` (optionally only below the given subdirectories), following symlinks. */
function scanSkillFiles(root: string, options: { subdirs?: string[]; dot: boolean }): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const walk = (dir: string): void => {
    let real: string;
    try {
      real = realpathSync(dir);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (!options.dot && name.startsWith('.')) continue;
      const full = path.join(dir, name);
      let info;
      try {
        info = statSync(full);
      } catch {
        continue;
      }
      if (info.isDirectory()) walk(full);
      else if (info.isFile() && name === 'SKILL.md') found.push(full);
    }
  };
  if (options.subdirs) {
    for (const sub of options.subdirs) {
      const dir = path.join(root, sub);
      if (isDir(dir)) walk(dir);
    }
  } else {
    walk(root);
  }
  return found;
}

export interface SkillDiscoveryOptions {
  /** the instance working directory and worktree root */
  directory: string;
  worktree: string;
  /** `skills.paths` from the sealed config (absolute, `~/` or relative to `directory`) */
  paths?: string[];
  /** config directories to scan for `{skill,skills}/**\/SKILL.md` */
  configDirs?: string[];
  home?: string;
  disableExternalSkills?: boolean;
  disableClaudeCodeSkills?: boolean;
}

/** `.claude` / `.agents` directories from `start` up to (and including) `stop`. */
function upDirs(targets: string[], start: string, stop: string): string[] {
  const result: string[] = [];
  let current = start;
  for (;;) {
    for (const target of targets) {
      const candidate = path.join(current, target);
      if (isDir(candidate)) result.push(candidate);
    }
    if (current === stop) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return result;
}

export class SkillCatalog {
  readonly errors: SkillError[] = [];
  private readonly skills = new Map<string, SkillInfo>();
  private readonly directories = new Set<string>();

  private constructor() {}

  static discover(options: SkillDiscoveryOptions): SkillCatalog {
    const catalog = new SkillCatalog();
    const home = options.home ?? os.homedir();
    const matches = new Set<string>();
    const scan = (files: string[]): void => {
      for (const file of files) {
        matches.add(file);
        catalog.directories.add(path.dirname(file));
      }
    };

    if (!options.disableExternalSkills) {
      const externalDirs = options.disableClaudeCodeSkills ? ['.agents'] : ['.claude', '.agents'];
      for (const dir of externalDirs) {
        const root = path.join(home, dir);
        if (isDir(root)) scan(scanSkillFiles(root, { subdirs: ['skills'], dot: true }));
      }
      for (const root of upDirs(externalDirs, options.directory, options.worktree)) {
        scan(scanSkillFiles(root, { subdirs: ['skills'], dot: true }));
      }
    }

    for (const dir of options.configDirs ?? []) scan(scanSkillFiles(dir, { subdirs: ['skill', 'skills'], dot: false }));

    for (const item of options.paths ?? []) {
      const expanded = item.startsWith('~/') ? path.join(home, item.slice(2)) : item;
      const dir = path.isAbsolute(expanded) ? expanded : path.join(options.directory, expanded);
      if (!isDir(dir)) continue; // a missing skill path is skipped
      scan(scanSkillFiles(dir, { dot: false }));
    }

    for (const file of matches) catalog.load(file);
    return catalog;
  }

  private load(file: string): void {
    let parsed: { data: Record<string, unknown>; content: string };
    try {
      // Strict YAML only. The old harness (gray-matter cache poisoned by the first failed parse, see 06-parity-report
      // "Skills list") loaded a skill with invalid-YAML frontmatter only in the first directory instance after boot
      // and silently dropped it in every later one. Astra drops it always: deterministic, and the list the old
      // harness showed every later instance. The `{}` options bypass gray-matter's content cache.
      const strict = matter(readFileSync(file, 'utf8'), {});
      parsed = { data: strict.data as Record<string, unknown>, content: strict.content };
    } catch (err) {
      this.drop(file, err instanceof Error ? err.message : String(err));
      return;
    }
    const { name, description } = parsed.data;
    if (typeof name !== 'string') return this.drop(file, 'frontmatter has no string `name`');
    if (description !== undefined && typeof description !== 'string') return this.drop(file, '`description` is not a string');
    this.skills.set(name, { name, description, location: file, content: parsed.content });
  }

  /** A dropped skill is recorded and warned about on stderr (the old harness dropped it silently). */
  private drop(file: string, message: string): void {
    this.errors.push({ path: file, message });
    process.stderr.write(`astra: skipping skill ${file}: ${message.split('\n')[0]}\n`);
  }

  get(name: string): SkillInfo | undefined {
    return this.skills.get(name);
  }

  /** @throws `Skill "<name>" not found. Available skills: a, b` */
  require(name: string): SkillInfo {
    const found = this.skills.get(name);
    if (found) return found;
    const available = [...this.skills.keys()].sort();
    throw new Error(`Skill "${name}" not found. Available skills: ${available.join(', ') || 'none'}`);
  }

  all(): SkillInfo[] {
    return [...this.skills.values()];
  }

  /** Directories that hold skills (in scan order); agents may read from them without an external_directory ask. */
  dirs(): string[] {
    return [...this.directories];
  }

  /** Skills sorted by name, without those the agent's rules deny. */
  available(permission?: PermissionRuleset): SkillInfo[] {
    const list = this.all().sort((a, b) => a.name.localeCompare(b.name));
    if (!permission) return list;
    return list.filter((skill) => evaluate('skill', skill.name, permission).action !== 'deny');
  }
}

const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

/** The skill list as XML (verbose, used in the system prompt) or a markdown bullet list. */
export function formatSkills(list: SkillInfo[], options: { verbose: boolean }): string {
  const described = list.filter((skill) => skill.description !== undefined);
  if (described.length === 0) return 'No skills are currently available.';
  const sorted = described.sort((a, b) => a.name.localeCompare(b.name));
  if (options.verbose) {
    return [
      '<available_skills>',
      ...sorted.flatMap((skill) => [
        '  <skill>',
        `    <name>${skill.name}</name>`,
        `    <description>${skill.description}</description>`,
        `    <location>${escapeHtml(skill.location)}</location>`,
        '  </skill>',
      ]),
      '</available_skills>',
    ].join('\n');
  }
  return ['## Available Skills', ...sorted.map((skill) => `- **${skill.name}**: ${skill.description}`)].join('\n');
}

/**
 * The skills block of the system prompt for an agent, or undefined when the agent cannot use the skill tool at
 * all (a `skill: deny` for `*`). Individual `skill: { name: deny }` rules only drop those entries.
 */
export function skillsSystemPrompt(catalog: SkillCatalog, agentPermission: PermissionRuleset): string | undefined {
  if (disabledTools(['skill'], agentPermission).has('skill')) return undefined;
  const list = catalog.available(agentPermission);
  return [
    'Skills provide specialized instructions and workflows for specific tasks.',
    'Use the skill tool to load a skill when a task matches its description.',
    formatSkills(list, { verbose: true }),
  ].join('\n');
}
