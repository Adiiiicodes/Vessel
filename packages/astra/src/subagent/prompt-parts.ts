// `SessionPrompt.resolvePromptParts`: the task prompt becomes one text part plus a file part for every `@path` that
// exists (relative paths resolve against the WORKTREE, which is "/" for a non-git workspace: a quirk kept on
// purpose) or an agent part for every `@name` that is a known agent.
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PromptInput } from '../server/schemas.js';

export type PromptParts = PromptInput['parts'];

/** `ConfigMarkdown.FILE_REGEX` */
const FILE_REGEX = /(?<![\w`])@(\.?[^\s`,.]*(?:\.[^\s`,.]+)*)/g;

export interface PromptPartsDeps {
  worktree: string;
  /** undefined when the path does not exist */
  stat(filepath: string): Promise<{ isDirectory: boolean } | undefined>;
  agent(name: string): { name: string } | undefined;
}

export async function resolvePromptParts(template: string, deps: PromptPartsDeps): Promise<PromptParts> {
  const parts: PromptParts = [{ type: 'text', text: template }];
  const seen = new Set<string>();
  for (const match of template.matchAll(FILE_REGEX)) {
    const name = match[1];
    if (!name) continue;
    if (seen.has(name)) continue;
    seen.add(name);

    const filepath = name.startsWith('~/') ? path.join(os.homedir(), name.slice(2)) : path.resolve(deps.worktree, name);
    const info = await deps.stat(filepath).catch(() => undefined);
    if (!info) {
      const found = deps.agent(name);
      if (found) parts.push({ type: 'agent', name: found.name });
      continue;
    }
    parts.push({
      type: 'file',
      url: pathToFileURL(filepath).href,
      filename: name,
      mime: info.isDirectory ? 'application/x-directory' : 'text/plain',
    });
  }
  return parts;
}
