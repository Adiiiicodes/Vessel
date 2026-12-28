import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promptText } from '../prompts/index.js';
import { writeWithDirs } from './edit.js';
import { defineParams, defineTool, str } from './schema.js';
import { assertExternalDirectory, decodeWithBom, joinBom, makePatch, splitBom } from './support.js';
import type { ToolDefinition } from './types.js';

const params = defineParams<{ content: string; filePath: string }>({
  content: str('The content to write to the file'),
  filePath: str('The absolute path to the file to write (must be absolute, not relative)'),
});

export const writeTool: ToolDefinition = defineTool({
  id: 'write',
  description: promptText('tools/write.txt'),
  params,
  async execute(args, ctx) {
    const filepath = path.isAbsolute(args.filePath) ? args.filePath : path.join(ctx.directory, args.filePath);
    await assertExternalDirectory(ctx, filepath);

    const existing = await readFile(filepath).then(
      (bytes) => decodeWithBom(bytes),
      () => undefined,
    );
    const exists = existing !== undefined;
    const next = splitBom(args.content);
    const desiredBom = (existing?.bom ?? false) || next.bom;
    const contentOld = existing?.text ?? '';
    const contentNew = next.text;

    const diff = makePatch(filepath, contentOld, contentNew);
    await ctx.ask({
      permission: 'edit',
      patterns: [path.relative(ctx.worktree, filepath)],
      always: ['*'],
      metadata: { filepath, diff },
    });

    await writeWithDirs(filepath, joinBom(contentNew, desiredBom));
    ctx.fileEdited(filepath);
    ctx.fileWatcherUpdated(filepath, exists ? 'change' : 'add');

    return {
      title: path.relative(ctx.worktree, filepath),
      metadata: { diagnostics: {}, filepath, exists },
      output: 'Wrote file successfully.',
    };
  },
});
