import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promptText } from '../prompts/index.js';
import { replace } from './edit-replace.js';
import { defineParams, defineTool, optBool, str } from './schema.js';
import {
  assertExternalDirectory,
  countChanges,
  decodeWithBom,
  joinBom,
  makePatch,
  resolveReal,
  splitBom,
} from './support.js';
import type { ToolDefinition } from './types.js';

export { replace } from './edit-replace.js';

export const normalizeLineEndings = (text: string): string => text.replaceAll('\r\n', '\n');
const detectLineEnding = (text: string): '\n' | '\r\n' => (text.includes('\r\n') ? '\r\n' : '\n');
const convertToLineEnding = (text: string, ending: '\n' | '\r\n'): string =>
  ending === '\n' ? text : text.replaceAll('\n', '\r\n');

/** One promise chain per file so concurrent edits of the same file apply one after the other. */
const locks = new Map<string, Promise<unknown>>();
export async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const key = resolveReal(file);
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  try {
    return await run;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

export async function writeWithDirs(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

/** One oldString/newString replacement on decoded file text: the file's line endings are kept and a BOM on either side survives. Shared by `edit` and `multiedit`. */
export function applyEdit(source: { bom: boolean; text: string }, oldString: string, newString: string, replaceAll?: boolean): { bom: boolean; text: string } {
  const ending = detectLineEnding(source.text);
  const old = convertToLineEnding(normalizeLineEndings(oldString), ending);
  const replacement = convertToLineEnding(normalizeLineEndings(newString), ending);
  const next = splitBom(replace(source.text, old, replacement, replaceAll));
  return { bom: source.bom || next.bom, text: next.text };
}

const params = defineParams<{ filePath: string; oldString: string; newString: string; replaceAll?: boolean }>({
  filePath: str('The absolute path to the file to modify'),
  oldString: str('The text to replace'),
  newString: str('The text to replace it with (must be different from oldString)'),
  replaceAll: optBool('Replace all occurrences of oldString (default false)'),
});

export const editTool: ToolDefinition = defineTool({
  id: 'edit',
  description: promptText('tools/edit.txt'),
  params,
  async execute(args, ctx) {
    if (!args.filePath) throw new Error('filePath is required');
    if (args.oldString === args.newString) throw new Error('No changes to apply: oldString and newString are identical.');

    const filePath = path.isAbsolute(args.filePath) ? args.filePath : path.join(ctx.directory, args.filePath);
    await assertExternalDirectory(ctx, filePath);

    let diff = '';
    let contentOld = '';
    let contentNew = '';

    await withFileLock(filePath, async () => {
      if (args.oldString === '') {
        // an empty oldString means "create this file" and is only valid when it does not exist yet
        const existed = await stat(filePath).then(
          () => true,
          () => false,
        );
        if (existed) {
          throw new Error(
            'oldString cannot be empty when editing an existing file. Provide the exact text to replace, or use write for an intentional full-file replacement.',
          );
        }
        const next = splitBom(args.newString);
        contentOld = '';
        contentNew = next.text;
        diff = makePatch(filePath, contentOld, contentNew);
        await ctx.ask({
          permission: 'edit',
          patterns: [path.relative(ctx.worktree, filePath)],
          always: ['*'],
          metadata: { filepath: filePath, diff },
        });
        await writeWithDirs(filePath, joinBom(contentNew, next.bom));
        ctx.fileEdited(filePath);
        ctx.fileWatcherUpdated(filePath, 'add');
        return;
      }

      const info = await stat(filePath).catch(() => undefined);
      if (!info) throw new Error(`File ${filePath} not found`);
      if (info.isDirectory()) throw new Error(`Path is a directory, not a file: ${filePath}`);
      const source = decodeWithBom(await readFile(filePath));
      contentOld = source.text;

      const applied = applyEdit(source, args.oldString, args.newString, args.replaceAll);
      const desiredBom = applied.bom;
      contentNew = applied.text;

      diff = makePatch(filePath, normalizeLineEndings(contentOld), normalizeLineEndings(contentNew));
      await ctx.ask({
        permission: 'edit',
        patterns: [path.relative(ctx.worktree, filePath)],
        always: ['*'],
        metadata: { filepath: filePath, diff },
      });

      await writeWithDirs(filePath, joinBom(contentNew, desiredBom));
      ctx.fileEdited(filePath);
      ctx.fileWatcherUpdated(filePath, 'change');
    });

    const { additions, deletions } = countChanges(contentOld, contentNew);
    const filediff = { file: filePath, patch: diff, additions, deletions };
    await ctx.metadata({ metadata: { diff, filediff, diagnostics: {} } });

    return {
      metadata: { diagnostics: {}, diff, filediff },
      title: `${path.relative(ctx.worktree, filePath)}`,
      output: 'Edit applied successfully.',
    };
  },
});
