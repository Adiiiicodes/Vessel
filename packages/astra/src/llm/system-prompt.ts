// The single system string of a step (02 section 2.3), byte-stable across sessions so the provider prefix cache hits.
// Pieces, joined by "\n" in this order: persona (agent prompt, else the provider default), environment block,
// `Instructions from:` blocks, the skills block, then the per-message `system` override.
import { promises as fs } from 'node:fs';
import { posix as path } from 'node:path';
import type { ResolvedConfig } from '../config/index.js';
import { fillText, promptSet, providerSystemPrompt, setText, v1Text } from '../prompts/index.js';
import type { ModelInfo } from './types.js';

// ponytail: instruction paths are container (POSIX) paths even when tests run on Windows, hence `path.posix`.

export interface EnvironmentInput {
  model: ModelInfo;
  /** the instance directory the session runs in */
  directory: string;
  /** git worktree root, "/" when the workspace is not a git repository */
  worktree: string;
  isGit: boolean;
  platform?: string;
  now?: Date;
}

/** `You are powered by...` + `<env>` block. `Today's date` is the only volatile token. */
export function environmentBlock(input: EnvironmentInput): string {
  if (promptSet() === 'astra-v1') {
    return fillText(v1Text('llm/env-block.txt'), {
      modelApiId: input.model.api.id,
      modelId: `${input.model.providerID}/${input.model.api.id}`,
      directory: input.directory,
      worktree: input.worktree,
      git: input.isGit ? 'yes' : 'no',
      platform: input.platform ?? process.platform,
      date: (input.now ?? new Date()).toDateString(),
    });
  }
  return [
    `You are powered by the model named ${input.model.api.id}. The exact model ID is ${input.model.providerID}/${input.model.api.id}`,
    `Here is some useful information about the environment you are running in:`,
    `<env>`,
    `  Working directory: ${input.directory}`,
    `  Workspace root folder: ${input.worktree}`,
    `  Is directory a git repo: ${input.isGit ? 'yes' : 'no'}`,
    `  Platform: ${input.platform ?? process.platform}`,
    `  Today's date: ${(input.now ?? new Date()).toDateString()}`,
    `</env>`,
  ].join('\n');
}

/** Skills preamble + the formatted `<available_skills>` list (formatting is the skills module's job). */
export function skillsBlock(skillsList: string): string {
  return [
    setText(
      'llm/skills-preamble.txt',
      'Skills provide specialized instructions and workflows for specific tasks.\nUse the skill tool to load a skill when a task matches its description.',
    ),
    skillsList,
  ].join('\n');
}

// ---- instruction files ----

/** File access for instruction discovery; tests substitute an in-memory implementation. */
export interface InstructionFs {
  exists(file: string): Promise<boolean>;
  /** file contents, "" when unreadable */
  read(file: string): Promise<string>;
  /** files in `dir` whose name matches the glob `pattern` (`*`, `?`), absolute paths */
  glob(pattern: string, dir: string): Promise<string[]>;
}

const wildcard = (pattern: string): RegExp =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);

export const nodeInstructionFs: InstructionFs = {
  async exists(file) {
    try {
      await fs.access(file);
      return true;
    } catch {
      return false;
    }
  },
  async read(file) {
    try {
      return await fs.readFile(file, 'utf8');
    } catch {
      return '';
    }
  },
  async glob(pattern, dir) {
    try {
      if (!/[*?]/.test(pattern)) {
        const full = path.join(dir, pattern);
        const stat = await fs.stat(full);
        return stat.isFile() ? [full] : [];
      }
      const re = wildcard(pattern);
      const entries = await fs.readdir(dir, { withFileTypes: true });
      return entries.filter((entry) => entry.isFile() && re.test(entry.name)).map((entry) => path.join(dir, entry.name)).sort();
    } catch {
      return [];
    }
  },
};

export interface InstructionsInput {
  config: Pick<ResolvedConfig, 'instructions'>;
  /** `~/.config/astra` */
  globalConfigDir: string;
  home: string;
  fs?: InstructionFs;
  /** fetches `http(s)://` instruction entries (5 s timeout in the default) */
  fetchText?: (url: string) => Promise<string>;
  /** skip the global `~/.claude/CLAUDE.md` candidate (the host never sets it) */
  disableClaudeCodePrompt?: boolean;
}

async function defaultFetchText(url: string): Promise<string> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return res.ok ? await res.text() : '';
  } catch {
    return '';
  }
}

/**
 * Paths of instruction files in the old discovery order: the first existing global file, then each config
 * `instructions` entry (absolute or `~/` globbed by basename, relative resolved inside the global config dir because
 * project config is never loaded), deduplicated.
 */
