import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ToolMessage } from './types.js';
import type { OutputTruncator } from './truncate.js';
import type { ToolPaths } from './support.js';

export interface SkillInfo {
  name: string;
  description?: string | undefined;
  location: string;
  content: string;
}

/** What the skill tool needs from skill discovery (see ../skills). */
export interface SkillLookup {
  /** throws `Skill "<name>" not found. Available skills: ...` for an unknown name */
  require(name: string): SkillInfo;
}

/** Nested AGENTS.md-style files attached to a read result. */
export interface InstructionResolver {
  resolve(messages: ToolMessage[], filepath: string, messageID: string): Promise<{ filepath: string; content: string }[]>;
}

export interface ToolDeps {
  truncator: OutputTruncator;
  paths: ToolPaths;
  /** ripgrep executable */
  rg: string;
  /** shell used by bash; defaults to $SHELL or bash */
  shell?: string | undefined;
  /** default bash timeout */
  bashDefaultTimeoutMs: number;
  /** `bash.maxTimeoutMs` flag: upper bound for any bash timeout, 0 / unset = no clamp (today's behaviour) */
  bashMaxTimeoutMs?: number;
  /** `tools.failFast` flag: bash refuses a scan that starts at `/`, with the known locations; unset = runs it (today's behaviour) */
  failFast?: boolean;
  /** `tools.cdTrack` flag: the permission scan resolves paths after a `cd` against that directory, not the call's starting one; unset = today's scan */
  trackCd?: boolean;
  /** `invalid.echoCapChars` flag: cap on the malformed input echoed by the `invalid` tool, 0 / unset = whole */
  invalidEchoCapChars?: number;
  skills: SkillLookup;
  instructions: InstructionResolver;
  env: NodeJS.ProcessEnv;
  /** whether `name` is a known agent (task tool validation) */
  hasAgent(name: string): boolean;
}

export const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'CONTEXT.md'];

function loadedPaths(messages: ToolMessage[]): Set<string> {
  const paths = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== 'tool' || part.tool !== 'read' || part.state?.status !== 'completed') continue;
      if (part.state.time?.compacted) continue;
      const loaded = part.state.metadata?.['loaded'];
      if (!Array.isArray(loaded)) continue;
      for (const p of loaded) if (typeof p === 'string') paths.add(p);
    }
  }
  return paths;
}

/**
 * Walks up from a file being read and attaches the nearest instruction files (once per assistant message, never
 * the ones already in the system prompt or already loaded by an earlier uncompacted read).
 * `systemPaths` are the instruction files the system prompt already carries.
 */
export function createInstructionResolver(options: {
  directory: string;
  systemPaths?: () => Promise<Set<string>> | Set<string>;
  files?: string[];
}): InstructionResolver {
  const files = options.files ?? INSTRUCTION_FILES;
  const claims = new Map<string, Set<string>>();
  const find = (dir: string): string | undefined => {
    for (const file of files) {
      const candidate = path.resolve(path.join(dir, file));
      if (existsSync(candidate)) return candidate;
    }
    return undefined;
  };
  return {
    async resolve(messages, filepath, messageID) {
      const system = options.systemPaths ? await options.systemPaths() : new Set<string>();
      const already = loadedPaths(messages);
      const results: { filepath: string; content: string }[] = [];
      const root = path.resolve(options.directory);
      const target = path.resolve(filepath);
      let current = path.dirname(target);

      while (current.startsWith(root) && current !== root) {
        const found = find(current);
        if (!found || found === target || system.has(found) || already.has(found)) {
          current = path.dirname(current);
          continue;
        }
        let set = claims.get(messageID);
        if (!set) {
          set = new Set();
          claims.set(messageID, set);
        }
        if (set.has(found)) {
          current = path.dirname(current);
          continue;
        }
        set.add(found);
        const content = await readFile(found, 'utf8').catch(() => '');
        if (content) results.push({ filepath: found, content: `Instructions from: ${found}\n${content}` });
        current = path.dirname(current);
      }
      return results;
    },
  };
}
