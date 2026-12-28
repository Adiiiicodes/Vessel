import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTwoFilesPatch, diffLines } from 'diff';
import type { ToolContext } from './types.js';

/** Where the tools keep their scratch output. The names show up in model-visible text, so they live in one place. */
export interface ToolPaths {
  /** the harness data dir (plans, tool output) */
  dataDir: string;
  /** the temp dir named in the bash description */
  tmpDir: string;
  /** full output of truncated tool results; readable by every agent through an external_directory allow */
  toolOutputDir: string;
}

export function defaultToolPaths(env: NodeJS.ProcessEnv = process.env): ToolPaths {
  const data = env['XDG_DATA_HOME'] ?? path.join(os.homedir(), '.local', 'share');
  const dataDir = path.join(data, 'astra');
  return { tmpDir: path.join(os.tmpdir(), 'astra'), dataDir, toolOutputDir: path.join(dataDir, 'tool-output') };
}

/** The glob external_directory rules use for the tool-output dir. */
export const toolOutputGlob = (paths: ToolPaths): string => path.join(paths.toolOutputDir, '*');

/** path.resolve + realpath; a missing path resolves lexically. */
export function resolveReal(p: string): string {
  const resolved = path.resolve(p);
  try {
    return realpathSync(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return resolved;
    throw error;
  }
}

/** `child` is `parent` or lies under it. */
export function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

/** Inside the working directory, or inside the worktree (which never counts when it is the filesystem root). */
export function containsPath(filepath: string, ctx: { directory: string; worktree: string }): boolean {
  if (contains(ctx.directory, filepath)) return true;
  if (ctx.worktree === '/') return false;
  return contains(ctx.worktree, filepath);
}

/**
 * Asks `external_directory` when the target lies outside the instance. Returns true when it had to ask.
 * `kind: "directory"` asks for the directory itself, otherwise for the file's parent.
 */
export async function assertExternalDirectory(
  ctx: ToolContext,
  target: string | undefined,
  options: { bypass?: boolean; kind?: 'file' | 'directory' } = {},
): Promise<boolean> {
  if (!target || options.bypass) return false;
  if (containsPath(target, ctx)) return false;
  const dir = options.kind === 'directory' ? target : path.dirname(target);
  const glob = path.join(dir, '*').replaceAll('\\', '/');
  await ctx.ask({
    permission: 'external_directory',
    patterns: [glob],
    always: [glob],
    metadata: { filepath: target, parentDir: dir },
  });
  return true;
}

const BOM = '﻿';

export function splitBom(text: string): { bom: boolean; text: string } {
  return text.charCodeAt(0) === 0xfeff ? { bom: true, text: text.slice(1) } : { bom: false, text };
}

export function joinBom(text: string, bom: boolean): string {
  const stripped = splitBom(text).text;
  return bom ? BOM + stripped : stripped;
}

/** Reads a file as UTF-8 keeping the BOM information. */
export function decodeWithBom(bytes: Buffer): { bom: boolean; text: string } {
  // Buffer#toString keeps a leading BOM as U+FEFF, which splitBom then strips and reports
  return splitBom(bytes.toString('utf8'));
}

/** Strips the common leading indentation from the diff body lines so previews stay small. */
export function trimDiff(diff: string): string {
  const lines = diff.split('\n');
  const isContent = (line: string): boolean =>
    (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) && !line.startsWith('---') && !line.startsWith('+++');
  const contentLines = lines.filter(isContent);
  if (contentLines.length === 0) return diff;

  let min = Infinity;
  for (const line of contentLines) {
    const content = line.slice(1);
    if (content.trim().length > 0) {
      const match = /^(\s*)/.exec(content);
      if (match?.[1] !== undefined) min = Math.min(min, match[1].length);
    }
  }
  if (min === Infinity || min === 0) return diff;
  return lines
    .map((line) => (isContent(line) ? line[0] + line.slice(1).slice(min) : line))
    .join('\n');
}

export function makePatch(filePath: string, before: string, after: string): string {
  return trimDiff(createTwoFilesPatch(filePath, filePath, before, after));
}

export function countChanges(before: string, after: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const change of diffLines(before, after)) {
    if (change.added) additions += change.count || 0;
    if (change.removed) deletions += change.count || 0;
  }
  return { additions, deletions };
}