export async function instructionPaths(input: InstructionsInput): Promise<string[]> {
  const files = input.fs ?? nodeInstructionFs;
  const found = new Set<string>();

  const globalFiles = [
    path.join(input.globalConfigDir, 'AGENTS.md'),
    ...(input.disableClaudeCodePrompt ? [] : [path.join(input.home, '.claude', 'CLAUDE.md')]),
  ];
  for (const file of globalFiles) {
    if (await files.exists(file)) {
      found.add(path.resolve(file));
      break;
    }
  }

  for (const raw of input.config.instructions ?? []) {
    if (raw.startsWith('https://') || raw.startsWith('http://')) continue;
    const instruction = raw.startsWith('~/') ? path.join(input.home, raw.slice(2)) : raw;
    const absolute = path.isAbsolute(instruction) ? instruction : path.join(input.globalConfigDir, instruction);
    const matches = await files.glob(path.basename(absolute), path.dirname(absolute));
    for (const item of matches) found.add(path.resolve(item));
  }
  return Array.from(found);
}

/** `Instructions from: <path>\n<content>` blocks (empty files are skipped), URLs after the files. */
export async function loadInstructions(input: InstructionsInput): Promise<string[]> {
  const files = input.fs ?? nodeInstructionFs;
  const paths = await instructionPaths(input);
  const urls = (input.config.instructions ?? []).filter((item) => item.startsWith('https://') || item.startsWith('http://'));
  const contents = await Promise.all(paths.map((file) => files.read(file)));
  const fetchText = input.fetchText ?? defaultFetchText;
  const remote = await Promise.all(urls.map((url) => fetchText(url)));
  return [
    ...paths.flatMap((file, i) => (contents[i] ? [`Instructions from: ${file}\n${contents[i]}`] : [])),
    ...urls.flatMap((url, i) => (remote[i] ? [`Instructions from: ${url}\n${remote[i]}`] : [])),
  ];
}

/** The halves of a split workspace (a web + app + backend build): a session rooted in one of them is that lane's. */
const SPLIT_HALVES = ['website', 'mobile-app', 'backend'] as const;
/** Instruction files that only describe UI: the backend lane's session has no use for them. */
const UI_ONLY_INSTRUCTIONS = ['/ui-ux-design/SKILL.md', '/GENERATED-ASSETS.md', '/DESIGN.md', '/tokens.json'];

/**
 * Lane-scoped instructions (cost-quality round 13, package 1 step D). The config lists every workspace root's `CONTRACT.md` for every session, so each lane of a split workspace read
 * the other halves' contracts on every step. A session rooted in `/app/website`, `/app/mobile-app` or `/app/backend`, in a workspace whose API contract is frozen
 * (`/app/shared-design/API-CONTRACT.md` exists: the backend then has a lane of its own), keeps only its own half's `CONTRACT.md`; the backend lane also drops the UI-only files.
 * Any other session (a single app or site, an unsplit dual, a repair rooted at `/app`) keeps the whole list, as before. The scope follows the session's directory, which a repair, finish
 * or polish turn that resumes the lane shares, so a resumed turn sees the same list and the prefix freeze finds no new instruction file to append.
 */
export async function scopeInstructions(input: InstructionsInput, directory: string): Promise<InstructionsInput> {
  const dir = path.normalize(directory).replace(/\/+$/, '');
  const half = SPLIT_HALVES.find((h) => dir === `/app/${h}`);
  if (!half) return input;
  if (!(await (input.fs ?? nodeInstructionFs).exists('/app/shared-design/API-CONTRACT.md'))) return input;
  const entries = (input.config.instructions ?? []).filter((entry) => {
    const contract = /^\/app\/(website|mobile-app|backend|web)\/CONTRACT\.md$/.exec(entry);
    if (contract) return contract[1] === half;
    return !(half === 'backend' && UI_ONLY_INSTRUCTIONS.some((suffix) => entry.endsWith(suffix)));
  });
  return { ...input, config: { ...input.config, instructions: entries } };
}

// ---- assembly ----

export interface SystemPromptInput {
  model: ModelInfo;
  /** `agent.prompt`; when absent the provider default persona is used */
  agentPrompt?: string | undefined;
  /** environment block, instruction blocks, skills block ... in that order (empty entries are dropped) */
  blocks: (string | undefined)[];
  /** per-message `system` override of the user message */
  userSystem?: string | undefined;
}

/** `[persona, ...blocks, userSystem].filter(Boolean).join("\n")`. */
export function buildSystemPrompt(input: SystemPromptInput): string {
  const persona = input.agentPrompt ? input.agentPrompt : providerSystemPrompt(input.model.api.id);
  return [persona, ...input.blocks, ...(input.userSystem ? [input.userSystem] : [])].filter((x): x is string => !!x).join('\n');
}

/** Convenience for the main loop: environment + instructions + skills assembled into the final system string. */
export async function assembleSystemPrompt(input: {
  model: ModelInfo;
  agentPrompt?: string | undefined;
  environment: EnvironmentInput;
  instructions: InstructionsInput;
  /** pre-formatted `<available_skills>` block, undefined when the agent cannot use skills */
  skillsList?: string | undefined;
  userSystem?: string | undefined;
}): Promise<string> {
  const instructions = await loadInstructions(await scopeInstructions(input.instructions, input.environment.directory));
  return buildSystemPrompt({
    model: input.model,
    agentPrompt: input.agentPrompt,
    blocks: [environmentBlock(input.environment), ...instructions, input.skillsList === undefined ? undefined : skillsBlock(input.skillsList)],
    userSystem: input.userSystem,
  });
}
